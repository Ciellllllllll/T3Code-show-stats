' Launch T3 Code Show Stats without showing any console window.
' Usage: wscript.exe t3code-show-stats-launch.vbs [--launcher=<launcher.mjs>] [--node=<node.exe>] --channel=nightly --exe=<t3.exe> [--cwd=<dir>] [--args-b64=<b64>] ...
' If Node.js or launcher.mjs is unavailable, falls back to launching --exe directly with its original working directory and arguments.
Option Explicit

Function QuoteArg(ByVal value)
  Dim i, ch, bs, result
  If Len(value) = 0 Then
    QuoteArg = Chr(34) & Chr(34)
    Exit Function
  End If
  result = ""
  bs = 0
  For i = 1 To Len(value)
    ch = Mid(value, i, 1)
    If ch = "\" Then
      bs = bs + 1
    ElseIf ch = Chr(34) Then
      result = result & String(bs * 2, "\") & "\" & Chr(34)
      bs = 0
    Else
      result = result & String(bs, "\") & ch
      bs = 0
    End If
  Next
  result = result & String(bs * 2, "\")
  QuoteArg = Chr(34) & result & Chr(34)
End Function

Function DecodeBase64Utf8(ByVal b64)
  Dim xml, elem, stream
  DecodeBase64Utf8 = ""
  If Len(b64) = 0 Then Exit Function
  On Error Resume Next
  Set xml = CreateObject("MSXML2.DOMDocument")
  Set elem = xml.createElement("b64")
  elem.DataType = "bin.base64"
  elem.Text = b64
  Set stream = CreateObject("ADODB.Stream")
  stream.Type = 1 ' adTypeBinary
  stream.Open
  stream.Write elem.NodeTypedValue
  stream.Position = 0
  stream.Type = 2 ' adTypeText
  stream.Charset = "utf-8"
  DecodeBase64Utf8 = stream.ReadText
  stream.Close
  On Error GoTo 0
End Function

Sub FallbackLaunchT3(ByVal shellObj, ByVal fsoObj, ByVal exePath, ByVal cwdPath, ByVal argsB64)
  Dim decodedArgs, fallbackCmd
  If Len(exePath) > 0 And fsoObj.FileExists(exePath) Then
    On Error Resume Next
    If Len(cwdPath) > 0 And fsoObj.FolderExists(cwdPath) Then
      shellObj.CurrentDirectory = cwdPath
    End If
    fallbackCmd = QuoteArg(exePath)
    decodedArgs = Trim(DecodeBase64Utf8(argsB64))
    If Len(decodedArgs) > 0 Then
      fallbackCmd = fallbackCmd & " " & decodedArgs
    End If
    shellObj.Run fallbackCmd, 1, False
    On Error GoTo 0
    WScript.Quit 0
  End If
End Sub

Dim shell, fso, scriptDir, launcherPath, nodeExe, targetExe, targetCwd, targetArgsB64
Dim forwarded(), argCount, i, currentArg, lowerArg, cmd, k
Dim pfNode, localNode, seenSeparator

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
launcherPath = ""

ReDim forwarded(WScript.Arguments.Count)
argCount = 0
nodeExe = ""
targetExe = ""
targetCwd = ""
targetArgsB64 = ""
seenSeparator = False
i = 0
Do While i < WScript.Arguments.Count
  currentArg = WScript.Arguments(i)
  lowerArg = LCase(currentArg)
  If lowerArg = "--" Then
    seenSeparator = True
    forwarded(argCount) = currentArg
    argCount = argCount + 1
    i = i + 1
  ElseIf (Not seenSeparator) And Left(lowerArg, 11) = "--launcher=" Then
    launcherPath = Mid(currentArg, 12)
    i = i + 1
  ElseIf (Not seenSeparator) And lowerArg = "--launcher" And (i + 1) < WScript.Arguments.Count Then
    launcherPath = WScript.Arguments(i + 1)
    i = i + 2
  ElseIf (Not seenSeparator) And Left(lowerArg, 7) = "--node=" Then
    nodeExe = Mid(currentArg, 8)
    i = i + 1
  ElseIf (Not seenSeparator) And lowerArg = "--node" And (i + 1) < WScript.Arguments.Count Then
    nodeExe = WScript.Arguments(i + 1)
    i = i + 2
  Else
    If (Not seenSeparator) And Left(lowerArg, 6) = "--exe=" Then
      targetExe = Mid(currentArg, 7)
    ElseIf (Not seenSeparator) And lowerArg = "--exe" And (i + 1) < WScript.Arguments.Count Then
      targetExe = WScript.Arguments(i + 1)
    ElseIf (Not seenSeparator) And Left(lowerArg, 6) = "--cwd=" Then
      targetCwd = Mid(currentArg, 7)
    ElseIf (Not seenSeparator) And lowerArg = "--cwd" And (i + 1) < WScript.Arguments.Count Then
      targetCwd = WScript.Arguments(i + 1)
    ElseIf (Not seenSeparator) And Left(lowerArg, 11) = "--args-b64=" Then
      targetArgsB64 = Mid(currentArg, 12)
    ElseIf (Not seenSeparator) And lowerArg = "--args-b64" And (i + 1) < WScript.Arguments.Count Then
      targetArgsB64 = WScript.Arguments(i + 1)
    End If
    forwarded(argCount) = currentArg
    argCount = argCount + 1
    i = i + 1
  End If
Loop

If Len(launcherPath) = 0 Then
  launcherPath = fso.BuildPath(scriptDir, "launcher.mjs")
End If

If Not fso.FileExists(launcherPath) Then
  FallbackLaunchT3 shell, fso, targetExe, targetCwd, targetArgsB64
  WScript.Quit 1
End If

If Len(nodeExe) > 0 And InStr(nodeExe, "\") > 0 And Not fso.FileExists(nodeExe) Then
  nodeExe = ""
End If

If Len(nodeExe) = 0 Then
  pfNode = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
  localNode = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe")
  If fso.FileExists(pfNode) Then
    nodeExe = pfNode
  ElseIf fso.FileExists(localNode) Then
    nodeExe = localNode
  Else
    nodeExe = "node.exe"
  End If
End If

cmd = QuoteArg(nodeExe) & " " & QuoteArg(launcherPath)
For k = 0 To argCount - 1
  cmd = cmd & " " & QuoteArg(forwarded(k))
Next

' Wait hidden for node/launcher.mjs to exit while preserving 100% of the
' user's Explorer environment variables. Only fall back to direct T3 Code launch
' if node fails to start or exits non-zero quickly (<3s startup failure), so a
' later crash while T3 Code is already running never relaunches a second window.
Dim runRc, startTimer, elapsedSec
startTimer = Timer
On Error Resume Next
runRc = shell.Run(cmd, 0, True)
elapsedSec = Timer - startTimer
If elapsedSec < 0 Then elapsedSec = elapsedSec + 86400
If Err.Number <> 0 Or runRc = 78 Or (runRc <> 0 And elapsedSec < 3) Then
  On Error GoTo 0
  FallbackLaunchT3 shell, fso, targetExe, targetCwd, targetArgsB64
  WScript.Quit 1
End If
On Error GoTo 0
If runRc <> 0 Then WScript.Quit runRc
WScript.Quit 0
