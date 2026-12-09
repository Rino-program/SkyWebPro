/**
 * SkyWebPro — api.js  v1.0
 *
 * 【重要な仕様】
 * - app.bsky.* / com.atproto.*  → https://bsky.social/xrpc/...
 * - chat.bsky.*                 → ユーザーのPDS URL + /xrpc/...
 *                                 + ヘッダー: Atproto-Proxy: did:web:api.bsky.chat#bsky_chat
 * - DM用アプリパスワードには「ダイレクトメッセージへのアクセスを許可」が必要
 */

const DIRECT_BSKY_PUB = 'https://bsky.social/xrpc';
const DIRECT_BSKY_CHAT = 'https://api.bsky.chat/xrpc';
const DIRECT_BSKY_VIDEO = 'https://video.bsky.app/xrpc';
const VIDEO_JOB_POLL_MS = 2000;
const VIDEO_JOB_TIMEOUT_MS = 300000;
const CONNECTION_MODE_KEY = 'skywebpro_connection_mode_v1';
const CONNECTION_PROXY_BASE_KEY = 'skywebpro_connection_proxy_base_v1';
const CONNECTION_MODE_DIRECT = 'direct';
const CONNECTION_MODE_PROXY = 'proxy';
const SESSION_KEY = 'skywebpro_session_v1';
const DRAFTS_KEY  = 'skywebpro_drafts_v1';
const STORAGE_VERSION_KEY = 'skywebpro_storage_version';
const CURRENT_STORAGE_VERSION = 'v1';
const RELOGIN_REASON_KEY = 'skywebpro_relogin_reason';
const SESSION_SAVED_AT_KEY = 'skywebpro_session_saved_at';
const SESSION_ACCOUNTS_KEY = 'skywebpro_session_accounts_v1';
const ACTIVE_SESSION_DID_KEY = 'skywebpro_active_session_did_v1';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LEGACY_SESSION_KEYS = ['skywebpro_session_v3'];
const LEGACY_DRAFT_KEYS = ['skywebpro_drafts_v2'];
const MAX_IMAGE_BYTES = 2000000;
const MAX_VIDEO_BYTES = 50000000;
const PROFILE_IMAGE_MAX_BYTES = 1000000;
const PROFILE_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg'];
const PASS_THROUGH_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const SERVICE_AUTH_CACHE = new Map();
const IMAGE_UPLOAD_RETRY_ATTEMPTS = 2;
const API_MEMORY_STORAGE = new Map();

function normalizeProxyBase(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (!/^https?:$/i.test(url.protocol)) return '';
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function getConnectionMode() {
  const raw = String(safeStorageGetItem(CONNECTION_MODE_KEY) || CONNECTION_MODE_DIRECT).toLowerCase();
  return raw === CONNECTION_MODE_PROXY ? CONNECTION_MODE_PROXY : CONNECTION_MODE_DIRECT;
}

function getProxyBaseUrl() {
  return normalizeProxyBase(safeStorageGetItem(CONNECTION_PROXY_BASE_KEY) || '');
}

function getPublicApiBase() {
  if (getConnectionMode() === CONNECTION_MODE_PROXY) {
    const base = getProxyBaseUrl();
    if (!base) throw new AppError('PROXY_BASE_REQUIRED', 'プロキシモードの接続先URLを設定してください。');
    return `${base}/xrpc`;
  }
  return DIRECT_BSKY_PUB;
}

function getChatApiBase() {
  if (getConnectionMode() === CONNECTION_MODE_PROXY) {
    const base = getProxyBaseUrl();
    if (!base) throw new AppError('PROXY_BASE_REQUIRED', 'プロキシモードの接続先URLを設定してください。');
    return `${base}/xrpc`;
  }
  return DIRECT_BSKY_CHAT;
}

function getVideoApiBase() {
  if (getConnectionMode() === CONNECTION_MODE_PROXY) {
    const base = getProxyBaseUrl();
    if (!base) throw new AppError('PROXY_BASE_REQUIRED', 'プロキシモードの接続先URLを設定してください。');
    return `${base}/xrpc`;
  }
  return DIRECT_BSKY_VIDEO;
}

class AppError extends Error {
  constructor(code, message, detail = null) {
    super(message || code || 'APP_ERROR');
    this.name = 'AppError';
    this.code = String(code || 'APP_ERROR');
    this.detail = detail;
  }
}

function isTransientStatus(status) {
  return status === 429 || status === 503 || status === 504;
}

function jitterDelay(baseMs, attempt) {
  const exp = Math.max(1, 2 ** Math.max(0, attempt - 1));
  const max = Math.min(4000, baseMs * exp);
  const jitter = Math.floor(Math.random() * Math.max(80, max * 0.3));
  return max + jitter;
}

function safeStorageGetItem(key) {
  try { return localStorage.getItem(key); }
  catch { return API_MEMORY_STORAGE.has(key) ? API_MEMORY_STORAGE.get(key) : null; }
}

function safeStorageSetItem(key, value) {
  try {
    localStorage.setItem(key, value);
    API_MEMORY_STORAGE.set(key, value);
    return true;
  } catch {
    API_MEMORY_STORAGE.set(key, value);
    return false;
  }
}

function safeStorageRemoveItem(key) {
  try { localStorage.removeItem(key); } catch {}
  API_MEMORY_STORAGE.delete(key);
}

function getStorageVersion() {
  const v = safeStorageGetItem(STORAGE_VERSION_KEY);
  return typeof v === 'string' ? v : null;
}

function setStorageVersion(v) {
  safeStorageSetItem(STORAGE_VERSION_KEY, String(v || CURRENT_STORAGE_VERSION));
}

function setReloginReason(reason) {
  safeStorageSetItem(RELOGIN_REASON_KEY, String(reason || ''));
}

function takeReloginReason() {
  const reason = safeStorageGetItem(RELOGIN_REASON_KEY) || '';
  safeStorageRemoveItem(RELOGIN_REASON_KEY);
  return reason;
}

function hasLegacySession() {
  return LEGACY_SESSION_KEYS.some(k => !!safeStorageGetItem(k));
}

function sanitizeSessionObject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const did = String(raw.did || '').trim();
  const accessJwt = String(raw.accessJwt || '').trim();
  const refreshJwt = String(raw.refreshJwt || '').trim();
  if (!did || !accessJwt || !refreshJwt) return null;
  return {
    ...raw,
    did,
    accessJwt,
    refreshJwt,
    handle: String(raw.handle || '').trim(),
  };
}

function readSessionAccountsStore() {
  let parsed = null;
  try {
    parsed = JSON.parse(safeStorageGetItem(SESSION_ACCOUNTS_KEY) || 'null');
  } catch {
    parsed = null;
  }

  const accountsRaw = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  const accounts = accountsRaw.map(acc => {
    const session = sanitizeSessionObject(acc?.session);
    if (!session) return null;
    const did = String(acc?.did || session.did || '').trim();
    if (!did) return null;
    return {
      did,
      handle: String(acc?.handle || session.handle || '').trim(),
      savedAt: Number(acc?.savedAt || 0) || Date.now(),
      session,
    };
  }).filter(Boolean);

  const activeDidRaw = String(parsed?.activeDid || safeStorageGetItem(ACTIVE_SESSION_DID_KEY) || '').trim();
  const activeDid = accounts.some(acc => acc.did === activeDidRaw)
    ? activeDidRaw
    : (accounts[0]?.did || '');

  return { accounts, activeDid };
}

