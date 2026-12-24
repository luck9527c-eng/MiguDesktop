import { HOME_URL } from './defaults';

export type UrlKind = 'migu-internal' | 'auth-popup' | 'external' | 'unsafe';

export type UrlAction = 'navigate-main' | 'open-auth-popup' | 'open-external' | 'block';

export interface UrlDecision {
  kind: UrlKind;
  action: UrlAction;
  url: string;
  hostname: string;
  protocol: string;
}

/**
 * Known official Migu / carrier / third-party SSO hosts. Matching is done on a
 * hostname boundary (exact host or any subdomain), never with substring tests.
 */
const AUTH_HOSTS = [
  'passport.migu.cn',
  'cmpassport.com',
  '10086.cn',
  'open.weixin.qq.com',
  'wx.qq.com',
  'graph.qq.com',
  'xui.ptlogin2.qq.com',
  'ssl.ptlogin2.qq.com',
  'ptlogin2.qq.com',
  'api.weibo.com',
  'open.weibo.cn',
  'auth.alipay.com',
  'openauth.alipay.com',
  'login.taobao.com',
  'oauth.taobao.com',
] as const;

const MIGU_ROOT_DOMAIN = 'migu.cn';
const MIGU_V5_HOST = 'music.migu.cn';
const DOWNLOAD_CLIENT_ROUTE = '/download/client';

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, '');
}

function hostMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function isAuthPopupHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  return AUTH_HOSTS.some((domain) => hostMatches(host, domain));
}

export function isMiguHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  return hostMatches(host, MIGU_ROOT_DOMAIN);
}

/**
 * Official Migu SSO callback relays used by passport.migu.cn after password
 * login before redirecting back to music.migu.cn/v5/.
 */
const AUTH_RELAY_HOSTS = new Set(['y.migu.cn', 'music.migu.cn']);

export function isMiguAuthRelayUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port !== '') return false;
    return (
      AUTH_RELAY_HOSTS.has(normalizeHostname(parsed.hostname)) &&
      (parsed.pathname === '/app/v3/p/api/auth' ||
        parsed.pathname.startsWith('/app/v3/p/api/auth/'))
    );
  } catch {
    return false;
  }
}

function isDownloadClientRoute(rawRoute: string, allowV5Prefix = false): boolean {
  let route = rawRoute.trim();
  if (!route) return false;
  try {
    route = decodeURIComponent(route);
  } catch {
    // Keep the original route when it contains malformed percent escapes.
  }
  const cutoff = route.search(/[?#]/);
  if (cutoff !== -1) route = route.slice(0, cutoff);
  if (!route.startsWith('/')) route = `/${route}`;
  let normalized = route
    .replace(/\/+/g, '/')
    .toLowerCase()
    .replace(/\/+$/, '');
  if (allowV5Prefix) {
    if (normalized === '/v5') {
      normalized = '';
    } else if (normalized.startsWith('/v5/')) {
      normalized = normalized.slice(3);
    }
  }
  return (
    normalized === DOWNLOAD_CLIENT_ROUTE ||
    normalized.startsWith(`${DOWNLOAD_CLIENT_ROUTE}/`)
  );
}

function isAllowedAuthPopupUrl(parsed: URL, hostname: string): boolean {
  if (parsed.protocol.toLowerCase() !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.port !== '') return false;
  return isAuthPopupHost(hostname);
}

/**
 * Only the migrated v5 SPA is allowed to replace the Main Window in place.
 * Other `*.migu.cn` sites/pages (h5.nf, kf, pbs, www, v3, auxiliaries) are
 * standalone pages and must open in the system browser instead.
 */
function isAllowedV5SpaUrl(parsed: URL): boolean {
  if (parsed.username || parsed.password || parsed.port !== '') return false;
  if (normalizeHostname(parsed.hostname) !== MIGU_V5_HOST) return false;

  const pathname = parsed.pathname;
  if (
    pathname !== '/' &&
    pathname !== '/v5' &&
    !pathname.startsWith('/v5/')
  ) {
    return false;
  }

  // The download-client landing page is intentionally excluded from the clean
  // in-app SPA experience, both as a hash route and as a direct path.
  if (isDownloadClientRoute(pathname)) return false;
  let decodedPath = pathname;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    // Keep the raw pathname when percent escapes are malformed.
  }
  const normalizedPath = decodedPath
    .replace(/\/+/g, '/')
    .toLowerCase()
    .replace(/\/+$/, '');
  if (
    normalizedPath === `/v5${DOWNLOAD_CLIENT_ROUTE}` ||
    normalizedPath.startsWith(`/v5${DOWNLOAD_CLIENT_ROUTE}/`)
  ) {
    return false;
  }
  if (parsed.hash) {
    const hashRoute = parsed.hash.startsWith('#')
      ? parsed.hash.slice(1)
      : parsed.hash;
    if (hashRoute && isDownloadClientRoute(hashRoute, true)) return false;
  }

  return true;
}

function actionForKind(kind: UrlKind): UrlAction {
  switch (kind) {
    case 'auth-popup':
      return 'open-auth-popup';
    case 'migu-internal':
      return 'navigate-main';
    case 'external':
      return 'open-external';
    default:
      return 'block';
  }
}

/**
 * Classify a URL opened by the official Migu web application.
 *
 * Only http(s) URLs can ever be allowed; file:, javascript:, data: and other
 * protocol handlers are rejected as unsafe. Auth/SSO hosts take precedence over
 * the generic *.migu.cn rule so passport.migu.cn opens in a popup.
 *
 * `migu-internal` is intentionally limited to the music.migu.cn v5 SPA entry
 * and routes, excluding the download-client page. Every other Migu host/page is
 * classified as `external` so it opens in the system browser without hijacking
 * the Main Window.
 */
export function classifyUrl(rawUrl: string, baseUrl: string = HOME_URL): UrlDecision {
  const fallbackBase = baseUrl || HOME_URL;
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) {
    return { kind: 'unsafe', action: 'block', url: '', hostname: '', protocol: '' };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw, fallbackBase);
  } catch {
    return { kind: 'unsafe', action: 'block', url: raw, hostname: '', protocol: '' };
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = normalizeHostname(parsed.hostname);
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { kind: 'unsafe', action: 'block', url: parsed.href, hostname, protocol };
  }
  if (!hostname) {
    return { kind: 'unsafe', action: 'block', url: parsed.href, hostname, protocol };
  }

  let kind: UrlKind;
  if (isAllowedAuthPopupUrl(parsed, hostname)) {
    kind = 'auth-popup';
  } else if (isAllowedV5SpaUrl(parsed)) {
    kind = 'migu-internal';
  } else {
    kind = 'external';
  }

  return { kind, action: actionForKind(kind), url: parsed.href, hostname, protocol };
}
