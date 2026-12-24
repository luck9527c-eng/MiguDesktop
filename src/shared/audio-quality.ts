import type { AudioQuality } from './types';

export const AUDIO_QUALITY_ORDER: readonly AudioQuality[] = [
  'ZQ24',
  'SQ',
  'HQ',
  'PQ',
] as const;

export const DEFAULT_AUDIO_QUALITY: AudioQuality = 'PQ';

export interface AudioQualityMeta {
  quality: AudioQuality;
  shortLabel: string;
  label: string;
  badge: string;
  badgeKind: 'svip' | 'vip' | 'free';
  formatHint: string;
  description: string;
  requiresVip: boolean;
  requiresSvip: boolean;
}

/**
 * Four supported Migu playback tone tiers, highest quality first. Labels match
 * Migu v5's official UI wording and stay compact enough for the footer pill and
 * popover menu.
 */
export const AUDIO_QUALITY_OPTIONS: readonly AudioQualityMeta[] = [
  {
    quality: 'ZQ24',
    shortLabel: '至臻',
    label: '至臻 24bit',
    badge: 'SVIP',
    badgeKind: 'svip',
    formatHint: '24bit',
    description: '24bit 臻品音质，需 SVIP 会员',
    requiresVip: true,
    requiresSvip: true,
  },
  {
    quality: 'SQ',
    shortLabel: '无损',
    label: '无损 SQ',
    badge: 'VIP',
    badgeKind: 'vip',
    formatHint: 'FLAC',
    description: 'FLAC 无损音质，需 VIP 会员',
    requiresVip: true,
    requiresSvip: false,
  },
  {
    quality: 'HQ',
    shortLabel: '高品',
    label: '高品 HQ',
    badge: 'VIP',
    badgeKind: 'vip',
    formatHint: '320k',
    description: '320kbps 高品音质，需 VIP 会员',
    requiresVip: true,
    requiresSvip: false,
  },
  {
    quality: 'PQ',
    shortLabel: '标准',
    label: '标准 PQ',
    badge: '免费',
    badgeKind: 'free',
    formatHint: '128k',
    description: '128kbps 标准音质，免费播放',
    requiresVip: false,
    requiresSvip: false,
  },
] as const;

export interface AudioFormatInfo {
  quality: AudioQuality;
  formatType: string;
  sizeBytes: number | null;
  sizeLabel: string;
  fileType: string;
  vip: boolean;
  tags: string[];
}

export interface ExtractedAudioFormats {
  songId: string;
  contentId: string;
  title: string;
  artist: string;
  formats: AudioFormatInfo[];
}

export function isAudioQuality(value: unknown): value is AudioQuality {
  return (
    value === 'PQ' ||
    value === 'HQ' ||
    value === 'SQ' ||
    value === 'ZQ24'
  );
}

export function sanitizeAudioQuality(raw: unknown): AudioQuality {
  return isAudioQuality(raw) ? raw : DEFAULT_AUDIO_QUALITY;
}

function normalizeQualityToken(raw: unknown): AudioQuality | null {
  if (typeof raw !== 'string') return null;
  const token = raw.trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (!token) return null;
  if (token === 'ZQ24' || token === 'ZQ' || token === '24BIT' || token === 'HIRES') {
    return 'ZQ24';
  }
  if (token === 'SQ' || token === 'LOSSLESS' || token === 'FLAC') return 'SQ';
  if (token === 'HQ' || token === 'HIGH' || token === '320K' || token === '320') {
    return 'HQ';
  }
  if (
    token === 'PQ' ||
    token === 'STANDARD' ||
    token === 'NORMAL' ||
    token === '128K' ||
    token === '128'
  ) {
    return 'PQ';
  }
  return null;
}

export function getAudioQualityMeta(
  quality: AudioQuality,
): AudioQualityMeta {
  return (
    AUDIO_QUALITY_OPTIONS.find((item) => item.quality === quality) ??
    AUDIO_QUALITY_OPTIONS[AUDIO_QUALITY_OPTIONS.length - 1]!
  );
}

export function isLowerAudioQuality(
  actual: AudioQuality,
  preferred: AudioQuality,
): boolean {
  return (
    AUDIO_QUALITY_ORDER.indexOf(actual) > AUDIO_QUALITY_ORDER.indexOf(preferred)
  );
}

function parseByteSize(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null;
  }
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2]!.toUpperCase();
  const multiplier =
    unit === 'GB'
      ? 1024 * 1024 * 1024
      : unit === 'MB'
        ? 1024 * 1024
        : unit === 'KB'
          ? 1024
          : 1;
  return Math.round(amount * multiplier);
}

