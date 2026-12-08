/**
 * SkyWebPro shared utility functions.
 * - Browser: exposes globals used by app/ui scripts.
 * - Node.js: exports for unit tests.
 */
(function initSkywebproUtils(root) {
  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeHttpUrl(raw, baseOrigin) {
    const base = typeof baseOrigin === 'string' && baseOrigin
      ? baseOrigin
      : (root?.location?.origin || 'http://localhost');
    try {
      const u = new URL(String(raw ?? ''), base);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
    } catch {}
    return '';
  }

  function toSafeProfileId(v) {
    const s = String(v ?? '');
    return s.startsWith('did:handle:') ? s.slice('did:handle:'.length) : s;
  }

  function takeYouTubeVideoId(value) {
    const match = String(value || '').match(/^([A-Za-z0-9_-]{11})(?=$|[^A-Za-z0-9_-])/);
    return match ? match[1] : '';
  }

  function getYouTubeVideoId(raw) {
    const input = String(raw || '').trim();
    if (!input) return '';
    let url;
    try {
      const hasScheme = /^https?:\/\//i.test(input);
      url = new URL(hasScheme ? input : `https://${input}`);
    } catch {
      return '';
    }
    const host = url.hostname.toLowerCase()
      .replace(/^www\./, '')
      .replace(/^m\./, '')
      .replace(/^music\./, '');
    if (host === 'youtu.be') {
      return takeYouTubeVideoId(url.pathname.split('/').filter(Boolean)[0]);
    }
    if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return '';
    if (url.pathname === '/watch') {
      return takeYouTubeVideoId(url.searchParams.get('v'));
    }
    const match = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
    return match ? takeYouTubeVideoId(match[1]) : '';
  }

  function getTopYouTubeVideoId(text, facets) {
    const source = String(text || '');
    const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    const candidates = [];

    (Array.isArray(facets) ? facets : []).forEach(facet => {
      const byteStart = Number(facet?.index?.byteStart);
      if (!Number.isFinite(byteStart)) return;
      (facet?.features || []).forEach(feature => {
        if (feature?.$type !== 'app.bsky.richtext.facet#link') return;
        const id = getYouTubeVideoId(feature.uri);
        if (id) candidates.push({ pos: byteStart, id });
      });
    });

    const urlRe = /(^|[^\w])((?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/[^\s<>"']+|youtu\.be\/[A-Za-z0-9_-]{11}[^\s<>"']*))/gi;
    let match;
    while ((match = urlRe.exec(source)) !== null) {
      const id = getYouTubeVideoId(match[2]);
      if (!id) continue;
      const charIndex = match.index + String(match[1] || '').length;
      const pos = encoder ? encoder.encode(source.slice(0, charIndex)).length : charIndex;
      candidates.push({ pos, id });
    }

    if (!candidates.length) return '';
    candidates.sort((a, b) => a.pos - b.pos);
    return candidates[0].id;
  }

  function getServiceAuthAudFromUrl(url) {
    try {
      return `did:web:${new URL(String(url)).hostname}`;
    } catch {
      return 'did:web:bsky.social';
    }
  }

  async function resolveThreadRootRef(uri, fallbackCid, getRecord) {
    let currentUri = String(uri || '');
    let currentCid = String(fallbackCid || '');
    const seen = new Set();
    for (let i = 0; i < 10; i += 1) {
      if (!currentUri || seen.has(currentUri)) break;
      seen.add(currentUri);
      const record = await getRecord(currentUri).catch(() => null);
      if (!record?.value) return null;
      const root = record.value?.reply?.root;
      if (!root?.uri) {
        return { uri: currentUri, cid: record.cid || currentCid };
      }
      currentUri = String(root.uri);
      currentCid = String(root.cid || '');
    }
    return currentUri ? { uri: currentUri, cid: currentCid } : null;
  }

  const api = {
    escapeHtml,
    sanitizeHttpUrl,
    toSafeProfileId,
    getYouTubeVideoId,
    getTopYouTubeVideoId,
    getServiceAuthAudFromUrl,
    resolveThreadRootRef,
  };

  root.SKYWEBPRO_UTILS = api;
  root.escapeHtml = root.escapeHtml || escapeHtml;
  root.sanitizeHttpUrl = root.sanitizeHttpUrl || sanitizeHttpUrl;
  root.toSafeProfileId = root.toSafeProfileId || toSafeProfileId;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
