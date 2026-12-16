import test from 'node:test';
import assert from 'node:assert/strict';
import { extractThreadId } from '../src/stats.mjs';
import { resolveThreadIdFromLocation } from '../src/cdp.mjs';

const UUID = 'a52cc7c7-6d9d-40c4-955c-1cbcdabfd499';

test('extractThreadId supports desktop, canonical, linked and hash routes', () => {
  assert.equal(extractThreadId(`/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`/local/${UUID}/`), UUID);
  assert.equal(extractThreadId(`/threads/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`/threads/local/${UUID}/`), UUID);
  assert.equal(extractThreadId(`/local/${UUID}?tab=files#bottom`), UUID);
  assert.equal(extractThreadId(`/threads/local/${UUID}?x=1`), UUID);
  assert.equal(extractThreadId(`t3code://app/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`t3code://app/threads/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`t3code://threads/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`t3code-dev://app/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`http://127.0.0.1:3773/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`http://localhost:3773/threads/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`/linked/local/env-2/thread-123`), 'thread-123');
  assert.equal(extractThreadId(`#/threads/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`/#/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`t3code://app/#/threads/local/${UUID}`), UUID);
  assert.equal(extractThreadId(`  /local/${UUID}  `), UUID);
});

test('extractThreadId decodes URL segments exactly once', () => {
  const delegated = 'thread:delegated-task:command%3Amcp%3A430ac658%3Adelegate-task%3Aba992103';
  const encoded = encodeURIComponent(delegated);
  assert.equal(extractThreadId(`/local/${encoded}`), delegated);
  assert.equal(extractThreadId(`/threads/local/${encoded}`), delegated);
  assert.equal(extractThreadId(`t3code://app/local/${encoded}`), delegated);

  assert.equal(extractThreadId('/local/thread%3Aabc'), 'thread:abc');
  // Invalid percent escapes must not throw; the raw segment is kept.
  assert.equal(extractThreadId('/local/bad%ZZsegment'), 'bad%ZZsegment');
  assert.equal(extractThreadId('/local/hello%20world'), 'hello world');
});

test('extractThreadId returns null for non-thread routes and invalid input', () => {
  const nonThreads = [
    '/',
    '/new',
    '/new/',
    '/settings',
    '/settings/providers',
    '/projects/foo',
    '/usage',
    '/workflows',
    '/pull-requests',
    '/issues/123',
    '/welcome',
    '/pair',
    '/guest',
    '/connect',
    '/connect-agent',
    '/approve-agent',
    '/threads',
    '/threads/local',
    '/threads/local/id/extra',
    '/linked/a/b',
    '/linked/a/b/c/d',
    '/draft/abc',
    '/local/',
    '/local',
    `t3code://pair`,
    `t3code://app/new`,
    `t3code://app/settings/providers`,
    `http://127.0.0.1:3773/`,
    '',
    '   ',
    null,
    undefined,
    42,
    {},
  ];
  for (const input of nonThreads) {
    assert.equal(extractThreadId(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test('resolveThreadIdFromLocation checks pathname, href and hash in order', () => {
  assert.equal(
    resolveThreadIdFromLocation({
      pathname: `/local/${UUID}`,
      href: `t3code://app/local/${UUID}`,
      hash: '',
    }),
    UUID,
  );
  assert.equal(
    resolveThreadIdFromLocation({
      pathname: '/',
      href: `t3code://app/local/${UUID}`,
      hash: '',
    }),
    UUID,
  );
  assert.equal(
    resolveThreadIdFromLocation({
      pathname: '/',
      href: 't3code://app/',
      hash: '#/threads/local/from-hash',
    }),
    'from-hash',
  );
  assert.equal(
    resolveThreadIdFromLocation({
      pathname: '/settings/providers',
      href: 't3code://app/settings/providers',
      hash: '',
    }),
    null,
  );
  assert.equal(resolveThreadIdFromLocation(null), null);
  assert.equal(resolveThreadIdFromLocation({}), null);
});