export function formatAudioFileSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tags: string[] = [];
  for (const item of value.slice(0, 24)) {
    if (typeof item === 'string' && item.trim()) {
      tags.push(item.trim().toLowerCase());
    } else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      const tag = readString(record.tagName ?? record.name ?? record.type);
      if (tag) tags.push(tag.toLowerCase());
    }
  }
  return tags;
}

function inferFileType(quality: AudioQuality, explicit: string): string {
  if (explicit) return explicit;
  return quality === 'SQ' || quality === 'ZQ24' ? 'FLAC' : 'MP3';
}

/**
 * Extract supported qualities from a `by-songids/v2.0` song record (or a raw
 * format array). Current v5 responses use `audioFormats` with
 * `formatType/isize/asize/showTagsNew`; older payload variants using
 * `newRateFormats` / `rateFormats` and `size/androidSize/iosSize/fileType` are
 * accepted as well.
 */
export function extractAudioFormatsFromRecord(
  record: unknown,
): AudioFormatInfo[] {
  let rawFormats: unknown[] = [];
  if (Array.isArray(record)) {
    rawFormats = record;
  } else if (record && typeof record === 'object') {
    const source = record as Record<string, unknown>;
    for (const key of ['audioFormats', 'newRateFormats', 'rateFormats']) {
      const value = source[key];
      if (Array.isArray(value)) {
        rawFormats = value;
        break;
      }
    }
  }
  if (rawFormats.length === 0) return [];

  const result: AudioFormatInfo[] = [];
  const seen = new Set<AudioQuality>();
  for (const item of rawFormats.slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const quality = normalizeQualityToken(
      entry.formatType ??
        entry.quality ??
        entry.toneFlag ??
        entry.type ??
        entry.rate,
    );
    if (!quality || seen.has(quality)) continue;

    const tags = [
      ...new Set([
        ...readTags(entry.showTags),
        ...readTags(entry.showTagsNew),
        ...readTags(entry.tags),
      ]),
    ];
    const explicitFileType = readString(
      entry.fileType ?? entry.fileFormat ?? entry.format ?? entry.ext,
    );
    const sizeBytes = parseByteSize(
      entry.size ??
        entry.androidSize ??
        entry.asize ??
        entry.iosSize ??
        entry.isize,
    );
    seen.add(quality);
    result.push({
      quality,
      formatType: readString(entry.formatType) || quality,
      sizeBytes,
      sizeLabel: formatAudioFileSize(sizeBytes),
      fileType: inferFileType(quality, explicitFileType),
      vip:
        entry.vip === true ||
        entry.isVip === true ||
        tags.some((tag) => tag === 'vip' || tag === 'tl-vip' || tag === 'svip'),
      tags,
    });
  }

  result.sort(
    (a, b) =>
      AUDIO_QUALITY_ORDER.indexOf(a.quality) -
      AUDIO_QUALITY_ORDER.indexOf(b.quality),
  );
  return result;
}

export function extractAudioFormatSongs(payload: unknown): ExtractedAudioFormats[] {
  const songs: ExtractedAudioFormats[] = [];
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || !value || typeof value !== 'object' || songs.length >= 120) {
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const formats = extractAudioFormatsFromRecord(record);
    if (formats.length > 0) {
      songs.push({
        songId: readString(record.songId ?? record.id ?? record.resourceId),
        contentId: readString(record.contentId ?? record.cid),
        title: readString(record.songName ?? record.name ?? record.title),
        artist: readString(
          [
            record.singerName,
            record.artistName,
            record.artist,
            Array.isArray(record.singerList)
              ? record.singerList
                  .map((singer) =>
                    singer && typeof singer === 'object'
                      ? readString((singer as Record<string, unknown>).name)
                      : '',
                  )
                  .filter(Boolean)
                  .join(' / ')
              : '',
          ].find((item) => typeof item === 'string' && item.trim()) ?? '',
        ),
        formats,
      });
      return;
    }
    for (const key of Object.keys(record)) {
      const child = record[key];
      if (child && typeof child === 'object') walk(child, depth + 1);
    }
  };
  walk(payload, 0);
  return songs;
}

/**
 * Pick the highest quality the current song supports without exceeding the
 * user's preferred ceiling. When the song catalog is not cached yet, keep the
 * preferred toneFlag and let the server's `lowerQualityContentId` fallback
 * handle unavailable/unlicensed tiers.
 */
export function resolveTargetToneFlag(
  preferred: AudioQuality,
  available?: readonly AudioQuality[],
): AudioQuality {
  const pref = sanitizeAudioQuality(preferred);
  if (!available || available.length === 0) return pref;
  const valid = Array.from(
    new Set(available.filter((quality): quality is AudioQuality => isAudioQuality(quality))),
  );
  if (valid.length === 0) return pref;
  const prefRank = AUDIO_QUALITY_ORDER.indexOf(pref);
  const candidates = valid.filter(
    (quality) => AUDIO_QUALITY_ORDER.indexOf(quality) >= prefRank,
  );
  if (candidates.length === 0) return DEFAULT_AUDIO_QUALITY;
  candidates.sort(
    (a, b) => AUDIO_QUALITY_ORDER.indexOf(a) - AUDIO_QUALITY_ORDER.indexOf(b),
  );
  return candidates[0]!;
}