function writeSessionAccountsStore(store) {
  const payload = {
    version: 1,
    activeDid: String(store?.activeDid || ''),
    accounts: (Array.isArray(store?.accounts) ? store.accounts : []).map(acc => ({
      did: String(acc.did || ''),
      handle: String(acc.handle || acc.session?.handle || ''),
      savedAt: Number(acc.savedAt || Date.now()),
      session: sanitizeSessionObject(acc.session),
    })).filter(acc => !!acc.did && !!acc.session),
  };
  safeStorageSetItem(SESSION_ACCOUNTS_KEY, JSON.stringify(payload));
  if (payload.activeDid) safeStorageSetItem(ACTIVE_SESSION_DID_KEY, payload.activeDid);
  else safeStorageRemoveItem(ACTIVE_SESSION_DID_KEY);
}

function getActiveAccountFromStore(store) {
  if (!store || !Array.isArray(store.accounts) || !store.accounts.length) return null;
  return store.accounts.find(acc => acc.did === store.activeDid) || store.accounts[0] || null;
}

function mirrorLegacySession(activeAccount) {
  if (!activeAccount?.session) {
    safeStorageRemoveItem(SESSION_KEY);
    safeStorageRemoveItem(SESSION_SAVED_AT_KEY);
    return;
  }
  safeStorageSetItem(SESSION_KEY, JSON.stringify(activeAccount.session));
  safeStorageSetItem(SESSION_SAVED_AT_KEY, String(Number(activeAccount.savedAt || Date.now())));
}

function upsertSessionAccount(session, options = {}) {
  const nextSession = sanitizeSessionObject(session);
  if (!nextSession) return null;

  const store = readSessionAccountsStore();
  const idx = store.accounts.findIndex(acc => acc.did === nextSession.did);
  const now = Date.now();
  const account = {
    did: nextSession.did,
    handle: String(nextSession.handle || '').trim(),
    savedAt: now,
    session: nextSession,
  };

  if (idx >= 0) store.accounts[idx] = account;
  else store.accounts.unshift(account);

  if (options.setActive !== false || !store.activeDid) {
    store.activeDid = nextSession.did;
  }

  writeSessionAccountsStore(store);
  mirrorLegacySession(getActiveAccountFromStore(store));
  return nextSession;
}

function migrateLegacySingleSessionIfNeeded() {
  const existingStore = readSessionAccountsStore();
  if (existingStore.accounts.length) {
    mirrorLegacySession(getActiveAccountFromStore(existingStore));
    return;
  }

  let legacy = null;
  try {
    legacy = JSON.parse(safeStorageGetItem(SESSION_KEY) || 'null');
  } catch {
    legacy = null;
  }
  const session = sanitizeSessionObject(legacy);
  if (!session) return;

  const savedAt = Number(safeStorageGetItem(SESSION_SAVED_AT_KEY) || Date.now()) || Date.now();
  writeSessionAccountsStore({
    activeDid: session.did,
    accounts: [{ did: session.did, handle: String(session.handle || ''), savedAt, session }],
  });
  mirrorLegacySession({ did: session.did, handle: String(session.handle || ''), savedAt, session });
}

function clearAllSessions() {
  safeStorageRemoveItem(SESSION_KEY);
  safeStorageRemoveItem(SESSION_SAVED_AT_KEY);
  safeStorageRemoveItem(SESSION_ACCOUNTS_KEY);
  safeStorageRemoveItem(ACTIVE_SESSION_DID_KEY);
  LEGACY_SESSION_KEYS.forEach(safeStorageRemoveItem);
}

function listSessions() {
  migrateLegacySingleSessionIfNeeded();
  const store = readSessionAccountsStore();
  return store.accounts.map(acc => ({
    did: acc.did,
    handle: String(acc.handle || acc.session?.handle || ''),
    savedAt: Number(acc.savedAt || 0),
    isActive: acc.did === store.activeDid,
  }));
}

function switchSession(did) {
  const targetDid = String(did || '').trim();
  if (!targetDid) return null;
  const store = readSessionAccountsStore();
  const hit = store.accounts.find(acc => acc.did === targetDid);
  if (!hit) return null;
  store.activeDid = hit.did;
  writeSessionAccountsStore(store);
  mirrorLegacySession(hit);
  SERVICE_AUTH_CACHE.clear();
  return hit.session;
}

function removeSession(did = '') {
  const store = readSessionAccountsStore();
  const targetDid = String(did || store.activeDid || '').trim();
  if (!targetDid) {
    mirrorLegacySession(getActiveAccountFromStore(store));
    return false;
  }
  const nextAccounts = store.accounts.filter(acc => acc.did !== targetDid);
  if (nextAccounts.length === store.accounts.length) return false;

  const nextActiveDid = (store.activeDid === targetDid)
    ? (nextAccounts[0]?.did || '')
    : (nextAccounts.some(acc => acc.did === store.activeDid) ? store.activeDid : (nextAccounts[0]?.did || ''));

  writeSessionAccountsStore({ activeDid: nextActiveDid, accounts: nextAccounts });
  const active = nextAccounts.find(acc => acc.did === nextActiveDid) || null;
  mirrorLegacySession(active);
  SERVICE_AUTH_CACHE.clear();
  return true;
}

// =============================================
//  セッション
// =============================================
function saveSession(s, options = {})  {
  upsertSessionAccount(s, options);
  SERVICE_AUTH_CACHE.clear();
}

function loadSession() {
  migrateLegacySingleSessionIfNeeded();

  const ver = getStorageVersion();
  const hasV1Session = !!safeStorageGetItem(SESSION_KEY);
  const hasAccountSessions = !!safeStorageGetItem(SESSION_ACCOUNTS_KEY);
  const hasOldSession = hasLegacySession();

  // Storage version mismatch: invalidate current/legacy sessions and force fresh login.
  if ((hasV1Session || hasOldSession || hasAccountSessions) && ver !== CURRENT_STORAGE_VERSION) {
    clearAllSessions();
    setStorageVersion(CURRENT_STORAGE_VERSION);
    setReloginReason('storage_version_mismatch');
    return null;
  }

  if (!ver) setStorageVersion(CURRENT_STORAGE_VERSION);

  // 有効期限切れアカウントを先頭から取り除き、利用可能なアカウントを返す。
  let guard = 0;
  while (guard < 8) {
    guard += 1;
    const store = readSessionAccountsStore();
    if (!store.accounts.length) {
      mirrorLegacySession(null);
      return null;
    }

    const active = getActiveAccountFromStore(store);
    if (!active?.session) {
      removeSession(active?.did || '');
      continue;
    }

    const savedAt = Number(active.savedAt || 0);
    if (savedAt > 0 && (Date.now() - savedAt) > SESSION_TTL_MS) {
      const did = active.did;
      removeSession(did);
      const remain = listSessions();
      if (!remain.length) {
        setReloginReason('session_expired_policy');
        return null;
      }
      continue;
    }

    if (store.activeDid !== active.did) {
      writeSessionAccountsStore({ ...store, activeDid: active.did });
    }
    mirrorLegacySession(active);
    return active.session;
  }

  mirrorLegacySession(null);
  return null;
}

