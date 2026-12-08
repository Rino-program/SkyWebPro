const test = require('node:test');
const assert = require('node:assert/strict');

const {
  escapeHtml,
  sanitizeHttpUrl,
  toSafeProfileId,
  getYouTubeVideoId,
  getTopYouTubeVideoId,
  getServiceAuthAudFromUrl,
  resolveThreadRootRef,
} = require('../js/utils.js');

test('escapeHtml escapes dangerous characters', () => {
  const input = `<img src=x onerror=alert('xss')>&\"'`;
  const out = escapeHtml(input);
  assert.equal(
    out,
    '&lt;img src=x onerror=alert(&#39;xss&#39;)&gt;&amp;&quot;&#39;'
  );
});

test('sanitizeHttpUrl keeps only http/https', () => {
  assert.equal(sanitizeHttpUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(sanitizeHttpUrl('/path', 'https://example.com'), 'https://example.com/path');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('data:text/html,hello'), '');
});

test('toSafeProfileId strips did:handle prefix', () => {
  assert.equal(toSafeProfileId('did:handle:alice.bsky.social'), 'alice.bsky.social');
  assert.equal(toSafeProfileId('did:plc:abc123'), 'did:plc:abc123');
});

test('getYouTubeVideoId parses common YouTube URLs', () => {
  assert.equal(getYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(getYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=10'), 'dQw4w9WgXcQ');
  assert.equal(getYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ。'), 'dQw4w9WgXcQ');
  assert.equal(getYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1'), 'dQw4w9WgXcQ');
  assert.equal(getYouTubeVideoId('https://m.youtube.com/watch?app=desktop&v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(getYouTubeVideoId('https://youtube.com/shorts/abc12345678'), 'abc12345678');
  assert.equal(getYouTubeVideoId('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(getYouTubeVideoId('https://example.com/watch?v=dQw4w9WgXcQ'), '');
  assert.equal(getYouTubeVideoId('https://notyoutube.com/watch?v=dQw4w9WgXcQ'), '');
});

test('getTopYouTubeVideoId picks the first YouTube link', () => {
  const text = '1つ目 https://youtu.be/aaaaaaaaaaa と2つ目 https://youtu.be/bbbbbbbbbbb';
  assert.equal(getTopYouTubeVideoId(text, []), 'aaaaaaaaaaa');
});

test('getServiceAuthAudFromUrl uses the PDS hostname', () => {
  assert.equal(getServiceAuthAudFromUrl('https://bsky.social'), 'did:web:bsky.social');
  assert.equal(
    getServiceAuthAudFromUrl('https://jellybaby.us-east.host.bsky.network'),
    'did:web:jellybaby.us-east.host.bsky.network'
  );
  assert.equal(getServiceAuthAudFromUrl('not a url'), 'did:web:bsky.social');
});

test('resolveThreadRootRef follows reply.root to the true root', async () => {
  const records = {
    'at://did:test/app.bsky.feed.post/root': { cid: 'root-cid', value: { text: 'root' } },
    'at://did:test/app.bsky.feed.post/reply': {
      cid: 'reply-cid',
      value: { reply: { root: { uri: 'at://did:test/app.bsky.feed.post/root', cid: 'root-cid' } } },
    },
    'at://did:test/app.bsky.feed.post/broken': {
      cid: 'broken-cid',
      value: { reply: { root: { uri: 'at://did:test/app.bsky.feed.post/reply', cid: 'reply-cid' } } },
    },
  };
  const getRecord = async uri => records[uri] || null;

  assert.deepEqual(
    await resolveThreadRootRef('at://did:test/app.bsky.feed.post/broken', 'broken-cid', getRecord),
    { uri: 'at://did:test/app.bsky.feed.post/root', cid: 'root-cid' }
  );
  assert.deepEqual(
    await resolveThreadRootRef('at://did:test/app.bsky.feed.post/reply', 'reply-cid', getRecord),
    { uri: 'at://did:test/app.bsky.feed.post/root', cid: 'root-cid' }
  );
  assert.deepEqual(
    await resolveThreadRootRef('at://did:test/app.bsky.feed.post/root', 'root-cid', getRecord),
    { uri: 'at://did:test/app.bsky.feed.post/root', cid: 'root-cid' }
  );
  assert.equal(
    await resolveThreadRootRef('at://did:test/app.bsky.feed.post/missing', 'missing-cid', getRecord),
    null
  );
});

test('getTopYouTubeVideoId uses link facets in text order', () => {
  const text = 'A https://example.com B https://youtu.be/bbbbbbbbbbb C https://youtu.be/aaaaaaaaaaa';
  const facets = [
    {
      index: { byteStart: text.indexOf('https://example.com'), byteEnd: text.indexOf('https://example.com') + 19 },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' }],
    },
    {
      index: { byteStart: text.indexOf('https://youtu.be/aaaaaaaaaaa'), byteEnd: text.length },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://youtu.be/aaaaaaaaaaa' }],
    },
    {
      index: { byteStart: text.indexOf('https://youtu.be/bbbbbbbbbbb'), byteEnd: text.indexOf('https://youtu.be/bbbbbbbbbbb') + 25 },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://youtu.be/bbbbbbbbbbb' }],
    },
  ];
  assert.equal(getTopYouTubeVideoId(text, facets), 'bbbbbbbbbbb');
});