const LISTEN_PATH_PATTERN = /\/strategy\/pc\/listen\/v2\.0\/?$/i;

function isListenEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, 'https://migu.invalid');
    return LISTEN_PATH_PATTERN.test(parsed.pathname);
  } catch {
    return false;
  }
}

function splitRawUrl(rawUrl: string): {
  base: string;
  query: string;
  hasQuery: boolean;
  hash: string;
} {
  const hashIndex = rawUrl.indexOf('#');
  const hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : '';
  const withoutHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex < 0) {
    return { base: withoutHash, query: '', hasQuery: false, hash };
  }
  return {
    base: withoutHash.slice(0, queryIndex),
    query: withoutHash.slice(queryIndex + 1),
    hasQuery: true,
    hash,
  };
}

function decodeQueryKey(segment: string): string {
  const eq = segment.indexOf('=');
  const rawKey = eq >= 0 ? segment.slice(0, eq) : segment;
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    return rawKey;
  }
}

function decodeQueryValue(segment: string): string {
  const eq = segment.indexOf('=');
  if (eq < 0) return '';
  try {
    return decodeURIComponent(segment.slice(eq + 1).replace(/\+/g, ' '));
  } catch {
    return segment.slice(eq + 1);
  }
}

function rewriteQueryToneFlag(
  rawUrl: string,
  targetQuality: AudioQuality,
): string {
  const { base, query, hash } = splitRawUrl(rawUrl);
  const segments = query ? query.split('&') : [];
  let replaced = false;
  const nextSegments = segments.map((segment) => {
    if (decodeQueryKey(segment) === 'toneFlag') {
      replaced = true;
      return `toneFlag=${targetQuality}`;
    }
    return segment;
  });
  if (!replaced) nextSegments.push(`toneFlag=${targetQuality}`);
  return `${base}?${nextSegments.join('&')}${hash}`;
}

/**
 * Rewrite only the `toneFlag` query param of Migu's listen endpoint. Every
 * other query segment (including `lowerQualityContentId`) and the hash stay
 * byte-for-byte unchanged; non-listen URLs are returned untouched.
 */
export function rewriteListenRequestUrl(
  rawUrl: string,
  targetQuality: AudioQuality,
): string {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  if (!isListenEndpoint(rawUrl)) return rawUrl;
  return rewriteQueryToneFlag(rawUrl, sanitizeAudioQuality(targetQuality));
}

/**
 * Add the official `lowerQualityContentId` fallback parameter when it is absent
 * (using the request's own contentId) so the server automatically downgrades
 * unauthorized/unsupported tones instead of returning a login/pay dialog.
 * Existing `lowerQualityContentId` values and all other params are preserved.
 */
export function ensureListenFallbackContentId(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  if (!isListenEndpoint(rawUrl)) return rawUrl;
  const { base, query, hasQuery, hash } = splitRawUrl(rawUrl);
  const segments = hasQuery && query ? query.split('&') : [];
  let contentId = '';
  let emptyFallbackIndex = -1;
  let hasNonEmptyFallback = false;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const key = decodeQueryKey(segment);
    if (key === 'lowerQualityContentId') {
      if (decodeQueryValue(segment).trim()) {
        hasNonEmptyFallback = true;
      } else if (emptyFallbackIndex === -1) {
        emptyFallbackIndex = i;
      }
    }
    if (key === 'contentId') contentId = decodeQueryValue(segment);
  }
  if (hasNonEmptyFallback || !contentId) return rawUrl;
  const fallbackSegment = `lowerQualityContentId=${encodeURIComponent(contentId)}`;
  if (emptyFallbackIndex >= 0) {
    segments[emptyFallbackIndex] = fallbackSegment;
  } else {
    segments.push(fallbackSegment);
  }
  return `${base}?${segments.join('&')}${hash}`;
}

/**
 * POST-body counterpart of `rewriteListenRequestUrl`, supporting JSON and
 * application/x-www-form-urlencoded payloads. Unknown/plain bodies are returned
 * unchanged.
 */