function clearSession()  {
  removeSession('');
}

function getAuth() {
  const s = loadSession();
  if (!s) throw new Error('ログインが必要です');
  return { Authorization: `Bearer ${s.accessJwt}` };
}

/**
 * DM APIは https://api.bsky.chat/xrpc/ を使う
 * （bsky.social/xrpc/ ではなく専用ドメイン）
 * + ヘッダー: Atproto-Proxy: did:web:api.bsky.chat#bsky_chat
 */
function getChatAuth() {
  return {
    ...getAuth(),
    'Atproto-Proxy': 'did:web:api.bsky.chat#bsky_chat',
    'Content-Type': 'application/json',
  };
}

// =============================================
//  ログイン
// =============================================
async function apiLogin(identifier, password) {
  const id = identifier.replace(/^@/, '').trim();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: id, password: password.trim() }),
  });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error(
      '認証失敗 — 以下を確認してください\n' +
      '① 通常パスワードではなく「アプリパスワード」を使用\n' +
      '② ハンドルに @ は不要（例: name.bsky.social）\n' +
      '③ アプリパスワードは Bluesky設定 → アプリパスワード で発行'
    );
    throw new Error(e.message || `ログインエラー (${res.status})`);
  }
  const data = await res.json();

  // PDS URLを取得してセッションに保存
  let pdsUrl = 'https://bsky.social';
  try {
    const didDoc = data.didDoc;
    if (didDoc?.service) {
      const atpSvc = didDoc.service.find(s => s.id === '#atproto_pds' || s.type === 'AtprotoPersonalDataServer');
      if (atpSvc?.serviceEndpoint) pdsUrl = atpSvc.serviceEndpoint;
    }
  } catch {}

  return { ...data, pdsUrl };
}

async function apiRefreshSession(refreshJwt) {
  const res = await fetch(`${getPublicApiBase()}/com.atproto.server.refreshSession`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${refreshJwt}` },
  });
  if (!res.ok) throw new AppError('SESSION_EXPIRED', 'session_expired');
  return res.json();
}

async function withAuth(fn) {
  try { return await fn(); }
  catch (e) {
    if (e.message?.includes('ExpiredToken') || e.message?.includes('AuthMissing')) {
      const s = loadSession();
      if (s?.refreshJwt) {
        try {
          const ns = await apiRefreshSession(s.refreshJwt);
          saveSession({ ...s, accessJwt: ns.accessJwt, refreshJwt: ns.refreshJwt });
          return await fn();
        } catch {
          clearSession();
          setReloginReason('session_expired');
          throw new AppError('SESSION_EXPIRED', 'セッション期限切れです。再ログインしてください。');
        }
      }
    }
    throw e;
  }
}
const withTokenRefresh = withAuth;

// =============================================
//  プロフィール
// =============================================
async function apiGetProfile(actor) {
  const s = loadSession();
  // 旧セッション等で handle が空の場合に actor= で400にならないようDIDへフォールバック
  const t = String(actor || s?.handle || s?.did || '').replace(/^@/, '').trim();
  if (!t) throw new Error('プロフィール取得対象が不正です');
  const fetchProfile = value => fetch(
    `${getPublicApiBase()}/app.bsky.actor.getProfile?actor=${encodeURIComponent(value)}`,
    { headers: getAuth() }
  );

  let res = await fetchProfile(t);
  // 自分のプロフィール取得でhandleが古い等により400になった場合はDIDで再試行
  if (!res.ok && !actor && res.status === 400 && s?.did && s.did !== t) {
    console.warn('[getProfile] retry with DID after 400', { actor: t });
    res = await fetchProfile(s.did);
  }
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    const err = new Error(e.message || e.error || `プロフィール取得失敗 (${res.status})`);
    err.status = res.status;
    err.detail = e;
    console.error('[getProfile] failed', res.status, e, { actor: t });
    throw err;
  }
  return res.json();
}

async function apiGetOwnProfileRecord() {
  const s = loadSession();
  const url = `${getPublicApiBase()}/com.atproto.repo.getRecord?repo=${encodeURIComponent(s.did)}&collection=app.bsky.actor.profile&rkey=self`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  return data.value || null;
}

function validateProfileImageFile(file, label) {
  if (!file) return;
  const type = String(file.type || '').toLowerCase();
  if (!PROFILE_IMAGE_MIME_TYPES.includes(type)) {
    throw new Error(`${label}はPNGまたはJPEGのみ使用できます。`);
  }
  if (file.size > PROFILE_IMAGE_MAX_BYTES) {
    throw new Error(`${label}は1MB以下にしてください（現在 ${(file.size / 1024 / 1024).toFixed(2)}MB）。`);
  }
}

async function apiUpdateProfile({ displayName, description, avatarFile, bannerFile }) {
  const preparedAvatar = avatarFile
    ? await normalizeImageForUpload(avatarFile, { maxSide: 1500, maxBytes: PROFILE_IMAGE_MAX_BYTES })
    : null;
  const preparedBanner = bannerFile
    ? await normalizeImageForUpload(bannerFile, { maxSide: 2000, maxBytes: PROFILE_IMAGE_MAX_BYTES })
    : null;
  validateProfileImageFile(preparedAvatar, 'アバター画像');
  validateProfileImageFile(preparedBanner, 'バナー画像');
  const s = loadSession();
  const current = await apiGetOwnProfileRecord();
  const nextDisplayName = displayName ?? current?.displayName ?? '';
  const nextDescription = description ?? current?.description ?? '';
  const sameDisplayName = String(current?.displayName || '') === String(nextDisplayName || '');
  const sameDescription = String(current?.description || '') === String(nextDescription || '');
  const needsAvatar = !!preparedAvatar;
  const needsBanner = !!preparedBanner;
  if (sameDisplayName && sameDescription && !needsAvatar && !needsBanner) {
    return { skipped: true };
  }
  const record = {
    ...(current || {}),
    $type: 'app.bsky.actor.profile',
    displayName: nextDisplayName,
    description: nextDescription,
  };
  if (preparedAvatar) record.avatar = await apiUploadBlob(preparedAvatar);
  else if (current?.avatar) record.avatar = current.avatar;
  if (preparedBanner) record.banner = await apiUploadBlob(preparedBanner);
  else if (current?.banner) record.banner = current.banner;
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.putRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.actor.profile', rkey: 'self', record }),
  });
  if (!res.ok) { const e = await res.json().catch(()=>({})); throw new Error(e.message||'プロフィール更新失敗'); }
  return res.json();
}

// =============================================
//  フィード
// =============================================
async function apiGetTimeline(cursor = null) {
  let url = `${getPublicApiBase()}/app.bsky.feed.getTimeline?limit=30`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await withRetry(() => fetch(url, { headers: getAuth() }), { attempts: 3, baseMs: 220 });
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || e.message || 'タイムライン取得失敗'); }
  return res.json();
}

async function apiGetDiscover(cursor = null) {
  const feedUri = 'at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot';
  let url = `${getPublicApiBase()}/app.bsky.feed.getFeed?feed=${encodeURIComponent(feedUri)}&limit=30`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || e.message || 'Discoverフィード取得失敗'); }
  return res.json();
}

async function apiGetFeed(feedUri, cursor = null) {
  let url = `${getPublicApiBase()}/app.bsky.feed.getFeed?feed=${encodeURIComponent(feedUri)}&limit=30`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) throw new Error(`カスタムフィード取得失敗 (${res.status})`);
  return res.json();
}

async function apiGetVideoFeed(cursor = null) {
  // 動画フィードは取得できないケースが多いのでFollowingにフォールバック
  return apiGetTimeline(cursor);
}

async function apiGetAuthorFeed(actor, filter = 'posts_no_replies', cursor = null) {
  const t = actor.replace(/^@/, '');
  let url = `${getPublicApiBase()}/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(t)}&limit=30&filter=${encodeURIComponent(filter)}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || e.message || '投稿一覧取得失敗'); }
  return res.json();
}

