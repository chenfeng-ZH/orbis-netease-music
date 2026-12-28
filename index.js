// 网易云音乐 · Orbis 音频连接器
// 仅使用宿主提供的 host.request / host.crypto / host.cookies / host.storage 能力。
// 不绕过版权、会员或地区限制：没有官方播放地址时返回可试听/不可播放的目录信息。
/** @param {import('../../sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const BASE = 'https://music.163.com';
  const SOURCE = '网易云音乐';
  const PAGE_SIZE = 30;
  const TRACK_PAGE = 50;
  const COMMENT_PAGE = 20;
  const IV = '0102030405060708';
  const PRESET_KEY = '0CoJUm6Qyw8W8jud';
  const BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const RSA_EXPONENT = '010001';
  const RSA_MODULUS = 'e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  // 扫码登录使用网易云桌面客户端的 eapi 身份（type=3）；旧的 weapi type=1 已会提示版本过低。
  const PC_BASE = 'https://interfacepc.music.163.com';
  const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.29.205117';
  const EAPI_KEY = 'e82ckenh8dichen8';
  const QUALITY_BR = { standard: 128000, higher: 192000, exhigh: 320000, lossless: 999000, hires: 1999000 };
  const QUALITY_LABEL = {
    standard: '标准 128K', higher: '较高 192K', exhigh: '高品质 320K',
    lossless: '无损 FLAC', hires: 'Hi-Res 无损',
  };
  const TYPE_CODE = { song: 1, album: 10, artist: 100, playlist: 1000, djRadio: 1009 };
  const TYPE_KEY = { song: ['songs', 'songCount'], album: ['albums', 'albumCount'], artist: ['artists', 'artistCount'], playlist: ['playlists', 'playlistCount'], djRadio: ['djRadios', 'djRadiosCount'] };
  const cache = new Map();
  const cacheInflight = new Map();
  let meState = null;
  let pcDeviceIdPromise = null;

  // ---------- 基础工具 ----------
  const text = (value, max = Infinity) => {
    let out = value == null ? '' : String(value);
    out = out.replace(/\u0000/g, '').replace(/\r\n?/g, '\n');
    if (out.length <= max) return out;
    let cut = out.slice(0, max);
    // 不要切断 emoji 等代理对，避免孤立代理字符桥接到原生侧乱码。
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut;
  };
  const oneLine = (value, max = Infinity) => text(value, max).replace(/\s+/g, ' ').trim();
  const count = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const formatCount = (value) => {
    const n = count(value);
    if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + ' 亿';
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万';
    return String(n);
  };
  const toHttps = (value) => {
    const s = typeof value === 'string' ? value.trim() : '';
    if (!s) return '';
    if (s.startsWith('http://')) return 'https://' + s.slice(7);
    if (s.startsWith('//')) return 'https:' + s;
    return /^https:\/\//i.test(s) ? s : '';
  };
  // 资源 URL 必须落在 manifest 声明的 origins 内，否则宿主会整页拒绝；
  // 未声明域名的封面/头像直接丢弃，音源则在 resolve() 里降级处理。
  const resourceUrl = (value) => {
    const url = toHttps(value);
    if (!url) return '';
    return /^https:\/\/(?:music\.163\.com|interfacepc\.music\.163\.com|music\.126\.net|[a-z0-9-]+\.music\.126\.net)(?:[/?#]|$)/i.test(url) ? url : '';
  };
  const validRowId = (row) => {
    const id = row && row.id != null ? String(row.id).trim() : '';
    return /^\d+$/.test(id) && Number(id) > 0 ? id : '';
  };
  const dedupeById = (items) => {
    const seen = new Set();
    return items.filter((item) => {
      if (!item || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  };
  // 映射行列表：过滤无有效 ID 的行，并按条目 ID 去重，避免整页校验失败。
  const mapRows = (rows, mapper) => dedupeById(
    (Array.isArray(rows) ? rows : []).filter((row) => row && validRowId(row)).map(mapper),
  );
  // 封面/头像走网易云图片裁剪参数，列表加载更快；音源 URL 不走这里。
  const imageUrl = (value) => {
    const url = resourceUrl(value);
    if (!url || url.includes('?') || !/\.(?:jpg|jpeg|png|webp)$/i.test(url)) return url;
    return url + '?param=300y300';
  };
  const plain = (value, max = 6000) => {
    let s = text(value);
    s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
    return s.replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
  };
  const isoTime = (ms) => {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    try { return new Date(n).toISOString(); } catch { return undefined; }
  };
  const dateLabel = (ms) => {
    const iso = isoTime(ms);
    return iso ? iso.slice(0, 10) : undefined;
  };
  const yearOf = (ms) => {
    const iso = isoTime(ms);
    return iso ? iso.slice(0, 4) : undefined;
  };
  const form = (obj) => Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v)))
    .join('&');
  const positiveInt = (value, label = '页码') => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1) throw host.error('BAD_INPUT', label + '必须是从 1 开始的整数');
    return n;
  };

  async function cached(key, ttl, load) {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    if (hit) cache.delete(key);
    if (cacheInflight.has(key)) return cacheInflight.get(key);
    const promise = (async () => {
      const value = await load();
      cache.set(key, { value, expires: Date.now() + ttl });
      while (cache.size > 160) cache.delete(cache.keys().next().value);
      return value;
    })();
    cacheInflight.set(key, promise);
    try { return await promise; } finally { cacheInflight.delete(key); }
  }
  function clearContentCache() { cache.clear(); cacheInflight.clear(); }
  function invalidateMe() { meState = null; }

  // ---------- 网络与 weapi 加密 ----------
  function cookieValue(header, name) {
    const parts = String(header || '').split(';');
    for (const part of parts) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return '';
  }
  const COOKIE_ATTR_NAMES = new Set(['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly', 'priority', 'partitioned', 'version', 'comment', 'httponly']);
  const COOKIE_NAME_RE = /^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/;
  const isDefenseCookieName = (name) => {
    const key = name.toLowerCase();
    return key.startsWith('cf_') || key.startsWith('__cf') || key === '_cfuvid';
  };
  function cleanCookieMap(raw) {
    const map = new Map();
    for (const part of String(raw || '').split(';')) {
      const item = part.trim();
      const eq = item.indexOf('=');
      if (eq <= 0) continue;
      const name = item.slice(0, eq).trim();
      const value = item.slice(eq + 1).trim();
      if (!COOKIE_NAME_RE.test(name) || COOKIE_ATTR_NAMES.has(name.toLowerCase())) continue;
      if (!value || isDefenseCookieName(name)) continue;
      map.set(name, value);
    }
    return map;
  }
  function mapToCookieString(map) {
    return [...map.entries()].map(([name, value]) => name + '=' + value).join('; ');
  }

  async function weapiEncrypt(data) {
    const cookie = await host.cookies.get(BASE);
    const payload = { ...data, csrf_token: cookieValue(cookie, '__csrf') };
    const json = JSON.stringify(payload);
    const first = await host.crypto.aesEncrypt({
      data: json, key: PRESET_KEY, iv: IV, mode: 'cbc', padding: 'pkcs7',
      keyEncoding: 'utf8', ivEncoding: 'utf8', outputEncoding: 'base64',
    });
    const random = new Uint8Array(host.random(16));
    let secret = '';
    for (const byte of random) secret += BASE62[byte % BASE62.length];
    const params = await host.crypto.aesEncrypt({
      data: first, key: secret, iv: IV, mode: 'cbc', padding: 'pkcs7',
      keyEncoding: 'utf8', ivEncoding: 'utf8', outputEncoding: 'base64',
    });
    let messageHex = '';
    for (let i = secret.length - 1; i >= 0; i--) messageHex += secret.charCodeAt(i).toString(16).padStart(2, '0');
    messageHex = messageHex.padStart(256, '0');
    const encSecKey = await host.crypto.rsaModPow({
      messageHex, exponentHex: RSA_EXPONENT, modulusHex: RSA_MODULUS, padHexLength: 256,
    });
    return { params, encSecKey };
  }

  async function requestJson(path, { method = 'GET', data, weapi = false } = {}) {
    let request;
    if (weapi) {
      const encrypted = await weapiEncrypt(data || {});
      request = {
        url: BASE + '/weapi/' + path.replace(/^\/api\//, ''),
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Referer': BASE + '/', 'Origin': BASE, 'User-Agent': UA,
        },
        body: form(encrypted),
      };
    } else if (method === 'POST') {
      request = {
        url: BASE + path, method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Referer': BASE + '/', 'Origin': BASE, 'User-Agent': UA,
        },
        body: form(data || {}),
      };
    } else {
      request = {
        url: BASE + path + (data ? '?' + form(data) : ''), method: 'GET',
        headers: { 'Referer': BASE + '/', 'Origin': BASE, 'User-Agent': UA },
      };
    }
    let response;
    try { response = await host.request(request); }
    catch (error) {
      if (error && typeof error.code === 'string') throw error;
      throw host.error('NETWORK_ERROR', '无法连接网易云音乐，请检查网络后重试');
    }
    if (response.status === 401) throw host.error('AUTH_REQUIRED', '请先登录网易云音乐账号');
    if (response.status === 403) throw host.error('ACCESS_DENIED', '网易云音乐拒绝了该请求，可能需要完成人机验证', { verifyUrl: BASE + '/' });
    if (response.status === 404) throw host.error('NOT_FOUND', '网易云音乐没有找到该内容');
    if (response.status === 429) {
      const raw = response.headers && response.headers['retry-after'];
      let seconds = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isFinite(seconds) && raw) {
        const at = Date.parse(raw);
        if (Number.isFinite(at)) seconds = Math.max(0, Math.ceil((at - Date.now()) / 1000));
      }
      throw host.error('RATE_LIMITED', '网易云音乐请求过于频繁，请稍后再试', {
        retryAfterMs: Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', '网易云音乐暂时不可用（HTTP ' + response.status + '）');
    }
    try { return JSON.parse(response.body); }
    catch { throw host.error('PARSE_ERROR', '网易云音乐没有返回有效的 JSON 数据'); }
  }

  async function api(path, options = {}) {
    const body = await requestJson(path, options);
    const code = Number(body && body.code);
    if (options.allowCodes && options.allowCodes.includes(code)) return body;
    if (code === 200) return body;
    if (code === 301 || code === 302 || code === -100) {
      throw host.error('AUTH_REQUIRED', '请先登录网易云音乐账号');
    }
    if (code === -460 || code === 8821 || code === -462) {
      throw host.error('CAPTCHA_REQUIRED', '网易云音乐检测到网络环境风险，请完成验证后重试', { verifyUrl: BASE + '/' });
    }
    if (code === 403) {
      throw host.error('ACCESS_DENIED', '网易云音乐拒绝了该请求，可能需要完成人机验证', { verifyUrl: BASE + '/' });
    }
    if (code === 429) throw host.error('RATE_LIMITED', '网易云音乐请求过于频繁，请稍后再试');
    const message = oneLine(body && (body.message || body.msg || body.error), 140);
    throw host.error('SOURCE_ERROR', message || ('网易云音乐接口返回错误（' + (Number.isFinite(code) ? code : '未知') + '）'));
  }

  async function pcDeviceId() {
    if (!pcDeviceIdPromise) {
      pcDeviceIdPromise = (async () => {
        try {
          const saved = await host.storage.get('qr-pc-device-id');
          if (/^[A-F0-9]{52}$/.test(saved || '')) return saved;
        } catch { /* 内存中的设备标识仍可用于本次会话 */ }
        const bytes = new Uint8Array(host.random(26));
        let id = '';
        for (const byte of bytes) id += byte.toString(16).padStart(2, '0');
        id = id.toUpperCase();
        try { await host.storage.set('qr-pc-device-id', id); } catch { /* ignore */ }
        return id;
      })().catch(error => { pcDeviceIdPromise = null; throw error; });
    }
    return pcDeviceIdPromise;
  }

  // eapi：桌面端参数使用 AES-128-ECB 加密，签名与 Cookie 中的客户端身份必须一致。
  async function pcEapi(path, data) {
    const now = Date.now();
    const suffix = new Uint8Array(host.random(2));
    const header = {
      osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
      deviceId: await pcDeviceId(),
      os: 'pc',
      appver: '3.1.17.204416',
      versioncode: '140',
      mobilename: '',
      buildver: String(now).slice(0, 10),
      resolution: '1920x1080',
      __csrf: '',
      channel: 'netease',
      requestId: now + '_' + String(((suffix[0] << 8) | suffix[1]) % 10000).padStart(4, '0'),
    };
    const payload = JSON.stringify({ ...data, e_r: false, header });
    const digest = await host.crypto.md5('nobody' + path + 'use' + payload + 'md5forencrypt');
    const plain = path + '-36cd479b6b5-' + payload + '-36cd479b6b5-' + digest;
    const params = (await host.crypto.aesEncrypt({
      data: plain, key: EAPI_KEY, mode: 'ecb', padding: 'pkcs7',
      keyEncoding: 'utf8', outputEncoding: 'hex',
    })).toUpperCase();
    let response;
    try {
      response = await host.request({
        url: PC_BASE + '/eapi/' + path.replace(/^\/api\//, ''),
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': PC_UA, 'Cookie': Object.entries(header).map(([k, v]) => k + '=' + v).join('; '),
        },
        body: 'params=' + params,
      });
    } catch (error) {
      if (error && typeof error.code === 'string') throw error;
      throw host.error('NETWORK_ERROR', '无法连接网易云音乐扫码服务，请检查网络后重试');
    }
    if (response.status === 429) throw host.error('RATE_LIMITED', '网易云音乐请求过于频繁，请稍后再试');
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', '网易云音乐扫码服务暂时不可用（HTTP ' + response.status + '）');
    }
    try { return JSON.parse(response.body); }
    catch { throw host.error('PARSE_ERROR', '网易云音乐没有返回有效的扫码结果'); }
  }

  // ---------- 登录态 ----------
  async function getMe(force = false) {
    if (!force && meState && meState.expires > Date.now()) return meState.value;
    const body = await api('/api/nuser/account/get', { weapi: true, data: {} });
    let value = null;
    if (body.account || body.profile) {
      const account = body.account || {};
      const profile = body.profile || {};
      const uid = profile.userId || account.id;
      if (uid != null) value = { uid: String(uid), account, profile };
    }
    meState = { value, expires: Date.now() + (value ? 30000 : 5000) };
    return value;
  }
  async function requireMe() {
    let me;
    try { me = await getMe(); }
    catch (error) {
      if (error && error.code === 'AUTH_REQUIRED') throw host.error('AUTH_REQUIRED', '请先登录网易云音乐账号');
      throw error;
    }
    if (!me) throw host.error('AUTH_REQUIRED', '请先登录网易云音乐账号');
    return me;
  }

  async function qrLoginStart() {
    const body = await pcEapi('/api/login/qrcode/unikey', { type: 3 });
    const code = Number(body && body.code);
    if (code !== 200) {
      const message = oneLine(body && (body.message || body.msg || body.error), 140);
      throw host.error('SOURCE_ERROR', message || ('网易云音乐扫码服务返回错误（' + (Number.isFinite(code) ? code : '未知') + '）'));
    }
    const key = text(body.unikey);
    if (!key) throw host.error('PARSE_ERROR', '网易云音乐没有返回扫码登录所需的 key');
    const qrUrl = BASE + '/login?codekey=' + encodeURIComponent(key);
    return {
      qrText: qrUrl, qrUrl, launchUrl: qrUrl, qrId: key, expiresIn: 180,
      context: { key }, message: '请用网易云音乐 App 扫码登录',
    };
  }

  async function qrLoginPoll(input = {}) {
    const key = text(input.qrId || (input.context && input.context.key));
    if (!key) return { status: 'error', message: '登录二维码标识丢失，请重新获取', context: {} };
    const body = await pcEapi('/api/login/qrcode/client/login', { key, type: 3 });
    const context = { key };
    const code = Number(body.code);
    if (code === 800) return { status: 'expired', message: '二维码已过期，请重新获取', context };
    if (code === 801) return { status: 'pending', message: '等待扫码，请使用网易云音乐 App 扫描二维码', context };
    if (code === 802) return { status: 'scanned', message: '已扫码，请在手机上确认登录', context };
    if (code !== 803) {
      const message = oneLine(body.message || body.msg || body.error, 140);
      return { status: 'error', message: message ? '扫码登录失败：' + message : '扫码登录失败（' + (Number.isFinite(code) ? code : '未知') + '），请重新获取二维码', context };
    }

    // 登录成功后清除旧的账号缓存，下一次 account/get 将读到新的会话。
    invalidateMe();
    clearContentCache();
    // interfacepc 响应中的 Set-Cookie 可能按主机名保存或带 Cookie 属性，
    // 合并为干净的 k=v 列表后显式写入 music.163.com 会话域。
    const merged = new Map();
    for (const source of [await safeCookies(PC_BASE), await safeCookies(BASE), typeof body.cookie === 'string' ? body.cookie : '']) {
      for (const [name, value] of cleanCookieMap(source)) merged.set(name, value);
    }
    const cookieHeader = mapToCookieString(merged);
    if (!merged.has('MUSIC_U')) {
      return { status: 'error', message: '扫码已确认，但未收到登录凭据，请重新扫码', context };
    }
    if (cookieHeader) {
      try { await host.cookies.set(BASE, cookieHeader); } catch { /* ignore */ }
    }
    let user;
    let profileOk = false;
    try {
      const me = await getMe(true);
      if (me) {
        profileOk = true;
        user = { nickname: oneLine(me.profile.nickname || me.account.nickName || me.account.userName, 80) };
      }
    } catch { /* 凭据已保存，资料读取失败不改变登录状态 */ }
    const result = {
      status: 'confirmed',
      message: profileOk ? '登录成功' : '登录凭据已保存，账号资料稍后同步',
      context,
    };
    if (cookieHeader) {
      result.cookie = cookieHeader;
      result.cookiesByOrigin = { [BASE]: cookieHeader };
    }
    if (user && user.nickname) result.user = user;
    return result;
  }

  async function logout() {
    await host.cookies.clear();
    invalidateMe();
    clearContentCache();
    return { ok: true, message: '已退出网易云音乐，本地登录会话已清除' };
  }

  async function loginUi() {
    return {
      qrLogin: true,
      // 独立的桌面登录页比首页 SPA 的 #/login 更轻、更稳定。
      webLoginUrl: BASE + '/login',
      webLoginDesktopUrl: BASE + '/login',
      webUserAgent: UA,
      webDesktopUserAgent: UA,
      captureWebCookies: true,
      requiredCookies: ['MUSIC_U'],
      cookieProbeUrls: [BASE + '/'],
      fields: [{ key: 'cookie', label: '会话 Cookie（可选，粘贴含 MUSIC_U 的 Cookie）', type: 'password', secret: true }],
      tips: '推荐用网易云音乐 App 扫码并在手机上确认；也可在应用内网页扫码登录。若网页环境受限，可在下方手动粘贴包含 MUSIC_U 的浏览器 Cookie。登录凭据仅保存在本应用的来源会话中。',
    };
  }

  async function safeCookies(url) {
    try { return await host.cookies.get(url); } catch { return ''; }
  }

  async function login(values = {}) {
    let raw = typeof values.cookie === 'string' ? values.cookie.trim() : '';
    if (!raw || /[\r\n]/.test(raw)) return { success: false, message: '请粘贴完整的 Cookie' };
    const map = cleanCookieMap(raw);
    const cookie = mapToCookieString(map);
    if (!map.has('MUSIC_U')) return { success: false, message: 'Cookie 中缺少 MUSIC_U' };
    const previous = await safeCookies(BASE);
    try { await host.cookies.set(BASE, cookie); } catch {
      return { success: false, message: 'Cookie 格式不被接受' };
    }
    invalidateMe();
    clearContentCache();
    try {
      const me = await getMe(true);
      if (me) return { success: true, session: { cookie: mapToCookieString(cleanCookieMap(await safeCookies(BASE) || cookie)) } };
    } catch { /* fall through */ }
    try {
      await host.cookies.clear(BASE);
      if (previous) await host.cookies.set(BASE, previous);
    } catch { /* ignore */ }
    invalidateMe();
    return { success: false, message: 'Cookie 已失效或无法通过登录验证' };
  }

  async function profile() {
    let me;
    try { me = await getMe(); }
    catch (error) {
      if (error && error.code === 'AUTH_REQUIRED') return { loggedIn: false };
      throw error;
    }
    if (!me) return { loggedIn: false };
    return { loggedIn: true, nickname: oneLine(me.profile.nickname || me.account.nickName || me.account.userName || SOURCE + '用户', 80) };
  }

  // ---------- 数据映射 ----------
  const makeId = (type, id) => 'net:' + type + ':' + String(id);
  function parseItemId(itemId) {
    const match = /^net:(track|album|artist|playlist|chart|dj|daily):(\d+)$/.exec(text(itemId).trim());
    if (!match) throw host.error('BAD_INPUT', '无效的网易云音乐条目 ID');
    return { type: match[1], id: match[2] };
  }
  const tryTrackId = (value) => {
    if (value == null) return null;
    const s = text(value).trim();
    let m = /^net:track:(\d+)$/.exec(s);
    if (m) return Number(m[1]);
    if (/^\d+$/.test(s) && Number(s) > 0) return Number(s);
    return null;
  };
  function trackIdFor({ itemId, chapterId, trackId } = {}) {
    let id = tryTrackId(trackId);
    if (id) return id;
    if (chapterId != null) {
      id = tryTrackId(chapterId);
      if (id) return id;
    }
    id = tryTrackId(itemId);
    if (id) return id;
    throw host.error('BAD_INPUT', '该操作需要歌曲 ID');
  }
  function artistEntries(row) {
    let list = row && (row.ar || row.artists || row.singers);
    if (!Array.isArray(list)) list = [];
    if (list.length === 0 && row && row.artist) {
      if (Array.isArray(row.artist)) list = row.artist;
      else list = [row.artist];
    }
    return list.map((a) => {
      if (typeof a === 'string') return { id: null, name: oneLine(a, 120) };
      if (!a || typeof a !== 'object') return null;
      const name = oneLine(a.name || a.nickname, 120);
      if (!name) return null;
      const rawId = a.id == null ? '' : String(a.id).trim();
      return { id: /^\d+$/.test(rawId) && Number(rawId) > 0 ? rawId : null, name };
    }).filter(Boolean);
  }
  function albumEntries(row) {
    const album = (row && (row.al || row.album)) || {};
    return album && typeof album === 'object' ? album : { name: text(album) };
  }
  function mapTrackItem(row) {
    const artists = artistEntries(row);
    const names = artists.map((a) => a.name);
    const album = albumEntries(row);
    const albumName = oneLine(album.name, 160);
    const id = String(row.id);
    const coverUrl = imageUrl(album.picUrl || album.blurPicUrl || album.coverUrl || row.picUrl);
    const duration = count(row.dt || row.duration);
    const aliases = Array.isArray(row.alia) ? row.alia : (Array.isArray(row.alias) ? row.alias : []);
    const subtitle = [names.join(' / '), albumName].filter(Boolean).join(' · ');
    const description = [names.length ? names.join(' / ') : '', albumName ? '专辑《' + albumName + '》' : '', duration ? '时长 ' + formatDuration(duration) : '']
      .filter(Boolean).join(' · ');
    const item = {
      id: makeId('track', id), title: oneLine(row.name, 200) || '未知歌曲',
      url: BASE + '/#/song?id=' + id, authors: names.length ? names.slice(0, 100) : ['未知歌手'],
      artist: names.join(' / ') || '未知歌手', description, sourceName: SOURCE, kind: '歌曲', trackCount: 1,
      externalIds: { songId: id, ...(album.id ? { albumId: String(album.id) } : {}) },
      metadata: {
        ...(duration ? { durationMs: duration } : {}),
        ...(albumName ? { album: albumName } : {}),
        ...(artists[0] && artists[0].id ? { artistId: artists[0].id } : {}),
        ...(aliases.length ? { aliases: aliases.map((v) => oneLine(v, 120)).filter(Boolean).slice(0, 12) } : {}),
        ...(row.fee != null ? { fee: Number(row.fee) || 0 } : {}),
      },
    };
    if (artists[0] && artists[0].id) item.authorId = artists[0].id;
    if (coverUrl) item.cover = { url: coverUrl };
    if (subtitle) item.subtitle = subtitle.slice(0, 160);
    return item;
  }
  function formatDuration(ms) {
    const sec = Math.max(0, Math.floor(count(ms) / 1000));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + String(s).padStart(2, '0');
  }
  function mapAlbumItem(row) {
    const id = String(row.id);
    const entries = artistEntries(row);
    // Cloudsearch sometimes puts a placeholder `artist: {id: 0, name: ""}` on the
    // album object while the real names live in `artists`. Never stringify that
    // placeholder object, and never expose the placeholder artist id "0".
    const objectArtist = row.artist && typeof row.artist === 'object' && !Array.isArray(row.artist)
      ? oneLine(row.artist.name || row.artist.nickname, 120) : '';
    const stringArtist = typeof row.artist === 'string' ? oneLine(row.artist, 160) : '';
    const artistName = entries.length ? entries.map((a) => a.name).join(' / ') : (objectArtist || stringArtist);
    const year = yearOf(row.publishTime);
    const description = plain(row.description) || [artistName, year, row.company].filter(Boolean).join(' · ');
    const item = {
      id: makeId('album', id), title: oneLine(row.name, 200) || '未知专辑', url: BASE + '/#/album?id=' + id,
      authors: entries.length ? entries.map((a) => oneLine(a.name, 120)).filter(Boolean).slice(0, 100) : (artistName ? [artistName] : ['未知歌手']),
      artist: artistName || '未知歌手', description, sourceName: SOURCE, kind: '专辑',
      externalIds: { albumId: id },
      metadata: {
        ...(row.publishTime ? { publishTime: count(row.publishTime) } : {}),
        ...(row.company ? { company: oneLine(row.company, 120) } : {}),
        ...(entries[0] && entries[0].id ? { artistId: entries[0].id } : {}),
      },
    };
    const coverUrl = imageUrl(row.picUrl || row.blurPicUrl || row.coverUrl);
    if (coverUrl) item.cover = { url: coverUrl };
    const size = count(row.size || row.trackCount);
    if (size) { item.trackCount = size; item.chapterCount = size; }
    const subtitle = [artistName, year].filter(Boolean).join(' · ');
    if (subtitle) item.subtitle = subtitle;
    if (entries[0] && entries[0].id) item.authorId = entries[0].id;
    return item;
  }
  function mapArtistItem(row) {
    const id = String(row.id);
    const name = oneLine(row.name, 160) || '未知歌手';
    const aliases = Array.isArray(row.alias) ? row.alias : (Array.isArray(row.aliases) ? row.aliases : []);
    const item = {
      id: makeId('artist', id), title: name, url: BASE + '/#/artist?id=' + id,
      authors: [name], artist: name, authorId: id, description: plain(row.briefDesc, 4000),
      sourceName: SOURCE, kind: '歌手', externalIds: { artistId: id },
      metadata: {
        ...(aliases.length ? { aliases: aliases.map((v) => oneLine(v, 120)).filter(Boolean).slice(0, 12) } : {}),
        ...(row.albumSize != null ? { albumCount: count(row.albumSize) } : {}),
        ...(row.musicSize != null ? { trackCount: count(row.musicSize) } : {}),
      },
    };
    const coverUrl = imageUrl(row.picUrl || row.img1v1Url);
    if (coverUrl) item.cover = { url: coverUrl };
    const subtitle = aliases.length ? aliases.map((v) => oneLine(v, 80)).filter(Boolean).slice(0, 4).join(' / ') : '';
    if (subtitle) item.subtitle = subtitle;
    return item;
  }
  function mapPlaylistItem(row, chart = false) {
    const id = String(row.id);
    const creator = oneLine((row.creator && (row.creator.nickname || row.creator.name)) || row.creatorNickname || (chart ? SOURCE : ''), 120);
    const tags = Array.isArray(row.tags) ? row.tags.map((v) => oneLine(v, 40)).filter(Boolean).slice(0, 12) : [];
    const description = plain(row.description) || (chart ? '网易云音乐官方排行榜 · ' + text(row.updateFrequency || '实时更新', 80) : '');
    const trackCount = count(row.trackCount);
    const playCount = count(row.playCount);
    const item = {
      id: makeId(chart ? 'chart' : 'playlist', id), title: oneLine(row.name, 200) || '未命名歌单',
      url: BASE + '/#/playlist?id=' + id, authors: [creator || SOURCE], artist: creator || SOURCE,
      description, sourceName: SOURCE, kind: chart ? '排行榜' : '歌单',
      externalIds: { playlistId: id },
      metadata: {
        ...(playCount ? { playCount } : {}),
        ...(row.subscribedCount != null ? { subscribedCount: count(row.subscribedCount) } : {}),
        ...(row.updateFrequency ? { updateFrequency: oneLine(row.updateFrequency, 80) } : {}),
        ...(creator ? { creator } : {}),
      },
    };
    const coverUrl = imageUrl(row.coverImgUrl || row.picUrl || row.coverUrl);
    if (coverUrl) item.cover = { url: coverUrl };
    if (trackCount) { item.trackCount = trackCount; item.chapterCount = trackCount; item.subtitle = trackCount + ' 首' + (playCount ? ' · ' + formatCount(playCount) + ' 次播放' : ''); }
    if (tags.length) { item.tags = tags; item.tagIds = Object.fromEntries(tags.map((t) => [t, t])); }
    return item;
  }
  function chapterFromTrack(row) {
    const artists = artistEntries(row);
    const names = artists.map((a) => a.name);
    const album = albumEntries(row);
    const chapter = {
      id: String(row.id), title: oneLine(row.name, 200) || '未知歌曲',
      artist: names.join(' / ') || '未知歌手', group: oneLine(album.name, 160) || undefined,
      ...(album.name ? { album: oneLine(album.name, 160) } : {}),
      ...(album.id ? { albumId: String(album.id) } : {}),
      ...(artists[0] && artists[0].id ? { artistId: artists[0].id } : {}),
      ...(count(row.dt || row.duration) ? { durationMs: count(row.dt || row.duration) } : {}),
    };
    const coverUrl = imageUrl(album.picUrl || album.blurPicUrl || row.picUrl);
    if (coverUrl) chapter.cover = { url: coverUrl };
    if (row.fee === 1 || (row.privilege && Number(row.privilege.fee) === 1)) {
      chapter.vip = true;
      chapter.trial = true;
    }
    if (row.privilege && Number(row.privilege.st) < 0) chapter.playable = false;
    if (count(row.no)) chapter.episodeNumber = count(row.no);
    if (album.name) chapter.group = oneLine(album.name, 160);
    return chapter;
  }

  // ---------- 曲目、专辑、歌手、歌单读取 ----------
  async function fetchTracks(ids) {
    const unique = [...new Set(ids.map((v) => Number(v)).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!unique.length) return [];
    const key = 'tracks:' + unique.join(',');
    return cached(key, 120000, async () => {
      const chunks = [];
      for (let i = 0; i < unique.length; i += 100) {
        const part = unique.slice(i, i + 100);
        const idJson = JSON.stringify(part);
        const cJson = JSON.stringify(part.map((id) => ({ id, v: 0 })));
        const body = await api('/api/v3/song/detail?ids=' + encodeURIComponent(idJson) + '&c=' + encodeURIComponent(cJson));
        if (Array.isArray(body.songs)) chunks.push(...body.songs);
      }
      return chunks;
    });
  }
  async function albumData(id) {
    return cached('album:' + id, 300000, async () => {
      const body = await api('/api/v1/album/' + encodeURIComponent(id));
      if (!body.album) throw host.error('NOT_FOUND', '专辑不存在或已下架');
      return body;
    });
  }
  async function artistData(id) {
    return cached('artist:' + id, 300000, async () => {
      const body = await api('/api/artist/' + encodeURIComponent(id));
      if (!body.artist) throw host.error('NOT_FOUND', '歌手不存在或已下架');
      return body.artist;
    });
  }
  async function playlistData(id) {
    return cached('playlist:' + id, 120000, async () => {
      const body = await api('/api/v6/playlist/detail?id=' + encodeURIComponent(id) + '&n=1&s=8');
      if (!body.playlist) throw host.error('NOT_FOUND', '歌单不存在、已删除或无权访问');
      return body.playlist;
    });
  }
  async function playlistLarge(id) {
    const body = await api('/api/v6/playlist/detail?id=' + encodeURIComponent(id) + '&n=1000&s=8');
    if (!body.playlist) throw host.error('NOT_FOUND', '歌单不存在、已删除或无权访问');
    return body.playlist;
  }

  function dailyItem() {
    return {
      id: 'net:daily:0', title: '每日推荐', url: BASE + '/#/discover/recommend/taste',
      authors: [SOURCE], artist: SOURCE, description: '根据你的听歌口味每日更新的推荐歌曲（需要登录）',
      sourceName: SOURCE, kind: '每日推荐', externalIds: {},
    };
  }
  async function dailySongs() {
    await requireMe();
    const body = await api('/api/v3/discovery/recommend/songs', { weapi: true, data: {} });
    const rows = (body.data && Array.isArray(body.data.dailySongs)) ? body.data.dailySongs
      : (Array.isArray(body.recommend) ? body.recommend : []);
    return rows;
  }
  async function detail({ itemId }) {
    const { type, id } = parseItemId(itemId);
    if (type === 'daily') return dailyItem();
    if (type === 'track') {
      const rows = await fetchTracks([id]);
      const row = rows.find((r) => String(r.id) === id);
      if (!row) throw host.error('NOT_FOUND', '歌曲不存在或已下架');
      return mapTrackItem(row);
    }
    if (type === 'album') {
      const data = await albumData(id);
      if (validRowId(data.album) !== id) throw host.error('NOT_FOUND', '专辑不存在或已下架');
      return mapAlbumItem(data.album);
    }
    if (type === 'artist') {
      const artist = await artistData(id);
      if (validRowId(artist) !== id) throw host.error('NOT_FOUND', '歌手不存在或已下架');
      return mapArtistItem(artist);
    }
    if (type === 'dj') {
      const body = await api('/api/djradio/get?id=' + encodeURIComponent(id));
      if (!body.djRadio || validRowId(body.djRadio) !== id) throw host.error('NOT_FOUND', '播客电台不存在或已下架');
      return mapRadioItem(body.djRadio);
    }
    const playlist = await playlistData(id);
    if (validRowId(playlist) !== id) throw host.error('NOT_FOUND', '歌单不存在、已删除或无权访问');
    return mapPlaylistItem(playlist, type === 'chart');
  }

  async function chapters({ itemId, page }) {
    const pageNo = positiveInt(page);
    const { type, id } = parseItemId(itemId);
    if (type === 'daily') {
      if (pageNo > 1) return { items: [], nextPage: null };
      const rows = await dailySongs();
      return { items: mapRows(rows, chapterFromTrack), nextPage: null };
    }
    if (type === 'track') {
      if (pageNo > 1) return { items: [], nextPage: null };
      const rows = await fetchTracks([id]);
      const row = rows.find((r) => String(r.id) === id);
      if (!row) throw host.error('NOT_FOUND', '歌曲不存在或已下架');
      return { items: [chapterFromTrack(row)], nextPage: null };
    }
    if (type === 'album') {
      const data = await albumData(id);
      const songs = Array.isArray(data.songs) ? data.songs : [];
      const offset = (pageNo - 1) * TRACK_PAGE;
      const slice = songs.slice(offset, offset + TRACK_PAGE);
      const discs = new Set(songs.map((row) => text(row && (row.cd || row.disc)).trim()).filter(Boolean));
      const items = mapRows(slice, (row) => {
        const chapter = chapterFromTrack(row);
        const disc = text(row.cd || row.disc).trim();
        if (discs.size > 1 && disc) chapter.group = '第 ' + disc.replace(/^0+/, '') + ' 碟';
        return chapter;
      });
      return { items, nextPage: offset + TRACK_PAGE < songs.length ? pageNo + 1 : null };
    }
    if (type === 'artist') {
      const offset = (pageNo - 1) * TRACK_PAGE;
      const body = await api('/api/v1/artist/songs?id=' + encodeURIComponent(id) + '&order=hot&offset=' + offset + '&limit=' + TRACK_PAGE);
      let songs = Array.isArray(body.songs) ? body.songs : [];
      let nextPage = null;
      const total = count(body.total);
      if (total) nextPage = offset + songs.length < total ? pageNo + 1 : null;
      else if (songs.length >= TRACK_PAGE) nextPage = pageNo + 1;
      if (pageNo === 1 && songs.length === 0) {
        const artist = await artistData(id);
        songs = Array.isArray(artist.hotSongs) ? artist.hotSongs.slice(0, TRACK_PAGE) : [];
        nextPage = null;
      }
      return { items: mapRows(songs, chapterFromTrack), nextPage };
    }
    if (type === 'dj') {
      const offset = (pageNo - 1) * TRACK_PAGE;
      const body = await api('/api/dj/program/byradio?radioId=' + encodeURIComponent(id) + '&limit=' + TRACK_PAGE + '&offset=' + offset);
      const programs = Array.isArray(body.programs) ? body.programs : [];
      const items = [];
      const seen = new Set();
      for (const p of programs) {
        const ch = p && chapterFromProgram(p);
        if (ch && !seen.has(ch.id)) { seen.add(ch.id); items.push(ch); }
      }
      const more = body.more === false ? false : (body.more === true || programs.length >= TRACK_PAGE);
      return { items, nextPage: more && pageNo < 200 ? pageNo + 1 : null };
    }
    // playlist / chart
    let playlist = await playlistData(id);
    let ids = Array.isArray(playlist.trackIds) ? playlist.trackIds.map((v) => Number(v && typeof v === 'object' ? v.id : v)).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
    let fallbackRows = [];
    if (!ids.length) {
      playlist = await playlistLarge(id);
      ids = Array.isArray(playlist.trackIds) ? playlist.trackIds.map((v) => Number(v && typeof v === 'object' ? v.id : v)).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
      fallbackRows = Array.isArray(playlist.tracks) ? playlist.tracks : [];
    }
    if (!ids.length && fallbackRows.length) ids = fallbackRows.map((r) => Number(r.id)).filter((n) => n > 0);
    const offset = (pageNo - 1) * TRACK_PAGE;
    const slice = ids.slice(offset, offset + TRACK_PAGE);
    if (!slice.length) return { items: [], nextPage: null };
    let rows = await fetchTracks(slice);
    if (fallbackRows.length) rows = rows.concat(fallbackRows);
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    const items = dedupeById(slice.map((tid) => byId.has(String(tid)) ? chapterFromTrack(byId.get(String(tid))) : null).filter(Boolean));
    return { items, nextPage: offset + TRACK_PAGE < ids.length ? pageNo + 1 : null };
  }

  // ---------- 发现页：排行榜、分类歌单、新碟、播客电台 ----------
  const DISCOVER_CHANNELS = { recommend: '推荐', chart: '排行榜', playlist: '分类歌单', album: '新碟上架', newsong: '新歌速递', fm: '私人 FM', podcast: '播客电台' };
  const NEWSONG_AREAS = { '0': '全部', '7': '华语', '96': '欧美', '8': '日本', '16': '韩国' };
  const ALBUM_AREAS = { ALL: '全部', ZH: '华语', EA: '欧美', KR: '韩语', JP: '日语' };
  const STATIC_DJ_CATEGORIES = [
    { id: '3', name: '情感' }, { id: '2', name: '音乐播客' }, { id: '10001', name: '有声书' },
    { id: '8', name: '脱口秀' }, { id: '2001', name: '创作翻唱' }, { id: '10002', name: '电音' },
    { id: '11', name: '知识' }, { id: '3001', name: '二次元' }, { id: '14', name: '明星专区' },
    { id: '6', name: '生活' }, { id: '13', name: '亲子' }, { id: '3087096', name: '资讯' },
    { id: '3088097', name: '广播剧' }, { id: '3080097', name: '故事' }, { id: '3080098', name: '人文历史' },
    { id: '3083097', name: '娱乐' }, { id: '3088098', name: '相声曲艺' }, { id: '3148096', name: '文学出版' },
    { id: '3081098', name: '其他' },
  ];
  const DJ_ALL_GROUPS = [['3', '2'], ['10001', '8'], ['11', '14'], ['6', '2001'], ['3001', '3088098']];
  const CORE_CHART_IDS = ['3778678', '19723756', '3779629', '2884035'];
  const STATIC_TOP_CHARTS = [
    { id: '3778678', name: '热歌榜', ToplistType: 'H' }, { id: '19723756', name: '飙升榜', ToplistType: 'S' },
    { id: '3779629', name: '新歌榜', ToplistType: 'N' }, { id: '2884035', name: '原创榜', ToplistType: 'O' },
    { id: '1978921795', name: '网易云电音榜' }, { id: '991319590', name: '网易云中文说唱榜' },
    { id: '71384707', name: '网易云古典榜' }, { id: '71385702', name: '网易云ACG榜' },
    { id: '5059633707', name: '网易云摇滚榜' }, { id: '5059642708', name: '网易云国风榜' },
    { id: '5059661515', name: '网易云民谣榜' }, { id: '12225155968', name: '欧美R&B榜' },
    { id: '3001835560', name: '网易云ACG动画榜' }, { id: '3001795926', name: '网易云ACG游戏榜' },
    { id: '14028249541', name: '网易云全球说唱榜' }, { id: '5059644681', name: '网易云日语榜' },
    { id: '745956260', name: '网易云韩语榜' }, { id: '2809513713', name: '网易云欧美热歌榜' },
    { id: '2809577409', name: '网易云欧美新歌榜' }, { id: '180106', name: 'UK排行榜周榜' },
    { id: '60198', name: '美国Billboard榜' }, { id: '60131', name: '日本Oricon榜' },
    { id: '3812895', name: 'Beatport全球电子舞曲榜' }, { id: '27135204', name: '法国 NRJ Vos Hits 周榜' },
    { id: '6732051320', name: '俄语榜' }, { id: '7095271308', name: '泰语榜' },
    { id: '6732014811', name: '越南语榜' }, { id: '6939992364', name: '俄罗斯top hit流行音乐榜' },
    { id: '21845217', name: 'KTV唛榜' }, { id: '18176153161', name: '实时分享榜' },
    { id: '6723173524', name: '网络热歌榜' }, { id: '6688069460', name: '听歌识曲榜' },
    { id: '18663724097', name: '原创潜力榜' }, { id: '5338990334', name: '潜力爆款榜' },
    { id: '7775163417', name: '赏音榜' }, { id: '8246775932', name: '实时热度榜' },
    { id: '9651277674', name: 'AI歌曲榜' }, { id: '6886768100', name: '中文慢摇DJ榜' },
    { id: '7356827205', name: 'BEAT排行榜' }, { id: '13372522766', name: '潮流风向榜' },
    { id: '5453912201', name: '黑胶VIP爱听榜' }, { id: '7785123708', name: '黑胶VIP新歌榜' },
    { id: '7785066739', name: '黑胶VIP热歌榜' }, { id: '12911379734', name: '音乐合伙人高分新歌榜' },
    { id: '18478568150', name: '小天才热歌榜' },
  ];
  const STATIC_PLAYLIST_GROUPS = [
    { title: '语种', names: ['华语', '欧美', '日语', '韩语', '粤语'] },
    { title: '风格', names: ['流行', '摇滚', '民谣', '电子', '舞曲', '说唱', '轻音乐', '爵士', '乡村', 'R&B/Soul', '古典', '民族', '英伦', '金属', '朋克', '蓝调', '雷鬼', '世界音乐', '拉丁', 'New Age', '古风', '后摇', 'Bossa Nova'] },
    { title: '场景', names: ['清晨', '夜晚', '学习', '工作', '午休', '下午茶', '地铁', '驾车', '运动', '旅行', '散步', '酒吧'] },
    { title: '情感', names: ['怀旧', '清新', '浪漫', '伤感', '治愈', '放松', '孤独', '感动', '兴奋', '快乐', '安静', '思念'] },
    { title: '主题', names: ['综艺', '影视原声', 'ACG', '儿童', '校园', '游戏', '70后', '80后', '90后', '网络歌曲', 'KTV', '经典', '翻唱', '吉他', '钢琴', '器乐', '榜单', '00后'] },
  ];

  function pickFilter(filter, key) {
    if (!filter || typeof filter !== 'object') return '';
    const raw = filter[key];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return val == null ? '' : String(val).trim();
  }
  function resolveChannel(filter, settings) {
    const fromSettings = settings && typeof settings === 'object' && settings.channel != null
      ? String(settings.channel).trim() : '';
    if (Object.prototype.hasOwnProperty.call(DISCOVER_CHANNELS, fromSettings)) return fromSettings;
    const c = pickFilter(filter, 'channel');
    if (Object.prototype.hasOwnProperty.call(DISCOVER_CHANNELS, c)) return c;
    if (filter && typeof filter === 'object') {
      if (filter.djCat !== undefined) return 'podcast';
      if (filter.rank !== undefined) return 'chart';
      if (filter.cat !== undefined) return 'playlist';
      if (filter.newsongArea !== undefined) return 'newsong';
      if (filter.area !== undefined) return 'album';
    }
    return 'chart';
  }
  function mapRadioItem(row) {
    const id = String(row.id);
    const djName = oneLine((row.dj && (row.dj.nickname || row.dj.name)) || row.djNickname || '', 120);
    const cat = oneLine(row.category || '', 40);
    const programCount = count(row.programCount);
    const item = {
      id: makeId('dj', id), title: oneLine(row.name, 200) || '未命名播客',
      url: BASE + '/#/djradio?id=' + id,
      authors: [djName || SOURCE], artist: djName || SOURCE,
      description: plain(row.desc || row.description, 4000), sourceName: SOURCE, kind: '播客电台',
      externalIds: { radioId: id },
      metadata: {
        ...(programCount ? { programCount } : {}),
        ...(row.subCount != null ? { subCount: count(row.subCount) } : {}),
        ...(row.playCount != null ? { playCount: count(row.playCount) } : {}),
        ...(cat ? { category: cat } : {}),
      },
    };
    const coverUrl = imageUrl(row.picUrl || row.coverImgUrl || row.coverUrl);
    if (coverUrl) item.cover = { url: coverUrl };
    if (programCount) { item.trackCount = programCount; item.chapterCount = programCount; }
    const sub = [cat, programCount ? programCount + ' 期' : '', djName].filter(Boolean).join(' · ');
    if (sub) item.subtitle = sub.slice(0, 160);
    if (cat) { item.tags = [cat]; item.tagIds = { [cat]: cat }; }
    return item;
  }
  function chapterFromProgram(p) {
    const song = p.mainSong && typeof p.mainSong === 'object' ? p.mainSong : null;
    const tid = Number(p.mainTrackId || (song && song.id) || 0);
    if (!Number.isSafeInteger(tid) || tid <= 0) return null;
    const songArtists = song ? artistEntries(song).map((a) => a.name).join(' / ') : '';
    const artist = oneLine((p.dj && (p.dj.nickname || p.dj.name)) || '', 120) || songArtists || SOURCE;
    const ch = {
      id: String(tid), title: oneLine(p.name || (song && song.name), 200) || '未命名单集',
      artist,
    };
    const dur = count(p.duration || (song && (song.dt || song.duration)));
    if (dur) ch.durationMs = dur;
    const coverUrl = imageUrl(p.coverUrl || p.blurCoverUrl || (song && song.al && song.al.picUrl));
    if (coverUrl) ch.cover = { url: coverUrl };
    const radioName = oneLine((p.radio && p.radio.name) || '', 80);
    if (radioName) ch.group = radioName;
    if (p.id != null) ch.metadata = { programId: String(p.id) };
    if (p.createTime) ch.airDate = dateLabel(p.createTime);
    return ch;
  }
  async function djCategoryOptions() {
    try {
      const cats = await cached('discover:djcats', 3600000, async () => {
        const body = await api('/api/djradio/category/get');
        const list = (Array.isArray(body.categories) ? body.categories : [])
          .filter((c) => c && c.id != null && c.name)
          .map((c) => ({ id: String(c.id), name: oneLine(c.name, 30) }));
        if (!list.length) throw host.error('PARSE_ERROR', '电台分类为空');
        return list;
      });
      return Object.assign({ all: '全部热门' }, Object.fromEntries(cats.map((c) => [c.id, c.name])));
    } catch (error) {
      if (error && error.code === 'CANCELLED') throw error;
      return Object.assign({ all: '全部热门' }, Object.fromEntries(STATIC_DJ_CATEGORIES.map((c) => [c.id, c.name])));
    }
  }
  async function topChartList() {
    try {
      return await cached('discover:toplist', 1800000, async () => {
        const body = await api('/api/toplist');
        const rows = (Array.isArray(body.list) ? body.list : []).filter((r) => r && r.id && r.name).map((r) => ({
          id: String(r.id), name: oneLine(r.name, 80),
          ToplistType: typeof r.ToplistType === 'string' ? r.ToplistType : '',
          updateFrequency: oneLine(r.updateFrequency || '', 60),
          trackCount: count(r.trackCount), playCount: count(r.playCount),
          coverImgUrl: imageUrl(r.coverImgUrl || r.picUrl || ''),
          description: plain(r.description),
        })).filter((r) => r.name);
        if (!rows.length) throw host.error('PARSE_ERROR', '榜单列表为空');
        const coreSet = new Set(CORE_CHART_IDS);
        const coreRows = CORE_CHART_IDS.map((id) => rows.find((r) => r.id === id)).filter(Boolean);
        return coreRows.concat(rows.filter((r) => !coreSet.has(r.id)));
      });
    } catch (error) {
      if (error && error.code === 'CANCELLED') throw error;
      return STATIC_TOP_CHARTS.map((r) => ({ ...r, ToplistType: r.ToplistType || '' }));
    }
  }
  function buildRankGroups(charts) {
    const used = new Set();
    const byId = new Map(charts.map((r) => [String(r.id), r]));
    const official = {};
    for (const id of CORE_CHART_IDS) {
      const row = byId.get(id);
      official[id] = row ? row.name : '排行榜';
      used.add(id);
    }
    const buckets = [
      { title: '流派风格', test: (n) => /(电音|说唱|嘻哈|古典|ACG|摇滚|国风|民谣|R&B|爵士|金属|电子|舞曲|朋克|蓝调|雷鬼|VOCALOID|动画|游戏|KTV|网络|识曲|慢摇|DJ|BEAT)/i.test(n), options: {} },
      { title: '语种与海外', test: (n) => /(欧美|韩语|日语|粤语|华语|中文|全球|海外|UK|英国|Billboard|美国|Oricon|日本|NRJ|法国|法语|俄语|俄罗斯|越南语|泰语|拉丁)/i.test(n), options: {} },
      { title: '更多榜单', test: () => true, options: {} },
    ];
    const extra = { title: '品牌合作榜', options: {} };
    for (const row of charts) {
      const id = String(row.id);
      if (used.has(id)) continue;
      used.add(id);
      const noisy = /(车友|小天才|荣耀音乐|星云榜|蛋仔派对|喜力|乐夏|音乐合伙人|黑胶VIP|LOOK直播)/i.test(row.name);
      if (noisy) { extra.options[id] = row.name; continue; }
      const bucket = buckets.find((b) => b.test(row.name)) || buckets[2];
      bucket.options[id] = row.name;
    }
    return [
      { title: '官方榜', options: official },
      ...buckets.filter((g) => Object.keys(g.options).length > 0).map((g) => ({ title: g.title, options: g.options })),
      ...(Object.keys(extra.options).length ? [extra] : []),
    ];
  }
  async function playlistCatalogueGroups() {
    try {
      const groups = await cached('discover:catalogue', 3600000, async () => {
        const body = await api('/api/playlist/catalogue');
        const categories = body.categories || {};
        const subs = Array.isArray(body.sub) ? body.sub : [];
        const out = [];
        for (const key of Object.keys(categories)) {
          const names = [...new Set(subs.filter((s) => String(s.category) === String(key) && s.name).map((s) => oneLine(s.name, 40)).filter(Boolean))];
          if (names.length) out.push({ title: oneLine(categories[key], 40), names });
        }
        if (!out.length) throw host.error('PARSE_ERROR', '歌单分类为空');
        return out;
      });
      return [{ title: '全部', options: { '全部': '全部' } }].concat(groups.map((g) => ({
        title: g.title, options: Object.fromEntries(g.names.map((n) => [n, n])),
      })));
    } catch (error) {
      if (error && error.code === 'CANCELLED') throw error;
      return [{ title: '全部', options: { '全部': '全部' } }].concat(STATIC_PLAYLIST_GROUPS.map((g) => ({
        title: g.title, options: Object.fromEntries(g.names.map((n) => [n, n])),
      })));
    }
  }
  async function browseChartTracks(rankId, pageNo) {
    const data = await playlistData(rankId);
    let ids = Array.isArray(data.trackIds) ? data.trackIds.map((t) => t && t.id).filter((v) => Number(v) > 0) : [];
    if (!ids.length && Array.isArray(data.tracks)) ids = data.tracks.map((t) => t && t.id).filter((v) => Number(v) > 0);
    const offset = (pageNo - 1) * PAGE_SIZE;
    const slice = ids.slice(offset, offset + PAGE_SIZE);
    if (!slice.length) return { items: [], nextPage: null };
    const rows = await fetchTracks(slice);
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    const items = mapRows(slice.map((tid) => byId.get(String(tid))).filter(Boolean), mapTrackItem);
    return { items, nextPage: offset + PAGE_SIZE < ids.length ? pageNo + 1 : null };
  }
  async function browse(input, pageNo) {
    const filter = (input && input.filter && typeof input.filter === 'object') ? input.filter : {};
    const channel = resolveChannel(filter, input && input.settings);
    const offset = (pageNo - 1) * PAGE_SIZE;
    if (channel === 'recommend') {
      const body = await api('/api/personalized/playlist?limit=' + PAGE_SIZE + '&offset=' + offset);
      const rows = (Array.isArray(body.result) ? body.result : []).slice(0, PAGE_SIZE)
        .map((r) => ({ ...r, coverImgUrl: r.picUrl || r.coverImgUrl }));
      const items = mapRows(rows, (row) => mapPlaylistItem(row, false));
      if (pageNo === 1) {
        let me = null;
        try { me = await getMe(); } catch (error) { if (error && error.code === 'CANCELLED') throw error; }
        if (me) items.unshift(dailyItem());
      }
      return { items, nextPage: rows.length >= PAGE_SIZE ? pageNo + 1 : null };
    }
    if (channel === 'newsong') {
      const rawArea = pickFilter(filter, 'newsongArea') || '0';
      const areaId = Object.prototype.hasOwnProperty.call(NEWSONG_AREAS, rawArea) ? rawArea : '0';
      const body = await cached('discover:newsong:' + areaId, 600000, async () => {
        const data = await api('/api/v1/discovery/new/songs?areaId=' + areaId);
        return Array.isArray(data.data) ? data.data : [];
      });
      const slice = body.slice(offset, offset + PAGE_SIZE);
      return { items: mapRows(slice, mapTrackItem), nextPage: offset + PAGE_SIZE < body.length ? pageNo + 1 : null };
    }
    if (channel === 'fm') {
      const parts = await Promise.all(Array.from({ length: 10 }, () =>
        api('/api/v1/radio/get').catch((error) => {
          if (error && error.code === 'CANCELLED') throw error;
          return null;
        })));
      const rows = parts.flatMap((body) => (body && Array.isArray(body.data) ? body.data : []));
      const items = mapRows(rows, mapTrackItem);
      if (!items.length) throw host.error('SOURCE_ERROR', '私人 FM 暂时加载失败');
      return { items, nextPage: pageNo < 50 ? pageNo + 1 : null };
    }
    if (channel === 'podcast') {
      let djCat = pickFilter(filter, 'djCat') || 'all';
      if (!/^\d+$/.test(djCat)) djCat = 'all';
      if (djCat !== 'all') {
        const body = await api('/api/djradio/hot?cateId=' + djCat + '&limit=' + PAGE_SIZE + '&offset=' + offset);
        const rows = Array.isArray(body.djRadios) ? body.djRadios.filter((r) => r && r.id).slice(0, PAGE_SIZE) : [];
        const more = rows.length >= PAGE_SIZE && body.hasMore !== false;
        return { items: mapRows(rows, mapRadioItem), nextPage: more ? pageNo + 1 : null };
      }
      const group = DJ_ALL_GROUPS[(pageNo - 1) % DJ_ALL_GROUPS.length];
      const cycle = Math.floor((pageNo - 1) / DJ_ALL_GROUPS.length);
      const half = Math.ceil(PAGE_SIZE / 2);
      const parts = await Promise.all(group.map((cid) =>
        api('/api/djradio/hot?cateId=' + cid + '&limit=' + half + '&offset=' + cycle * half)
          .catch((error) => {
            if (error && error.code === 'CANCELLED') throw error;
            return null;
          })));
      const seen = new Set();
      const items = [];
      for (const body of parts) {
        for (const r of (body && Array.isArray(body.djRadios) ? body.djRadios : [])) {
          if (!r || !r.id || seen.has(String(r.id))) continue;
          seen.add(String(r.id));
          items.push(mapRadioItem(r));
          if (items.length >= PAGE_SIZE) break;
        }
        if (items.length >= PAGE_SIZE) break;
      }
      if (!items.length) {
        if (pageNo > 1) return { items: [], nextPage: null };
        throw host.error('SOURCE_ERROR', '热门电台暂时加载失败');
      }
      const anyFull = parts.some((body) => body && Array.isArray(body.djRadios) && body.djRadios.length >= half && body.hasMore !== false);
      return { items, nextPage: anyFull && pageNo < 200 ? pageNo + 1 : null };
    }
    if (channel === 'album') {
      const rawArea = pickFilter(filter, 'area').toUpperCase();
      const area = Object.prototype.hasOwnProperty.call(ALBUM_AREAS, rawArea) ? rawArea : 'ALL';
      const body = await api('/api/album/new?area=' + area + '&limit=' + PAGE_SIZE + '&offset=' + offset);
      const rows = (Array.isArray(body.albums) ? body.albums : []).slice(0, PAGE_SIZE);
      const items = mapRows(rows, mapAlbumItem);
      const total = count(body.total);
      const more = items.length >= PAGE_SIZE && (!total || offset + items.length < total);
      return { items, nextPage: more ? pageNo + 1 : null };
    }
    if (channel === 'playlist') {
      let cat = pickFilter(filter, 'cat') || '全部';
      if (cat.length > 32 || /[\x00-\x1f]/.test(cat)) cat = '全部';
      const order = pickFilter(filter, 'order') === 'new' ? 'new' : 'hot';
      const body = await api('/api/playlist/list?order=' + order + '&cat=' + encodeURIComponent(cat) + '&limit=' + PAGE_SIZE + '&offset=' + offset);
      const rows = (Array.isArray(body.playlists) ? body.playlists : []).slice(0, PAGE_SIZE);
      const more = rows.length >= PAGE_SIZE && body.more !== false;
      return { items: mapRows(rows, (row) => mapPlaylistItem(row, false)), nextPage: more ? pageNo + 1 : null };
    }
    const rankId = pickFilter(filter, 'rank') || CORE_CHART_IDS[0];
    if (rankId !== 'all' && /^\d+$/.test(rankId)) return browseChartTracks(rankId, pageNo);
    const charts = await topChartList();
    const slice = charts.slice(offset, offset + PAGE_SIZE);
    const items = mapRows(slice, (c) => mapPlaylistItem({
      id: c.id, name: c.name, updateFrequency: c.updateFrequency || '定期更新',
      ...(c.trackCount ? { trackCount: c.trackCount } : {}), ...(c.playCount ? { playCount: c.playCount } : {}),
      ...(c.coverImgUrl ? { coverImgUrl: c.coverImgUrl } : {}), description: c.description || '',
    }, true));
    return { items, nextPage: offset + slice.length < charts.length ? pageNo + 1 : null };
  }
  async function latest(input = {}) {
    return browse(input || {}, positiveInt(input && input.page));
  }

  async function filters(input = {}) {
    const filter = (input && input.filter && typeof input.filter === 'object') ? input.filter : {};
    const settings = (input && input.settings && typeof input.settings === 'object') ? input.settings : {};
    const channel = resolveChannel(filter, settings);
    const items = {};
    const requestedType = pickFilter(filter, 'type');
    items.type = {
      title: '搜索类型', default: Object.prototype.hasOwnProperty.call(TYPE_CODE, requestedType) ? requestedType : '',
      min: 0, max: 1,
      options: { song: '歌曲', album: '专辑', artist: '歌手', playlist: '歌单', djRadio: '电台' },
    };
    if (channel === 'chart') {
      const rankGroups = buildRankGroups(await topChartList());
      const keys = new Set();
      for (const g of rankGroups) for (const k of Object.keys(g.options)) keys.add(k);
      const rankId = pickFilter(filter, 'rank') || CORE_CHART_IDS[0];
      items.rank = {
        title: '榜单', default: rankId === 'all' || keys.has(rankId) ? rankId : CORE_CHART_IDS[0], min: 1, max: 1,
        options: { all: '全部榜单' }, optionGroups: rankGroups,
      };
    } else if (channel === 'playlist') {
      const catGroups = await playlistCatalogueGroups();
      const keys = new Set();
      for (const g of catGroups) for (const k of Object.keys(g.options)) keys.add(k);
      const cat = pickFilter(filter, 'cat') || '全部';
      items.cat = {
        title: '歌单分类', default: keys.has(cat) ? cat : '全部', min: 1, max: 1, optionGroups: catGroups,
      };
      const order = pickFilter(filter, 'order') === 'new' ? 'new' : 'hot';
      items.order = { title: '排序', default: order, min: 1, max: 1, options: { hot: '热门', new: '最新' } };
    } else if (channel === 'album') {
      const rawArea = pickFilter(filter, 'area').toUpperCase();
      const area = Object.prototype.hasOwnProperty.call(ALBUM_AREAS, rawArea) ? rawArea : 'ALL';
      items.area = { title: '地区', default: area, min: 1, max: 1, options: ALBUM_AREAS };
    } else if (channel === 'newsong') {
      const rawArea = pickFilter(filter, 'newsongArea') || '0';
      items.newsongArea = {
        title: '地区', default: Object.prototype.hasOwnProperty.call(NEWSONG_AREAS, rawArea) ? rawArea : '0',
        min: 1, max: 1, options: NEWSONG_AREAS,
      };
    } else if (channel === 'podcast') {
      const djOptions = await djCategoryOptions();
      const cat = pickFilter(filter, 'djCat');
      items.djCat = { title: '电台分类', default: Object.prototype.hasOwnProperty.call(djOptions, cat) ? cat : 'all', min: 1, max: 1, options: djOptions };
    }
    return { items };
  }

  async function search(input) {
    const pageNo = positiveInt(input.page);
    let query = input.query == null ? '' : text(input.query).trim();
    if (query.length > 200) query = query.slice(0, 200);
    const rawType = Array.isArray(input.filter && input.filter.type) ? input.filter.type[0] : (input.filter && input.filter.type);
    const requestedType = typeof rawType === 'string' ? rawType : '';
    const explicitType = Object.prototype.hasOwnProperty.call(TYPE_CODE, requestedType);
    const channel = resolveChannel(input.filter, input.settings);
    let type = explicitType ? requestedType
      : channel === 'album' ? 'album' : channel === 'playlist' ? 'playlist' : channel === 'podcast' ? 'djRadio' : 'song';
    if (input.field === 'author') type = 'artist';
    else if (input.field === 'tag') type = 'playlist';
    if (input.authorId && /^\d+$/.test(String(input.authorId)) && (input.field === 'author' || type === 'artist')) {
      const offset = (pageNo - 1) * PAGE_SIZE;
      const body = await api('/api/v1/artist/songs?id=' + encodeURIComponent(String(input.authorId))
        + '&order=hot&offset=' + offset + '&limit=' + PAGE_SIZE);
      const rows = Array.isArray(body.songs) ? body.songs.slice(0, PAGE_SIZE) : [];
      const total = count(body.total);
      const nextPage = total ? (offset + rows.length < total ? pageNo + 1 : null)
        : (rows.length >= PAGE_SIZE ? pageNo + 1 : null);
      return { items: mapRows(rows, mapTrackItem), nextPage };
    }
    if (input.field === 'tag' && input.tagId) {
      const offset = (pageNo - 1) * PAGE_SIZE;
      const cat = text(input.tagId).trim().slice(0, 32);
      const body = await api('/api/playlist/list?order=hot&cat=' + encodeURIComponent(cat)
        + '&limit=' + PAGE_SIZE + '&offset=' + offset);
      const rows = (Array.isArray(body.playlists) ? body.playlists : []).slice(0, PAGE_SIZE);
      const more = rows.length >= PAGE_SIZE && body.more !== false;
      return { items: mapRows(rows, (row) => mapPlaylistItem(row, false)), nextPage: more ? pageNo + 1 : null };
    }
    if (!query && input.tagId) query = text(input.tagId).trim();
    if (!query) {
      if (explicitType && type === 'song' && !input.field && !(input.filter && input.filter.channel)) {
        return browseChartTracks(CORE_CHART_IDS[0], pageNo);
      }
      if (explicitType && type === 'artist' && !(input.filter && input.filter.channel)) {
        const body = await api('/api/artist/list?cat=-1&initial=-1&limit=' + PAGE_SIZE + '&offset=' + (pageNo - 1) * PAGE_SIZE);
        const rows = Array.isArray(body.artists) ? body.artists.slice(0, PAGE_SIZE) : [];
        return { items: mapRows(rows, mapArtistItem), nextPage: rows.length >= PAGE_SIZE ? pageNo + 1 : null };
      }
      if (explicitType && type === 'djRadio' && !(input.filter && input.filter.channel)) {
        return browse({ ...input, filter: { ...(input.filter || {}), channel: ['podcast'], djCat: ['all'] } }, pageNo);
      }
      if (explicitType && type === 'playlist' && !(input.filter && input.filter.channel)) {
        return browse({ ...input, filter: { ...(input.filter || {}), channel: ['playlist'] } }, pageNo);
      }
      if (explicitType && type === 'album' && !(input.filter && input.filter.channel)) {
        return browse({ ...input, filter: { channel: ['album'], area: ['ALL'] } }, pageNo);
      }
      return browse(input, pageNo);
    }
    const offset = (pageNo - 1) * PAGE_SIZE;
    const body = await api('/api/cloudsearch/pc?' + form({ s: query, type: TYPE_CODE[type], limit: PAGE_SIZE, offset }));
    const result = body.result || {};
    const [plural, countKey] = TYPE_KEY[type];
    const rows = Array.isArray(result[plural]) ? result[plural] : [];
    const mapper = type === 'song' ? mapTrackItem : type === 'album' ? mapAlbumItem : type === 'artist' ? mapArtistItem
      : type === 'djRadio' ? mapRadioItem : (row) => mapPlaylistItem(row, false);
    const items = mapRows(rows.slice(0, PAGE_SIZE), mapper);
    const total = count(result[countKey]);
    const nextPage = total ? (offset + items.length < total ? pageNo + 1 : null)
      : (rows.length >= PAGE_SIZE && items.length > 0 ? pageNo + 1 : null);
    return { items, nextPage };
  }

  async function lyrics({ itemId, chapterId }) {
    const tid = trackIdFor({ itemId, chapterId });
    const body = await api('/api/song/lyric?' + form({ id: tid, lv: -1, kv: -1, tv: -1, rv: -1 }));
    const lrc = text(body.lrc && body.lrc.lyric);
    const translate = meaningfulLrc(body.tlyric && body.tlyric.lyric);
    const romaji = meaningfulLrc(body.romalrc && body.romalrc.lyric);
    const result = { format: 'lrc', text: lrc };
    if (translate) result.translation = translate;
    if (romaji) result.romaji = romaji;
    if (!lrc.trim()) {
      result.instrumental = !translate && !romaji;
      result.plainText = translate || romaji
        || (body.nolyric ? '纯音乐，请欣赏' : '暂未提供歌词');
    }
    return result;
  }
  function meaningfulLrc(value) {
    const lines = text(value).split(/\r?\n/);
    return lines.filter((line) => line.replace(/\[[^\]]*\]/g, '').trim().length > 0).join('\n').trim();
  }

  // ---------- 播放 ----------
  function qualityFor(input) {
    const map = { standard: 128000, higher: 192000, exhigh: 320000, lossless: 999000, hires: 1999000 };
    const requested = input.preferredLevel || (input.settings && input.settings.quality) || 'exhigh';
    const normalized = String(requested).toLowerCase();
    if (map[normalized]) return { br: map[normalized], key: normalized };
    if (/^\d+$/.test(normalized) && Number(normalized) > 0) return { br: Number(normalized), key: '' };
    return { br: QUALITY_BR.exhigh, key: 'exhigh' };
  }
  function mimeFor(type, url) {
    const ext = text(type).toLowerCase();
    if (ext === 'flac') return 'audio/flac';
    if (ext === 'm4a' || ext === 'mp4' || ext === 'aac') return 'audio/mp4';
    if (ext === 'ogg') return 'audio/ogg';
    if (ext === 'wav') return 'audio/wav';
    if (ext === 'webm') return 'audio/webm';
    if (/\.flac(?:$|\?)/i.test(url)) return 'audio/flac';
    if (/\.m4a(?:$|\?)/i.test(url)) return 'audio/mp4';
    if (/\.ogg(?:$|\?)/i.test(url)) return 'audio/ogg';
    return 'audio/mpeg';
  }
  async function resolve(input) {
    const tid = trackIdFor(input);
    const quality = qualityFor(input);
    const fetchSource = async (br) => {
      const body = await api('/api/song/enhance/player/url?' + form({ id: tid, ids: JSON.stringify([tid]), br }));
      const row = Array.isArray(body.data) ? body.data[0] : null;
      const url = resourceUrl(row && row.url);
      if (!row || !url) return null;
      const trialInfo = row.freeTrialInfo && typeof row.freeTrialInfo === 'object' ? row.freeTrialInfo : null;
      const trial = trialInfo != null;
      const level = Object.keys(QUALITY_LABEL).includes(row.level) ? row.level : '';
      const labelBase = QUALITY_LABEL[level] || ('音质 ' + Math.round(count(row.br) / 1000) + 'K');
      const expiresSeconds = Number(row.expires);
      const expiresAt = Number.isFinite(expiresSeconds) && expiresSeconds > 0
        ? Date.now() + Math.max(5, expiresSeconds - 30) * 1000 : null;
      const source = {
        id: 'netease-' + (trial ? 'trial-' : '') + (level || String(count(row.br) || br)),
        label: labelBase + (trial ? ' · 试听' : ''), url,
        mimeType: mimeFor(row.type || row.encodeType, url),
        expiresAt, headers: { Referer: BASE + '/' },
      };
      if (trial) {
        source.trial = true;
        const start = Number(trialInfo.start), end = Number(trialInfo.end);
        if (Number.isFinite(start) && start >= 0) {
          source.trialStartMs = Math.round(start * 1000);
          source.clipStartMs = source.trialStartMs;
          source.lyricOffsetMs = source.trialStartMs;
        }
        if (Number.isFinite(end) && end > 0) {
          source.trialEndMs = Math.round(end * 1000);
          source.clipEndMs = source.trialEndMs;
        }
      }
      return source;
    };
    // 首选音质 + 标准音质两条线路（宿主可切换/省流量）；首选无地址时标准档兜底。
    const brs = quality.br === QUALITY_BR.standard
      ? [quality.br] : [quality.br, QUALITY_BR.standard];
    const fetched = await Promise.all(brs.map((br) => fetchSource(br).catch((error) => {
      if (error && error.code === 'CANCELLED') throw error;
      return null;
    })));
    const sources = [];
    const seenSource = new Set();
    for (const source of fetched) {
      if (!source || seenSource.has(source.id)) continue;
      seenSource.add(source.id);
      sources.push(source);
    }
    if (!sources.length) {
      const result = {
        kind: 'audio', sources: [], previewOnly: true,
        notice: '该歌曲暂无可用的官方播放地址，可能受版权、会员、地区或登录状态限制。',
      };
      const fallback = oneLine([input.title, input.artist].filter(Boolean).join(' '), 100);
      if (fallback) result.fallbackQuery = fallback;
      return result;
    }
    const result = { kind: 'audio', sources };
    if (sources[0].trial) {
      result.notice = '当前为官方提供的试听片段；完整歌曲需要相应版权或会员权限，请在网易云音乐官方渠道收听。';
    }
    return result;
  }
  // ---------- 评论 ----------
  function authorName(user) {
    if (typeof user === 'string') return oneLine(user, 120) || '网易云音乐用户';
    return oneLine((user && (user.nickname || user.name)) || '', 120) || '网易云音乐用户';
  }
  function mapReview(row, { asReply = false, parentId = '' } = {}) {
    const time = count(row.time);
    const id = String(row.commentId == null ? row.id : row.commentId);
    const parent = row.parentCommentId && Number(row.parentCommentId) > 0 ? String(row.parentCommentId) : '';
    const replied = Array.isArray(row.beReplied) ? row.beReplied.find((r) => r && text(r.content)) : null;
    const review = {
      id, author: authorName(row.user), content: text(row.content, 65536),
      ...(imageUrl(row.user && row.user.avatarUrl) ? { avatar: imageUrl(row.user.avatarUrl) } : {}),
      ...(time ? { createdAt: isoTime(time) } : {}),
      ...(row.timeStr ? { date: oneLine(row.timeStr, 40), timeLabel: oneLine(row.timeStr, 40) } : {}),
      likeCount: count(row.likedCount), liked: row.liked === true,
    };
    if (parent) review.parentId = parent;
    if (asReply) {
      if (parentId) review.parentId = parentId;
      if (replied) review.replyToAuthor = authorName(replied.user);
      else if (parent) review.replyToAuthor = '网易云音乐用户';
    } else {
      if (!parent) review.threadId = id;
      if (replied) review.replyToAuthor = authorName(replied.user);
    }
    if (replied) review.quote = text(replied.content, 300);
    if (row.replyCount != null) review.replyCount = count(row.replyCount);
    return review;
  }
  function mapComment(row) {
    const reply = Array.isArray(row.beReplied) && row.beReplied.find((r) => r && text(r.content));
    const result = {
      id: String(row.commentId == null ? row.id : row.commentId), author: authorName(row.user),
      content: text(row.content, 4096), likedCount: count(row.likedCount), liked: row.liked === true,
    };
    if (row.timeStr) result.timeLabel = oneLine(row.timeStr, 40);
    else if (row.time) result.timeLabel = dateLabel(row.time);
    if (reply) { result.replyAuthor = authorName(reply.user); result.replyContent = text(reply.content, 500); }
    return result;
  }
  async function rawComments(tid, limit, offset) {
    return api('/api/v1/resource/comments/R_SO_4_' + encodeURIComponent(tid) + '?' + form({ limit, offset }));
  }
  async function comments(input) {
    const pageNo = positiveInt(input.page == null ? 1 : input.page);
    const tid = trackIdFor(input);
    const offset = (pageNo - 1) * COMMENT_PAGE;
    const data = await rawComments(tid, COMMENT_PAGE, offset);
    const rows = Array.isArray(data.comments) ? data.comments.slice(0, COMMENT_PAGE) : [];
    const total = count(data.total);
    const more = data.more === true || (!!total && offset + rows.length < total);
    return { items: dedupeById(rows.filter((row) => row && text(row.content).trim()).map(mapComment)), nextPage: more ? pageNo + 1 : null, hasMore: more };
  }
  async function commentSummary(input) {
    const tid = trackIdFor(input);
    const data = await rawComments(tid, 1, 0);
    const hot = Array.isArray(data.hotComments) ? data.hotComments[0] : null;
    const result = { chapterCount: count(data.total) };
    if (hot) result.hotTeaser = { author: authorName(hot.user), content: text(hot.content, 300), likeCount: count(hot.likedCount) };
    return result;
  }
  async function reviews(input) {
    const pageNo = positiveInt(input.page);
    const tid = trackIdFor(input);
    if (input.threadId) {
      const parentId = text(input.threadId).replace(/^net:[^:]+:/, '');
      if (!/^\d+$/.test(parentId)) throw host.error('BAD_INPUT', '无效的评论线程 ID');
      // 楼层接口只有 time 游标、无状态分页时用递增窗口换取确定性分页：
      // 第 N 页拉取前 N*COMMENT_PAGE 条再切片，上限 500 条，超出后不再翻页。
      const windowSize = Math.min(500, pageNo * COMMENT_PAGE);
      const body = await api('/api/resource/comment/floor/get', {
        weapi: true, data: { parentCommentId: parentId, threadId: 'R_SO_4_' + tid, time: -1, limit: windowSize },
      });
      const payload = body.data && typeof body.data === 'object' ? body.data : body;
      let rows = payload.comments || body.comments || [];
      if (!Array.isArray(rows) && payload.data && Array.isArray(payload.data.comments)) rows = payload.data.comments;
      if (!Array.isArray(rows)) rows = [];
      const usable = rows.filter((row) => row && text(row.content).trim());
      const offset = (pageNo - 1) * COMMENT_PAGE;
      const items = dedupeById(usable.slice(offset, offset + COMMENT_PAGE)
        .map((row) => mapReview(row, { asReply: true, parentId })));
      const total = count(payload.total != null ? payload.total : body.total);
      const fetchedAll = usable.length < windowSize;
      const hasMore = !fetchedAll && windowSize < 500 && (!total || offset + COMMENT_PAGE < total);
      return { items, nextPage: hasMore ? pageNo + 1 : null, ...(total ? { totalCount: total } : {}) };
    }
    const offset = (pageNo - 1) * COMMENT_PAGE;
    const data = await rawComments(tid, COMMENT_PAGE, offset);
    const sort = text(input.sort).toLowerCase();
    const hotFirst = (sort === 'hot' || sort === 'popular') && pageNo === 1
      && Array.isArray(data.hotComments) && data.hotComments.length > 0;
    const rows = hotFirst
      ? data.hotComments.slice(0, COMMENT_PAGE)
      : (Array.isArray(data.comments) ? data.comments.slice(0, COMMENT_PAGE) : []);
    const total = count(data.total);
    const more = data.more === true || (!!total && offset + COMMENT_PAGE < total);
    // The public hot-comment feed interleaves selected replies with top-level
    // comments (and a reply can even precede its parent because it is liked
    // more). Present clean top-level reviews and nest the replies we received
    // under their parent instead of showing orphan replies as root reviews.
    const items = [];
    const byId = new Map();
    const repliesByParent = new Map();
    for (const row of rows) {
      if (!row || Number(row.parentCommentId) > 0 || !text(row.content).trim()) continue;
      const review = mapReview(row);
      if (byId.has(review.id)) continue;
      items.push(review);
      byId.set(review.id, review);
    }
    for (const row of rows) {
      if (!row || !(Number(row.parentCommentId) > 0) || !text(row.content).trim()) continue;
      const parentId = String(row.parentCommentId);
      const reply = mapReview(row, { asReply: true, parentId });
      if (!repliesByParent.has(parentId)) repliesByParent.set(parentId, []);
      repliesByParent.get(parentId).push(reply);
    }
    for (const review of items) {
      const replies = repliesByParent.get(review.id);
      if (!replies || !replies.length) continue;
      review.replies = dedupeById(replies);
      if (!(count(review.replyCount) > 0)) review.replyCount = replies.length;
    }
    return { items, nextPage: more ? pageNo + 1 : null, ...(total ? { totalCount: total } : {}) };
  }
  async function postReview(input) {
    await requireMe();
    const tid = trackIdFor(input);
    const content = text(input.content).trim();
    if (!content) throw host.error('BAD_INPUT', '评论内容不能为空');
    if (content.length > 140) throw host.error('BAD_INPUT', '网易云音乐单条评论最多 140 个字符');
    const threadId = 'R_SO_4_' + tid;
    const replyTarget = input.replyToId || input.parentId || (input.threadId && /^\d+$/.test(text(input.threadId)) ? input.threadId : '');
    if (replyTarget) {
      await api('/api/resource/comments/reply', { weapi: true, data: { threadId, commentId: String(replyTarget), content } });
      return { ok: true, message: '回复已发布' };
    }
    await api('/api/resource/comments/add', { weapi: true, data: { threadId, content } });
    return { ok: true, message: '评论已发布' };
  }
  async function likeReview(input) {
    await requireMe();
    const tid = trackIdFor(input);
    const commentId = text(input.reviewId).trim();
    if (!/^\d+$/.test(commentId)) throw host.error('BAD_INPUT', '无效的评论 ID');
    await api(input.liked === true ? '/api/v1/comment/like' : '/api/v1/comment/unlike', {
      weapi: true, data: { threadId: 'R_SO_4_' + tid, commentId },
    });
    return { ok: true, message: input.liked === true ? '已点赞这条评论' : '已取消点赞' };
  }

  // ---------- 账号：我的歌单、我喜欢的音乐 ----------
  async function userPlaylists(force = false) {
    const me = await requireMe();
    if (force) cache.delete('playlists:' + me.uid);
    return cached('playlists:' + me.uid, 60000, async () => {
      const body = await api('/api/user/playlist', {
        weapi: true, data: { uid: me.uid, limit: 1000, offset: 0, includeVideo: true },
      });
      const rows = Array.isArray(body.playlist) ? body.playlist : (Array.isArray(body.playlists) ? body.playlists : []);
      return rows.filter((p) => p && p.id != null);
    });
  }
  async function likedSet(force = false) {
    const me = await requireMe();
    if (force) cache.delete('liked:' + me.uid);
    return cached('liked:' + me.uid, 45000, async () => {
      const body = await api('/api/song/like/get', { weapi: true, data: { uid: me.uid } });
      const ids = Array.isArray(body.ids) ? body.ids : [];
      return new Set(ids.map((id) => String(id)));
    });
  }
  function playlistSubtitle(row) {
    const creator = oneLine((row.creator && (row.creator.nickname || row.creator.name)) || '', 80);
    const countText = count(row.trackCount) + ' 首歌曲';
    return [creator, countText].filter(Boolean).join(' · ').slice(0, 160);
  }
  function isFavoritePlaylist(row) { return Number(row.specialType) === 5; }
  async function accountCollections(input = {}) {
    const me = await requireMe();
    const rows = await userPlaylists();
    const target = input.trackId ? tryTrackId(input.trackId) : tryTrackId(input.itemId);
    let liked = null;
    if (target) {
      try { liked = await likedSet(); } catch (error) { if (error && error.code === 'AUTH_REQUIRED') throw error; }
    }
    const collections = [];
    const ordered = dedupeById(rows.filter((row) => validRowId(row)).map((row) => ({ ...row, id: validRowId(row) })))
      .sort((a, b) => {
        const rank = (r) => isFavoritePlaylist(r) ? 0 : (String(r.userId) === String(me.uid) && !r.subscribed ? 1 : 2);
        return rank(a) - rank(b);
      }).slice(0, 128);
    // /api/user/playlist 通常不带 trackIds，containsItem 需按歌单详情核对；
    // 只查可写歌单、并发上限 6，详情走 playlistData 缓存。trackIds 不完整
    // 且未命中时不下结论（省略 containsItem），避免误报未添加。
    const containsById = new Map();
    if (target) {
      const writable = ordered.filter((row) => !isFavoritePlaylist(row)
        && String(row.userId == null ? '' : row.userId) === String(me.uid) && !row.subscribed);
      for (let i = 0; i < writable.length; i += 6) {
        await Promise.all(writable.slice(i, i + 6).map(async (row) => {
          try {
            const detail = await playlistData(row.id);
            const ids = Array.isArray(detail.trackIds)
              ? detail.trackIds.map((v) => String(v && typeof v === 'object' ? v.id : v)) : [];
            if (ids.includes(String(target))) containsById.set(row.id, true);
            else if (ids.length >= count(detail.trackCount || row.trackCount)) containsById.set(row.id, false);
          } catch (error) {
            if (error && error.code === 'CANCELLED') throw error;
          }
        }));
      }
    }
    for (const row of ordered) {
      const favorite = isFavoritePlaylist(row);
      let contains;
      if (target) {
        if (favorite && liked) contains = liked.has(String(target));
        else if (containsById.has(row.id)) contains = containsById.get(row.id);
      }
      const own = String(row.userId == null ? '' : row.userId) === String(me.uid);
      const entry = {
        id: String(row.id), title: oneLine(row.name, 80) || '未命名歌单',
        subtitle: playlistSubtitle(row), count: count(row.trackCount),
        kind: favorite ? 'favorite' : 'playlist', writable: own && !row.subscribed,
      };
      if (contains !== undefined) entry.containsItem = contains;
      collections.push(entry);
    }
    return { collections, canCreate: true };
  }
  async function mutateCollection(input) {
    const me = await requireMe();
    if (input.action === 'create') {
      const title = oneLine(input.title, 81);
      if (!title) throw host.error('BAD_INPUT', '请输入新歌单的名称');
      if ([...title].length > 80) throw host.error('BAD_INPUT', '新歌单名称不能超过 80 个字符');
      const body = await api('/api/playlist/create', { weapi: true, data: { name: title, privacy: '0', type: 'NORMAL' } });
      const newId = body.id || (body.playlist && body.playlist.id);
      if (newId == null) throw host.error('SOURCE_ERROR', '歌单创建成功但网易云音乐未返回歌单 ID');
      cache.delete('playlists:' + me.uid);
      const rawCreate = [
        ...(Array.isArray(input.trackIds) ? input.trackIds : []),
        ...(Array.isArray(input.itemIds) ? input.itemIds : []),
        ...(input.trackId != null ? [input.trackId] : []),
        ...(input.itemId != null ? [input.itemId] : []),
      ];
      const createIds = [...new Set(rawCreate.map(tryTrackId).filter(Boolean))];
      if (createIds.length) {
        await api('/api/playlist/track/add', {
          weapi: true, data: { id: String(newId), tracks: JSON.stringify(createIds.map((id) => ({ type: 3, id }))) },
        });
        cache.delete('playlist:' + String(newId));
        return { ok: true, collectionId: String(newId), message: '歌单已创建并添加歌曲' };
      }
      return { ok: true, collectionId: String(newId), message: '歌单已创建' };
    }
    if (input.action !== 'add' && input.action !== 'remove') throw host.error('BAD_INPUT', '未知的歌单操作');
    const pid = text(input.collectionId).trim();
    if (!/^\d+$/.test(pid)) throw host.error('BAD_INPUT', '无效的歌单 ID');
    const raw = [
      ...(Array.isArray(input.trackIds) ? input.trackIds : []),
      ...(Array.isArray(input.itemIds) ? input.itemIds : []),
      ...(input.trackId != null ? [input.trackId] : []),
      ...(input.itemId != null ? [input.itemId] : []),
    ];
    const ids = [...new Set(raw.map(tryTrackId).filter(Boolean))];
    if (!ids.length) throw host.error('BAD_INPUT', '请选择要操作的歌曲');
    const rows = await userPlaylists();
    const target = rows.find((row) => String(row.id) === pid);
    if (!target) throw host.error('NOT_FOUND', '找不到该歌单，可能已删除或无权访问');
    if (String(target.userId == null ? '' : target.userId) !== String(me.uid) || target.subscribed) {
      throw host.error('ACCESS_DENIED', '只能修改自己创建的歌单');
    }
    const add = input.action === 'add';
    if (isFavoritePlaylist(target)) {
      try {
        for (const trackId of ids) {
          await api('/api/radio/like', { weapi: true, data: { alg: 'itembased', trackId, like: add, time: '3' } });
        }
      } finally {
        cache.delete('liked:' + me.uid);
        cache.delete('playlists:' + me.uid);
      }
      return { ok: true, message: add ? '已添加到我喜欢的音乐' : '已从我喜欢的音乐中移除' };
    }
    const path = add ? '/api/playlist/track/add' : '/api/playlist/track/delete';
    await api(path, {
      weapi: true, data: { id: pid, tracks: JSON.stringify(ids.map((id) => ({ type: 3, id }))) },
    });
    cache.delete('playlists:' + me.uid);
    cache.delete('playlist:' + pid);
    for (const key of [...cache.keys()]) if (key.startsWith('tracks:')) cache.delete(key);
    return { ok: true, message: add ? '已添加到歌单' : '已从歌单中移除' };
  }

  async function userSubscribedAlbums(force = false) {
    const me = await requireMe();
    if (force) cache.delete('subAlbums:' + me.uid);
    try {
      return await cached('subAlbums:' + me.uid, 60000, async () => {
        const body = await api('/api/album/sublist?limit=1000&offset=0');
        const rows = Array.isArray(body.sub) ? body.sub : [];
        return rows.map((r) => (r && r.album && typeof r.album === 'object' ? r.album : r)).filter((r) => r && r.id != null);
      });
    } catch (error) {
      if (error && (error.code === 'AUTH_REQUIRED' || error.code === 'CANCELLED')) throw error;
      return [];
    }
  }
  async function library({ page }) {
    await requireMe();
    const pageNo = positiveInt(page);
    const rows = await userPlaylists();
    let albums = [];
    try { albums = await userSubscribedAlbums(); } catch { albums = []; }
    const offset = (pageNo - 1) * PAGE_SIZE;
    const combined = dedupeById(mapRows(rows, (row) => mapPlaylistItem(row, false)).concat(mapRows(albums, mapAlbumItem)));
    const slice = combined.slice(offset, offset + PAGE_SIZE);
    return { items: slice, nextPage: offset + PAGE_SIZE < combined.length ? pageNo + 1 : null };
  }
  async function addToLibrary(input) {
    return setLibraryMembership(input, true);
  }
  async function removeFromLibrary(input) {
    return setLibraryMembership(input, false);
  }
  async function setLibraryMembership(input, active) {
    await requireMe();
    const { type, id } = parseItemId(input && input.itemId);
    if (type === 'playlist' || type === 'chart') {
      await api(active ? '/api/playlist/subscribe' : '/api/playlist/unsubscribe', { weapi: true, data: { pid: id } });
      const me = await getMe();
      if (me) cache.delete('playlists:' + me.uid);
      cache.delete('playlist:' + id);
      return { ok: true, message: active ? '已收藏歌单，可在收藏/我的歌单中查看' : '已取消收藏歌单' };
    }
    if (type === 'album') {
      await api(active ? '/api/album/sub' : '/api/album/unsub', { weapi: true, data: { id } });
      const me = await getMe();
      if (me) cache.delete('subAlbums:' + me.uid);
      return { ok: true, message: active ? '已收藏专辑，可在收藏中查看' : '已取消收藏专辑' };
    }
    if (type === 'track') {
      await api('/api/radio/like', { weapi: true, data: { alg: 'itembased', trackId: id, like: active, time: '3' } });
      const me = await getMe();
      if (me) { cache.delete('liked:' + me.uid); cache.delete('playlists:' + me.uid); }
      return { ok: true, message: active ? '已添加到我喜欢的音乐' : '已取消喜欢' };
    }
    if (type === 'artist') {
      await api(active ? '/api/artist/sub' : '/api/artist/unsub', {
        weapi: true, data: { id, artistId: id, artistIds: JSON.stringify([Number(id)]) },
      });
      return { ok: true, message: active ? '已关注歌手' : '已取消关注歌手' };
    }
    if (type === 'dj') {
      await api(active ? '/api/djradio/sub' : '/api/djradio/unsub', { weapi: true, data: { rid: id, id } });
      return { ok: true, message: active ? '已订阅电台' : '已取消订阅电台' };
    }
    throw host.error('BAD_INPUT', '该类型暂不支持收藏到远端歌单');
  }

  // ---------- 条目动作 ----------
  async function itemActions(input) {
    if (input.media && input.media !== 'audio') return { actions: [] };
    let tid;
    try { tid = trackIdFor(input); } catch {
      let parsed = null;
      try { parsed = parseItemId(input.itemId); } catch { return { actions: [] }; }
      const label = parsed.type === 'artist' ? '关注歌手'
        : parsed.type === 'dj' ? '订阅电台'
        : parsed.type === 'album' ? '收藏专辑' : '收藏歌单';
      return { actions: [{ id: 'toggleLibrary', label, icon: 'bookmark', requiresAuth: true }] };
    }
    let me = null;
    try { me = await getMe(); } catch (error) { if (error && error.code === 'AUTH_REQUIRED') me = null; else throw error; }
    if (!me) {
      return { actions: [
        { id: 'toggleLike', label: '喜欢这首歌', icon: 'heart', requiresAuth: true },
        { id: 'addToPlaylist', label: '添加到歌单', icon: 'playlist', requiresAuth: true },
      ] };
    }
    let liked = false;
    try { liked = (await likedSet()).has(String(tid)); } catch (error) { if (error && error.code === 'AUTH_REQUIRED') throw error; }
    const actions = [{
      id: 'toggleLike', label: liked ? '取消喜欢' : '喜欢这首歌',
      subtitle: liked ? '已在我喜欢的音乐中' : '添加到我喜欢的音乐',
      icon: liked ? 'heartFilled' : 'heart', active: liked, requiresAuth: true,
    }];
    let rows = [];
    try { rows = await userPlaylists(); } catch (error) { if (error && error.code === 'AUTH_REQUIRED') throw error; }
    const owned = rows.filter((row) => String(row.userId == null ? '' : row.userId) === String(me.uid) && !row.subscribed).slice(0, 64);
    if (owned.length) {
      actions.push({
        id: 'addToPlaylist', label: '添加到歌单', icon: 'playlist', requiresAuth: true,
        picker: {
          title: '选择要添加到的歌单', multiSelect: false,
          options: owned.map((row) => ({
            id: String(row.id), label: oneLine(row.name, 80) || '未命名歌单',
            subtitle: playlistSubtitle(row),
          })),
        },
      });
    } else {
      actions.push({ id: 'addToPlaylist', label: '添加到歌单', subtitle: '请先创建一个歌单', icon: 'playlist', requiresAuth: true, disabled: true });
    }
    return { actions };
  }
  async function runItemAction(input) {
    if (input.media && input.media !== 'audio') throw host.error('BAD_INPUT', '仅支持歌曲操作');
    if (input.actionId === 'toggleLibrary') {
      const result = await setLibraryMembership(input, true);
      return { ok: true, active: true, message: result.message };
    }
    const tid = trackIdFor(input);
    const me = await requireMe();
    if (input.actionId === 'toggleLike') {
      const set = new Set(await likedSet(true));
      const next = !set.has(String(tid));
      await api('/api/radio/like', { weapi: true, data: { alg: 'itembased', trackId: tid, like: next, time: '3' } });
      cache.delete('liked:' + me.uid);
      cache.delete('playlists:' + me.uid);
      return { ok: true, active: next, message: next ? '已添加到我喜欢的音乐' : '已取消喜欢' };
    }
    if (input.actionId === 'addToPlaylist') {
      const selected = Array.isArray(input.selectedOptionIds) ? input.selectedOptionIds[0] : '';
      if (!selected) throw host.error('BAD_INPUT', '请选择一个目标歌单');
      const result = await mutateCollection({ collectionId: String(selected), action: 'add', media: 'audio', trackIds: [String(tid)] });
      return { ok: true, active: true, message: result.message || '已添加到歌单' };
    }
    throw host.error('BAD_INPUT', '未知的条目操作');
  }

  // ---------- 账号资料、相似歌曲、设置 ----------
  async function accountProfile() {
    let me;
    try { me = await getMe(); } catch (error) { if (error && error.code === 'AUTH_REQUIRED') return { signedIn: false }; throw error; }
    if (!me) return { signedIn: false };
    const p = me.profile, a = me.account;
    const vipType = Number(p.vipType || a.vipType) || 0;
    const result = {
      displayName: oneLine(p.nickname || a.nickName || a.userName || SOURCE + '用户', 80),
      handle: me.uid, signedIn: true, vipActive: vipType > 0,
      tierLabel: vipType > 0 ? '黑胶会员' : '网易云音乐用户',
    };
    const avatar = imageUrl(p.avatarUrl);
    if (avatar) result.avatarUrl = avatar;
    const expireMs = Number(p.vipExpire || a.vipExpire || 0);
    if (vipType > 0 && Number.isFinite(expireMs) && expireMs > 0) {
      const iso = isoTime(expireMs > 100000000000 ? expireMs : expireMs * 1000);
      if (iso) result.vipExpiresAt = iso;
    }
    return result;
  }

  async function related(input) {
    const pageNo = positiveInt(input.page);
    const { type, id } = parseItemId(input.itemId);
    const offset = (pageNo - 1) * PAGE_SIZE;
    if (type === 'artist' || type === 'album') {
      let artistId = id;
      let excludeAlbumId = '';
      if (type === 'album') {
        const data = await albumData(id);
        const entries = artistEntries(data.album);
        if (!entries.length || !entries[0].id) return { items: [], nextPage: null };
        artistId = entries[0].id;
        excludeAlbumId = id;
      }
      const artist = await artistData(artistId).catch((error) => {
        if (error && error.code === 'CANCELLED') throw error;
        return null;
      });
      const query = artist ? oneLine(artist.name, 80) : '';
      if (!query) return { items: [], nextPage: null };
      const body = await api('/api/cloudsearch/pc?' + form({
        s: query, type: TYPE_CODE.album, limit: PAGE_SIZE, offset,
      }));
      const rows = (body.result && Array.isArray(body.result.albums) ? body.result.albums : [])
        .filter((row) => String(row.id) !== excludeAlbumId)
        .filter((row) => {
          const entries = artistEntries(row);
          return !entries.length || entries.some((a) => a.id === artistId);
        });
      const total = count(body.result && body.result.albumCount);
      const nextPage = total ? (offset + PAGE_SIZE < total ? pageNo + 1 : null)
        : (rows.length >= PAGE_SIZE ? pageNo + 1 : null);
      return { items: mapRows(rows.slice(0, PAGE_SIZE), mapAlbumItem), nextPage };
    }
    if (type === 'playlist' || type === 'chart') {
      const playlist = await playlistData(id);
      const tag = Array.isArray(playlist.tags) && playlist.tags.length
        ? oneLine(playlist.tags[0], 32) : '';
      if (tag) {
        const body = await api('/api/playlist/list?order=hot&cat=' + encodeURIComponent(tag)
          + '&limit=' + PAGE_SIZE + '&offset=' + offset);
        const rows = (Array.isArray(body.playlists) ? body.playlists : [])
          .filter((row) => String(row.id) !== id).slice(0, PAGE_SIZE);
        const more = rows.length >= PAGE_SIZE && body.more !== false;
        return { items: mapRows(rows, (row) => mapPlaylistItem(row, false)), nextPage: more ? pageNo + 1 : null };
      }
      return { items: [], nextPage: null };
    }
    if (type !== 'track') return { items: [], nextPage: null };
    const body = await api('/api/v1/discovery/simiSong', {
      weapi: true, data: { songid: id, limit: PAGE_SIZE, offset },
    });
    let rows = Array.isArray(body.songs) ? body.songs.slice(0, PAGE_SIZE) : [];
    if (!rows.length) {
      // 无相似歌曲时回退到同歌手热门，并按页继续翻页而不是只给第一页。
      try {
        const own = (await fetchTracks([id])).find((row) => String(row.id) === id);
        const primary = own ? artistEntries(own)[0] : null;
        if (primary && primary.id) {
          const hot = await api('/api/v1/artist/songs?id=' + encodeURIComponent(primary.id)
            + '&order=hot&offset=' + offset + '&limit=' + (PAGE_SIZE + 1));
          rows = (Array.isArray(hot.songs) ? hot.songs : [])
            .filter((row) => String(row.id) !== id).slice(0, PAGE_SIZE);
          return { items: mapRows(rows, mapTrackItem), nextPage: rows.length >= PAGE_SIZE ? pageNo + 1 : null };
        }
      } catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        rows = [];
      }
    }
    const nextPage = body.more === false ? null
      : (rows.length >= PAGE_SIZE || count(body.total) > offset + rows.length ? pageNo + 1 : null);
    return { items: mapRows(rows, mapTrackItem), nextPage };
  }
  // Orbis 原生喜欢按钮：只同步官方账号的“我喜欢的音乐”，不做本地伪造状态。
  async function syncAccountState(input = {}) {
    if (input.event !== 'favorite' || (input.media && input.media !== 'audio')) {
      return { ok: true, synced: false, message: '该状态无需同步到网易云音乐' };
    }
    const tid = trackIdFor(input);
    if (typeof input.active !== 'boolean') throw host.error('BAD_INPUT', '缺少喜欢状态');
    const me = await requireMe();
    const set = await likedSet(true);
    if (set.has(String(tid)) === input.active) {
      return { ok: true, synced: true, message: '喜欢状态已同步' };
    }
    await api('/api/radio/like', {
      weapi: true,
      data: { alg: 'itembased', trackId: tid, like: input.active, time: '3' },
    });
    cache.delete('liked:' + me.uid);
    cache.delete('playlists:' + me.uid);
    return { ok: true, synced: true, message: input.active ? '已添加到我喜欢的音乐' : '已取消喜欢' };
  }

  async function checkIn() {
    await requireMe();
    try {
      await api('/api/point/dailyTask', { weapi: true, data: { type: 0 } });
      return { ok: true, message: '云贝签到成功' };
    } catch (error) {
      if (error && error.code === 'CANCELLED') throw error;
      const message = oneLine(error && error.message, 120);
      if (/已签到|重复|already/i.test(message)) return { ok: true, message: '今天已经签到过了' };
      throw error;
    }
  }

  async function settings() {
    return {
      items: [
        {
          key: 'channel', title: '发现频道', type: 'radio', role: 'line', defaultValue: 'chart',
          description: '在发现页顶部频道栏切换推荐、排行榜、分类歌单、新碟上架、新歌速递、私人 FM 或播客电台。',
          options: DISCOVER_CHANNELS,
        },
        {
          key: 'quality', title: '播放音质', type: 'radio', defaultValue: 'exhigh',
          description: '向网易云音乐请求官方播放接口可提供的音质；实际音质受歌曲版权、账号会员权益和来源接口限制。',
          options: {
            standard: '标准 128K', higher: '较高 192K', exhigh: '高品质 320K',
            lossless: '无损 FLAC', hires: 'Hi-Res 无损',
          },
        },
      ],
    };
  }

  return {
    search, latest, filters, settings, detail, chapters, resolve, lyrics,
    comments, commentSummary, reviews, postReview, likeReview,
    loginUi, login, qrLoginStart, qrLoginPoll, logout, profile, accountProfile,
    accountCollections, mutateCollection, library, addToLibrary, removeFromLibrary, itemActions, runItemAction,
    syncAccountState, related, checkIn,
  };
}