export function rewriteListenRequestBody(
  body: string,
  targetQuality: AudioQuality,
): string {
  if (typeof body !== 'string' || !body.trim()) return body;
  const quality = sanitizeAudioQuality(targetQuality);
  const trimmed = body.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        record.toneFlag = quality;
        return JSON.stringify(record);
      }
    } catch {
      return body;
    }
    return body;
  }
  if (/^[A-Za-z0-9_%+.-]+=[^&]*(?:&[A-Za-z0-9_%+.-]+=[^&]*)*$/.test(trimmed)) {
    const segments = trimmed.split('&');
    let replaced = false;
    const next = segments.map((segment) => {
      if (decodeQueryKey(segment) === 'toneFlag') {
        replaced = true;
        return `toneFlag=${quality}`;
      }
      return segment;
    });
    if (!replaced) next.push(`toneFlag=${quality}`);
    return next.join('&');
  }
  return body;
}

const QUALITY_QUERY_PARAMS = new Set(['toneflag', 'format', 'formattype']);
const ZQ24_BOUNDED_PATTERN =
  /(?:^|[\/_\-.])(?:zq24|24bit|24-bit|hi-?res|hires)(?:[\/_\-.]|$)/;
const MP3_320_BOUNDED_PATTERN =
  /(?:^|[\/_\-.])(?:mp3[_-]?320|320k(?:bps)?)(?:[\/_\-.]|$)/;
const MP3_128_BOUNDED_PATTERN =
  /(?:^|[\/_\-.])(?:mp3[_-]?128|128k(?:bps)?)(?:[\/_\-.]|$)/;

function inferQualityFromQueryValue(rawValue: string): AudioQuality | null {
  const normalized = normalizeQualityToken(rawValue);
  if (normalized) return normalized;
  const lower = rawValue.trim().toLowerCase();
  if (!lower) return null;
  if (ZQ24_BOUNDED_PATTERN.test(lower)) return 'ZQ24';
  if (MP3_320_BOUNDED_PATTERN.test(lower)) return 'HQ';
  if (MP3_128_BOUNDED_PATTERN.test(lower)) return 'PQ';
  if (/(?:^|[\/_\-.])flac(?:[\/_\-.]|$)/.test(lower)) return 'SQ';
  return null;
}

/**
 * Best-effort quality detection from the actual media URL emitted by Migu's
 * CDN (for example `MP3_128...mp3`, `MP3_320...mp3`, `.flac`, or a `ZQ24`
 * marker). Returns null when the URL carries no reliable signal.
 */
export function inferActualQualityFromMediaUrl(
  mediaUrl: string,
): AudioQuality | null {
  if (typeof mediaUrl !== 'string') return null;
  const trimmed = mediaUrl.trim();
  if (!trimmed) return null;

  let pathname = '';
  const queryValues: string[] = [];
  try {
    const parsed = new URL(trimmed, 'https://migu.invalid');
    pathname = parsed.pathname.toLowerCase();
    for (const [key, value] of parsed.searchParams.entries()) {
      if (QUALITY_QUERY_PARAMS.has(key.toLowerCase())) {
        queryValues.push(value);
      }
    }
  } catch {
    return null;
  }

  // 1. Explicit 24-bit / Hi-Res markers in pathname or quality query params.
  if (ZQ24_BOUNDED_PATTERN.test(pathname)) {
    return 'ZQ24';
  }
  for (const value of queryValues) {
    if (inferQualityFromQueryValue(value) === 'ZQ24') {
      return 'ZQ24';
    }
  }

  // 2. Explicit format/bitrate markers in pathname (ahead of loose 2-letter tokens).
  if (MP3_320_BOUNDED_PATTERN.test(pathname)) {
    return 'HQ';
  }
  if (MP3_128_BOUNDED_PATTERN.test(pathname)) {
    return 'PQ';
  }
  if (
    /\.flac$/.test(pathname) ||
    /(?:^|[\/_\-.])flac(?:[\/_\-.]|$)/.test(pathname)
  ) {
    return 'SQ';
  }
  if (/(?:^|[\/_\-.])320(?:[\/_\-.]|$)/.test(pathname)) {
    return 'HQ';
  }
  if (/(?:^|[\/_\-.])128(?:[\/_\-.]|$)/.test(pathname)) {
    return 'PQ';
  }

  // 3. Explicit quality query params (`toneFlag`, `format`, `formatType`).
  for (const value of queryValues) {
    const inferred = inferQualityFromQueryValue(value);
    if (inferred) return inferred;
  }

  // 4. Loose 2-letter tier tokens in pathname.
  if (/(?:^|[\/_\-.])sq(?:[\/_\-.]|$)/.test(pathname)) {
    return 'SQ';
  }
  if (/(?:^|[\/_\-.])hq(?:[\/_\-.]|$)/.test(pathname)) {
    return 'HQ';
  }
  if (/(?:^|[\/_\-.])pq(?:[\/_\-.]|$)/.test(pathname)) {
    return 'PQ';
  }
  return null;
}