async function apiGetActorLikes(actor, cursor = null) {
  const t = actor.replace(/^@/, '');
  let url = `${getPublicApiBase()}/app.bsky.feed.getActorLikes?actor=${encodeURIComponent(t)}&limit=30`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || e.message || 'いいね一覧取得失敗'); }
  return res.json();
}

async function apiGetNotifications(cursor = null) {
  let url = `${getPublicApiBase()}/app.bsky.notification.listNotifications?limit=30`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await withRetry(() => fetch(url, { headers: getAuth() }), { attempts: 3, baseMs: 300 });
  if (!res.ok) throw new Error(`通知取得失敗 (${res.status})`);
  return res.json();
}

async function apiGetUnreadCount() {
  const res = await fetch(`${getPublicApiBase()}/app.bsky.notification.getUnreadCount`, { headers: getAuth() });
  if (!res.ok) return { count: 0 };
  return res.json();
}

async function apiUpdateNotificationSeen() {
  await fetch(`${getPublicApiBase()}/app.bsky.notification.updateSeen`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ seenAt: new Date().toISOString() }),
  }).catch(() => {});
}

async function apiSearchPosts(query, cursor = null, sort = 'top', signal = undefined) {
  let url = `${getPublicApiBase()}/app.bsky.feed.searchPosts?q=${encodeURIComponent(query)}&limit=25`;
  if (sort === 'latest') url += `&sort=latest`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await withRetry(() => fetch(url, { headers: getAuth(), signal }), {
    attempts: 2,
    baseMs: 180,
    shouldRetry: err => err?.name !== 'AbortError',
  });
  if (!res.ok) throw new Error(`投稿検索失敗 (${res.status})`);
  return res.json();
}

async function apiGetTrendingTopics(limit = 20, signal = undefined) {
  const url = `${getPublicApiBase()}/app.bsky.unspecced.getTrendingTopics?limit=${Math.max(5, Math.min(50, Number(limit || 20)))}`;
  const res = await fetch(url, { headers: getAuth(), signal });
  if (!res.ok) throw new Error(`トレンド取得失敗 (${res.status})`);
  return res.json();
}

async function apiSearchActors(query, cursor = null, signal = undefined) {
  let url = `${getPublicApiBase()}/app.bsky.actor.searchActors?q=${encodeURIComponent(query)}&limit=25`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await withRetry(() => fetch(url, { headers: getAuth(), signal }), {
    attempts: 2,
    baseMs: 180,
    shouldRetry: err => err?.name !== 'AbortError',
  });
  if (!res.ok) throw new Error(`ユーザー検索失敗 (${res.status})`);
  return res.json();
}

async function apiGetFollows(actor, cursor = null) {
  const s = loadSession();
  const t = (actor || s.handle).replace(/^@/, '');
  let url = `${getPublicApiBase()}/app.bsky.graph.getFollows?actor=${encodeURIComponent(t)}&limit=50`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) throw new Error(`フォロー一覧取得失敗 (${res.status})`);
  return res.json();
}

async function apiGetFollowers(actor, cursor = null) {
  const s = loadSession();
  const t = (actor || s.handle).replace(/^@/, '');
  let url = `${getPublicApiBase()}/app.bsky.graph.getFollowers?actor=${encodeURIComponent(t)}&limit=50`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) throw new Error(`フォロワー一覧取得失敗 (${res.status})`);
  return res.json();
}

async function apiGetLists(actor) {
  const s = loadSession();
  const t = (actor || s.handle).replace(/^@/, '');
  const res = await fetch(`${getPublicApiBase()}/app.bsky.graph.getLists?actor=${encodeURIComponent(t)}&limit=50`, { headers: getAuth() });
  if (!res.ok) throw new Error(`リスト取得失敗 (${res.status})`);
  return res.json();
}

async function apiGetListMembers(listUri, cursor = null) {
  let url = `${getPublicApiBase()}/app.bsky.graph.getList?list=${encodeURIComponent(listUri)}&limit=50`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) throw new Error(`リストメンバー取得失敗 (${res.status})`);
  return res.json();
}

async function apiAddListMember(listUri, did) {
  const s = loadSession();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.graph.listitem', record: {
      $type: 'app.bsky.graph.listitem', list: listUri, subject: did, createdAt: new Date().toISOString(),
    } }),
  });
  if (!res.ok) throw new Error('リストメンバー追加失敗');
  return res.json();
}

async function apiRemoveListMember(memberUri) {
  const s = loadSession();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.deleteRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.graph.listitem', rkey: memberUri.split('/').pop() }),
  });
  if (!res.ok) throw new Error('リストメンバー削除失敗');
}

async function apiGetListFeed(listUri, cursor = null) {
  let url = `${getPublicApiBase()}/app.bsky.feed.getListFeed?list=${encodeURIComponent(listUri)}&limit=30`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) throw new Error(`リストフィード取得失敗 (${res.status})`);
  return res.json();
}

// =============================================
//  スレッド（投稿の返信階層）
// =============================================
async function apiGetPostThread(uri, depth = 6) {
  const d = Math.max(1, Math.min(15, Number(depth) || 6));
  const url = `${getPublicApiBase()}/app.bsky.feed.getPostThread?uri=${encodeURIComponent(uri)}&depth=${d}&parentHeight=5`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) throw new Error(`スレッド取得失敗 (${res.status})`);
  return res.json();
}

