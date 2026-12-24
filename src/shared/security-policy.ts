import { isMiguHost } from './url-policy';

export const MAX_LYRICS_BYTES = 300 * 1024;
export const MAX_LYRICS_RAW_BYTES = 200 * 1024;
export const MAX_LYRICS_REDIRECTS = 3;

const MUSIC_V5_HOST = 'music.migu.cn';

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * Only the official HTTPS v5 main document is trusted for low-risk browser
 * permissions. Requiring the caller to verify both the requesting frame URL
 * and the top-level WebContents URL prevents a third-party iframe from
 * inheriting the host page's permission grant.
 */
export function isAllowedMusicPageUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port !== '') return false;
    return normalizeHostname(parsed.hostname) === MUSIC_V5_HOST;
  } catch {
    return false;
  }
}

export function isAllowedBridgePageHostname(hostname: string): boolean {
  return normalizeHostname(hostname) === MUSIC_V5_HOST;
}

export function isAllowedMainWindowPermission(
  permission: string,
  requestingUrl: unknown,
  pageUrl: unknown,
): boolean {
  if (permission !== 'fullscreen' && permission !== 'mediaKeySystem') {
    return false;
  }
  return isAllowedMusicPageUrl(requestingUrl) && isAllowedMusicPageUrl(pageUrl);
}

/**
 * Normalize an official Migu LRC URL. HTTP Migu URLs are upgraded to HTTPS,
 * credentials and non-default ports are rejected, and only `*.migu.cn` hosts
 * are eligible. The returned value is always an HTTPS URL string.
 */
export function normalizeMiguLyricsUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return '';
    if (parsed.protocol === 'http:') {
      if (!isMiguHost(parsed.hostname)) return '';
      parsed.protocol = 'https:';
    } else if (parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.port !== '') return '';
    if (!isMiguHost(parsed.hostname)) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Validate and resolve a single redirect Location header for the LRC fetcher.
 * `redirectsSoFar` is the number of redirects already followed (0 before the
 * first hop). At most MAX_LYRICS_REDIRECTS hops are permitted.
 */
export function resolveMiguLyricsRedirectUrl(
  currentUrl: string,
  locationHeader: unknown,
  redirectsSoFar: number,
): string {
  if (
    !Number.isInteger(redirectsSoFar) ||
    redirectsSoFar < 0 ||
    redirectsSoFar >= MAX_LYRICS_REDIRECTS
  ) {
    return '';
  }
  if (typeof locationHeader !== 'string' || !locationHeader.trim()) return '';
  const base = normalizeMiguLyricsUrl(currentUrl);
  if (!base) return '';
  try {
    const target = new URL(locationHeader.trim(), base);
    return normalizeMiguLyricsUrl(target.href);
  } catch {
    return '';
  }
}

export interface LimitedResponseReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | null }>;
  cancel(reason?: unknown): Promise<void> | void;
  releaseLock?(): void;
}

export interface LimitedResponseLike {
  headers?: { get(name: string): string | null } | null;
  body?: {
    getReader(): LimitedResponseReader;
    cancel?(reason?: unknown): Promise<void> | void;
    locked?: boolean;
  } | null;
  text?(): Promise<string>;
}

function parseContentLength(response: LimitedResponseLike): number | null {
  try {
    const raw = response.headers?.get('content-length');
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function decodeUtf8Chunks(chunks: readonly Uint8Array[], total: number): string {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

/**
 * Read a response body incrementally and stop immediately once the byte budget
 * is exceeded, avoiding a full `.text()` allocation for oversized payloads.
 */
export async function readResponseTextWithLimit(
  response: LimitedResponseLike,
  maxBytes: number,
): Promise<string> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive number');
  }
  const contentLength = parseContentLength(response);
  if (contentLength !== null && contentLength > maxBytes) {
    try {
      const body = response.body;
      if (body && body.locked !== true) {
        if (typeof body.cancel === 'function') {
          await body.cancel('response-too-large');
        } else if (typeof body.getReader === 'function') {
          const reader = body.getReader();
          try {
            await reader.cancel('response-too-large');
          } finally {
            try {
              reader.releaseLock?.();
            } catch {
              // Reader may already be released after cancellation.
            }
          }
        }
      }
    } catch {
      // Ignore cancellation failures; the oversized payload is rejected below.
    }
    throw new Error(`Response exceeds ${maxBytes} byte limit`);
  }

  let reader: LimitedResponseReader | null = null;
  try {
    reader =
      response.body && typeof response.body.getReader === 'function'
        ? response.body.getReader()
        : null;
  } catch {
    reader = null;
  }

  if (!reader) {
    if (typeof response.text !== 'function') {
      throw new Error('Response body is not readable');
    }
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`Response exceeds ${maxBytes} byte limit`);
    }
    return text;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        try {
          await reader.cancel('response-too-large');
        } catch {
          // Ignore cancellation failures; the oversized payload is discarded.
        }
        throw new Error(`Response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      // Reader may already be released after cancellation.
    }
  }
  return decodeUtf8Chunks(chunks, total);
}

export function normalizeLyricsTitle(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().toLowerCase()
    : '';
}

export function isBridgeLyricsTitleMatch(
  messageTitle: unknown,
  playbackTitle: unknown,
): boolean {
  const messageKey = normalizeLyricsTitle(messageTitle);
  const playbackKey = normalizeLyricsTitle(playbackTitle);
  return messageKey.length > 0 && messageKey === playbackKey;
}