async function apiGetRecord(uri) {
  const parts = String(uri || '').split('/');
  if (parts.length < 5 || parts[0] !== 'at:') return null;
  const repo = parts[2];
  const collection = parts[3];
  const rkey = parts[4];
  const url = `${getPublicApiBase()}/com.atproto.repo.getRecord?repo=${encodeURIComponent(repo)}&collection=${encodeURIComponent(collection)}&rkey=${encodeURIComponent(rkey)}`;
  const res = await fetch(url, { headers: getAuth() });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  return {
    uri: String(data.uri || uri),
    cid: String(data.cid || ''),
    value: data.value || null,
  };
}

// 返信の返信では record.reply.root が本来のルートを指す。
// 過去に root=parent で投稿された壊れた返信も、root をたどって正しいルートまで遡る。
async function apiResolveThreadRootRef(uri, fallbackCid = '') {
  const resolver = window.SKYWEBPRO_UTILS?.resolveThreadRootRef;
  if (typeof resolver !== 'function') return null;
  return resolver(uri, fallbackCid, apiGetRecord);
}

// =============================================
//  DM（api.bsky.chat 専用ドメイン経由）
//  ※ bsky.social/xrpc/ ではなく api.bsky.chat/xrpc/ を使う
// =============================================
async function apiGetConversations(cursor = null) {
  let url = `${getChatApiBase()}/chat.bsky.convo.listConvos?limit=20`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await withRetry(() => fetch(url, { headers: getChatAuth() }), { attempts: 3, baseMs: 280 });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error('DMアクセス権限がありません。\nアプリパスワード発行時に「ダイレクトメッセージへのアクセスを許可」にチェックしてください。');
    throw new Error(e.message || `DM一覧取得失敗 (${res.status})`);
  }
  return res.json();
}

async function apiGetMessages(convoId, cursor = null) {
  let url = `${getChatApiBase()}/chat.bsky.convo.getMessages?convoId=${encodeURIComponent(convoId)}&limit=50`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(url, { headers: getChatAuth() });
  if (!res.ok) throw new Error(`メッセージ取得失敗 (${res.status})`);
  return res.json();
}

async function apiSendMessage(convoId, text, replyTo = null) {
  const message = { $type: 'chat.bsky.convo.defs#messageInput', text };
  if (replyTo?.id) {
    message.replyTo = {
      $type: 'chat.bsky.convo.defs#messageRef',
      convoId: String(convoId),
      messageId: String(replyTo.id),
    };
  }

  const res = await fetch(`${getChatApiBase()}/chat.bsky.convo.sendMessage`, {
    method: 'POST',
    headers: getChatAuth(),
    body: JSON.stringify({ convoId, message }),
  });
  if (!res.ok) throw new Error(`メッセージ送信失敗 (${res.status})`);
  return res.json();
}

async function apiTranslateText(text, target = 'ja') {
  const source = String(text || '').trim();
  if (!source) return '';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(source)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`翻訳API呼び出し失敗 (${res.status})`);
  const data = await res.json();
  return Array.isArray(data?.[0]) ? data[0].map(row => String(row?.[0] || '')).join('') : '';
}

async function apiGetOrCreateConvoWithMember(memberDid) {
  const did = String(memberDid || '').trim();
  if (!did) throw new Error('DM対象ユーザーが不正です');
  const url = `${getChatApiBase()}/chat.bsky.convo.getConvoForMembers?members=${encodeURIComponent(did)}`;
  const res = await fetch(url, { headers: getChatAuth() });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    if (res.status === 403) throw new Error('このユーザーは新規DMに対応していません');
    throw new Error(e.message || `DM開始失敗 (${res.status})`);
  }
  return res.json();
}

// =============================================
//  投稿操作
// =============================================
async function getSessionPdsAud(signal = null) {
  let session = null;
  try { session = loadSession(); } catch {}
  let pdsUrl = String(session?.pdsUrl || '');
  if (!pdsUrl && session?.did) {
    try {
      const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.describeRepo?repo=${encodeURIComponent(session.did)}`, {
        headers: getAuth(),
        signal: signal || undefined,
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        const svc = (data.didDoc?.service || []).find(s => s.id === '#atproto_pds' || s.type === 'AtprotoPersonalDataServer');
        if (svc?.serviceEndpoint) pdsUrl = String(svc.serviceEndpoint);
      }
    } catch {}
  }
  if (!pdsUrl) pdsUrl = 'https://bsky.social';
  const resolver = window.SKYWEBPRO_UTILS?.getServiceAuthAudFromUrl;
  if (typeof resolver === 'function') return resolver(pdsUrl);
  try {
    return `did:web:${new URL(pdsUrl).hostname}`;
  } catch {
    return 'did:web:bsky.social';
  }
}

async function apiGetServiceAuth(signal = null) {
  // 動画サービスのアップロードは、動画サービス宛ではなく
  // 「ユーザーのPDSの uploadBlob」用サービス認証トークンで認証される。
  const params = new URLSearchParams({
    aud: await getSessionPdsAud(signal),
    lxm: 'com.atproto.repo.uploadBlob',
    exp: String(Math.floor(Date.now() / 1000) + 1800),
  });
  const res = await fetch(`${getPublicApiBase()}/com.atproto.server.getServiceAuth?${params.toString()}`, {
    headers: getAuth(),
    signal: signal || undefined,
  });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw new Error(e.message || `動画アップロードの認証に失敗しました (${res.status})`);
  }
  const data = await res.json().catch(() => ({}));
  if (!data.token) throw new Error('動画アップロードの認証トークンを取得できませんでした。');
  return data.token;
}

async function getCachedServiceAuth(force = false, signal = null) {
  const now = Date.now();
  const cached = SERVICE_AUTH_CACHE.get('video');
  if (!force && cached && cached.expiresAt > now) return cached.token;
  const token = await apiGetServiceAuth(signal);
  SERVICE_AUTH_CACHE.set('video', { token, expiresAt: now + 20 * 60 * 1000 });
  return token;
}

async function apiVideoFetch(url, init = {}, signal = null) {
  const attempt = async forceNewToken => {
    const token = await getCachedServiceAuth(forceNewToken, signal);
    try {
      return await fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
        signal: signal || undefined,
      });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new Error('動画サービスへ接続できませんでした。プロキシモードでお試しください。');
    }
  };
  let res = await attempt(false);
  if ((res.status === 401 || res.status === 403) && !signal?.aborted) {
    res = await attempt(true);
  }
  return res;
}

async function throwVideoError(res, fallback) {
  const e = await res.json().catch(() => ({}));
  const err = new Error(e.message || e.error || fallback);
  err.status = res.status;
  err.retryable = res.status === 408 || res.status === 429 || res.status >= 500;
  throw err;
}

// Blueskyの動画は専用サービスで処理されたblobが必要。
// startUpload → uploadPart → finishUpload → getJobStatus の順で進める。
async function apiUploadVideo(file, options = {}) {
  const signal = options.signal || null;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const type = String(file?.type || '').toLowerCase();
  if (type && type !== 'video/mp4') throw new Error('動画はMP4形式のみ対応しています。');
  if (file.size > MAX_VIDEO_BYTES) {
    throw new Error(`動画サイズが大きすぎます（最大 ${(MAX_VIDEO_BYTES / 1024 / 1024).toFixed(0)}MB）。`);
  }

  const base = getVideoApiBase();
  const start = await apiVideoFetch(`${base}/app.bsky.video.startUpload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sizeBytes: file.size,
      mimeType: 'video/mp4',
      name: String(file.name || 'video.mp4').slice(0, 200),
    }),
  }, signal);
  if (!start.ok) await throwVideoError(start, `動画アップロードの開始に失敗しました (${start.status})`);

  const session = await start.json().catch(() => ({}));
  const jobId = String(session.jobId || '');
  const partSize = Number(session.partSizeBytes || 0);
  const partCount = Number(session.partCount || 0);
  if (!jobId || !(partSize > 0) || !(partCount > 0)) {
    throw new Error('動画アップロードの応答が不正です。');
  }

  onProgress?.({ phase: 'video-upload', part: 0, parts: partCount });
  for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
    const startByte = (partNumber - 1) * partSize;
    const part = file.slice(startByte, Math.min(file.size, startByte + partSize));
    const res = await apiVideoFetch(
      `${base}/app.bsky.video.uploadPart?jobId=${encodeURIComponent(jobId)}&partNumber=${partNumber}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: part,
      },
      signal
    );
    if (!res.ok) {
      apiVideoFetch(`${base}/app.bsky.video.abortUpload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId }),
      }, signal).catch(() => {});
      await throwVideoError(res, `動画のアップロードに失敗しました (${res.status})`);
    }
    onProgress?.({ phase: 'video-upload', part: partNumber, parts: partCount });
  }

  onProgress?.({ phase: 'video-processing' });
  const finish = await apiVideoFetch(`${base}/app.bsky.video.finishUpload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId }),
  }, signal);
  if (!finish.ok) await throwVideoError(finish, `動画のアップロード確定に失敗しました (${finish.status})`);

  const finished = await finish.json().catch(() => ({}));
  const completedJobId = String(finished.completedJobId || jobId);
  let status = finished.jobStatus || { jobId: completedJobId, state: 'JOB_STATE_ENCODING' };
  const deadline = Date.now() + VIDEO_JOB_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (status.state === 'JOB_STATE_COMPLETED' && status.blob) {
      return { blob: status.blob, aspectRatio: await getMediaAspectRatio(file) };
    }
    if (status.state === 'JOB_STATE_FAILED') {
      throw new Error(status.message || status.error || '動画の処理に失敗しました。');
    }
    onProgress?.({ phase: 'video-processing', progress: Number(status.progress || 0) });
    await waitMsAbortable(VIDEO_JOB_POLL_MS, signal);
    const res = await apiVideoFetch(
      `${base}/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(completedJobId)}`,
      {},
      signal
    );
    if (!res.ok) {
      if (res.status === 404) throw new Error('動画の処理状況を取得できませんでした。');
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (data.jobStatus) status = data.jobStatus;
  }

  throw new Error('動画の処理がタイムアウトしました。時間をおいて再試行してください。');
}

// プロキシが再エンコードした場合は、実際に保存された画像の寸法が
// X-Skyproxy-Image-Width/Height で返る。レコードの aspectRatio はそれに合わせる。
async function apiUploadBlobDetailed(file, options = {}) {
  if (!file || typeof file.size !== 'number') throw new Error('画像ファイルが不正です');
  if (String(file.type || '').startsWith('video/')) {
    return await apiUploadVideo(file, options);
  }
  const isProxyMode = getConnectionMode() === CONNECTION_MODE_PROXY;
  const maxBytes = String(file.type || '').startsWith('video/') ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (!isProxyMode && file.size > maxBytes) {
    throw new Error(`${String(file.type || '').startsWith('video/') ? '動画' : '画像'}サイズが大きすぎます（最大 ${maxBytes.toLocaleString()} bytes / 現在 ${file.size.toLocaleString()} bytes）`);
  }
  const buf = await file.arrayBuffer();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.uploadBlob`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': file.type },
    body: buf,
    signal: options.signal || undefined,
  });
  if (!res.ok) {
    const e = await res.json().catch(()=>({}));
    const err = new Error(e.message || '画像アップロード失敗');
    err.status = res.status;
    err.retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    throw err;
  }
  const data = await res.json();
  const width = Number(res.headers.get('X-Skyproxy-Image-Width') || 0);
  const height = Number(res.headers.get('X-Skyproxy-Image-Height') || 0);
  const aspectRatio = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width: Math.round(width), height: Math.round(height) }
    : null;
  return { blob: data.blob, aspectRatio };
}

async function apiUploadBlob(file) {
  const uploaded = await apiUploadBlobDetailed(file);
  return uploaded.blob;
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createAbortError() {
  const err = new Error('アップロードをキャンセルしました');
  err.name = 'AbortError';
  err.code = 'UPLOAD_CANCELLED';
  return err;
}

function waitMsAbortable(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function withRetry(fn, options = {}) {
  const attempts = Math.max(1, Number(options.attempts || 1));
  const baseMs = Math.max(80, Number(options.baseMs || 250));
  const shouldRetry = typeof options.shouldRetry === 'function'
    ? options.shouldRetry
    : (err => {
      const msg = String(err?.message || '').toLowerCase();
      if (err?.status && isTransientStatus(err.status)) return true;
      return /network|fetch failed|timed out|timeout|503|504|429/.test(msg);
    });
  let lastError = null;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (i >= attempts || !shouldRetry(err)) break;
      await waitMs(jitterDelay(baseMs, i));
    }
  }
  throw lastError || new AppError('RETRY_FAILED', '通信に失敗しました');
}

async function apiUploadBlobWithRetry(file, maxAttempts = IMAGE_UPLOAD_RETRY_ATTEMPTS, options = {}) {
  let lastError = null;
  const attempts = Math.max(1, Number(maxAttempts || 1));
  const signal = options.signal || null;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await apiUploadBlobDetailed(file, options);
    } catch (e) {
      lastError = e;
      if (e?.name === 'AbortError' || e?.retryable === false) break;
      if (i < attempts) await waitMsAbortable(250 * i, signal);
    }
  }
  throw lastError || new Error('画像アップロード失敗');
}

function detectFacets(text) {
  const enc = new TextEncoder();
  const facets = [];
  const add = (match, idx, feature) => {
    const bs = enc.encode(text.slice(0, idx)).length;
    facets.push({ index: { byteStart: bs, byteEnd: bs + enc.encode(match).length }, features: [feature] });
  };
  let m;
  const urlRe = /https?:\/\/[^\s\u3000-\u9fff\uff00-\uffef<>\[\]{}|\\^`"]+/g;
  const menRe = /@([\w.-]+\.\w{2,})/g;
  const tagRe = /#([\w\u3040-\u9fff\u4e00-\u9fff]+)/g;
  while ((m = urlRe.exec(text)) !== null) {
    let uri = m[0];
    try {
      const parsed = new URL(uri);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      uri = parsed.href;
    } catch {
      continue;
    }
    add(m[0], m.index, { $type: 'app.bsky.richtext.facet#link', uri });
  }
  while ((m = menRe.exec(text)) !== null) add(m[0], m.index, { $type: 'app.bsky.richtext.facet#mention', did: `did:handle:${m[1]}` });
  while ((m = tagRe.exec(text)) !== null) add(m[0], m.index, { $type: 'app.bsky.richtext.facet#tag', tag: m[1] });

  // facetは重複・交差していると不正になるため、開始位置順に整理して重なりを除外する
  facets.sort((a, b) => a.index.byteStart - b.index.byteStart || a.index.byteEnd - b.index.byteEnd);
  const normalized = [];
  let lastEnd = -1;
  for (const facet of facets) {
    if (facet.index.byteStart < lastEnd) continue;
    normalized.push(facet);
    lastEnd = facet.index.byteEnd;
  }
  return normalized;
}

async function resolveHandleToDid(handle) {
  const value = String(handle || '').replace(/^@/, '').trim();
  if (!value) return '';
  try {
    const res = await fetch(`${getPublicApiBase()}/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(value)}`, {
      headers: getAuth(),
    });
    if (!res.ok) return '';
    const data = await res.json().catch(() => ({}));
    return String(data.did || '');
  } catch {
    return '';
  }
}

// detectFacets の mention は did:handle: の仮値なので、投稿前に実DIDへ解決する。
// 解決できなかったメンションはfacetを外し、本文だけは投稿できるようにする。
async function resolveMentionFacets(facets) {
  if (!Array.isArray(facets) || !facets.length) return facets;
  const cache = new Map();
  const out = [];
  for (const facet of facets) {
    const features = [];
    for (const feature of facet?.features || []) {
      if (feature?.$type === 'app.bsky.richtext.facet#mention' && /^did:handle:/i.test(String(feature.did || ''))) {
        const handle = String(feature.did).slice('did:handle:'.length);
        if (!cache.has(handle)) cache.set(handle, await resolveHandleToDid(handle));
        const did = cache.get(handle);
        if (did) features.push({ ...feature, did });
      } else {
        features.push(feature);
      }
    }
    if (features.length) out.push({ ...facet, features });
  }
  return out;
}

function getImageDimensions(file) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file, { imageOrientation: 'from-image' })
      .then(bitmap => {
        const dims = { width: bitmap.width, height: bitmap.height };
        if (typeof bitmap.close === 'function') bitmap.close();
        return dims;
      })
      .catch(() => getImageDimensionsViaElement(file));
  }
  return getImageDimensionsViaElement(file);
}

function getImageDimensionsViaElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    const done = fn => {
      URL.revokeObjectURL(url);
      fn();
    };
    img.onload = () => done(() => resolve({ width: img.naturalWidth, height: img.naturalHeight }));
    img.onerror = () => done(() => reject(new Error('画像寸法の取得に失敗しました')));
    img.src = url;
  });
}

function getVideoDimensions(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let settled = false;
    let timer = null;
    const done = dims => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      resolve(dims);
    };
    timer = setTimeout(() => done(null), 10000);
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = () => {
      done(video.videoWidth > 0 && video.videoHeight > 0
        ? { width: video.videoWidth, height: video.videoHeight }
        : null);
    };
    video.onerror = () => done(null);
    video.src = url;
  });
}

async function decodeImageFile(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {}
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('画像を読み込めませんでした'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('画像の変換に失敗しました。'));
    }, type, quality);
  });
}

// HEIC/AVIFなどブラウザ側で扱いにくい形式をJPEGへ変換する。
// JPEG/PNG/WebP/GIFはそのまま送る（アニメーションや透過を維持）。
async function normalizeImageForUpload(file, options = {}) {
  if (!file) return file;
  const type = String(file.type || '').toLowerCase();
  if (PASS_THROUGH_IMAGE_TYPES.includes(type)) return file;

  let decoded;
  try {
    decoded = await decodeImageFile(file);
  } catch {
    throw new Error(`${file.name || '画像'}はブラウザで変換できません。JPEG/PNGで保存し直してください。`);
  }

  const width = Number(decoded.width || decoded.naturalWidth || 0);
  const height = Number(decoded.height || decoded.naturalHeight || 0);
  if (!(width > 0 && height > 0)) {
    if (typeof decoded.close === 'function') decoded.close();
    throw new Error(`${file.name || '画像'}の寸法を取得できませんでした。`);
  }

  const maxSide = Math.max(1, Number(options.maxSide || 4000));
  const maxBytes = Math.max(0, Number(options.maxBytes || MAX_IMAGE_BYTES));
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    if (typeof decoded.close === 'function') decoded.close();
    throw new Error('画像の変換に失敗しました。');
  }

  let scale = Math.min(1, maxSide / Math.max(width, height));
  let blob = null;
  try {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      ctx.drawImage(decoded, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.92, 0.85, 0.75, 0.65]) {
        blob = await canvasToBlob(canvas, 'image/jpeg', quality);
        if (!maxBytes || blob.size <= maxBytes) break;
      }
      if (!maxBytes || (blob && blob.size <= maxBytes)) break;
      scale *= 0.8;
      if (scale < 0.05) break;
    }
  } finally {
    if (typeof decoded.close === 'function') decoded.close();
  }
  if (!blob) throw new Error('画像の変換に失敗しました。');

  const base = String(file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
  return new File([blob], `${base}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
}

// 本家クライアントは aspectRatio 未指定を 1:1 とみなすため、必ず実寸比を添える
async function getMediaAspectRatio(file) {
  const type = String(file?.type || '');
  try {
    const dims = type.startsWith('video/')
      ? await getVideoDimensions(file)
      : await getImageDimensions(file);
    if (!dims) return null;
    const width = Math.round(Number(dims.width));
    const height = Math.round(Number(dims.height));
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return null;
    return { width, height };
  } catch {
    return null;
  }
}

async function apiPost(text, images = [], replyTo = null, replyRestriction = null, quoteUri = null, quoteCid = null, options = {}) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const s = loadSession();
  const record = { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString() };
  const facets = await resolveMentionFacets(detectFacets(text));
  if (facets.length) record.facets = facets;

  const quoteRef = quoteUri && quoteCid ? { uri: quoteUri, cid: quoteCid } : null;

  // 画像 or 引用リポスト embed（両方なら recordWithMedia）
  if (images.length) {
    const imgs = [];
    const failedUploads = [];
    for (let i = 0; i < images.slice(0, 4).length; i += 1) {
      const entry = images[i];
      const f = entry?.file || entry;
      try {
        const isVideo = String(f?.type || '').startsWith('video/');
        if (!isVideo) onProgress?.({ phase: 'preparing', index: i + 1, total: images.length });
        const prepared = isVideo ? f : await normalizeImageForUpload(f);
        if (!isVideo) onProgress?.({ phase: 'uploading', index: i + 1, total: images.length });
        const [uploaded, localAspectRatio] = await Promise.all([
          apiUploadBlobWithRetry(prepared, IMAGE_UPLOAD_RETRY_ATTEMPTS, options),
          getMediaAspectRatio(prepared),
        ]);
        // プロキシが実際に保存した寸法があれば最優先。無ければ元ファイルの寸法。
        const aspectRatio = uploaded.aspectRatio || localAspectRatio;
        const embedImage = { alt: String(entry?.alt || ''), image: uploaded.blob };
        if (aspectRatio) embedImage.aspectRatio = aspectRatio;
        imgs.push(embedImage);
      } catch (e) {
        if (e?.name === 'AbortError' || e?.code === 'UPLOAD_CANCELLED') throw e;
        failedUploads.push({ index: i, name: String(f?.name || `image-${i + 1}`), reason: e?.message || 'upload_failed' });
      }
    }
    if (failedUploads.length) {
      const err = new Error(`画像アップロード失敗: ${failedUploads.length}枚（再試行できます）`);
      err.code = 'IMAGE_UPLOAD_PARTIAL_FAILURE';
      err.failedUploads = failedUploads;
      throw err;
    }
    let mediaEmbed;
    if (images.length === 1 && String(images[0]?.file?.type || images[0]?.type || '').startsWith('video/')) {
      mediaEmbed = { $type: 'app.bsky.embed.video', video: imgs[0].image, alt: imgs[0].alt };
      if (imgs[0].aspectRatio) mediaEmbed.aspectRatio = imgs[0].aspectRatio;
    } else {
      mediaEmbed = { $type: 'app.bsky.embed.images', images: imgs };
    }
    record.embed = quoteRef
      ? {
        $type: 'app.bsky.embed.recordWithMedia',
        record: { $type: 'app.bsky.embed.record', record: quoteRef },
        media: mediaEmbed,
      }
      : mediaEmbed;
  } else if (quoteRef) {
    record.embed = {
      $type: 'app.bsky.embed.record',
      record: quoteRef,
    };
  }

  if (replyTo) {
    if (!replyTo.uri || !replyTo.cid || !replyTo.rootUri || !replyTo.rootCid) {
      throw new Error('返信先の情報が不足しています。画面を再読み込みして再試行してください。');
    }
    record.reply = {
      root:   { uri: replyTo.rootUri, cid: replyTo.rootCid },
      parent: { uri: replyTo.uri,     cid: replyTo.cid },
    };
  }

  if (options.signal?.aborted) throw createAbortError();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.post', record }),
    signal: options.signal || undefined,
  });
  if (!res.ok) {
    const e = await res.json().catch(()=>({}));
    const err = new Error(e.message || e.error || `投稿失敗 (${res.status})`);
    err.status = res.status;
    err.detail = e;
    console.error('[createRecord] failed', res.status, e, {
      reply: record.reply || null,
      facets: Array.isArray(record.facets) ? record.facets.length : 0,
    });
    throw err;
  }
  const result = await res.json();
  if (replyRestriction && replyRestriction !== 'everybody') {
    await apiSetThreadgate(result.uri, replyRestriction).catch(() => {});
  }
  return result;
}

async function apiSetThreadgate(postUri, restriction) {
  const s = loadSession();
  const rkey = postUri.split('/').pop();
  const allow = [];
  if (restriction === 'following')      allow.push({ $type: 'app.bsky.feed.threadgate#followingRule' });
  if (restriction === 'followers')      allow.push({ $type: 'app.bsky.feed.threadgate#followerRule' });
  if (restriction === 'mentionedUsers') allow.push({ $type: 'app.bsky.feed.threadgate#mentionRule' });
  await fetch(`${getPublicApiBase()}/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repo: s.did, collection: 'app.bsky.feed.threadgate', rkey,
      record: { $type: 'app.bsky.feed.threadgate', post: postUri, allow, createdAt: new Date().toISOString() },
    }),
  });
}

async function apiDeletePost(uri) {
  const s = loadSession();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.deleteRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.post', rkey: uri.split('/').pop() }),
  });
  if (!res.ok) { const e = await res.json().catch(()=>({})); throw new Error(e.message||'削除失敗'); }
}

async function apiLike(uri, cid) {
  const s = loadSession();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.like', record: { $type: 'app.bsky.feed.like', subject: { uri, cid }, createdAt: new Date().toISOString() } }),
  });
  if (!res.ok) throw new Error('いいね失敗');
  return res.json();
}
async function apiUnlike(likeUri) {
  const s = loadSession();
  await fetch(`${getPublicApiBase()}/com.atproto.repo.deleteRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.like', rkey: likeUri.split('/').pop() }),
  });
}

async function apiRepost(uri, cid) {
  const s = loadSession();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.repost', record: { $type: 'app.bsky.feed.repost', subject: { uri, cid }, createdAt: new Date().toISOString() } }),
  });
  if (!res.ok) throw new Error('リポスト失敗');
  return res.json();
}
async function apiUnrepost(repostUri) {
  const s = loadSession();
  await fetch(`${getPublicApiBase()}/com.atproto.repo.deleteRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.repost', rkey: repostUri.split('/').pop() }),
  });
}

async function apiFollow(did) {
  const s = loadSession();
  const res = await fetch(`${getPublicApiBase()}/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.graph.follow', record: { $type: 'app.bsky.graph.follow', subject: did, createdAt: new Date().toISOString() } }),
  });
  if (!res.ok) throw new Error('フォロー失敗');
  return res.json();
}
async function apiUnfollow(followUri) {
  const s = loadSession();
  await fetch(`${getPublicApiBase()}/com.atproto.repo.deleteRecord`, {
    method: 'POST',
    headers: { ...getAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: s.did, collection: 'app.bsky.graph.follow', rkey: followUri.split('/').pop() }),
  });
}

// =============================================
//  下書き
// =============================================
function getDrafts() {
  try {
    const v1 = JSON.parse(safeStorageGetItem(DRAFTS_KEY) || '[]');
    if (Array.isArray(v1) && v1.length) return v1;
  } catch {}
  for (const key of LEGACY_DRAFT_KEYS) {
    try {
      const old = JSON.parse(safeStorageGetItem(key) || '[]');
      if (Array.isArray(old) && old.length) {
        safeStorageSetItem(DRAFTS_KEY, JSON.stringify(old));
        return old;
      }
    } catch {}
  }
  return [];
}
function saveDraft(text) { const d = getDrafts(); d.unshift({ id: Date.now(), text, savedAt: new Date().toISOString() }); safeStorageSetItem(DRAFTS_KEY, JSON.stringify(d.slice(0, 20))); }
function deleteDraft(id) { safeStorageSetItem(DRAFTS_KEY, JSON.stringify(getDrafts().filter(d => d.id !== id))); }
