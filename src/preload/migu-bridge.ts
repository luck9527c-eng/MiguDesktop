import { ipcRenderer, webFrame } from 'electron';
import {
  AUDIO_QUALITY_OPTIONS,
  getAudioQualityMeta,
  inferActualQualityFromMediaUrl,
  isLowerAudioQuality,
  sanitizeAudioQuality,
  type AudioFormatInfo,
  type ExtractedAudioFormats,
} from '../shared/audio-quality';
import { createIdlePlaybackState } from '../shared/defaults';
import { IPC } from '../shared/ipc';
import {
  MAX_LYRICS_RAW_BYTES,
  isAllowedBridgePageHostname,
  normalizeMiguLyricsUrl,
} from '../shared/security-policy';
import {
  AUDIO_TITLE_CACHE_LIMIT,
  BoundedCache,
  CATALOG_CACHE_LIMIT,
  LYRICS_RAW_CACHE_LIMIT,
} from '../shared/bounded-cache';
import type {
  AudioQuality,
  BridgeLyricsPayload,
  NavigationState,
  PlaybackState,
  PlayerCommand,
} from '../shared/types';
import {
  MIGU_SELECTORS,
  cleanText,
  extractMiguMetadata,
  extractText,
  findFirstUsable,
  parseClockTime,
  resolveImageUrl,
  type QueryRoot,
} from './migu-selectors';
import {
  installSdkPlayerGuard,
  type SdkPlayerLike,
} from './sdk-player-guard';

interface RawSdkTrackMeta {
  title: string;
  artist: string;
  coverUrl: string;
  songId: string;
}

interface RawMediaSnapshot {
  hasMedia: boolean;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  mediaSrc: string;
  muted: boolean;
  sdkTrack?: RawSdkTrackMeta | null;
}

interface MainWorldMessage {
  __miguDesktopBridge?: boolean;
  token?: string;
  type?: string;
  payload?: unknown;
}

const CLIENT_LINK_HIDE_STYLE_ID = 'migu-desktop-client-link-hide';
const CLIENT_LINK_HIDE_CSS = `
#pageHeader .download-login .right-login > .download-client { display: none !important; }
.footer-container { display: none !important; }
.migu-operation img[title="意见反馈"],
.migu-operation [title="意见反馈"],
.migu-operation img[src*="feedback"] { display: none !important; }
.migu-content_main > .top-banner-wrap, .top-banner-wrap { display: none !important; }
/* Sidebar playlist "more" menu is rendered with Element Plus teleported=false
   inside .migu-aside. Keep .aside-scroll-content as the vertical scroller but
   let the non-scrolling aside frame paint this popover above .migu-content_main
   and below official modals and the MiguDesktop audio-quality popover. */
.migu-aside { overflow: visible !important; z-index: 10 !important; }
.migu-aside .el-popper.operate-popover {
  z-index: 2000 !important;
  translate: 0 var(--migudesktop-sidebar-popover-shift-y, 0px);
}
#pageHeader { -webkit-app-region: drag !important; }
#pageHeader button,
#pageHeader a,
#pageHeader input,
#pageHeader .search-content,
#pageHeader .migu-login,
#pageHeader .migu-logo,
#pageHeader #migudesktop-nav-controls { -webkit-app-region: no-drag !important; }
#pageHeader .migu-login { margin-right: 108px !important; }
html, body, * { scrollbar-width: none !important; }
html::-webkit-scrollbar,
body::-webkit-scrollbar,
*::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
`;

/**
 * This function is serialized with Function.prototype.toString() and executed in
 * the page's main world. It MUST stay fully self-contained (no imports, no outer
 * variable references) so web pages such as Howler.js that play through
 * detached `new Audio()` instances are observed, including MediaSession sync.
 */
function installMainWorldBridge(
  token: string,
  installGuard?: (
    player: SdkPlayerLike,
    hooks?: { onTrackCommitted?: () => void },
  ) => boolean,
): void {
  const page = window as unknown as Record<string, unknown>;
  const bridgeHost = String(location.hostname || '')
    .toLowerCase()
    .replace(/\.+$/, '');
  if (
    window !== window.top ||
    location.protocol !== 'https:' ||
    location.port !== '' ||
    bridgeHost !== 'music.migu.cn'
  ) {
    return;
  }
  const bridgeOrigin = location.origin;
  if (page.__miguDesktopBridgeInstalled === true) return;
  try {
    Object.defineProperty(page, '__miguDesktopBridgeInstalled', {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });
  } catch {
    page.__miguDesktopBridgeInstalled = true;
  }

  const MAX_MEDIA_REFS = 64;
  const MAX_CATALOG_CACHE = 500;
  const MAX_LYRICS_RAW_CACHE = 40;
  const MAX_MEDIA_META_CACHE = 60;
  const MAX_NETWORK_INSPECT_BYTES = 1.5 * 1024 * 1024;
  const MAX_LYRICS_RAW_BYTES_LOCAL = 200 * 1024;
  const mediaRefs: WeakRef<HTMLMediaElement>[] = [];
  const mediaSeen = new WeakSet<HTMLMediaElement>();
  const setBoundedMap = <K, V>(
    map: Map<K, V>,
    key: K,
    value: V,
    maxEntries = MAX_CATALOG_CACHE,
  ): void => {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  };
  const addBoundedSet = <T>(
    set: Set<T>,
    value: T,
    maxEntries = MAX_CATALOG_CACHE,
  ): void => {
    if (set.has(value)) set.delete(value);
    set.add(value);
    while (set.size > maxEntries) {
      const oldest = set.values().next();
      if (oldest.done) break;
      set.delete(oldest.value);
    }
  };
  let activeMedia: HTMLMediaElement | null = null;
  let emitTimer: number | null = null;
  let lastEmitAt = 0;
  let lastStateKey = '';
  let lastMetadataKey = '';
  let lastPositionKey = '';
  const LRC_TIME_PATTERN = /\[\d{1,3}:\d{1,2}(?:[.:]\d+)?\]/;
  type ToneFlag = 'PQ' | 'HQ' | 'SQ' | 'ZQ24';
  let preferredAudioQuality: ToneFlag = 'PQ';
  const TONE_ORDER: ToneFlag[] = ['ZQ24', 'SQ', 'HQ', 'PQ'];
  const audioFormatsByContentId = new Map<string, ToneFlag[]>();

  const MEDIA_EVENTS = [
    'play',
    'playing',
    'pause',
    'ended',
    'loadedmetadata',
    'durationchange',
    'loadeddata',
    'emptied',
    'seeking',
    'seeked',
    'timeupdate',
    'ratechange',
    'volumechange',
    'error',
  ];
  const URGENT_EVENTS: Record<string, boolean> = {
    play: true,
    playing: true,
    pause: true,
    ended: true,
    loadedmetadata: true,
    durationchange: true,
    emptied: true,
    seeked: true,
    error: true,
  };

  const post = (type: string, payload: unknown): void => {
    try {
      window.postMessage(
        { __miguDesktopBridge: true, token, type, payload },
        bridgeOrigin,
      );
    } catch {
      // Page navigated away or window is closing.
    }
  };

  const reportedCatalogKeys = new Set<string>();
  const reportedLrcUrls = new Map<string, number>();
  let lastRequestedTone: ToneFlag = 'PQ';
  let lastSongUnsupported = false;
  let listenMediaSeq = 0;
  let reloadInFlight = false;
  let pendingReloadQuality: ToneFlag | null = null;
  let lastListenMedia: {
    ok: boolean;
    requested: ToneFlag;
    songUnsupported: boolean;
    actualFormat: ToneFlag | null;
    audioUrl: string;
    cannotCode: string;
    dialogText: string;
    auditionsLength: number;
    at: number;
  } | null = null;
  let cachedSdkPlayer: SdkPlayerLike | null = null;
  const mediaMetaByAudioUrl = new Map<string, RawSdkTrackMeta>();

  const normalizeAudioStreamUrl = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const parsed = new URL(trimmed, location.href);
      if (parsed.protocol === 'http:') parsed.protocol = 'https:';
      return parsed.href;
    } catch {
      return trimmed.replace(/^http:\/\//i, 'https://');
    }
  };

  const toAbsoluteUrl = (rawUrl: string): string => {
    try {
      return new URL(rawUrl, location.href).href;
    } catch {
      return rawUrl;
    }
  };

  const isAllowedMiguHost = (hostname: string): boolean => {
    const host = hostname.toLowerCase().replace(/\.+$/, '');
    return host === 'migu.cn' || host.endsWith('.migu.cn');
  };

  const normalizeAllowedResourceUrl = (raw: string): string => {
    try {
      const parsed = new URL(raw, location.href);
      if (parsed.username || parsed.password || parsed.port !== '') return '';
      if (!isAllowedMiguHost(parsed.hostname)) return '';
      if (parsed.protocol === 'http:') {
        parsed.protocol = 'https:';
      } else if (parsed.protocol !== 'https:') {
        return '';
      }
      return parsed.href;
    } catch {
      return '';
    }
  };

  const scalarText = (value: unknown): string => {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
  };

  const artistText = (value: unknown): string => {
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) {
      return value
        .map((item) => artistText(item))
        .filter((item) => item.length > 0)
        .join(' / ');
    }
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return artistText(
        record.singerName ??
          record.artistName ??
          record.name ??
          record.artist ??
          record.title,
      );
    }
    return '';
  };

  const readArtist = (record: Record<string, unknown>): string => {
    for (const key of [
      'singerList',
      'singerName',
      'singerNames',
      'singers',
      'artistName',
      'artist',
      'singer',
      'artists',
    ]) {
      const value = artistText(record[key]);
      if (value) return value;
    }
    return '';
  };

  const normalizeToneFlag = (value: unknown): ToneFlag | null => {
    if (typeof value !== 'string') return null;
    const token = value.trim().toUpperCase().replace(/[\s_-]+/g, '');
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
  };

  const sanitizeToneFlag = (value: unknown): ToneFlag =>
    normalizeToneFlag(value) ?? 'PQ';

  const readAudioTags = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const tags: string[] = [];
    for (const item of value.slice(0, 24)) {
      if (typeof item === 'string' && item.trim()) {
        tags.push(item.trim().toLowerCase());
      } else if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        const tag = scalarText(record.tagName ?? record.name ?? record.type);
        if (tag) tags.push(tag.toLowerCase());
      }
    }
    return tags;
  };

  const parseAudioSize = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.round(value);
    }
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const numeric = Number(text);
      return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null;
    }
    const match = text.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)$/i);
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
  };

  const formatAudioSize = (bytes: number | null): string =>
    bytes !== null && Number.isFinite(bytes) && bytes > 0
      ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      : '';

  const extractMainAudioFormats = (record: unknown): Array<{
    quality: ToneFlag;
    formatType: string;
    sizeBytes: number | null;
    sizeLabel: string;
    fileType: string;
    vip: boolean;
    tags: string[];
  }> => {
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
    const out: Array<{
      quality: ToneFlag;
      formatType: string;
      sizeBytes: number | null;
      sizeLabel: string;
      fileType: string;
      vip: boolean;
      tags: string[];
    }> = [];
    const seen = new Set<ToneFlag>();
    for (const item of rawFormats.slice(0, 32)) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const quality = normalizeToneFlag(
        entry.formatType ?? entry.quality ?? entry.toneFlag ?? entry.type ?? entry.rate,
      );
      if (!quality || seen.has(quality)) continue;
      const tags = [
        ...new Set([
          ...readAudioTags(entry.showTags),
          ...readAudioTags(entry.showTagsNew),
          ...readAudioTags(entry.tags),
        ]),
      ];
      const sizeBytes = parseAudioSize(
        entry.size ??
          entry.androidSize ??
          entry.asize ??
          entry.iosSize ??
          entry.isize,
      );
      const explicitType = scalarText(
        entry.fileType ?? entry.fileFormat ?? entry.format ?? entry.ext,
      );
      seen.add(quality);
      out.push({
        quality,
        formatType: scalarText(entry.formatType) || quality,
        sizeBytes,
        sizeLabel: formatAudioSize(sizeBytes),
        fileType:
          explicitType || (quality === 'SQ' || quality === 'ZQ24' ? 'FLAC' : 'MP3'),
        vip:
          entry.vip === true ||
          entry.isVip === true ||
          tags.some((tag) => tag === 'vip' || tag === 'tl-vip' || tag === 'svip'),
        tags,
      });
    }
    out.sort(
      (a, b) => TONE_ORDER.indexOf(a.quality) - TONE_ORDER.indexOf(b.quality),
    );
    return out;
  };

  const cacheAudioCatalogFromPayload = (
    payload: unknown,
  ): Array<{
    songId: string;
    contentId: string;
    title: string;
    artist: string;
    formats: ReturnType<typeof extractMainAudioFormats>;
  }> => {
    const songs: Array<{
      songId: string;
      contentId: string;
      title: string;
      artist: string;
      formats: ReturnType<typeof extractMainAudioFormats>;
    }> = [];
    const seenObjects = new Set<object>();
    const walk = (value: unknown, depth: number): void => {
      if (depth > 6 || !value || typeof value !== 'object' || songs.length >= 120) {
        return;
      }
      if (seenObjects.has(value)) return;
      seenObjects.add(value);
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1);
        return;
      }
      const record = value as Record<string, unknown>;
      const formats = extractMainAudioFormats(record);
      if (formats.length > 0) {
        const qualities = formats.map((format) => format.quality);
        const songId = scalarText(record.songId ?? record.id ?? record.resourceId);
        const contentId = scalarText(record.contentId ?? record.cid);
        const title = scalarText(record.songName ?? record.name ?? record.title);
        let artist = artistText(
          record.singerName ??
            record.singerList ??
            record.singerNames ??
            record.artists ??
            record.singer ??
            '',
        );
        if (!artist) artist = readArtist(record);
        if (contentId) {
          setBoundedMap(audioFormatsByContentId, contentId, qualities);
        }
        songs.push({ songId, contentId, title, artist, formats });
        return;
      }
      for (const key of Object.keys(record)) {
        if (key === 'base64' || key === 'img' || key === 'cover') continue;
        const child = record[key];
        if (child && typeof child === 'object') walk(child, depth + 1);
      }
    };
    walk(payload, 0);
    return songs;
  };

  const isListenEndpointUrl = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl, location.href);
      return /\/strategy\/pc\/listen\/v2\.0\/?$/i.test(parsed.pathname);
    } catch {
      return false;
    }
  };

  const getUrlQueryTone = (rawUrl: string): string => {
    try {
      return new URL(rawUrl, location.href).searchParams.get('toneFlag') ?? '';
    } catch {
      return '';
    }
  };

  const getListenContentIdFromUrl = (rawUrl: string): string => {
    try {
      return new URL(rawUrl, location.href).searchParams.get('contentId') ?? '';
    } catch {
      return '';
    }
  };

  const decodeQueryPart = (value: string, plusAsSpace: boolean): string => {
    try {
      return decodeURIComponent(plusAsSpace ? value.replace(/\+/g, ' ') : value);
    } catch {
      return value;
    }
  };

  const rewriteToneInUrl = (rawUrl: string, target: ToneFlag): string => {
    const hashIndex = rawUrl.indexOf('#');
    const hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : '';
    const withoutHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
    const queryIndex = withoutHash.indexOf('?');
    const base = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
    const query = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';
    const segments = query ? query.split('&') : [];
    let replaced = false;
    const next = segments.map((segment) => {
      const eq = segment.indexOf('=');
      const key = decodeQueryPart(eq >= 0 ? segment.slice(0, eq) : segment, true);
      if (key === 'toneFlag') {
        replaced = true;
        return `toneFlag=${target}`;
      }
      return segment;
    });
    if (!replaced) next.push(`toneFlag=${target}`);
    return `${base}?${next.join('&')}${hash}`;
  };

  const ensureFallbackInUrl = (rawUrl: string): string => {
    const hashIndex = rawUrl.indexOf('#');
    const hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : '';
    const withoutHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
    const queryIndex = withoutHash.indexOf('?');
    if (queryIndex < 0) return rawUrl;
    const base = withoutHash.slice(0, queryIndex);
    const query = withoutHash.slice(queryIndex + 1);
    const segments = query ? query.split('&') : [];
    let contentId = '';
    let emptyFallbackIndex = -1;
    let hasNonEmptyFallback = false;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      const eq = segment.indexOf('=');
      const key = decodeQueryPart(eq >= 0 ? segment.slice(0, eq) : segment, true);
      if (key === 'lowerQualityContentId') {
        const value = decodeQueryPart(eq >= 0 ? segment.slice(eq + 1) : '', true).trim();
        if (value) {
          hasNonEmptyFallback = true;
        } else if (emptyFallbackIndex === -1) {
          emptyFallbackIndex = i;
        }
      }
      if (key === 'contentId') {
        contentId = decodeQueryPart(eq >= 0 ? segment.slice(eq + 1) : '', true);
      }
    }
    if (hasNonEmptyFallback || !contentId) return rawUrl;
    const fallbackSegment = `lowerQualityContentId=${encodeURIComponent(contentId)}`;
    if (emptyFallbackIndex >= 0) {
      segments[emptyFallbackIndex] = fallbackSegment;
    } else {
      segments.push(fallbackSegment);
    }
    return `${base}?${segments.join('&')}${hash}`;
  };

  const getListenContentIdFromBody = (body: string): string => {
    const trimmed = body.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return scalarText(parsed.contentId);
      } catch {
        return '';
      }
    }
    for (const segment of trimmed.split('&')) {
      const eq = segment.indexOf('=');
      if (eq < 0) continue;
      if (decodeQueryPart(segment.slice(0, eq), true) === 'contentId') {
        return decodeQueryPart(segment.slice(eq + 1), true);
      }
    }
    return '';
  };

  const rewriteToneInBody = (body: string, target: ToneFlag): string => {
    const trimmed = body.trim();
    if (!trimmed) return body;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          (parsed as Record<string, unknown>).toneFlag = target;
          return JSON.stringify(parsed);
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
        const eq = segment.indexOf('=');
        const key = decodeQueryPart(eq >= 0 ? segment.slice(0, eq) : segment, true);
        if (key === 'toneFlag') {
          replaced = true;
          return `toneFlag=${target}`;
        }
        return segment;
      });
      if (!replaced) next.push(`toneFlag=${target}`);
      return next.join('&');
    }
    return body;
  };

  const ensureFallbackInBody = (body: string): string => {
    const trimmed = body.trim();
    if (!trimmed) return body;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if (!scalarText(record.lowerQualityContentId)) {
            const contentId = scalarText(record.contentId);
            if (contentId) {
              record.lowerQualityContentId = contentId;
              return JSON.stringify(record);
            }
          }
        }
      } catch {
        return body;
      }
      return body;
    }
    if (/^[A-Za-z0-9_%+.-]+=[^&]*(?:&[A-Za-z0-9_%+.-]+=[^&]*)*$/.test(trimmed)) {
      const segments = trimmed.split('&');
      let contentId = '';
      let emptyFallbackIndex = -1;
      let hasNonEmptyFallback = false;
      for (let i = 0; i < segments.length; i += 1) {
        const segment = segments[i]!;
        const eq = segment.indexOf('=');
        const key = decodeQueryPart(eq >= 0 ? segment.slice(0, eq) : segment, true);
        if (key === 'lowerQualityContentId') {
          const value = decodeQueryPart(eq >= 0 ? segment.slice(eq + 1) : '', true).trim();
          if (value) {
            hasNonEmptyFallback = true;
          } else if (emptyFallbackIndex === -1) {
            emptyFallbackIndex = i;
          }
        }
        if (key === 'contentId') {
          contentId = decodeQueryPart(eq >= 0 ? segment.slice(eq + 1) : '', true);
        }
      }
      if (hasNonEmptyFallback || !contentId) return body;
      const fallbackSegment = `lowerQualityContentId=${encodeURIComponent(contentId)}`;
      if (emptyFallbackIndex >= 0) {
        segments[emptyFallbackIndex] = fallbackSegment;
      } else {
        segments.push(fallbackSegment);
      }
      return segments.join('&');
    }
    return body;
  };

  const resolveMainToneFlag = (
    preferred: ToneFlag,
    available?: ToneFlag[],
  ): ToneFlag => {
    if (!available || available.length === 0) return preferred;
    const prefIndex = TONE_ORDER.indexOf(preferred);
    const candidates = available.filter(
      (quality) => TONE_ORDER.indexOf(quality) >= prefIndex,
    );
    if (candidates.length === 0) return 'PQ';
    candidates.sort(
      (a, b) => TONE_ORDER.indexOf(a) - TONE_ORDER.indexOf(b),
    );
    return candidates[0]!;
  };

  const transformListenUrl = (rawUrl: string): string => {
    const contentId = getListenContentIdFromUrl(rawUrl);
    const available = contentId
      ? audioFormatsByContentId.get(contentId)
      : undefined;
    const target = resolveMainToneFlag(preferredAudioQuality, available);
    lastRequestedTone = target;
    lastSongUnsupported = Boolean(
      available && available.length > 0 && target !== preferredAudioQuality,
    );
    const currentTone = normalizeToneFlag(getUrlQueryTone(rawUrl));
    if (currentTone === target) {
      return target === 'PQ' ? rawUrl : ensureFallbackInUrl(rawUrl);
    }
    const next = rewriteToneInUrl(rawUrl, target);
    return target === 'PQ' ? next : ensureFallbackInUrl(next);
  };

  const transformListenBody = (body: string, fallbackUrl = ''): string => {
    const contentId = getListenContentIdFromBody(body) || getListenContentIdFromUrl(fallbackUrl);
    const available = contentId
      ? audioFormatsByContentId.get(contentId)
      : undefined;
    const target = resolveMainToneFlag(preferredAudioQuality, available);
    lastRequestedTone = target;
    lastSongUnsupported = Boolean(
      available && available.length > 0 && target !== preferredAudioQuality,
    );
    const next = rewriteToneInBody(body, target);
    return target === 'PQ' ? next : ensureFallbackInBody(next);
  };

  const firstScalar = (...values: unknown[]): string => {
    for (let i = 0; i < values.length; i += 1) {
      const text = scalarText(values[i]);
      if (text) return text;
    }
    return '';
  };

  const postLyricsCatalogEntries = (
    entries: Array<{
      songId: string;
      title: string;
      artist: string;
      lrcUrl: string;
    }>,
  ): void => {
    if (entries.length === 0) return;
    const fresh = entries.filter((entry) => {
      const key = [
        entry.songId,
        entry.title,
        entry.artist,
        entry.lrcUrl,
      ].join('|');
      if (reportedCatalogKeys.has(key)) return false;
      addBoundedSet(reportedCatalogKeys, key);
      return true;
    });
    if (fresh.length > 0) post('lyrics-catalog', fresh);
  };

  const postRawLyricsIfNew = (rawUrl: string, rawLrc: string): void => {
    if (
      !rawLrc ||
      rawLrc.length > MAX_LYRICS_RAW_BYTES_LOCAL ||
      !LRC_TIME_PATTERN.test(rawLrc)
    ) {
      return;
    }
    const absoluteUrl = normalizeAllowedResourceUrl(rawUrl);
    if (!absoluteUrl || reportedLrcUrls.get(absoluteUrl) === rawLrc.length) {
      return;
    }
    setBoundedMap(
      reportedLrcUrls,
      absoluteUrl,
      rawLrc.length,
      MAX_LYRICS_RAW_CACHE,
    );
    post('lyrics-raw', { url: absoluteUrl, rawLrc });
  };

  const extractTrackMetaFromSong = (song: unknown): RawSdkTrackMeta | null => {
    if (!song || typeof song !== 'object') return null;
    const record = song as Record<string, unknown>;
    const title = firstScalar(
      record.songName,
      record.name,
      record.title,
      record.songTitle,
    ).slice(0, 200);
    if (!title) return null;
    const artist = readArtist(record)
      .replace(/\s*\|\s*/g, ' / ')
      .slice(0, 160);
    const coverUrl = firstScalar(
      record.imgSrc,
      record.imgSrc1,
      record.imgSrc2,
      record.imgSrc3,
    ).slice(0, 2048);
    const songId = firstScalar(
      record.songId,
      record.id,
      record.resourceId,
      record.copyrightId,
    ).slice(0, 120);
    return { title, artist, coverUrl, songId };
  };

  const recordAuthoritativeMediaMeta = (media: Record<string, unknown>): void => {
    if (media.ok === false) return;
    const audioUrl =
      typeof media.audioUrl === 'string'
        ? normalizeAudioStreamUrl(media.audioUrl)
        : '';
    const songMeta = extractTrackMetaFromSong(media.song);
    if (audioUrl && songMeta) {
      setBoundedMap(
        mediaMetaByAudioUrl,
        audioUrl,
        songMeta,
        MAX_MEDIA_META_CACHE,
      );
    }
    const lrcUrl =
      typeof media.lrcUrl === 'string'
        ? normalizeAllowedResourceUrl(media.lrcUrl)
        : '';
    if (lrcUrl && songMeta) {
      postLyricsCatalogEntries([
        {
          songId: songMeta.songId,
          title: songMeta.title,
          artist: songMeta.artist,
          lrcUrl,
        },
      ]);
    }
    if (lrcUrl && typeof media.formatLrcUrl === 'string') {
      postRawLyricsIfNew(lrcUrl, media.formatLrcUrl);
    }
  };

  // Capture @migusdk's own decrypted listen response (`console.log("media", i)`),
  // which carries the authoritative server-returned `audioFormatType`,
  // `cannotCode`, `dialogInfo`, `auditionsLength`, `song`, and `lrcUrl`.
  try {
    const nativeConsoleLog = console.log;
    if (typeof nativeConsoleLog === 'function') {
      console.log = function (...args: unknown[]): void {
        try {
          if (
            args.length >= 2 &&
            args[0] === 'media' &&
            args[1] &&
            typeof args[1] === 'object'
          ) {
            const media = args[1] as Record<string, unknown>;
            if (
              'audioFormatType' in media ||
              'audioUrl' in media ||
              'cannotCode' in media
            ) {
              recordAuthoritativeMediaMeta(media);
              if (!cachedSdkPlayer) void resolveSdkPlayer();
              const switchSuperseded = Boolean(
                cachedSdkPlayer &&
                  (cachedSdkPlayer as unknown as Record<string, unknown>)
                    .__miguDesktopSwitchPending === true,
              );
              if (!switchSuperseded) {
                const dialogInfo =
                  media.dialogInfo && typeof media.dialogInfo === 'object'
                    ? (media.dialogInfo as Record<string, unknown>)
                    : null;
                const auditionsRaw = Number(media.auditionsLength);
                const payload = {
                  ok: media.ok === true,
                  requested: lastRequestedTone,
                  songUnsupported: lastSongUnsupported,
                  actualFormat: normalizeToneFlag(media.audioFormatType),
                  audioUrl:
                    typeof media.audioUrl === 'string' ? media.audioUrl : '',
                  cannotCode: scalarText(media.cannotCode ?? media.code),
                  dialogText: dialogInfo
                    ? scalarText(dialogInfo.text ?? dialogInfo.title)
                    : '',
                  auditionsLength:
                    Number.isFinite(auditionsRaw) && auditionsRaw > 0
                      ? Math.round(auditionsRaw)
                      : 0,
                  at: Date.now(),
                };
                listenMediaSeq += 1;
                lastListenMedia = payload;
                post('listen-media', payload);
              }
            }
          }
        } catch {
          // Never interfere with page logging.
        }
        nativeConsoleLog.apply(console, args);
      };
    }
  } catch {
    // Console capture is best-effort; URL inference fallback still applies.
  }

  const collectLyricsEntries = (
    value: unknown,
    out: Array<{ songId: string; title: string; artist: string; lrcUrl: string }>,
    depth: number,
  ): void => {
    if (depth > 9 || out.length >= 400 || !value || typeof value !== 'object') {
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && out.length < 400 && i < 1500; i += 1) {
        collectLyricsEntries(value[i], out, depth + 1);
      }
      return;
    }
    const record = value as Record<string, unknown>;
    const rawLrcUrl =
      typeof record.lrcUrl === 'string' && record.lrcUrl.trim()
        ? record.lrcUrl.trim()
        : typeof record.lyricUrl === 'string' && record.lyricUrl.trim()
          ? record.lyricUrl.trim()
          : typeof record.lrcurl === 'string' && record.lrcurl.trim()
            ? record.lrcurl.trim()
            : typeof record.lyricurl === 'string' && record.lyricurl.trim()
              ? record.lyricurl.trim()
              : '';
    if (rawLrcUrl) {
      const lrcUrl = normalizeAllowedResourceUrl(rawLrcUrl);
      if (lrcUrl) {
        out.push({
          songId: scalarText(
            record.songId ??
              record.id ??
              record.resourceId ??
              record.songCode ??
              record.copyrightId,
          ),
          title: scalarText(
            record.songName ?? record.name ?? record.title ?? record.songTitle,
          ),
          artist: readArtist(record),
          lrcUrl,
        });
      }
    }
    for (const key of Object.keys(record)) {
      if (
        key === 'lrcUrl' ||
        key === 'lyricUrl' ||
        key === 'lrcurl' ||
        key === 'lyricurl' ||
        key === 'lyric' ||
        key === 'lyrics' ||
        key === 'base64' ||
        key === 'cover' ||
        key === 'img'
      ) {
        continue;
      }
      const child = record[key];
      if (child && typeof child === 'object') {
        collectLyricsEntries(child, out, depth + 1);
      }
    }
  };

  const processParsedJson = (rawUrl: string, parsedJson: unknown): void => {
    try {
      if (isListenEndpointUrl(rawUrl)) return;
      if (!parsedJson || typeof parsedJson !== 'object') return;
      try {
        const audioSongs = cacheAudioCatalogFromPayload(parsedJson);
        if (audioSongs.length > 0) post('audio-catalog', audioSongs);
      } catch {
        // Audio-quality metadata extraction is best-effort.
      }
      const entries: Array<{
        songId: string;
        title: string;
        artist: string;
        lrcUrl: string;
      }> = [];
      collectLyricsEntries(parsedJson, entries, 0);
      postLyricsCatalogEntries(entries);
    } catch {
      // Never interfere with the page's own network handling.
    }
  };

  const processNetworkText = (rawUrl: string, text: string): void => {
    try {
      if (isListenEndpointUrl(rawUrl)) return;
      if (!text || text.length > 2_000_000) return;
      const trimmed = text.trim();
      if (!trimmed) return;
      if (
        (trimmed.startsWith('{') || trimmed.startsWith('[')) &&
        trimmed.length < 1_500_000
      ) {
        let parsedJson: unknown = null;
        try {
          parsedJson = JSON.parse(trimmed);
        } catch {
          parsedJson = null;
        }
        if (parsedJson !== null) {
          processParsedJson(rawUrl, parsedJson);
          return;
        }
      }
      postRawLyricsIfNew(rawUrl, text);
    } catch {
      // Never interfere with the page's own network handling.
    }
  };

  const inspectFetchResponse = (rawUrl: string, response: Response): void => {
    try {
      const absoluteUrl = toAbsoluteUrl(rawUrl);
      if (isListenEndpointUrl(absoluteUrl)) return;
      const contentType =
        response.headers && typeof response.headers.get === 'function'
          ? response.headers.get('content-type') || ''
          : '';
      const baseContentType =
        contentType.split(';')[0]?.trim().toLowerCase() || '';
      if (/^(?:audio|video|image)\//.test(baseContentType)) {
        return;
      }
      let host = '';
      try {
        host = new URL(absoluteUrl).hostname.toLowerCase();
      } catch {
        host = '';
      }
      const isOctetStream = baseContentType.includes('octet-stream');
      const isMiguAssetHost =
        host === 'd.musicapp.migu.cn' || host.endsWith('.migu.cn');
      // Migu OSS serves plaintext .lrc files with Content-Type: application/octet-stream.
      // Allow small octet-stream payloads from Migu hosts while skipping large binary media.
      if (isOctetStream && !isMiguAssetHost) {
        return;
      }
      const maxInspectBytes = isOctetStream
        ? MAX_LYRICS_RAW_BYTES_LOCAL
        : MAX_NETWORK_INSPECT_BYTES;
      const contentLengthRaw =
        response.headers && typeof response.headers.get === 'function'
          ? response.headers.get('content-length')
          : '';
      const contentLength = contentLengthRaw
        ? Number(contentLengthRaw)
        : Number.NaN;
      if (Number.isFinite(contentLength) && contentLength > maxInspectBytes) {
        return;
      }
      const likelyJson =
        /json/i.test(contentType) || /by-songids/i.test(absoluteUrl);
      const likelyText =
        /text|json|plain|xml/i.test(contentType) ||
        host === 'd.musicapp.migu.cn' ||
        (isOctetStream && isMiguAssetHost);
      if (!likelyJson && !likelyText) return;
      const readBody = async (): Promise<void> => {
        const clone = response.clone();
        const body = clone.body;
        if (!body || typeof body.getReader !== 'function') return;
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (total + value.byteLength > maxInspectBytes) {
              try {
                await reader.cancel();
              } catch {
                // Ignore stream cancellation failures.
              }
              return;
            }
            chunks.push(value);
            total += value.byteLength;
          }
        } finally {
          try {
            reader.releaseLock?.();
          } catch {
            // Reader may have been released by cancel().
          }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        processNetworkText(
          absoluteUrl,
          new TextDecoder('utf-8').decode(merged),
        );
      };
      void readBody().catch(() => undefined);
    } catch {
      // Cloning/unreadable responses are ignored.
    }
  };

  try {
    const nativeFetch = window.fetch;
    if (typeof nativeFetch === 'function') {
      const wrappedFetch = function (
        this: unknown,
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> {
        let fetchInput = input;
        let fetchInit = init;
        try {
          let rawUrl = '';
          if (typeof input === 'string') rawUrl = input;
          else if (input instanceof URL) rawUrl = input.href;
          else if (input && typeof (input as Request).url === 'string') {
            rawUrl = (input as Request).url;
          }
          if (rawUrl && isListenEndpointUrl(rawUrl)) {
            const requestMethod = (
              fetchInit?.method ||
              (input instanceof Request ? input.method : 'GET') ||
              'GET'
            ).toUpperCase();
            const nextUrl =
              requestMethod === 'GET' || requestMethod === 'HEAD'
                ? transformListenUrl(rawUrl)
                : rawUrl;
            if (typeof input === 'string') {
              fetchInput = nextUrl;
            } else if (input instanceof URL) {
              fetchInput = new URL(nextUrl, location.href);
            } else if (input instanceof Request && nextUrl !== rawUrl) {
              if (requestMethod === 'GET' || requestMethod === 'HEAD') {
                try {
                  fetchInput = new Request(nextUrl, input);
                } catch {
                  fetchInput = input;
                }
              }
            }
            if (fetchInit && typeof fetchInit.body === 'string') {
              fetchInit = {
                ...fetchInit,
                body: transformListenBody(fetchInit.body, nextUrl),
              };
            } else if (
              fetchInit &&
              fetchInit.body instanceof URLSearchParams
            ) {
              const nextBody = transformListenBody(
                fetchInit.body.toString(),
                nextUrl,
              );
              fetchInit = { ...fetchInit, body: new URLSearchParams(nextBody) };
            }
          }
        } catch {
          // Request rewriting is best-effort; never block the page's fetch.
        }
        const promise = nativeFetch.call(window, fetchInput, fetchInit);
        try {
          let rawUrl = '';
          if (typeof input === 'string') rawUrl = input;
          else if (input instanceof URL) rawUrl = input.href;
          else if (input && typeof (input as Request).url === 'string') {
            rawUrl = (input as Request).url;
          }
          if (rawUrl) {
            void promise.then(
              (response) => {
                try {
                  inspectFetchResponse(rawUrl, response);
                } catch {
                  // Ignore inspection errors.
                }
              },
              () => undefined,
            );
          }
        } catch {
          // Ignore hook side effects.
        }
        return promise;
      };
      try {
        Object.defineProperty(window, 'fetch', {
          configurable: true,
          writable: true,
          value: wrappedFetch,
        });
      } catch {
        window.fetch = wrappedFetch;
      }
    }
  } catch {
    // Fetch hooking is best-effort.
  }

  try {
    const xhrProto = XMLHttpRequest.prototype as unknown as Record<
      string,
      unknown
    >;
    const nativeOpen = XMLHttpRequest.prototype.open;
    const nativeSend = XMLHttpRequest.prototype.send;
    const requestUrlKey = '__miguDesktopLyricsUrl';
    const requestMethodKey = '__miguDesktopRequestMethod';
    const loadListenerKey = '__miguDesktopLoadListener';
    if (typeof nativeOpen === 'function' && typeof nativeSend === 'function') {
      xhrProto.open = function (this: XMLHttpRequest, ...args: unknown[]): unknown {
        try {
          const selfRecord = this as unknown as Record<string, unknown>;
          const prevListener = selfRecord[loadListenerKey];
          if (typeof prevListener === 'function') {
            try {
              this.removeEventListener('load', prevListener as EventListener);
            } catch {
              // Ignore listener removal errors.
            }
            selfRecord[loadListenerKey] = null;
          }
          const raw = args[1];
          const rawUrl =
            typeof raw === 'string' || raw instanceof URL
              ? toAbsoluteUrl(String(raw))
              : '';
          const method =
            typeof args[0] === 'string' ? args[0].toUpperCase() : 'GET';
          selfRecord[requestMethodKey] = method;
          let finalUrl = rawUrl;
          if (rawUrl && isListenEndpointUrl(rawUrl)) {
            if (method === 'GET' || method === 'HEAD') {
              finalUrl = transformListenUrl(rawUrl);
            }
            if (finalUrl !== rawUrl) args[1] = finalUrl;
          }
          selfRecord[requestUrlKey] = finalUrl;
        } catch {
          // Ignore URL extraction failures.
        }
        return (nativeOpen as (...openArgs: unknown[]) => unknown).apply(
          this,
          args,
        );
      };
      xhrProto.send = function (this: XMLHttpRequest, ...args: unknown[]): unknown {
        try {
          const selfRecord = this as unknown as Record<string, unknown>;
          const url = selfRecord[requestUrlKey];
          const method =
            (selfRecord[requestMethodKey] as string | undefined) ?? 'GET';
          if (
            typeof url === 'string' &&
            isListenEndpointUrl(url) &&
            method !== 'GET' &&
            method !== 'HEAD'
          ) {
            if (typeof args[0] === 'string') {
              args[0] = transformListenBody(args[0], url);
            } else if (args[0] instanceof URLSearchParams) {
              const nextBody = transformListenBody(args[0].toString(), url);
              args[0] = new URLSearchParams(nextBody);
            }
          }
          if (typeof url === 'string' && url && !isListenEndpointUrl(url)) {
            const xhr = this;
            const prevListener = selfRecord[loadListenerKey];
            if (typeof prevListener === 'function') {
              try {
                xhr.removeEventListener('load', prevListener as EventListener);
              } catch {
                // Ignore listener removal errors.
              }
              selfRecord[loadListenerKey] = null;
            }
            const onLoad = (): void => {
              try {
                selfRecord[loadListenerKey] = null;
                if (isListenEndpointUrl(url)) return;
                const contentType =
                  typeof xhr.getResponseHeader === 'function'
                    ? xhr.getResponseHeader('content-type') || ''
                    : '';
                const baseContentType =
                  contentType.split(';')[0]?.trim().toLowerCase() || '';
                if (/^(?:audio|video|image)\//.test(baseContentType)) {
                  return;
                }
                const isOctetStream = baseContentType.includes('octet-stream');
                let xhrHost = '';
                try {
                  xhrHost = new URL(url, location.href).hostname.toLowerCase();
                } catch {
                  xhrHost = '';
                }
                const isMiguAssetHost =
                  xhrHost === 'd.musicapp.migu.cn' ||
                  xhrHost.endsWith('.migu.cn');
                if (isOctetStream && !isMiguAssetHost) {
                  return;
                }
                const maxInspectBytes = isOctetStream
                  ? MAX_LYRICS_RAW_BYTES_LOCAL
                  : MAX_NETWORK_INSPECT_BYTES;
                const contentLengthRaw =
                  typeof xhr.getResponseHeader === 'function'
                    ? xhr.getResponseHeader('content-length')
                    : '';
                const contentLength = contentLengthRaw
                  ? Number(contentLengthRaw)
                  : Number.NaN;
                if (
                  Number.isFinite(contentLength) &&
                  contentLength > maxInspectBytes
                ) {
                  return;
                }
                const responseType = xhr.responseType;
                if (responseType === 'json') {
                  if (xhr.response != null && typeof xhr.response === 'object') {
                    processParsedJson(url, xhr.response);
                  }
                } else if (!responseType || responseType === 'text') {
                  const text = xhr.responseText;
                  if (text) processNetworkText(url, text);
                }
              } catch {
                // Ignore inspection errors.
              }
            };
            selfRecord[loadListenerKey] = onLoad;
            xhr.addEventListener('load', onLoad, { once: true });
          }
        } catch {
          // Ignore hook side effects.
        }
        return (nativeSend as (...sendArgs: unknown[]) => unknown).apply(
          this,
          args,
        );
      };
    }
  } catch {
    // XHR hooking is best-effort.
  }

  const isMediaElement = (value: unknown): value is HTMLMediaElement => {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as unknown as Record<string, unknown>;
    return (
      typeof candidate.play === 'function' &&
      typeof candidate.pause === 'function' &&
      'currentTime' in candidate
    );
  };

  const detachMediaListeners = (element: HTMLMediaElement): void => {
    for (const name of MEDIA_EVENTS) {
      try {
        element.removeEventListener(name, handleMediaEvent, true);
      } catch {
        // Ignore listener removal errors.
      }
    }
    mediaSeen.delete(element);
  };

  const pruneMediaRefs = (): HTMLMediaElement[] => {
    const live: HTMLMediaElement[] = [];
    let needsCompact = false;
    for (let i = 0; i < mediaRefs.length; i += 1) {
      let element: HTMLMediaElement | undefined;
      try {
        element = mediaRefs[i]?.deref();
      } catch {
        element = undefined;
      }
      if (element) {
        live.push(element);
      } else {
        needsCompact = true;
      }
    }

    if (needsCompact) {
      let write = 0;
      for (let i = 0; i < mediaRefs.length; i += 1) {
        const ref = mediaRefs[i]!;
        let element: HTMLMediaElement | undefined;
        try {
          element = ref.deref();
        } catch {
          element = undefined;
        }
        if (element) {
          mediaRefs[write] = ref;
          write += 1;
        }
      }
      mediaRefs.length = write;
    }

    if (mediaRefs.length > MAX_MEDIA_REFS) {
      let excess = mediaRefs.length - MAX_MEDIA_REFS;
      const keptRefs: WeakRef<HTMLMediaElement>[] = [];
      const keptLive: HTMLMediaElement[] = [];
      for (let i = 0; i < mediaRefs.length; i += 1) {
        const ref = mediaRefs[i]!;
        let element: HTMLMediaElement | undefined;
        try {
          element = ref.deref();
        } catch {
          element = undefined;
        }
        if (!element) continue;
        if (excess > 0 && element !== activeMedia) {
          detachMediaListeners(element);
          excess -= 1;
          continue;
        }
        keptRefs.push(ref);
        keptLive.push(element);
      }
      mediaRefs.length = 0;
      for (const ref of keptRefs) mediaRefs.push(ref);
      live.length = 0;
      for (const element of keptLive) live.push(element);
    }

    if (
      activeMedia &&
      (activeMedia.paused || activeMedia.ended) &&
      !live.includes(activeMedia)
    ) {
      activeMedia = null;
    }
    return live;
  };

  const getActiveMedia = (): HTMLMediaElement | null => {
    const live = pruneMediaRefs();
    if (activeMedia && !activeMedia.paused && !activeMedia.ended) {
      return activeMedia;
    }
    let playing: HTMLMediaElement | null = null;
    live.forEach((element) => {
      if (!playing && !element.paused && !element.ended) playing = element;
    });
    if (playing) return playing;
    if (activeMedia && live.includes(activeMedia)) return activeMedia;
    let fallback: HTMLMediaElement | null = null;
    live.forEach((element) => {
      if (!fallback) fallback = element;
    });
    return fallback;
  };

  const resolveTrackMetaForMediaSrc = (
    mediaSrc: string,
  ): RawSdkTrackMeta | null => {
    const src = normalizeAudioStreamUrl(mediaSrc);
    if (!src) return null;
    const currentMedia = cachedSdkPlayer?.currentInfo?.currentMedia;
    if (
      currentMedia &&
      currentMedia.ok !== false &&
      typeof currentMedia.audioUrl === 'string' &&
      normalizeAudioStreamUrl(currentMedia.audioUrl) === src
    ) {
      const fromCurrent = extractTrackMetaFromSong(currentMedia.song);
      if (fromCurrent) {
        setBoundedMap(
          mediaMetaByAudioUrl,
          src,
          fromCurrent,
          MAX_MEDIA_META_CACHE,
        );
        return fromCurrent;
      }
    }
    return mediaMetaByAudioUrl.get(src) ?? null;
  };

  const snapshot = (): RawMediaSnapshot => {
    const element = getActiveMedia();
    if (!element) {
      return {
        hasMedia: false,
        isPlaying: false,
        currentTime: 0,
        duration: 0,
        mediaSrc: '',
        muted: false,
        sdkTrack: null,
      };
    }
    const rawTime = Number(element.currentTime);
    const rawDuration = Number(element.duration);
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
    let currentTime = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : 0;
    if (duration > 0) currentTime = Math.min(currentTime, duration);
    const isPlaying = !element.paused && !element.ended && !element.error;
    let mediaSrc = '';
    try {
      mediaSrc = element.currentSrc || element.src || '';
    } catch {
      mediaSrc = '';
    }
    const sdkTrack = resolveTrackMetaForMediaSrc(mediaSrc);
    return {
      hasMedia: true,
      isPlaying,
      currentTime,
      duration,
      mediaSrc,
      muted: !!element.muted,
      sdkTrack,
    };
  };

  const emitNow = (force = false): void => {
    if (emitTimer !== null) {
      window.clearTimeout(emitTimer);
      emitTimer = null;
    }
    const snap = snapshot();
    const key = [
      snap.hasMedia ? '1' : '0',
      snap.isPlaying ? '1' : '0',
      Math.round(snap.currentTime * 10),
      Math.round(snap.duration * 10),
      snap.mediaSrc,
      snap.sdkTrack?.title ?? '',
      snap.sdkTrack?.artist ?? '',
      snap.sdkTrack?.songId ?? '',
    ].join('|');
    if (!force && key === lastStateKey) return;
    lastEmitAt = Date.now();
    lastStateKey = key;
    post('state', snap);
  };

  const requestEmit = (urgent: boolean): void => {
    if (urgent) {
      emitNow(true);
      return;
    }
    if (emitTimer !== null) return;
    const elapsed = Date.now() - lastEmitAt;
    const delay = Math.max(0, 450 - elapsed);
    emitTimer = window.setTimeout(() => {
      emitTimer = null;
      emitNow();
    }, delay);
  };

  function handleMediaEvent(event: Event): void {
    const element = event.currentTarget;
    if (!isMediaElement(element)) return;
    if (event.type === 'play' || event.type === 'playing') {
      activeMedia = element;
      if (!cachedSdkPlayer) void resolveSdkPlayer();
    } else if (!activeMedia && !element.paused) {
      activeMedia = element;
    }
    requestEmit(URGENT_EVENTS[event.type] === true);
  }

  const watchMedia = (element: unknown): void => {
    if (!isMediaElement(element) || mediaSeen.has(element)) return;
    mediaSeen.add(element);
    try {
      mediaRefs.push(new WeakRef(element));
    } catch {
      return;
    }
    if (mediaRefs.length > MAX_MEDIA_REFS) pruneMediaRefs();
    for (const name of MEDIA_EVENTS) {
      try {
        element.addEventListener(name, handleMediaEvent, true);
      } catch {
        // Ignore unusual media-like objects.
      }
    }
    if (!activeMedia && !element.paused && !element.ended) activeMedia = element;
    requestEmit(false);
  };

  // Capture play/pause called on any HTMLMediaElement (even detached nodes).
  try {
    const proto = HTMLMediaElement.prototype as unknown as Record<string, unknown>;
    const nativePlay = proto.play as (this: HTMLMediaElement, ...args: unknown[]) => unknown;
    const nativePause = proto.pause as (this: HTMLMediaElement, ...args: unknown[]) => unknown;
    if (typeof nativePlay === 'function') {
      proto.play = function (
        this: HTMLMediaElement,
        ...args: unknown[]
      ): unknown {
        watchMedia(this);
        activeMedia = this;
        const result = nativePlay.apply(this, args);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          (result as Promise<unknown>).then(
            () => requestEmit(true),
            () => requestEmit(true),
          );
        } else {
          requestEmit(true);
        }
        return result;
      };
    }
    if (typeof nativePause === 'function') {
      proto.pause = function (
        this: HTMLMediaElement,
        ...args: unknown[]
      ): unknown {
        watchMedia(this);
        const result = nativePause.apply(this, args);
        requestEmit(true);
        return result;
      };
    }
  } catch {
    // Page may have frozen the prototype; DOM observation still applies.
  }

  // Capture detached `new Audio(...)` instances used by web audio managers.
  try {
    const NativeAudio = window.Audio as new (...args: unknown[]) => HTMLAudioElement;
    const PatchedAudio = function (this: unknown, ...args: unknown[]): HTMLAudioElement {
      const element = new NativeAudio(...args);
      watchMedia(element);
      return element;
    };
    PatchedAudio.prototype = NativeAudio.prototype;
    try {
      Object.setPrototypeOf(PatchedAudio, NativeAudio);
    } catch {
      // Static inheritance is not required for playback capture.
    }
    try {
      Object.defineProperty(window, 'Audio', {
        configurable: true,
        writable: true,
        value: PatchedAudio,
      });
    } catch {
      (window as unknown as { Audio: unknown }).Audio = PatchedAudio;
    }
  } catch {
    // Fall back to HTMLMediaElement.prototype.play patching.
  }

  // Capture audio/video created through document.createElement.
  try {
    const nativeCreateElement = document.createElement.bind(document);
    const patchedCreateElement = function (
      this: Document,
      tagName: string,
      options?: ElementCreationOptions,
    ): HTMLElement {
      const element = nativeCreateElement(tagName, options);
      if (/^(audio|video)$/i.test(tagName) && isMediaElement(element)) {
        watchMedia(element);
      }
      return element;
    };
    document.createElement = patchedCreateElement as typeof document.createElement;
  } catch {
    // Non-fatal.
  }

  const scanMedia = (): void => {
    try {
      const nodes = document.querySelectorAll('audio,video');
      nodes.forEach((node) => {
        if (isMediaElement(node)) watchMedia(node);
      });
    } catch {
      // Ignore DOM access errors during navigation.
    }
  };

  const actionHandlers: Array<[string, (details?: unknown) => void]> = [
    ['play', () => post('action', { action: 'play' })],
    ['pause', () => post('action', { action: 'pause' })],
    ['previoustrack', () => post('action', { action: 'previousTrack' })],
    ['nexttrack', () => post('action', { action: 'nextTrack' })],
    [
      'seekto',
      (details?: unknown) => {
        const detail = details as { seekTime?: unknown } | null | undefined;
        if (detail && typeof detail.seekTime === 'number') {
          post('action', { action: 'seek', time: detail.seekTime });
        }
      },
    ],
  ];

  let actionHandlersRegistered = false;
  let actionHandlersSession: unknown = null;
  const registerActionHandlers = (): void => {
    try {
      const session = (navigator as unknown as { mediaSession?: { setActionHandler?: (action: string, handler: ((details?: unknown) => void) | null) => void } }).mediaSession;
      if (!session || typeof session.setActionHandler !== 'function') {
        actionHandlersRegistered = false;
        actionHandlersSession = null;
        return;
      }
      if (actionHandlersRegistered && actionHandlersSession === session) {
        return;
      }
      for (const [action, handler] of actionHandlers) {
        try {
          session.setActionHandler(action, handler);
        } catch {
          // Unsupported action (for example seekto) is ignored.
        }
      }
      actionHandlersRegistered = true;
      actionHandlersSession = session;
    } catch {
      actionHandlersRegistered = false;
      actionHandlersSession = null;
    }
  };

  const applyMediaSession = (payload: unknown): void => {
    try {
      registerActionHandlers();
      const session = (navigator as unknown as {
        mediaSession?: {
          metadata?: { title?: string; artist?: string } | null;
          playbackState?: string;
          setPositionState?: (state?: {
            duration: number;
            playbackRate: number;
            position: number;
          }) => void;
        };
      }).mediaSession;
      if (!session) return;

      const data = (payload && typeof payload === 'object' ? payload : {}) as {
        metadata?: { title?: unknown; artist?: unknown; coverUrl?: unknown; album?: unknown } | null;
        playbackState?: unknown;
        duration?: unknown;
        position?: unknown;
        forcePosition?: unknown;
      };
      const meta = data.metadata && typeof data.metadata === 'object' ? data.metadata : null;
      const title =
        meta && typeof meta.title === 'string'
          ? meta.title.slice(0, 200)
          : '';
      const artist =
        meta && typeof meta.artist === 'string'
          ? meta.artist.slice(0, 160)
          : '';
      const coverUrl =
        meta && typeof meta.coverUrl === 'string'
          ? meta.coverUrl.slice(0, 2048)
          : '';
      const album =
        meta && typeof meta.album === 'string'
          ? meta.album.slice(0, 120)
          : '咪咕音乐';
      const effectiveArtist = artist || '未知歌手';
      const metaKey = title
        ? [title, effectiveArtist, coverUrl].join('\u0001')
        : '';
      const currentMeta = session.metadata;
      const metadataDiffersFromPage =
        metaKey !== ''
          ? !currentMeta ||
            currentMeta.title !== title ||
            currentMeta.artist !== effectiveArtist
          : currentMeta !== null && currentMeta !== undefined;
      const needsMetadataUpdate = metaKey !== lastMetadataKey || metadataDiffersFromPage;

      if (needsMetadataUpdate) {
        lastMetadataKey = metaKey;
        if (title) {
          const artwork: Array<{ src: string; sizes: string; type: string }> = [];
          if (/^https?:\/\//i.test(coverUrl) || /^data:image\//i.test(coverUrl)) {
            let type = 'image/jpeg';
            if (/\.png(?:$|[?#])/i.test(coverUrl) || /^data:image\/png/i.test(coverUrl)) {
              type = 'image/png';
            } else if (
              /\.webp(?:$|[?#])/i.test(coverUrl) ||
              /^data:image\/webp/i.test(coverUrl)
            ) {
              type = 'image/webp';
            }
            artwork.push({ src: coverUrl, sizes: '512x512', type });
          }
          const metadataInit: {
            title: string;
            artist: string;
            album: string;
            artwork: Array<{ src: string; sizes: string; type: string }>;
          } = {
            title,
            artist: effectiveArtist,
            album,
            artwork,
          };
          const MediaMetadataCtor = (window as unknown as {
            MediaMetadata?: new (init: {
              title: string;
              artist: string;
              album: string;
              artwork: Array<{ src: string; sizes: string; type: string }>;
            }) => unknown;
          }).MediaMetadata;
          if (typeof MediaMetadataCtor === 'function') {
            session.metadata = new MediaMetadataCtor(metadataInit) as {
              title?: string;
              artist?: string;
            };
          }
        } else {
          try {
            session.metadata = null;
          } catch {
            // Ignore readonly metadata in exotic contexts.
          }
        }
      }

      const playbackState =
        data.playbackState === 'playing' || data.playbackState === 'paused'
          ? data.playbackState
          : 'none';
      if (session.playbackState !== playbackState) {
        try {
          session.playbackState = playbackState;
        } catch {
          // Ignore unsupported state changes.
        }
      }

      const duration = Number(data.duration);
      let position = Number(data.position);
      if (!Number.isFinite(position) || position < 0) position = 0;
      const isPlaying = playbackState === 'playing';
      // Chromium rejects playbackRate 0 in setPositionState ("cannot be equal
      // to zero"), so paused/none state uses a tiny positive rate that keeps
      // the SMTC timeline effectively frozen without throwing.
      const playbackRate = isPlaying ? 1 : 0.0001;
      if (
        Number.isFinite(duration) &&
        duration > 0 &&
        typeof session.setPositionState === 'function'
      ) {
        position = Math.min(Math.max(0, position), duration);
        const positionKey = `${Math.round(duration * 1000)}|${Math.round(position * 1000)}|${playbackRate}`;
        const forcePosition =
          needsMetadataUpdate || data.forcePosition === true;
        if (forcePosition || positionKey !== lastPositionKey) {
          lastPositionKey = positionKey;
          try {
            session.setPositionState({
              duration,
              playbackRate,
              position,
            });
          } catch {
            // Invalid position states (for example unusual duration values)
            // are ignored; metadata playback still updates normally.
          }
        }
      } else if (
        typeof session.setPositionState === 'function' &&
        (needsMetadataUpdate || data.forcePosition === true)
      ) {
        try {
          session.setPositionState();
        } catch {
          // Clearing an unavailable timeline is best-effort.
        }
        lastPositionKey = '';
      }
    } catch {
      // MediaSession failures must never break the page.
    }
  };

  const handleCommand = (payload: unknown): void => {
    if (!payload || typeof payload !== 'object') return;
    const command = payload as { command?: unknown; time?: unknown };
    if (command.command === 'toggle-playback') {
      const element = getActiveMedia();
      if (element) {
        try {
          if (element.paused || element.ended) {
            const result = element.play();
            if (result && typeof (result as Promise<void>).catch === 'function') {
              (result as Promise<void>).catch(() => {
                // Autoplay rejection is expected if no user gesture is active.
              });
            }
          } else {
            element.pause();
          }
        } catch {
          // Ignore playback failures.
        }
      }
      window.setTimeout(() => requestEmit(true), 30);
      return;
    }

    if (command.command === 'previous-track' || command.command === 'next-track') {
      const action = command.command;
      void resolveSdkPlayer().then((player) => {
        const method =
          action === 'previous-track' ? player?.prev : player?.next;
        if (player && typeof method === 'function') {
          try {
            const result = method.call(player);
            if (
              result &&
              typeof (result as Promise<unknown>).catch === 'function'
            ) {
              (result as Promise<unknown>).catch(() => undefined);
            }
          } catch {
            // Ignore SDK track-switch failures.
          }
          window.setTimeout(() => requestEmit(true), 40);
          return;
        }
        // Last-resort keyboard fallback only when both DOM controls and SDK are
        // unavailable, preventing double track switches.
        try {
          const key = action === 'previous-track' ? 'ArrowLeft' : 'ArrowRight';
          document.dispatchEvent(
            new KeyboardEvent('keydown', {
              key,
              code: key,
              ctrlKey: true,
              altKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
        } catch {
          // Synthetic keyboard shortcuts are best-effort only.
        }
      });
      return;
    }

    if (command.command === 'seek') {
      const element = getActiveMedia();
      const target = Number(command.time);
      if (element && Number.isFinite(target)) {
        try {
          const rawDuration = Number(element.duration);
          const max =
            Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : Infinity;
          element.currentTime = Math.min(Math.max(0, target), max);
        } catch {
          // Ignore seek failures.
        }
      }
      window.setTimeout(() => requestEmit(true), 30);
    }
  };

  const findMiguSdkUrl = (): string => {
    try {
      const resources = performance.getEntriesByType('resource');
      for (let i = resources.length - 1; i >= 0; i -= 1) {
        const name = resources[i]?.name ?? '';
        if (/\/@migusdk[^/?#]*\.js(?:$|[?#])/i.test(name)) {
          const allowed = normalizeAllowedResourceUrl(name);
          if (allowed) return allowed;
        }
      }
    } catch {
      // Fall back to DOM inspection.
    }
    try {
      const nodes = document.querySelectorAll('link[href], script[src]');
      for (let i = 0; i < nodes.length; i += 1) {
        const el = nodes[i]!;
        const ref = el.getAttribute('href') || el.getAttribute('src') || '';
        if (/@migusdk[^/?#]*\.js(?:$|[?#])/i.test(ref)) {
          const allowed = normalizeAllowedResourceUrl(ref);
          if (allowed) return allowed;
        }
      }
    } catch {
      // Ignore DOM lookup failures.
    }
    return '';
  };

  const resolveSdkPlayer = async () => {
    if (cachedSdkPlayer) return cachedSdkPlayer;
    const sdkUrl = normalizeAllowedResourceUrl(findMiguSdkUrl());
    if (!sdkUrl) return null;
    try {
      const dynamicImport = new Function('u', 'return import(u)') as (
        u: string,
      ) => Promise<Record<string, unknown>>;
      const mod = await dynamicImport(sdkUrl);
      if (!mod || typeof mod !== 'object') return null;
      for (const value of Object.values(mod)) {
        if (!value || typeof value !== 'object') continue;
        const candidate = value as Record<string, unknown>;
        if (
          typeof candidate.load === 'function' &&
          typeof candidate.play === 'function' &&
          typeof candidate.pause === 'function' &&
          candidate.audioEngine &&
          typeof candidate.audioEngine === 'object' &&
          candidate.currentInfo &&
          typeof candidate.currentInfo === 'object'
        ) {
          cachedSdkPlayer = candidate as unknown as SdkPlayerLike;
          try {
            installGuard?.(cachedSdkPlayer, {
              onTrackCommitted: () => {
                window.setTimeout(() => requestEmit(true), 20);
              },
            });
          } catch {
            // Switch guard installation is best-effort.
          }
          if (
            cachedSdkPlayer.currentInfo?.currentMedia &&
            typeof cachedSdkPlayer.currentInfo.currentMedia === 'object'
          ) {
            recordAuthoritativeMediaMeta(
              cachedSdkPlayer.currentInfo.currentMedia as Record<string, unknown>,
            );
          }
          return cachedSdkPlayer;
        }
      }
    } catch {
      // Dynamic SDK lookup is best-effort.
    }
    return null;
  };

  const waitForMetadata = (audio: HTMLMediaElement, timeoutMs = 3500): Promise<void> =>
    new Promise((resolve) => {
      if (audio.readyState >= 1) {
        resolve();
        return;
      }
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        audio.removeEventListener('loadedmetadata', done);
        audio.removeEventListener('canplay', done);
        audio.removeEventListener('error', done);
        window.clearTimeout(timer);
        resolve();
      };
      const timer = window.setTimeout(done, timeoutMs);
      audio.addEventListener('loadedmetadata', done, { once: true });
      audio.addEventListener('canplay', done, { once: true });
      audio.addEventListener('error', done, { once: true });
    });

  const LOAD_TIMEOUT_MS = 8000;

  const loadPlayerModelWithTimeout = async (
    player: NonNullable<typeof cachedSdkPlayer>,
    model: unknown,
  ): Promise<void> => {
    let timer: number | null = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => player.load(model)),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => {
            reject(new Error('load-timeout'));
          }, LOAD_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  };

  const performTrackReload = async (
    preferred: ToneFlag,
    isSuperseded: () => boolean,
  ): Promise<void> => {
    const player = await resolveSdkPlayer();
    if (isSuperseded()) return;
    if (!player) {
      post('reload-audio-result', {
        reloaded: false,
        reason: 'sdk-unavailable',
        preferred,
      });
      return;
    }
    const playerRecord = player as unknown as Record<string, unknown>;
    if (playerRecord.__miguDesktopSwitchInFlight === true) {
      post('reload-audio-result', {
        reloaded: false,
        reason: 'unchanged',
        preferred,
      });
      return;
    }
    const model = player.currentInfo?.currentModel;
    if (!model || typeof model !== 'object' || !model.id) {
      post('reload-audio-result', {
        reloaded: false,
        reason: 'no-track',
        preferred,
      });
      return;
    }
    const audio =
      (typeof player.audioEngine?.getOriginAudio === 'function'
        ? player.audioEngine.getOriginAudio()
        : player.audioEngine?.audio) || getActiveMedia();
    const modelId = String(model.id);
    const hasTrackSwitchedAway = (): boolean => {
      if (playerRecord.__miguDesktopSwitchInFlight === true) return true;
      const currentId = player.currentInfo?.currentModel?.id;
      return (
        currentId !== undefined &&
        currentId !== null &&
        String(currentId) !== '' &&
        String(currentId) !== modelId
      );
    };
    const sameBatchModel =
      batchSnapshot !== null && batchSnapshot.modelId === modelId;
    const savedTime = sameBatchModel
      ? batchSnapshot!.savedTime
      : audio && Number.isFinite(audio.currentTime) && audio.currentTime > 0
        ? audio.currentTime
        : 0;
    const initialSrc = sameBatchModel
      ? batchSnapshot!.initialSrc
      : audio
        ? audio.currentSrc || audio.src || ''
        : '';
    const wasPlaying = sameBatchModel
      ? batchSnapshot!.wasPlaying
      : audio
        ? !audio.paused && !audio.ended
        : false;
    if (!sameBatchModel) {
      batchSnapshot = { modelId, savedTime, initialSrc, wasPlaying };
    }
    const prevSeq = listenMediaSeq;

    try {
      await loadPlayerModelWithTimeout(player, model);
    } catch (error) {
      if (isSuperseded()) return;
      const latest = listenMediaSeq > prevSeq ? lastListenMedia : null;
      const timedOut =
        error instanceof Error && error.message === 'load-timeout';
      post('reload-audio-result', {
        reloaded: false,
        reason: timedOut ? 'timeout' : 'load-failed',
        preferred,
        requested: latest?.requested ?? lastRequestedTone,
        songUnsupported: latest?.songUnsupported ?? lastSongUnsupported,
        actualFormat: latest?.actualFormat ?? null,
        cannotCode: latest?.cannotCode ?? '',
        dialogText: latest?.dialogText ?? '',
      });
      return;
    }
    if (isSuperseded() || hasTrackSwitchedAway()) return;

    const activeEl =
      (typeof player.audioEngine?.getOriginAudio === 'function'
        ? player.audioEngine.getOriginAudio()
        : player.audioEngine?.audio) ||
      audio ||
      getActiveMedia();

    const currentMedia = player.currentInfo?.currentMedia;
    const latest = listenMediaSeq > prevSeq ? lastListenMedia : null;
    const actualFormat =
      latest?.actualFormat ??
      (currentMedia ? normalizeToneFlag(currentMedia.audioFormatType) : null);
    const auditionsRaw = Number(
      latest?.auditionsLength ?? currentMedia?.auditionsLength ?? 0,
    );
    const auditionsLength =
      Number.isFinite(auditionsRaw) && auditionsRaw > 0
        ? Math.round(auditionsRaw)
        : 0;
    const audioUrl =
      latest?.audioUrl ||
      (typeof currentMedia?.audioUrl === 'string' ? currentMedia.audioUrl : '') ||
      (activeEl ? activeEl.currentSrc || activeEl.src || '' : '');
    let restartedFromStart = false;

    if (activeEl) {
      await waitForMetadata(activeEl, 3500);
      if (isSuperseded() || hasTrackSwitchedAway()) return;
      try {
        const metadataReady = activeEl.readyState >= 1;
        const rawDuration = Number(activeEl.duration);
        const newDuration =
          metadataReady && Number.isFinite(rawDuration) && rawDuration > 0
            ? rawDuration
            : 0;
        // Never seek blindly when metadata timed out and duration is unknown.
        if (newDuration > 0) {
          const isAudition = auditionsLength > 0 || auditionsRaw > 0;
          const nearEnd =
            savedTime > 0 && savedTime >= newDuration - 0.5;
          if (isAudition || nearEnd) {
            activeEl.currentTime = 0;
            restartedFromStart = true;
          } else if (savedTime > 0.5) {
            activeEl.currentTime = Math.min(
              savedTime,
              Math.max(0, newDuration - 0.5),
            );
          }
        }
      } catch {
        // Ignore seek failures if stream isn't seekable yet.
      }
    }

    if (isSuperseded() || hasTrackSwitchedAway()) return;
    if (wasPlaying) {
      try {
        const playRes = player.play();
        if (
          playRes &&
          typeof (playRes as Promise<unknown>).catch === 'function'
        ) {
          (playRes as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        // Ignore autoplay rejections.
      }
    } else {
      // SDK load() may auto-start playback; restore the pre-switch paused state.
      try {
        const pauseRes = player.pause();
        if (
          pauseRes &&
          typeof (pauseRes as Promise<unknown>).catch === 'function'
        ) {
          (pauseRes as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        // Ignore pause failures.
      }
    }
    requestEmit(true);

    const finalSrc = activeEl ? activeEl.currentSrc || activeEl.src || '' : '';
    const seqAdvanced = listenMediaSeq > prevSeq;
    const srcChanged = activeEl !== null && finalSrc !== '' && finalSrc !== initialSrc;
    const reloaded = seqAdvanced || srcChanged;
    if (isSuperseded()) return;

    if (!reloaded) {
      post('reload-audio-result', {
        reloaded: false,
        reason: 'unchanged',
        preferred,
        requested: latest?.requested ?? lastRequestedTone,
        songUnsupported: latest?.songUnsupported ?? lastSongUnsupported,
        actualFormat,
        audioUrl,
        auditionsLength,
        cannotCode: latest?.cannotCode ?? '',
        dialogText: latest?.dialogText ?? '',
        restartedFromStart,
      });
      return;
    }

    post('reload-audio-result', {
      reloaded: true,
      preferred,
      requested: latest?.requested ?? lastRequestedTone,
      songUnsupported: latest?.songUnsupported ?? lastSongUnsupported,
      actualFormat,
      audioUrl,
      auditionsLength,
      cannotCode: latest?.cannotCode ?? '',
      dialogText: latest?.dialogText ?? '',
      restartedFromStart,
    });
  };

  let batchSnapshot: {
    modelId: string;
    savedTime: number;
    initialSrc: string;
    wasPlaying: boolean;
  } | null = null;

  const drainReloadQueue = async (): Promise<void> => {
    if (reloadInFlight) return;
    reloadInFlight = true;
    batchSnapshot = null;
    try {
      while (pendingReloadQuality !== null) {
        const quality = pendingReloadQuality;
        pendingReloadQuality = null;
        try {
          await performTrackReload(quality, () => pendingReloadQuality !== null);
        } catch {
          // A reload failure is reported by performTrackReload; keep the next
          // queued preference draining.
        }
      }
    } finally {
      batchSnapshot = null;
      reloadInFlight = false;
      if (pendingReloadQuality !== null) void drainReloadQueue();
    }
  };

  const reloadCurrentTrackForQuality = (preferred: ToneFlag): void => {
    pendingReloadQuality = preferred;
    if (!reloadInFlight) void drainReloadQueue();
  };

  const inboundRate = new Map<string, { windowStart: number; count: number }>();

  // Inbound messages from the isolated preload world.
  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window || event.origin !== bridgeOrigin) return;
    const data = event.data as
      | { __miguDesktopBridge?: boolean; token?: string; type?: string; payload?: unknown }
      | null;
    if (!data || data.__miguDesktopBridge !== true || data.token !== token) return;
    if (typeof data.type !== 'string') return;
    const inboundLimits: Record<string, number> = {
      command: 30,
      'media-session': 60,
      'request-state': 10,
      'set-audio-quality': 10,
      'reload-audio-quality': 10,
    };
    if (!Object.prototype.hasOwnProperty.call(inboundLimits, data.type)) return;
    const now = Date.now();
    const rate = inboundRate.get(data.type);
    const limit = inboundLimits[data.type] ?? 0;
    if (!rate || now - rate.windowStart >= 1000) {
      inboundRate.set(data.type, { windowStart: now, count: 1 });
    } else if (rate.count >= limit) {
      return;
    } else {
      rate.count += 1;
    }
    if (data.type === 'command') {
      handleCommand(data.payload);
    } else if (data.type === 'media-session') {
      applyMediaSession(data.payload);
    } else if (data.type === 'request-state') {
      requestEmit(true);
    } else if (data.type === 'set-audio-quality') {
      const next = normalizeToneFlag(data.payload);
      if (next) preferredAudioQuality = next;
    } else if (data.type === 'reload-audio-quality') {
      const next = normalizeToneFlag(data.payload);
      if (next) {
        preferredAudioQuality = next;
        reloadCurrentTrackForQuality(next);
      }
    }
  });

  // Periodic ~500ms tick while playing keeps progress smooth even when the page
  // throttles timeupdate events or plays in a detached Audio instance.
  window.setInterval(() => {
    if (snapshot().isPlaying) requestEmit(false);
  }, 500);

  const inspectAddedNodeForMedia = (node: Node): void => {
    if (!(node instanceof Element)) return;
    const tag = node.tagName;
    if (tag === 'AUDIO' || tag === 'VIDEO') {
      if (isMediaElement(node)) watchMedia(node);
      return;
    }
    if (node.childElementCount > 0) {
      try {
        const nested = node.querySelectorAll('audio,video');
        for (let i = 0; i < nested.length; i += 1) {
          const candidate = nested[i];
          if (isMediaElement(candidate)) watchMedia(candidate);
        }
      } catch {
        // Ignore query errors on exotic nodes.
      }
    }
  };

  const startDomObservation = (): void => {
    scanMedia();
    void resolveSdkPlayer();
    window.setTimeout(() => {
      if (!cachedSdkPlayer) void resolveSdkPlayer();
    }, 1500);
    window.setTimeout(() => {
      if (!cachedSdkPlayer) void resolveSdkPlayer();
    }, 4000);
    try {
      const target = document.documentElement || document;
      if (typeof MutationObserver === 'function' && target) {
        const observer = new MutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i += 1) {
            const added = mutations[i]!.addedNodes;
            for (let j = 0; j < added.length; j += 1) {
              inspectAddedNodeForMedia(added[j]!);
            }
          }
        });
        observer.observe(target, { childList: true, subtree: true });
      }
    } catch {
      // Ignore observation failures.
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startDomObservation, { once: true });
  } else {
    startDomObservation();
  }

  registerActionHandlers();
  post('ready', null);
  requestEmit(true);
}

const TOKEN = createToken();
let lastRawSnapshot: RawMediaSnapshot | null = null;
let lastSentKey = '';
let currentState: PlaybackState = createIdlePlaybackState();
let injected = false;

function createToken(): string {
  try {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random()
      .toString(36)
      .slice(2)}`;
  }
}

function domRoot(): QueryRoot {
  return document as unknown as QueryRoot;
}

function sendToMainWorld(type: string, payload: unknown): void {
  try {
    window.postMessage(
      { __miguDesktopBridge: true, token: TOKEN, type, payload },
      location.origin,
    );
  } catch {
    // Ignore postMessage failures during navigation.
  }
}

function isRawSdkTrackMeta(value: unknown): value is RawSdkTrackMeta {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  return (
    typeof raw.title === 'string' &&
    raw.title.trim().length > 0 &&
    raw.title.length <= 200 &&
    typeof raw.artist === 'string' &&
    raw.artist.length <= 160 &&
    typeof raw.coverUrl === 'string' &&
    raw.coverUrl.length <= 2048 &&
    typeof raw.songId === 'string' &&
    raw.songId.length <= 120
  );
}

function isRawSnapshot(value: unknown): value is RawMediaSnapshot {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  if (
    raw.sdkTrack !== undefined &&
    raw.sdkTrack !== null &&
    !isRawSdkTrackMeta(raw.sdkTrack)
  ) {
    return false;
  }
  return (
    typeof raw.hasMedia === 'boolean' &&
    typeof raw.isPlaying === 'boolean' &&
    typeof raw.currentTime === 'number' &&
    Number.isFinite(raw.currentTime) &&
    raw.currentTime >= 0 &&
    typeof raw.duration === 'number' &&
    Number.isFinite(raw.duration) &&
    raw.duration >= 0 &&
    typeof raw.mediaSrc === 'string' &&
    raw.mediaSrc.length <= 4096
  );
}

function roundTime(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function derivePlaybackState(snapshot: RawMediaSnapshot): PlaybackState {
  const root = domRoot();
  const metadata = extractMiguMetadata(root, {
    baseUrl: location.href,
    documentTitle: document.title,
    mediaSrc: snapshot.mediaSrc,
  });
  // When the active <audio> stream matches an authoritative SDK media record,
  // prefer that exact track's metadata over DOM text so the taskbar/lyrics
  // never diverge from the song actually playing.
  const sdkTitle = snapshot.sdkTrack ? cleanText(snapshot.sdkTrack.title, 200) : '';
  const sdkArtist = snapshot.sdkTrack
    ? cleanText(snapshot.sdkTrack.artist, 160)
    : '';
  const sdkCover = snapshot.sdkTrack
    ? resolveImageUrl(snapshot.sdkTrack.coverUrl, location.href)
    : '';
  const resolvedTitle = sdkTitle || metadata.title;
  const resolvedArtist = sdkTitle
    ? sdkArtist || (metadata.title === sdkTitle ? metadata.artist : '')
    : metadata.artist;
  const resolvedCover = sdkTitle
    ? sdkCover || (metadata.title === sdkTitle ? metadata.coverUrl : '')
    : metadata.coverUrl;

  const canControl =
    snapshot.hasMedia ||
    Boolean(
      findFirstUsable(root, MIGU_SELECTORS.playPause) ||
        findFirstUsable(root, MIGU_SELECTORS.previousTrack) ||
        findFirstUsable(root, MIGU_SELECTORS.nextTrack),
    );

  let duration =
    snapshot.duration > 0
      ? snapshot.duration
      : parseClockTime(extractText(root, MIGU_SELECTORS.progressDuration, 32));
  let currentTime = snapshot.hasMedia
    ? snapshot.currentTime
    : parseClockTime(extractText(root, MIGU_SELECTORS.progressCurrent, 32));
  if (!Number.isFinite(duration) || duration < 0) duration = 0;
  if (!Number.isFinite(currentTime) || currentTime < 0) currentTime = 0;
  if (duration > 0) currentTime = Math.min(currentTime, duration);

  return {
    title: resolvedTitle,
    artist: resolvedArtist,
    coverUrl: resolvedCover,
    isPlaying: snapshot.isPlaying,
    currentTime: roundTime(currentTime),
    duration: roundTime(duration),
    canControl,
    updatedAt: Date.now(),
  };
}

function sendMediaSessionUpdate(
  state: PlaybackState,
  hasMedia: boolean,
  forcePosition = false,
): void {
  sendToMainWorld('media-session', {
    metadata: state.title
      ? {
          title: state.title,
          artist: state.artist || '未知歌手',
          coverUrl: state.coverUrl,
          album: '咪咕音乐',
        }
      : null,
    playbackState: state.isPlaying ? 'playing' : hasMedia ? 'paused' : 'none',
    duration: state.duration,
    position: state.currentTime,
    forcePosition: forcePosition === true,
  });
}

function handleRawSnapshot(snapshot: RawMediaSnapshot): void {
  lastRawSnapshot = snapshot;
  const sdkTitle = snapshot.sdkTrack
    ? cleanText(snapshot.sdkTrack.title, 200)
    : '';
  activeSdkSongId = sdkTitle ? snapshot.sdkTrack?.songId?.trim() ?? '' : '';
  const state = derivePlaybackState(snapshot);
  const trackKey = `${state.title.trim().replace(/\s+/g, ' ').toLowerCase()}\u0001${state.artist
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()}`;
  const mediaSrc = snapshot.mediaSrc || '';
  const trackChanged =
    lastQualityTrackKey !== '' && trackKey !== lastQualityTrackKey;
  const mediaChanged =
    lastQualityMediaSrc !== '' &&
    mediaSrc !== '' &&
    mediaSrc !== lastQualityMediaSrc;
  const recentlyFromListenMedia =
    lastListenMediaAt > 0 && Date.now() - lastListenMediaAt < 15_000;
  const matchesRecentListen =
    recentlyFromListenMedia &&
    ((mediaSrc !== '' &&
      lastListenAudioUrl !== '' &&
      mediaSrc === lastListenAudioUrl) ||
      mediaSrc === '');
  let actualStateChanged = false;
  if ((trackChanged || mediaChanged) && !matchesRecentListen) {
    // New track or materially different stream: stale server actual-quality
    // metadata must not leak onto the next payload.
    serverActualAudioQuality = null;
    lastListenAuditionsLength = 0;
    lastListenSongUnsupported = false;
    lastListenAudioUrl = '';
    actualStateChanged = true;
  }
  if (trackKey !== lastQualityTrackKey) lastQualityTrackKey = trackKey;
  if (mediaSrc !== lastQualityMediaSrc) lastQualityMediaSrc = mediaSrc;
  const inferredQuality = inferActualQualityFromMediaUrl(snapshot.mediaSrc);
  if (inferredQuality !== inferredActualAudioQuality) {
    inferredActualAudioQuality = inferredQuality;
    actualStateChanged = true;
  }
  if (actualStateChanged) {
    applyAudioQualityButtonState();
    renderAudioQualityPopoverIfOpen();
  }
  sendMediaSessionUpdate(state, snapshot.hasMedia);

  const key = [
    state.title,
    state.artist,
    state.coverUrl,
    state.isPlaying ? '1' : '0',
    state.canControl ? '1' : '0',
    state.currentTime.toFixed(1),
    state.duration.toFixed(1),
  ].join('\u0001');
  if (key !== lastSentKey) {
    lastSentKey = key;
    currentState = state;
    ipcRenderer.send(IPC.BridgeState, state);
  }
  handleLyricsForPlaybackState(state);
}

function clickFirst(selectors: readonly string[]): boolean {
  const element = findFirstUsable(domRoot(), selectors);
  if (!element || typeof element.click !== 'function') return false;
  try {
    element.click();
    return true;
  } catch {
    return false;
  }
}

function isPlayerCommand(value: unknown): value is PlayerCommand {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  if (raw.action === 'playPause' || raw.action === 'previousTrack' || raw.action === 'nextTrack') {
    return true;
  }
  return raw.action === 'seek' && typeof raw.time === 'number' && Number.isFinite(raw.time);
}

function executePlayerCommand(input: unknown): void {
  if (!isPlayerCommand(input)) return;
  const command = input;
  switch (command.action) {
    case 'playPause':
      if (clickFirst(MIGU_SELECTORS.playPause)) return;
      sendToMainWorld('command', { command: 'toggle-playback' });
      break;
    case 'previousTrack':
      if (clickFirst(MIGU_SELECTORS.previousTrack)) return;
      sendToMainWorld('command', { command: 'previous-track' });
      break;
    case 'nextTrack':
      if (clickFirst(MIGU_SELECTORS.nextTrack)) return;
      sendToMainWorld('command', { command: 'next-track' });
      break;
    case 'seek':
      sendToMainWorld('command', {
        command: 'seek',
        time: Math.max(0, command.time),
      });
      break;
  }
}

function handleBridgeAction(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const action = (payload as { action?: unknown; time?: unknown }).action;
  const state = currentState;
  switch (action) {
    case 'play':
      if (!state.isPlaying) executePlayerCommand({ action: 'playPause' });
      break;
    case 'pause':
      if (state.isPlaying) executePlayerCommand({ action: 'playPause' });
      break;
    case 'previousTrack':
      executePlayerCommand({ action: 'previousTrack' });
      break;
    case 'nextTrack':
      executePlayerCommand({ action: 'nextTrack' });
      break;
    case 'seek': {
      const time = Number((payload as { time?: unknown }).time);
      if (Number.isFinite(time)) {
        executePlayerCommand({ action: 'seek', time: Math.max(0, time) });
      }
      break;
    }
  }
}

function isAllowedBridgePage(): boolean {
  try {
    return (
      window === window.top &&
      location.protocol === 'https:' &&
      location.port === '' &&
      isAllowedBridgePageHostname(location.hostname)
    );
  } catch {
    return false;
  }
}

function injectMainWorldBridge(): void {
  if (injected || !isAllowedBridgePage()) return;
  injected = true;
  const script = `(${installMainWorldBridge.toString()})(${JSON.stringify(TOKEN)}, (${installSdkPlayerGuard.toString()}));`;
  try {
    void webFrame.executeJavaScript(script).catch((error: unknown) => {
      console.warn('[MiguDesktop] Failed to inject Player Bridge:', error);
    });
  } catch (error) {
    console.warn('[MiguDesktop] Failed to execute Player Bridge injection:', error);
  }
}

interface LyricsCatalogEntry {
  songId: string;
  title: string;
  artist: string;
  lrcUrl: string;
}

const lyricsCatalogById = new BoundedCache<string, LyricsCatalogEntry>(
  CATALOG_CACHE_LIMIT,
);
const lyricsCatalogByTrack = new BoundedCache<string, string>(
  CATALOG_CACHE_LIMIT,
);
const lyricsCatalogByTitle = new BoundedCache<string, LyricsCatalogEntry[]>(
  CATALOG_CACHE_LIMIT,
);
const lyricsCatalogByUrl = new BoundedCache<string, LyricsCatalogEntry[]>(
  CATALOG_CACHE_LIMIT,
);
const persistedStorageMemo = new BoundedCache<
  string,
  { raw: string; currentId: string }
>(250);
const lyricsRawByUrl = new BoundedCache<string, string>(
  LYRICS_RAW_CACHE_LIMIT,
);
const audioCatalogByTrack = new BoundedCache<string, ExtractedAudioFormats>(
  CATALOG_CACHE_LIMIT,
);
const audioCatalogBySongId = new BoundedCache<string, ExtractedAudioFormats>(
  CATALOG_CACHE_LIMIT,
);
const audioCatalogByContentId = new BoundedCache<string, ExtractedAudioFormats>(
  CATALOG_CACHE_LIMIT,
);
const audioCatalogByTitle = new BoundedCache<string, ExtractedAudioFormats[]>(
  AUDIO_TITLE_CACHE_LIMIT,
);
let inferredActualAudioQuality: AudioQuality | null = null;
let serverActualAudioQuality: AudioQuality | null = null;
let lastListenAuditionsLength = 0;
let lastListenSongUnsupported = false;
let persistedSongId = '';
let activeSdkSongId = '';
let lastQualityTrackKey = '';
let lastQualityMediaSrc = '';
let lastListenMediaAt = 0;
let lastListenAudioUrl = '';
let activeLyricsTitle = '';
let activeLyricsArtist = '';
let lastBridgeLyricsSignature = '';
let lastPersistedLyricsScanAt = 0;
let lyricsEmptyFallbackTimer: number | null = null;
let pendingRawLyrics: {
  url: string;
  rawLrc: string;
  at: number;
  consumed: boolean;
} | null = null;

function normalizeLyricsLookup(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[\/／,，、&·•\-—_()（）]/g, '');
}

function lyricsTrackLookupKey(title: string, artist: string): string {
  return `${normalizeLyricsLookup(title)}\u0001${normalizeLyricsLookup(artist)}`;
}

function entryMatchesTrack(
  entry: { title: string; artist: string },
  title: string,
  artist: string,
  normalize: (value: string) => string,
): boolean {
  const entryTitle = normalize(entry.title);
  const currentTitle = normalize(title);
  if (!entryTitle || !currentTitle || entryTitle !== currentTitle) return false;
  const entryArtist = normalize(entry.artist);
  const currentArtist = normalize(artist);
  if (!entryArtist || !currentArtist) return true;
  return (
    entryArtist === currentArtist ||
    entryArtist.includes(currentArtist) ||
    currentArtist.includes(entryArtist)
  );
}

function normalizeLyricsResourceUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return normalizeMiguLyricsUrl(new URL(trimmed, location.href).href);
  } catch {
    return '';
  }
}

function scalarValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function artistValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => artistValue(item))
      .filter((item) => item.length > 0)
      .join(' / ');
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return artistValue(
      record.singerName ??
        record.artistName ??
        record.name ??
        record.artist ??
        record.title,
    );
  }
  return '';
}

function artistFromRecord(record: Record<string, unknown>): string {
  for (const key of [
    'singerList',
    'singerName',
    'singerNames',
    'singers',
    'artistName',
    'artist',
    'singer',
    'artists',
  ]) {
    const value = artistValue(record[key]);
    if (value) return value;
  }
  return '';
}

function storeLyricsCatalogEntry(entry: LyricsCatalogEntry): boolean {
  let changed = false;
  if (entry.songId) {
    const existing = lyricsCatalogById.get(entry.songId);
    if (
      !existing ||
      existing.lrcUrl !== entry.lrcUrl ||
      existing.title !== entry.title ||
      existing.artist !== entry.artist
    ) {
      lyricsCatalogById.set(entry.songId, { ...entry });
      changed = true;
    }
  }
  if (entry.title && entry.artist) {
    const key = lyricsTrackLookupKey(entry.title, entry.artist);
    if (lyricsCatalogByTrack.get(key) !== entry.lrcUrl) {
      lyricsCatalogByTrack.set(key, entry.lrcUrl);
      changed = true;
    }
  }
  if (entry.title) {
    const titleKey = normalizeLyricsLookup(entry.title);
    const list = lyricsCatalogByTitle.get(titleKey) ?? [];
    const identity = `${entry.lrcUrl}\u0001${normalizeLyricsLookup(entry.artist)}`;
    const existingIndex = list.findIndex(
      (candidate) =>
        `${candidate.lrcUrl}\u0001${normalizeLyricsLookup(candidate.artist)}` ===
        identity,
    );
    if (existingIndex < 0) {
      list.push({ ...entry });
      lyricsCatalogByTitle.set(titleKey, list.slice(-32));
      changed = true;
    } else if (
      list[existingIndex]!.songId !== entry.songId ||
      list[existingIndex]!.artist !== entry.artist ||
      list[existingIndex]!.title !== entry.title
    ) {
      list[existingIndex] = { ...entry };
      lyricsCatalogByTitle.set(titleKey, list);
      changed = true;
    }

    const byUrl = lyricsCatalogByUrl.get(entry.lrcUrl) ?? [];
    const urlIdentity = `${normalizeLyricsLookup(entry.title)}\u0001${normalizeLyricsLookup(entry.artist)}`;
    const urlIndex = byUrl.findIndex(
      (candidate) =>
        `${normalizeLyricsLookup(candidate.title)}\u0001${normalizeLyricsLookup(candidate.artist)}` ===
        urlIdentity,
    );
    if (urlIndex < 0) {
      byUrl.push({ ...entry });
      lyricsCatalogByUrl.set(entry.lrcUrl, byUrl.slice(-16));
    } else {
      byUrl[urlIndex] = { ...entry };
      lyricsCatalogByUrl.set(entry.lrcUrl, byUrl);
    }
  }
  return changed;
}

function normalizeAudioLookup(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[\/／,，、&·•\-—_()（）]/g, '');
}

function audioTrackLookupKey(title: string, artist: string): string {
  return `${normalizeAudioLookup(title)}\u0001${normalizeAudioLookup(artist)}`;
}

function storeAudioCatalogEntry(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const record = raw as Record<string, unknown>;
  const title = scalarValue(record.title).slice(0, 200);
  if (!title || !Array.isArray(record.formats)) return false;
  const formats: AudioFormatInfo[] = [];
  for (const item of record.formats.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const formatRecord = item as Record<string, unknown>;
    const quality = sanitizeAudioQuality(formatRecord.quality);
    if (!isValidAudioQuality(formatRecord.quality)) continue;
    if (formats.some((existing) => existing.quality === quality)) continue;
    const sizeBytes =
      typeof formatRecord.sizeBytes === 'number' &&
      Number.isFinite(formatRecord.sizeBytes)
        ? formatRecord.sizeBytes
        : null;
    formats.push({
      quality,
      formatType: scalarValue(formatRecord.formatType) || quality,
      sizeBytes,
      sizeLabel: scalarValue(formatRecord.sizeLabel),
      fileType: scalarValue(formatRecord.fileType),
      vip: formatRecord.vip === true,
      tags: Array.isArray(formatRecord.tags)
        ? formatRecord.tags
            .filter((tag): tag is string => typeof tag === 'string')
            .slice(0, 24)
        : [],
    });
  }
  if (formats.length === 0) return false;
  const entry: ExtractedAudioFormats = {
    songId: scalarValue(record.songId).slice(0, 120),
    contentId: scalarValue(record.contentId).slice(0, 120),
    title,
    artist: scalarValue(record.artist).slice(0, 160),
    formats,
  };
  const identity =
    entry.contentId || entry.songId || `${entry.title}\u0001${entry.artist}`;
  if (entry.songId) audioCatalogBySongId.set(entry.songId, entry);
  if (entry.contentId) audioCatalogByContentId.set(entry.contentId, entry);
  audioCatalogByTrack.set(audioTrackLookupKey(entry.title, entry.artist), entry);
  const titleKey = normalizeAudioLookup(entry.title);
  const sameTitle = audioCatalogByTitle.get(titleKey) ?? [];
  const existingIndex = sameTitle.findIndex(
    (candidate) =>
      (candidate.contentId || candidate.songId || `${candidate.title}\u0001${candidate.artist}`) ===
      identity,
  );
  if (existingIndex >= 0) sameTitle[existingIndex] = entry;
  else sameTitle.push(entry);
  audioCatalogByTitle.set(titleKey, sameTitle.slice(-30));
  return true;
}

function isValidAudioQuality(value: unknown): value is AudioQuality {
  return value === 'PQ' || value === 'HQ' || value === 'SQ' || value === 'ZQ24';
}

function getEffectiveActualAudioQuality(): AudioQuality | null {
  return serverActualAudioQuality ?? inferredActualAudioQuality;
}

function handleListenMediaMessage(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;
  const audioUrl =
    typeof record.audioUrl === 'string' && record.audioUrl.length <= 4096
      ? record.audioUrl
      : '';
  const actual = isValidAudioQuality(record.actualFormat)
    ? record.actualFormat
    : audioUrl
      ? inferActualQualityFromMediaUrl(audioUrl)
      : null;
  if (record.ok === false && !audioUrl && actual === null) {
    return;
  }
  serverActualAudioQuality = actual;
  lastListenAudioUrl = audioUrl;
  const auditions = Number(record.auditionsLength);
  lastListenAuditionsLength =
    Number.isFinite(auditions) && auditions > 0 ? Math.round(auditions) : 0;
  lastListenSongUnsupported = record.songUnsupported === true;
  lastListenMediaAt = Date.now();
  applyAudioQualityButtonState();
  renderAudioQualityPopoverIfOpen();
}

function handleReloadAudioResultMessage(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;
  const preferred = sanitizeAudioQuality(record.preferred ?? preferredAudioQuality);
  const requested = sanitizeAudioQuality(record.requested ?? preferred);
  const prefMeta = getAudioQualityMeta(preferred);
  const reloaded = record.reloaded === true;
  const songUnsupported = record.songUnsupported === true;
  const audioUrl =
    typeof record.audioUrl === 'string' && record.audioUrl.length <= 4096
      ? record.audioUrl
      : '';
  const freshActual = isValidAudioQuality(record.actualFormat)
    ? record.actualFormat
    : audioUrl
      ? inferActualQualityFromMediaUrl(audioUrl)
      : null;
  const auditions = Number(record.auditionsLength);
  const auditionsLength =
    Number.isFinite(auditions) && auditions > 0 ? Math.round(auditions) : 0;
  const dialogText =
    typeof record.dialogText === 'string'
      ? record.dialogText.trim().slice(0, 500)
      : '';
  const restartedFromStart = record.restartedFromStart === true;

  if (!reloaded) {
    const reason = typeof record.reason === 'string' ? record.reason : '';
    if (reason !== 'unchanged' && freshActual !== null) {
      serverActualAudioQuality = freshActual;
      lastListenAuditionsLength = auditionsLength;
      lastListenSongUnsupported = songUnsupported;
      lastListenMediaAt = Date.now();
      applyAudioQualityButtonState();
      renderAudioQualityPopoverIfOpen();
    }
    if (reason === 'no-track') {
      showAudioQualityToast(`已设为默认音质：${prefMeta.label}`);
    } else if (reason === 'timeout') {
      showAudioQualityToast(
        `切换为${prefMeta.label}超时，已保留当前播放；切歌或重播后生效`,
        3600,
      );
    } else if (reason === 'load-failed') {
      showAudioQualityToast(
        dialogText
          ? `无法切换为${prefMeta.label}：${dialogText}`
          : `当前账号无${prefMeta.label}（${prefMeta.badge}）权限或该曲目暂不可播`,
        3600,
      );
    } else {
      showAudioQualityToast(`已切换为${prefMeta.label}，切歌或重新播放后生效`);
    }
    return;
  }

  const actual = freshActual ?? getEffectiveActualAudioQuality();
  if (freshActual) serverActualAudioQuality = freshActual;
  if (audioUrl) lastListenAudioUrl = audioUrl;
  lastListenAuditionsLength = auditionsLength;
  lastListenSongUnsupported = songUnsupported;
  lastListenMediaAt = Date.now();
  applyAudioQualityButtonState();
  renderAudioQualityPopoverIfOpen();

  if (actual && isLowerAudioQuality(actual, requested)) {
    const actualMeta = getAudioQualityMeta(actual);
    showAudioQualityToast(
      `当前账号暂无${prefMeta.label}（${prefMeta.badge}）权限，已自动降级为${actualMeta.label}${
        restartedFromStart && auditionsLength > 0
          ? '，试听版已从头播放'
          : ''
      }`,
      3800,
    );
    return;
  }

  if (songUnsupported && actual) {
    const actualMeta = getAudioQualityMeta(actual);
    showAudioQualityToast(
      `当前歌曲暂不支持${prefMeta.label}，已播放${actualMeta.label}${
        restartedFromStart && auditionsLength > 0
          ? '，试听版已从头播放'
          : ''
      }`,
      3200,
    );
    return;
  }

  const displayMeta = actual ? getAudioQualityMeta(actual) : prefMeta;
  if (auditionsLength > 0) {
    showAudioQualityToast(
      restartedFromStart
        ? `已切换为${displayMeta.label}，试听版已从头播放`
        : `已切换为${displayMeta.label}（当前账号仅支持 ${auditionsLength} 秒试听）`,
      3600,
    );
    return;
  }
  showAudioQualityToast(
    restartedFromStart
      ? `已切换为${displayMeta.label}，已从头播放`
      : `已实时切换为${displayMeta.label}`,
  );
}

function handleAudioCatalogMessage(payload: unknown): void {
  if (!Array.isArray(payload)) return;
  let changed = false;
  for (const item of payload.slice(0, 120)) {
    if (storeAudioCatalogEntry(item)) changed = true;
  }
  if (changed) renderAudioQualityPopoverIfOpen();
}

function lookupCatalogEntryBySongIds<T extends { title: string; artist: string }>(
  cache: BoundedCache<string, T>,
  title: string,
  artist: string,
  normalize: (value: string) => string,
): T | null {
  for (const songId of [activeSdkSongId, persistedSongId]) {
    if (!songId) continue;
    const entry = cache.get(songId);
    if (entry && entryMatchesTrack(entry, title, artist, normalize)) {
      return entry;
    }
  }
  return null;
}

function getCurrentAudioCatalogEntry(): ExtractedAudioFormats | null {
  const title = currentState.title.trim();
  const artist = currentState.artist.trim();
  if (!title) return null;
  const byId = lookupCatalogEntryBySongIds(
    audioCatalogBySongId,
    title,
    artist,
    normalizeAudioLookup,
  );
  if (byId) return byId;
  const exact = audioCatalogByTrack.get(audioTrackLookupKey(title, artist));
  if (exact) return exact;
  const sameTitle = audioCatalogByTitle.get(normalizeAudioLookup(title));
  if (!sameTitle || sameTitle.length === 0) return null;
  if (sameTitle.length === 1) {
    const only = sameTitle[0];
    if (
      only &&
      entryMatchesTrack(only, title, artist, normalizeAudioLookup)
    ) {
      return only;
    }
    return null;
  }
  const normalizedArtist = normalizeAudioLookup(artist);
  if (normalizedArtist) {
    const matchedWithArtist = sameTitle.find(
      (entry) =>
        normalizeAudioLookup(entry.artist).length > 0 &&
        entryMatchesTrack(entry, title, artist, normalizeAudioLookup),
    );
    if (matchedWithArtist) return matchedWithArtist;
    const matched = sameTitle.find((entry) =>
      entryMatchesTrack(entry, title, artist, normalizeAudioLookup),
    );
    if (matched) return matched;
  }
  return null;
}

function handleLyricsCatalogMessage(payload: unknown): void {
  if (!Array.isArray(payload)) return;
  let changed = false;
  for (const item of payload.slice(0, 400)) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const lrcUrl = normalizeLyricsResourceUrl(record.lrcUrl);
    if (!lrcUrl) continue;
    const entry: LyricsCatalogEntry = {
      songId: scalarValue(record.songId).slice(0, 120),
      title: scalarValue(record.title).slice(0, 200),
      artist: scalarValue(record.artist).slice(0, 160),
      lrcUrl,
    };
    if (storeLyricsCatalogEntry(entry)) changed = true;
  }
  if (changed) handleLyricsDataChanged();
}

function handleLyricsRawMessage(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;
  const rawLrc =
    typeof record.rawLrc === 'string' ? record.rawLrc : '';
  if (!rawLrc.trim()) return;
  if (
    rawLrc.length > MAX_LYRICS_RAW_BYTES ||
    new TextEncoder().encode(rawLrc).byteLength > MAX_LYRICS_RAW_BYTES
  ) {
    return;
  }
  const url = normalizeLyricsResourceUrl(record.url);
  if (!url) return;
  lyricsRawByUrl.set(url, rawLrc);
  pendingRawLyrics = { url, rawLrc, at: Date.now(), consumed: false };
  handleLyricsDataChanged();
}

function isLyricsUrlKnownForDifferentTrack(
  lrcUrl: string,
  title: string,
  artist: string,
): boolean {
  const entries = lyricsCatalogByUrl.get(lrcUrl);
  if (!entries || entries.length === 0) return false;
  const titledEntries = entries.filter((entry) => entry.title.trim().length > 0);
  if (titledEntries.length === 0) return false;
  return !titledEntries.some((entry) =>
    entryMatchesTrack(entry, title, artist, normalizeLyricsLookup),
  );
}

function resolveCatalogLyricsUrl(title: string, artist: string): string {
  const byId = lookupCatalogEntryBySongIds(
    lyricsCatalogById,
    title,
    artist,
    normalizeLyricsLookup,
  );
  if (byId) return byId.lrcUrl;
  const exact = lyricsCatalogByTrack.get(lyricsTrackLookupKey(title, artist));
  if (exact) return exact;
  const titleKey = normalizeLyricsLookup(title);
  const candidates = lyricsCatalogByTitle.get(titleKey);
  if (!candidates || candidates.length === 0) return '';
  if (candidates.length === 1) {
    const only = candidates[0];
    if (
      only &&
      entryMatchesTrack(only, title, artist, normalizeLyricsLookup)
    ) {
      return only.lrcUrl;
    }
    return '';
  }
  const normalizedArtist = normalizeLyricsLookup(artist);
  if (normalizedArtist) {
    const matchedWithArtist = candidates.find(
      (entry) =>
        normalizeLyricsLookup(entry.artist).length > 0 &&
        entryMatchesTrack(entry, title, artist, normalizeLyricsLookup),
    );
    if (matchedWithArtist) return matchedWithArtist.lrcUrl;
    const matched = candidates.find((entry) =>
      entryMatchesTrack(entry, title, artist, normalizeLyricsLookup),
    );
    if (matched) return matched.lrcUrl;
  }
  return '';
}

function isRealPlaybackTrack(state: PlaybackState): boolean {
  if (!state.title.trim()) return false;
  // A generic page title / browsed song list can appear before playback starts
  // (canControl may be true from DOM controls), so only trust an actually
  // loaded/played media timeline as the current track for lyric matching.
  return state.isPlaying || state.currentTime > 0 || state.duration > 0;
}

function attemptSendLyrics(allowEmpty: boolean): boolean {
  const title = activeLyricsTitle.trim();
  const artist = activeLyricsArtist.trim();
  if (!title) return false;

  const catalogUrl = resolveCatalogLyricsUrl(title, artist);
  let lrcUrl = catalogUrl;
  let rawLrc = lrcUrl ? lyricsRawByUrl.get(lrcUrl) ?? '' : '';
  if (
    !rawLrc &&
    pendingRawLyrics &&
    Date.now() - pendingRawLyrics.at <= 15_000
  ) {
    if (
      (!lrcUrl || pendingRawLyrics.url === lrcUrl) &&
      !isLyricsUrlKnownForDifferentTrack(pendingRawLyrics.url, title, artist)
    ) {
      rawLrc = pendingRawLyrics.rawLrc;
      pendingRawLyrics.consumed = true;
      if (!lrcUrl && pendingRawLyrics.url) lrcUrl = pendingRawLyrics.url;
    }
  }
  if (!lrcUrl) rawLrc = '';

  if (!lrcUrl && !rawLrc && !allowEmpty) return false;
  const audioEntry = getCurrentAudioCatalogEntry();
  const persistedLyricsEntry = persistedSongId
    ? lyricsCatalogById.get(persistedSongId)
    : undefined;
  const persistedAudioEntry = persistedSongId
    ? audioCatalogBySongId.get(persistedSongId)
    : undefined;
  const persistedVerified =
    Boolean(persistedSongId) &&
    ((persistedLyricsEntry !== undefined &&
      entryMatchesTrack(
        persistedLyricsEntry,
        title,
        artist,
        normalizeLyricsLookup,
      )) ||
      (persistedAudioEntry !== undefined &&
        entryMatchesTrack(
          persistedAudioEntry,
          title,
          artist,
          normalizeAudioLookup,
        )));
  const persistedContradicted =
    Boolean(persistedSongId) &&
    ((persistedLyricsEntry !== undefined &&
      !entryMatchesTrack(
        persistedLyricsEntry,
        title,
        artist,
        normalizeLyricsLookup,
      )) ||
      (persistedAudioEntry !== undefined &&
        !entryMatchesTrack(
          persistedAudioEntry,
          title,
          artist,
          normalizeAudioLookup,
        )));
  const sdkLyricsEntry = activeSdkSongId
    ? lyricsCatalogById.get(activeSdkSongId)
    : undefined;
  const sdkAudioEntry = activeSdkSongId
    ? audioCatalogBySongId.get(activeSdkSongId)
    : undefined;
  const sdkContradicted =
    Boolean(activeSdkSongId) &&
    ((sdkLyricsEntry !== undefined &&
      !entryMatchesTrack(sdkLyricsEntry, title, artist, normalizeLyricsLookup)) ||
      (sdkAudioEntry !== undefined &&
        !entryMatchesTrack(sdkAudioEntry, title, artist, normalizeAudioLookup)));
  const resolvedSongId =
    (!sdkContradicted ? activeSdkSongId : '') ||
    (persistedVerified ? persistedSongId : '') ||
    audioEntry?.songId ||
    (!persistedContradicted ? persistedSongId : '') ||
    '';

  const payload: BridgeLyricsPayload = {
    trackKey: `${title}\u0001${artist}`,
    title,
    artist,
    songId: resolvedSongId || undefined,
    lrcUrl: lrcUrl || '',
    rawLrc: rawLrc || '',
  };
  const signature = `${payload.trackKey}\u0001${payload.songId ?? ''}\u0001${payload.lrcUrl}\u0001${payload.rawLrc}`;
  if (signature === lastBridgeLyricsSignature) {
    if (lyricsEmptyFallbackTimer !== null) {
      window.clearTimeout(lyricsEmptyFallbackTimer);
      lyricsEmptyFallbackTimer = null;
    }
    return true;
  }
  lastBridgeLyricsSignature = signature;
  if (lyricsEmptyFallbackTimer !== null) {
    window.clearTimeout(lyricsEmptyFallbackTimer);
    lyricsEmptyFallbackTimer = null;
  }
  ipcRenderer.send(IPC.BridgeLyrics, payload);
  return true;
}

function handleLyricsDataChanged(): void {
  if (!activeLyricsTitle) return;
  attemptSendLyrics(false);
}

function handleLyricsForPlaybackState(state: PlaybackState): void {
  const hasTrack = isRealPlaybackTrack(state);
  const title = hasTrack ? state.title.trim() : '';
  const artist = hasTrack ? state.artist.trim() : '';
  if (title === activeLyricsTitle && artist === activeLyricsArtist) return;

  activeLyricsTitle = title;
  activeLyricsArtist = artist;
  if (
    pendingRawLyrics &&
    (pendingRawLyrics.consumed || Date.now() - pendingRawLyrics.at > 15_000)
  ) {
    pendingRawLyrics = null;
  }
  lastBridgeLyricsSignature = '';
  if (lyricsEmptyFallbackTimer !== null) {
    window.clearTimeout(lyricsEmptyFallbackTimer);
    lyricsEmptyFallbackTimer = null;
  }

  if (!title) {
    ipcRenderer.send(IPC.BridgeLyrics, {
      trackKey: '',
      title: '',
      artist: '',
      lrcUrl: '',
      rawLrc: '',
    } satisfies BridgeLyricsPayload);
    lastBridgeLyricsSignature = 'idle';
    return;
  }

  if (resolveCatalogLyricsUrl(title, artist) && attemptSendLyrics(false)) {
    return;
  }
  scanPersistedLyricsState(true);
  if (attemptSendLyrics(false)) return;
  // Give Migu's by-songids request a short window to populate lrcUrl before
  // reporting an empty/纯音乐 state.
  lyricsEmptyFallbackTimer = window.setTimeout(() => {
    lyricsEmptyFallbackTimer = null;
    attemptSendLyrics(true);
  }, 1400);
}

function extractPersistedLyricsEntry(
  record: Record<string, unknown>,
): LyricsCatalogEntry | null {
  const lrcUrl =
    normalizeLyricsResourceUrl(record.lrcUrl) ||
    normalizeLyricsResourceUrl(record.lyricUrl) ||
    normalizeLyricsResourceUrl(record.lrcurl) ||
    normalizeLyricsResourceUrl(record.lyricurl);
  if (!lrcUrl) return null;
  return {
    songId: scalarValue(
      record.songId ??
        record.id ??
        record.resourceId ??
        record.songCode ??
        record.copyrightId,
    ).slice(0, 120),
    title: scalarValue(
      record.songName ?? record.name ?? record.title ?? record.songTitle,
    ).slice(0, 200),
    artist: artistFromRecord(record).slice(0, 160),
    lrcUrl,
  };
}

function scanPersistedLyricsState(force = false): void {
  const now = Date.now();
  if (!force && now - lastPersistedLyricsScanAt < 2500) return;
  lastPersistedLyricsScanAt = now;
  try {
    const storage = window.localStorage;
    if (!storage) return;
    let changed = false;
    let currentId = '';
    const previousSongId = persistedSongId;
    const count = Math.min(storage.length, 250);
    for (let i = 0; i < count; i += 1) {
      const key = storage.key(i);
      if (!key || key.length > 200) continue;
      const raw = storage.getItem(key);
      if (
        !raw ||
        raw.length > 1_500_000 ||
        !/lrc|lyric|song|music|player|play|current|pinia|store|persist/i.test(raw)
      ) {
        persistedStorageMemo.delete(key);
        continue;
      }
      const cached = persistedStorageMemo.get(key);
      if (cached && cached.raw === raw) {
        if (cached.currentId) currentId = cached.currentId;
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        persistedStorageMemo.set(key, { raw, currentId: '' });
        continue;
      }
      if (
        typeof parsed === 'string' &&
        (parsed.startsWith('{') || parsed.startsWith('['))
      ) {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          persistedStorageMemo.set(key, { raw, currentId: '' });
          continue;
        }
      }
      if (!parsed || typeof parsed !== 'object') {
        persistedStorageMemo.set(key, { raw, currentId: '' });
        continue;
      }

      let keyCurrentId = '';
      const walk = (value: unknown, depth: number, hint: string): void => {
        if (depth > 9 || !value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
          for (let index = 0; index < value.length && index < 1000; index += 1) {
            walk(value[index], depth + 1, hint);
          }
          return;
        }
        const record = value as Record<string, unknown>;
        const entry = extractPersistedLyricsEntry(record);
        if (entry && storeLyricsCatalogEntry(entry)) changed = true;

        const directCurrent = scalarValue(
          record.currentSongId ??
            record.currentModelId ??
            record.currentTrackId,
        );
        if (directCurrent) keyCurrentId = directCurrent;
        if (
          /^(currentModel|currentSong|currentMusic|currentPlaying|currentPlaySong|playModel|songInfo|currentTrack)$/i.test(
            hint,
          )
        ) {
          const hinted = scalarValue(
            record.songId ??
              record.id ??
              record.resourceId ??
              record.songCode,
          );
          if (hinted) keyCurrentId = hinted;
        }
        for (const childKey of Object.keys(record)) {
          if (
            childKey === 'lrcUrl' ||
            childKey === 'base64' ||
            childKey === 'cover' ||
            childKey === 'img'
          ) {
            continue;
          }
          const child = record[childKey];
          if (child && typeof child === 'object') {
            walk(child, depth + 1, childKey);
          }
        }
      };
      walk(parsed, 0, '');
      persistedStorageMemo.set(key, { raw, currentId: keyCurrentId });
      if (keyCurrentId) currentId = keyCurrentId;
    }
    persistedSongId = currentId;
    if (changed || persistedSongId !== previousSongId) {
      handleLyricsDataChanged();
    }
  } catch {
    // localStorage can be unavailable or contain non-JSON values.
  }
}

function observeDomMetadata(): void {
  let timer: number | null = null;
  let pendingUiSync = false;
  let pendingSnapshotSync = false;

  const isOwnBridgeNode = (node: Node | null): boolean => {
    const el = node instanceof Element ? node : node?.parentElement ?? null;
    if (!el) return false;
    return Boolean(
      el.closest(
        `#${AUDIO_QUALITY_POPOVER_ID}, #${AUDIO_QUALITY_TOAST_ID}, #${SETTINGS_GEAR_BTN_ID}, #${NAVIGATION_CONTROLS_ID}, #${AUDIO_QUALITY_BTN_ID}, #${LYRICS_BUTTON_ID}`,
      ),
    );
  };

  const isMetadataRelevantTarget = (node: Node | null): boolean => {
    if (!node) return false;
    if (
      node === document ||
      node === document.documentElement ||
      node === document.body
    ) {
      return true;
    }
    const el = node instanceof Element ? node : node.parentElement;
    if (!el) return false;
    if (el.tagName === 'TITLE' || el.tagName === 'HEAD') return true;
    return Boolean(
      el.closest('.footer-player, [class*="player"], .player-bar, .player'),
    );
  };

  const schedule = (): void => {
    if (timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      const runUi = pendingUiSync;
      const runSnapshot = pendingSnapshotSync;
      pendingUiSync = false;
      pendingSnapshotSync = false;
      if (runUi) {
        ensureClientLinkHideStyle();
        ensureSettingsGearButton();
        ensureFooterControls();
        ensureNavigationControls();
        if (
          document.querySelector(
            '.migu-aside .el-popper.operate-popover:not([aria-hidden="true"])',
          )
        ) {
          scheduleSidebarPopoverFit();
        }
      }
      if (runSnapshot && lastRawSnapshot) handleRawSnapshot(lastRawSnapshot);
    }, 500);
  };

  const onMutations = (mutations: MutationRecord[]): void => {
    for (let i = 0; i < mutations.length; i += 1) {
      const mutation = mutations[i]!;
      const target = mutation.target;
      if (isOwnBridgeNode(target)) continue;
      const el = target instanceof Element ? target : target.parentElement;
      if (isMetadataRelevantTarget(target)) {
        pendingSnapshotSync = true;
        pendingUiSync = true;
      } else if (el && el.closest('#pageHeader, .migu-aside')) {
        pendingUiSync = true;
      } else if (mutation.type === 'childList') {
        if (
          !document.getElementById(CLIENT_LINK_HIDE_STYLE_ID) ||
          !document.getElementById(SETTINGS_GEAR_BTN_ID) ||
          !document.getElementById(AUDIO_QUALITY_BTN_ID) ||
          !document.getElementById(NAVIGATION_CONTROLS_ID)
        ) {
          pendingUiSync = true;
        }
        for (let j = 0; j < mutation.addedNodes.length; j += 1) {
          const added = mutation.addedNodes[j];
          if (!(added instanceof Element)) continue;
          if (
            added.matches(
              '.footer-player, [class*="player"], .player-bar, .player',
            ) ||
            added.querySelector('.footer-player')
          ) {
            pendingSnapshotSync = true;
            pendingUiSync = true;
            break;
          }
        }
      }
      if (pendingSnapshotSync && pendingUiSync) break;
    }
    if (pendingUiSync || pendingSnapshotSync) schedule();
  };

  const start = (): void => {
    try {
      ensureClientLinkHideStyle();
      ensureSettingsGearButton();
      ensureFooterControls();
      ensureNavigationControls();
      const target = document.documentElement || document;
      if (typeof MutationObserver !== 'function' || !target) return;
      const observer = new MutationObserver(onMutations);
      observer.observe(target, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['src', 'title', 'aria-label', 'class'],
      });
    } catch {
      // Observation is an enhancement; the audio bridge still works.
    }
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

/**
 * Secondary safety net for the redundant top-right "客户端" header link. The
 * selector is strictly scoped to the v5 header structure and never touches the
 * search box, login/user area, page content or footer.
 */
function ensureClientLinkHideStyle(): void {
  try {
    if (document.getElementById(CLIENT_LINK_HIDE_STYLE_ID)) return;
    const host = document.head || document.documentElement;
    if (!host) return;
    const style = document.createElement('style');
    style.id = CLIENT_LINK_HIDE_STYLE_ID;
    style.textContent = CLIENT_LINK_HIDE_CSS;
    host.appendChild(style);
  } catch {
    // Falls back to the main-process insertCSS rule.
  }
}

const SIDEBAR_POPOVER_SHIFT_VAR = '--migudesktop-sidebar-popover-shift-y';
let sidebarPopoverFitRaf: number | null = null;
let sidebarPopoverFitTimer: number | null = null;

function getSidebarPopoverShift(popover: HTMLElement): number {
  const raw = popover.style.getPropertyValue(SIDEBAR_POPOVER_SHIFT_VAR);
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

function setSidebarPopoverShift(popover: HTMLElement, value: number): void {
  const rounded = Math.abs(value) < 0.5 ? 0 : Math.round(value * 2) / 2;
  if (rounded === 0) {
    if (popover.style.getPropertyValue(SIDEBAR_POPOVER_SHIFT_VAR) !== '') {
      popover.style.removeProperty(SIDEBAR_POPOVER_SHIFT_VAR);
    }
    return;
  }
  if (Math.abs(getSidebarPopoverShift(popover) - rounded) >= 0.5) {
    popover.style.setProperty(SIDEBAR_POPOVER_SHIFT_VAR, `${rounded}px`);
  }
}

/**
 * The playlist ⋮ popover is rendered with Element Plus teleported=false inside
 * the sidebar. Its z-index/overflow fix lives in CLIENT_LINK_HIDE_CSS; this
 * layout guard keeps the menu inside #pageContent vertically (above the footer
 * and below the header) for playlist rows near the bottom of the scroll area.
 */
function fitSidebarOperatePopovers(): void {
  try {
    const pageContent = document.querySelector<HTMLElement>('#pageContent');
    if (!pageContent) return;
    const bounds = pageContent.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const minTop = bounds.top + 2;
    const maxBottom = bounds.bottom - 2;
    const popovers = document.querySelectorAll<HTMLElement>(
      '.migu-aside .el-popper.operate-popover',
    );
    popovers.forEach((popover) => {
      if (popover.hidden || popover.style.display === 'none') {
        setSidebarPopoverShift(popover, 0);
        return;
      }
      const style = window.getComputedStyle(popover);
      if (style.display === 'none' || style.visibility === 'hidden') {
        setSidebarPopoverShift(popover, 0);
        return;
      }
      const currentShift = getSidebarPopoverShift(popover);
      const rect = popover.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        setSidebarPopoverShift(popover, 0);
        return;
      }
      const baseTop = rect.top - currentShift;
      const baseBottom = rect.bottom - currentShift;
      let nextShift = 0;
      if (baseBottom > maxBottom) nextShift = maxBottom - baseBottom;
      if (baseTop + nextShift < minTop) nextShift = minTop - baseTop;
      setSidebarPopoverShift(popover, nextShift);
    });
  } catch {
    // Layout guards must never interfere with the page.
  }
}

function scheduleSidebarPopoverFit(): void {
  try {
    if (sidebarPopoverFitRaf === null) {
      sidebarPopoverFitRaf = window.requestAnimationFrame(() => {
        sidebarPopoverFitRaf = null;
        fitSidebarOperatePopovers();
      });
    }
    if (sidebarPopoverFitTimer !== null) {
      window.clearTimeout(sidebarPopoverFitTimer);
    }
    sidebarPopoverFitTimer = window.setTimeout(() => {
      sidebarPopoverFitTimer = null;
      fitSidebarOperatePopovers();
    }, 120);
  } catch {
    // Positioning fallback is best-effort.
  }
}

function installSidebarPopoverFit(): void {
  try {
    const isSidebarTrigger = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      return Boolean(target.closest('.migu-aside .operate-trigger'));
    };
    document.addEventListener(
      'mouseover',
      (event) => {
        if (isSidebarTrigger(event.target)) scheduleSidebarPopoverFit();
      },
      true,
    );
    document.addEventListener(
      'click',
      (event) => {
        if (isSidebarTrigger(event.target)) scheduleSidebarPopoverFit();
      },
      true,
    );
    document.addEventListener(
      'focusin',
      (event) => {
        if (isSidebarTrigger(event.target)) scheduleSidebarPopoverFit();
      },
      true,
    );
    document.addEventListener(
      'scroll',
      (event) => {
        if (
          !(event.target instanceof Element) ||
          !event.target.closest('.migu-aside')
        ) {
          return;
        }
        if (
          document.querySelector(
            '.migu-aside .el-popper.operate-popover:not([aria-hidden="true"])',
          )
        ) {
          scheduleSidebarPopoverFit();
        }
      },
      { capture: true, passive: true },
    );
    window.addEventListener('resize', () => {
      scheduleSidebarPopoverFit();
    });
  } catch {
    // Enhanced positioning is best-effort.
  }
}

const MAIN_WORLD_MESSAGE_RATE_LIMITS: Record<string, number> = {
  ready: 5,
  state: 120,
  action: 30,
  'lyrics-catalog': 20,
  'lyrics-raw': 10,
  'audio-catalog': 20,
  'listen-media': 10,
  'reload-audio-result': 20,
};
const mainWorldMessageRate = new Map<
  string,
  { windowStart: number; count: number }
>();

function allowMainWorldMessage(type: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(MAIN_WORLD_MESSAGE_RATE_LIMITS, type)) {
    return false;
  }
  const limit = MAIN_WORLD_MESSAGE_RATE_LIMITS[type];
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return false;
  }
  const now = Date.now();
  const entry = mainWorldMessageRate.get(type);
  if (!entry || now - entry.windowStart >= 1000) {
    mainWorldMessageRate.set(type, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

function handlePreloadWindowMessage(event: MessageEvent): void {
  if (event.source !== window || event.origin !== location.origin) return;
  const data = event.data as MainWorldMessage | null;
  if (!data || data.__miguDesktopBridge !== true || data.token !== TOKEN) return;
  if (typeof data.type !== 'string' || !allowMainWorldMessage(data.type)) {
    return;
  }
  switch (data.type) {
    case 'ready':
      sendMediaSessionUpdate(currentState, lastRawSnapshot?.hasMedia === true);
      sendToMainWorld('request-state', null);
      sendToMainWorld('set-audio-quality', preferredAudioQuality);
      break;
    case 'state':
      if (isRawSnapshot(data.payload)) handleRawSnapshot(data.payload);
      break;
    case 'action':
      handleBridgeAction(data.payload);
      break;
    case 'lyrics-catalog':
      handleLyricsCatalogMessage(data.payload);
      break;
    case 'lyrics-raw':
      handleLyricsRawMessage(data.payload);
      break;
    case 'audio-catalog':
      handleAudioCatalogMessage(data.payload);
      break;
    case 'listen-media':
      handleListenMediaMessage(data.payload);
      break;
    case 'reload-audio-result':
      handleReloadAudioResultMessage(data.payload);
      break;
  }
}

const SETTINGS_GEAR_STYLE_ID = 'migudesktop-settings-gear-style';
const SETTINGS_GEAR_BTN_ID = 'migudesktop-settings-gear-btn';

const SETTINGS_GEAR_CSS = `
#${SETTINGS_GEAR_BTN_ID} {
  position: fixed;
  left: 24px;
  bottom: var(--migudesktop-gear-bottom, 22px);
  z-index: 9999;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  color: #5e6673;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: color 0.16s ease, background-color 0.16s ease, border-color 0.16s ease, transform 0.12s ease;
  outline: none;
}
#${SETTINGS_GEAR_BTN_ID}:hover {
  color: #f5226d;
  background: #fff0f5;
  border-color: rgba(245, 34, 109, 0.22);
}
#${SETTINGS_GEAR_BTN_ID}:active {
  transform: scale(0.94);
}
#${SETTINGS_GEAR_BTN_ID}:focus-visible {
  box-shadow: 0 0 0 3px rgba(245, 34, 109, 0.22);
}
#${SETTINGS_GEAR_BTN_ID} svg {
  width: 20px;
  height: 20px;
  display: block;
  pointer-events: none;
}
`;

let lastSettingsGearBottomPx: number | null = null;
let lastSettingsGearFooter: Element | null = null;
let settingsGearDirty = true;
let settingsGearResizeBound = false;

function computeSettingsGearBottomPx(footer: Element | null): number {
  try {
    if (footer) {
      const rect = footer.getBoundingClientRect();
      if (Number.isFinite(rect.height) && rect.height >= 40 && rect.height <= 160) {
        return Math.max(8, Math.round((rect.height - 36) / 2));
      }
    }
  } catch {
    // Fall back to vertically centered inside the default 80px bottom player bar.
  }
  return 22;
}

/**
 * Mounts a lightweight bottom-left gear button (aligned with Migu v5's left
 * sidebar, clear of the bottom player bar) that opens the Settings Window.
 */
function ensureSettingsGearButton(): void {
  try {
    if (window !== window.top) return;
    if (!settingsGearResizeBound) {
      settingsGearResizeBound = true;
      window.addEventListener('resize', () => {
        settingsGearDirty = true;
      });
    }
    const styleHost = document.head || document.documentElement;
    if (styleHost && !document.getElementById(SETTINGS_GEAR_STYLE_ID)) {
      const style = document.createElement('style');
      style.id = SETTINGS_GEAR_STYLE_ID;
      style.textContent = SETTINGS_GEAR_CSS;
      styleHost.appendChild(style);
    }

    if (!document.body) return;
    let btn = document.getElementById(SETTINGS_GEAR_BTN_ID) as HTMLButtonElement | null;
    let created = false;
    if (!btn) {
      btn = document.createElement('button');
      btn.id = SETTINGS_GEAR_BTN_ID;
      btn.type = 'button';
      btn.title = '设置';
      btn.setAttribute('aria-label', '打开 MiguDesktop 设置');
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<circle cx="12" cy="12" r="3.2"/>' +
        '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 .99-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51.99H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>' +
        '</svg>';
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        ipcRenderer.send(IPC.BridgeOpenSettings);
      });
      document.body.appendChild(btn);
      created = true;
    }

    const footer = document.querySelector('.footer-player');
    if (
      created ||
      settingsGearDirty ||
      footer !== lastSettingsGearFooter ||
      lastSettingsGearBottomPx === null
    ) {
      lastSettingsGearFooter = footer;
      settingsGearDirty = false;
      const bottomPx = computeSettingsGearBottomPx(footer);
      if (created || bottomPx !== lastSettingsGearBottomPx) {
        lastSettingsGearBottomPx = bottomPx;
        btn.style.setProperty('--migudesktop-gear-bottom', `${bottomPx}px`);
      }
    }
  } catch {
    // Non-critical UI affordance; tray and context menu remain available.
  }
}

const FOOTER_CONTROLS_STYLE_ID = 'migudesktop-footer-controls-style';
const AUDIO_QUALITY_BTN_ID = 'migudesktop-audio-quality-btn';
const AUDIO_QUALITY_POPOVER_ID = 'migudesktop-audio-quality-popover';
const AUDIO_QUALITY_TOAST_ID = 'migudesktop-audio-quality-toast';
const LYRICS_BUTTON_ID = 'migudesktop-lyrics-btn';

const FOOTER_CONTROLS_CSS = `
.footer-player .right {
  display: flex !important;
  align-items: center !important;
  gap: 14px !important;
  flex-wrap: nowrap !important;
  flex: 0 0 auto !important;
}
.footer-player .right > * {
  flex-shrink: 0 !important;
}
#${AUDIO_QUALITY_BTN_ID} {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  height: 24px;
  min-width: 46px;
  margin: 0;
  padding: 0 9px;
  border: 1px solid #d9dce2;
  border-radius: 6px;
  background: #ffffff;
  color: #5e6673;
  font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  outline: none;
  transition: color 0.16s ease, background-color 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease, transform 0.12s ease;
}
#${AUDIO_QUALITY_BTN_ID}:hover {
  color: #f5226d;
  background: #fff0f5;
  border-color: rgba(245, 34, 109, 0.32);
}
#${AUDIO_QUALITY_BTN_ID}:active {
  transform: scale(0.96);
}
#${AUDIO_QUALITY_BTN_ID}:focus-visible {
  box-shadow: 0 0 0 3px rgba(245, 34, 109, 0.22);
}
#${AUDIO_QUALITY_BTN_ID}.active {
  color: #f5226d;
  background: #fff0f5;
  border-color: rgba(245, 34, 109, 0.26);
}
#${AUDIO_QUALITY_BTN_ID}.active:hover {
  color: #e0185f;
  background: #ffe4ee;
}
#${AUDIO_QUALITY_BTN_ID}.downgraded {
  color: #9a5b00;
  background: #fff7e8;
  border-color: #ffd591;
}
#${AUDIO_QUALITY_BTN_ID}.downgraded:hover {
  color: #7a4500;
  background: #ffefd1;
  border-color: #ffbf66;
}
#${AUDIO_QUALITY_BTN_ID} .mq-pill-text {
  display: block;
  pointer-events: none;
  user-select: none;
}
#${LYRICS_BUTTON_ID} {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  margin: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: #5e6673;
  font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  cursor: pointer;
  line-height: 1;
  outline: none;
  transition: color 0.16s ease, background-color 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease, transform 0.12s ease;
}
#${LYRICS_BUTTON_ID}:hover {
  color: #f5226d;
  background: #fff0f5;
  border-color: rgba(245, 34, 109, 0.22);
}
#${LYRICS_BUTTON_ID}:active {
  transform: scale(0.94);
}
#${LYRICS_BUTTON_ID}:focus-visible {
  box-shadow: 0 0 0 3px rgba(245, 34, 109, 0.22);
}
#${LYRICS_BUTTON_ID}.active {
  color: #f5226d;
  background: #fff0f5;
  border-color: rgba(245, 34, 109, 0.26);
}
#${LYRICS_BUTTON_ID}.active:hover {
  color: #e0185f;
  background: #ffe4ee;
}
#${LYRICS_BUTTON_ID} .lyrics-glyph {
  display: block;
  font-size: 17px;
  font-weight: 700;
  transform: translateY(-0.5px);
  pointer-events: none;
  user-select: none;
}
#${AUDIO_QUALITY_POPOVER_ID} {
  position: fixed;
  z-index: 10000;
  box-sizing: border-box;
  width: 292px;
  max-width: calc(100vw - 16px);
  padding: 8px;
  border: 1px solid #eceef2;
  border-radius: 12px;
  background: #ffffff;
  color: #1d2129;
  box-shadow: 0 14px 40px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06);
  font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  user-select: none;
}
#${AUDIO_QUALITY_POPOVER_ID}[hidden] {
  display: none !important;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  padding: 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #1d2129;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.14s ease;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-option:hover {
  background: #f7f8fa;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-option.selected {
  background: #fff7fa;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 17px;
  color: #1d2129;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-badge {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  white-space: nowrap;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-badge-svip {
  color: #7b3ff2;
  background: #f3edff;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-badge-vip {
  color: #b26a00;
  background: #fff5e6;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-badge-free {
  color: #5e6673;
  background: #f2f4f7;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-sub {
  overflow: hidden;
  color: #86909c;
  font-size: 11px;
  line-height: 15px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-sub.unsupported {
  color: #a9b0bc;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-check {
  flex: 0 0 16px;
  width: 16px;
  height: 16px;
  color: #f5226d;
  font-size: 14px;
  font-weight: 700;
  line-height: 16px;
  text-align: center;
  visibility: hidden;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-option.selected .mq-pop-check {
  visibility: visible;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-actual {
  margin: 4px 4px 6px;
  padding: 7px 8px;
  border: 1px solid #ffe7c2;
  border-radius: 8px;
  background: #fff7e8;
  color: #9a5b00;
  font-size: 11px;
  line-height: 16px;
}
#${AUDIO_QUALITY_POPOVER_ID} .mq-pop-footer {
  margin-top: 4px;
  padding: 8px 8px 3px;
  border-top: 1px solid #f0f2f5;
  color: #86909c;
  font-size: 11px;
  line-height: 16px;
}
#${AUDIO_QUALITY_TOAST_ID} {
  position: fixed;
  left: 50%;
  bottom: 92px;
  z-index: 10001;
  box-sizing: border-box;
  max-width: min(460px, calc(100vw - 32px));
  padding: 8px 13px;
  border-radius: 8px;
  background: rgba(29, 33, 41, 0.9);
  color: #ffffff;
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.2);
  font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  font-size: 12px;
  line-height: 17px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
  opacity: 0;
  transform: translateX(-50%) translateY(4px);
  transition: opacity 0.18s ease, transform 0.18s ease;
}
#${AUDIO_QUALITY_TOAST_ID}[hidden] {
  display: none !important;
}
#${AUDIO_QUALITY_TOAST_ID}.visible {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}
@media screen and (max-width: 1580px) {
  .footer-player {
    box-sizing: border-box;
    width: 100vw !important;
    max-width: 100vw !important;
    min-width: 0 !important;
    margin-left: 0 !important;
    margin-right: 0 !important;
    gap: 16px !important;
    padding-left: clamp(80px, 8.5vw, 132px) !important;
    padding-right: 16px !important;
  }
  .footer-player .left {
    flex: 0 1 auto !important;
    width: clamp(150px, 20vw, 260px) !important;
    min-width: 0 !important;
  }
  .footer-player .left .intro-box {
    min-width: 0 !important;
  }
  .footer-player .left .intro-box .marquee-container {
    width: clamp(90px, 12vw, 200px) !important;
  }
  .footer-player .left .intro-box .intros-bottom {
    width: 100% !important;
  }
  .footer-player .center {
    flex: 1 1 auto !important;
    min-width: 0 !important;
  }
  .footer-player .center .play-slider .mmProgress-bar {
    width: clamp(160px, 24vw, 400px) !important;
  }
  .footer-player .right {
    gap: 10px !important;
  }
}
`;

let lyricsVisible = false;
let preferredAudioQuality: AudioQuality = 'PQ';
let pendingLocalAudioQuality: AudioQuality | null = null;
let localAudioQualitySeq = 0;
let audioToastTimer: number | null = null;
let audioToastHideTimer: number | null = null;
let audioPopoverDismissBound = false;

function ensureFooterControlsStyle(): void {
  try {
    const styleHost = document.head || document.documentElement;
    if (!styleHost || document.getElementById(FOOTER_CONTROLS_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = FOOTER_CONTROLS_STYLE_ID;
    style.textContent = FOOTER_CONTROLS_CSS;
    styleHost.appendChild(style);
  } catch {
    // Non-critical UI styling; controls remain usable without custom CSS.
  }
}

function applyAudioQualityButtonState(): void {
  const btn = document.getElementById(
    AUDIO_QUALITY_BTN_ID,
  ) as HTMLButtonElement | null;
  if (!btn) return;
  const meta = getAudioQualityMeta(preferredAudioQuality);
  const actualQuality = getEffectiveActualAudioQuality();
  const actualMeta = actualQuality
    ? getAudioQualityMeta(actualQuality)
    : null;
  const downgraded =
    actualQuality !== null &&
    actualMeta !== null &&
    isLowerAudioQuality(actualQuality, preferredAudioQuality);
  const displayMeta = downgraded && actualMeta ? actualMeta : meta;
  const glyph = btn.querySelector<HTMLElement>('.mq-pill-text');
  if (glyph && glyph.textContent !== displayMeta.shortLabel) {
    glyph.textContent = displayMeta.shortLabel;
  }
  const isActive = preferredAudioQuality !== 'PQ';
  if (btn.classList.contains('active') !== isActive) {
    btn.classList.toggle('active', isActive);
  }
  if (btn.classList.contains('downgraded') !== downgraded) {
    btn.classList.toggle('downgraded', downgraded);
  }
  if (btn.dataset.quality !== preferredAudioQuality) {
    btn.dataset.quality = preferredAudioQuality;
  }
  const actualKey = downgraded && actualQuality ? actualQuality : '';
  if ((btn.dataset.actualQuality ?? '') !== actualKey) {
    if (actualKey) btn.dataset.actualQuality = actualKey;
    else delete btn.dataset.actualQuality;
  }
  const label = downgraded && actualMeta
    ? `当前实播：${actualMeta.label}（偏好：${meta.label}，已自动降级，点击切换）`
    : `播放音质：${meta.label}（点击切换）`;
  if (btn.title !== label) {
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  const expanded =
    document.getElementById(AUDIO_QUALITY_POPOVER_ID)?.hidden === false
      ? 'true'
      : 'false';
  if (btn.getAttribute('aria-expanded') !== expanded) {
    btn.setAttribute('aria-expanded', expanded);
  }
}

function applyLyricsButtonState(): void {
  const btn = document.getElementById(LYRICS_BUTTON_ID) as HTMLButtonElement | null;
  if (!btn) return;
  if (btn.classList.contains('active') !== lyricsVisible) {
    btn.classList.toggle('active', lyricsVisible);
  }
  const pressed = lyricsVisible ? 'true' : 'false';
  if (btn.getAttribute('aria-pressed') !== pressed) {
    btn.setAttribute('aria-pressed', pressed);
  }
  const label = lyricsVisible ? '关闭桌面歌词' : '开启桌面歌词';
  if (btn.title !== label) {
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

function showAudioQualityToast(message: string, durationMs = 2600): void {
  if (!message || !document.body) return;
  if (audioToastTimer !== null) {
    window.clearTimeout(audioToastTimer);
    audioToastTimer = null;
  }
  if (audioToastHideTimer !== null) {
    window.clearTimeout(audioToastHideTimer);
    audioToastHideTimer = null;
  }
  let toast = document.getElementById(
    AUDIO_QUALITY_TOAST_ID,
  ) as HTMLDivElement | null;
  if (!toast) {
    toast = document.createElement('div');
    toast.id = AUDIO_QUALITY_TOAST_ID;
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.hidden = false;
  toast.classList.remove('visible');
  void toast.offsetWidth;
  toast.classList.add('visible');
  audioToastTimer = window.setTimeout(() => {
    audioToastTimer = null;
    const node = document.getElementById(AUDIO_QUALITY_TOAST_ID);
    if (!node) return;
    node.classList.remove('visible');
    if (audioToastHideTimer !== null) {
      window.clearTimeout(audioToastHideTimer);
    }
    audioToastHideTimer = window.setTimeout(() => {
      audioToastHideTimer = null;
      if (node.isConnected && !node.classList.contains('visible')) {
        node.hidden = true;
      }
    }, 220);
  }, durationMs);
}

function buildAudioQualityOption(meta: (typeof AUDIO_QUALITY_OPTIONS)[number]): HTMLButtonElement {
  const selected = preferredAudioQuality === meta.quality;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mq-pop-option';
  button.dataset.quality = meta.quality;
  button.setAttribute('role', 'menuitemradio');
  button.setAttribute('aria-checked', selected ? 'true' : 'false');
  if (selected) button.classList.add('selected');

  const main = document.createElement('span');
  main.className = 'mq-pop-main';
  const titleRow = document.createElement('span');
  titleRow.className = 'mq-pop-title-row';
  const title = document.createElement('span');
  title.className = 'mq-pop-title';
  title.textContent = meta.label;
  const badge = document.createElement('span');
  badge.className = `mq-pop-badge mq-badge-${meta.badgeKind}`;
  badge.textContent = meta.badge;
  titleRow.append(title, badge);

  const sub = document.createElement('span');
  sub.className = 'mq-pop-sub';
  const catalogEntry = getCurrentAudioCatalogEntry();
  if (catalogEntry) {
    const format = catalogEntry.formats.find(
      (item) => item.quality === meta.quality,
    );
    if (!format) {
      sub.textContent = '当前歌曲暂不支持';
      sub.classList.add('unsupported');
    } else {
      const parts: string[] = [];
      if (format.fileType) parts.push(format.fileType);
      if (format.sizeLabel) parts.push(format.sizeLabel);
      sub.textContent = parts.length > 0 ? parts.join(' · ') : meta.formatHint;
    }
  } else {
    sub.textContent =
      meta.quality === 'PQ'
        ? `免费 · ${meta.formatHint}`
        : `需 ${meta.badge} 会员 · ${meta.formatHint}`;
  }
  main.append(titleRow, sub);

  const check = document.createElement('span');
  check.className = 'mq-pop-check';
  check.setAttribute('aria-hidden', 'true');
  check.textContent = '✓';

  button.append(main, check);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    void selectAudioQuality(meta.quality);
  });
  return button;
}

function renderAudioQualityPopoverContent(): void {
  const pop = document.getElementById(
    AUDIO_QUALITY_POPOVER_ID,
  ) as HTMLDivElement | null;
  if (!pop) return;
  const fragment = document.createDocumentFragment();
  for (const meta of AUDIO_QUALITY_OPTIONS) {
    fragment.appendChild(buildAudioQualityOption(meta));
  }
  const actualQuality = getEffectiveActualAudioQuality();
  if (
    actualQuality &&
    isLowerAudioQuality(actualQuality, preferredAudioQuality)
  ) {
    const actual = document.createElement('div');
    actual.className = 'mq-pop-actual';
    const prefMeta = getAudioQualityMeta(preferredAudioQuality);
    const actualMeta = getAudioQualityMeta(actualQuality);
    const reason = lastListenSongUnsupported
      ? '当前歌曲暂不支持所选档位，已自动降级'
      : `当前账号可能无 ${prefMeta.badge} 权限，已自动降级`;
    actual.textContent = `偏好：${prefMeta.label} · 当前实播：${actualMeta.label}（${reason}）`;
    fragment.appendChild(actual);
  } else if (lastListenAuditionsLength > 0) {
    const actual = document.createElement('div');
    actual.className = 'mq-pop-actual';
    actual.textContent = `当前曲目仅支持 ${lastListenAuditionsLength} 秒试听（需对应咪咕会员权限）`;
    fragment.appendChild(actual);
  }
  const footer = document.createElement('div');
  footer.className = 'mq-pop-footer';
  footer.textContent = '需对应咪咕会员权限，无权限或当前歌曲不支持时自动降级';
  fragment.appendChild(footer);
  pop.replaceChildren(fragment);
}

function positionAudioQualityPopover(): void {
  const pop = document.getElementById(
    AUDIO_QUALITY_POPOVER_ID,
  ) as HTMLDivElement | null;
  const btn = document.getElementById(
    AUDIO_QUALITY_BTN_ID,
  ) as HTMLButtonElement | null;
  if (!pop || !btn || pop.hidden) return;
  const rect = btn.getBoundingClientRect();
  const width = pop.offsetWidth || 292;
  const height = pop.offsetHeight || 280;
  let left = Math.round(rect.left + rect.width / 2 - width / 2);
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
  let bottom = Math.round(window.innerHeight - rect.top + 10);
  const top = window.innerHeight - bottom - height;
  if (top < 8) {
    bottom = Math.max(8, window.innerHeight - height - 8);
  }
  pop.style.left = `${left}px`;
  pop.style.bottom = `${bottom}px`;
  pop.style.top = 'auto';
}

function renderAudioQualityPopoverIfOpen(): void {
  const pop = document.getElementById(AUDIO_QUALITY_POPOVER_ID) as
    | HTMLDivElement
    | null;
  if (!pop || pop.hidden) return;
  renderAudioQualityPopoverContent();
  positionAudioQualityPopover();
}

function bindAudioQualityPopoverDismiss(): void {
  if (audioPopoverDismissBound) return;
  audioPopoverDismissBound = true;
  document.addEventListener(
    'pointerdown',
    (event) => {
      const pop = document.getElementById(AUDIO_QUALITY_POPOVER_ID);
      if (!pop || pop.hidden) return;
      const target = event.target;
      if (target instanceof Node) {
        if (pop.contains(target)) return;
        const btn = document.getElementById(AUDIO_QUALITY_BTN_ID);
        if (btn && btn.contains(target)) return;
      }
      closeAudioQualityPopover();
    },
    true,
  );
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return;
      const pop = document.getElementById(AUDIO_QUALITY_POPOVER_ID);
      if (pop && !pop.hidden) closeAudioQualityPopover();
    },
    true,
  );
  window.addEventListener('resize', () => positionAudioQualityPopover(), true);
  window.addEventListener('scroll', () => positionAudioQualityPopover(), true);
}

function closeAudioQualityPopover(): void {
  const pop = document.getElementById(AUDIO_QUALITY_POPOVER_ID) as
    | HTMLDivElement
    | null;
  if (pop) pop.hidden = true;
  const btn = document.getElementById(
    AUDIO_QUALITY_BTN_ID,
  ) as HTMLButtonElement | null;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function openAudioQualityPopover(): void {
  if (!document.body) return;
  let pop = document.getElementById(
    AUDIO_QUALITY_POPOVER_ID,
  ) as HTMLDivElement | null;
  if (!pop) {
    pop = document.createElement('div');
    pop.id = AUDIO_QUALITY_POPOVER_ID;
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '播放音质');
    document.body.appendChild(pop);
  }
  bindAudioQualityPopoverDismiss();
  pop.hidden = false;
  renderAudioQualityPopoverContent();
  positionAudioQualityPopover();
  const btn = document.getElementById(
    AUDIO_QUALITY_BTN_ID,
  ) as HTMLButtonElement | null;
  if (btn) btn.setAttribute('aria-expanded', 'true');
}

function toggleAudioQualityPopover(): void {
  const pop = document.getElementById(AUDIO_QUALITY_POPOVER_ID) as
    | HTMLDivElement
    | null;
  if (pop && !pop.hidden) closeAudioQualityPopover();
  else openAudioQualityPopover();
}

async function selectAudioQuality(raw: AudioQuality): Promise<void> {
  const next = sanitizeAudioQuality(raw);
  const previous = preferredAudioQuality;
  closeAudioQualityPopover();
  if (next === previous) return;
  const seq = ++localAudioQualitySeq;
  preferredAudioQuality = next;
  pendingLocalAudioQuality = next;
  applyAudioQualityButtonState();
  sendToMainWorld('reload-audio-quality', next);
  if (lastRawSnapshot?.hasMedia) {
    showAudioQualityToast(`正在切换为${getAudioQualityMeta(next).label}…`, 2200);
  }
  try {
    await ipcRenderer.invoke(IPC.BridgeSetAudioQuality, next);
  } catch {
    if (seq === localAudioQualitySeq && preferredAudioQuality === next) {
      preferredAudioQuality = previous;
      pendingLocalAudioQuality = null;
      applyAudioQualityButtonState();
      sendToMainWorld('set-audio-quality', previous);
      showAudioQualityToast('音质设置保存失败，请重试');
    }
  } finally {
    if (seq === localAudioQualitySeq && pendingLocalAudioQuality === next) {
      pendingLocalAudioQuality = null;
    }
  }
}

function createAudioQualityButton(): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.id = AUDIO_QUALITY_BTN_ID;
  btn.type = 'button';
  btn.innerHTML = '<span class="mq-pill-text" aria-hidden="true"></span>';
  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggleAudioQualityPopover();
  });
  return btn;
}

function createFooterLyricsButton(): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.id = LYRICS_BUTTON_ID;
  btn.type = 'button';
  btn.innerHTML = '<span class="lyrics-glyph" aria-hidden="true">词</span>';
  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    lyricsVisible = !lyricsVisible;
    applyLyricsButtonState();
    ipcRenderer.send(IPC.BridgeToggleLyrics);
  });
  return btn;
}

/**
 * Mounts [音质] and [词] directly inside `.footer-player .right` immediately
 * before the native 更多/播放列表/音量 icons, keeping the exact order
 * [音质] → [词] → [...] → [播放列表] → [音量]. Re-inserts after SPA patches.
 */
function ensureFooterControls(): void {
  try {
    if (window !== window.top) return;
    ensureFooterControlsStyle();
    if (!document.body) return;
    const right = document.querySelector('.footer-player .right');
    if (!right) return;
    let qualityBtn = document.getElementById(
      AUDIO_QUALITY_BTN_ID,
    ) as HTMLButtonElement | null;
    if (!qualityBtn) qualityBtn = createAudioQualityButton();
    let lyricsBtn = document.getElementById(
      LYRICS_BUTTON_ID,
    ) as HTMLButtonElement | null;
    if (!lyricsBtn) lyricsBtn = createFooterLyricsButton();

    const firstNative = Array.from(right.children).find(
      (child) =>
        child.id !== AUDIO_QUALITY_BTN_ID && child.id !== LYRICS_BUTTON_ID,
    ) as Element | undefined;
    const orderOk =
      right.children[0] === qualityBtn && right.children[1] === lyricsBtn;
    if (!orderOk) {
      right.insertBefore(qualityBtn, firstNative ?? null);
      right.insertBefore(lyricsBtn, firstNative ?? null);
    }
    applyAudioQualityButtonState();
    applyLyricsButtonState();
  } catch {
    // Non-critical UI affordance; tray/settings remain available.
  }
}

const NAVIGATION_CONTROLS_STYLE_ID = 'migudesktop-nav-style';
const NAVIGATION_CONTROLS_ID = 'migudesktop-nav-controls';
const NAVIGATION_BACK_BTN_ID = 'migudesktop-nav-back';
const NAVIGATION_RELOAD_BTN_ID = 'migudesktop-nav-reload';

/**
 * Places the compact Back + Reload pair cleanly between the Migu logo and the
 * search bar, shifting the search bar slightly right (~36px) for comfortable
 * breathing room without overlapping the right-side user area even at 900px.
 */
const NAVIGATION_CONTROLS_CSS = `
#pageHeader .logo-search { gap: 0 !important; }
#pageHeader .logo-search > img.migu-logo { margin-right: 40px !important; }
#pageHeader .logo-search > .search-content { margin-left: 0 !important; }
#${NAVIGATION_CONTROLS_ID} {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  height: 28px;
  margin: 0 24px 0 0;
  padding: 0;
  box-sizing: border-box;
}
#${NAVIGATION_CONTROLS_ID} > button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: 28px;
  height: 28px;
  min-width: 28px;
  margin: 0;
  padding: 0;
  border: 1px solid #e8ebf0;
  border-radius: 8px;
  background: transparent;
  color: #5e6673;
  font: inherit;
  line-height: 1;
  cursor: pointer;
  outline: none;
  appearance: none;
  -webkit-appearance: none;
  transition: color 0.16s ease, background-color 0.16s ease,
    border-color 0.16s ease, transform 0.12s ease, box-shadow 0.16s ease;
}
#${NAVIGATION_CONTROLS_ID} > button svg {
  display: block;
  width: 15px;
  height: 15px;
  pointer-events: none;
}
#${NAVIGATION_CONTROLS_ID} > button:hover:not(:disabled) {
  color: #f5226d;
  background: #fff0f5;
  border-color: rgba(245, 34, 109, 0.24);
}
#${NAVIGATION_CONTROLS_ID} > button:active:not(:disabled) {
  transform: scale(0.94);
  background: #ffe4ee;
}
#${NAVIGATION_CONTROLS_ID} > button:focus-visible {
  border-color: rgba(245, 34, 109, 0.38);
  box-shadow: 0 0 0 3px rgba(245, 34, 109, 0.22);
}
#${NAVIGATION_CONTROLS_ID} > button:disabled {
  color: #c9cdd4;
  border-color: #eef0f4;
  background: transparent;
  cursor: default;
  opacity: 1;
  box-shadow: none;
  transform: none;
}
`;

let navigationState: NavigationState = {
  canGoBack: false,
  canGoForward: false,
};
let navigationStateRequestInFlight = false;

function isNavigationState(value: unknown): value is NavigationState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.canGoBack === 'boolean' &&
    typeof state.canGoForward === 'boolean'
  );
}

function applyNavigationState(next: NavigationState): void {
  navigationState = {
    canGoBack: next.canGoBack === true,
    canGoForward: next.canGoForward === true,
  };
  const backButton = document.getElementById(
    NAVIGATION_BACK_BTN_ID,
  ) as HTMLButtonElement | null;
  if (backButton) {
    const disabled = !navigationState.canGoBack;
    if (backButton.disabled !== disabled) backButton.disabled = disabled;
  }
}

function requestNavigationState(): void {
  if (navigationStateRequestInFlight) return;
  navigationStateRequestInFlight = true;
  void ipcRenderer
    .invoke(IPC.BridgeGetNavState)
    .then((state: unknown) => {
      if (isNavigationState(state)) applyNavigationState(state);
    })
    .catch(() => {
      // Non-critical: state events will retry on the next navigation.
    })
    .finally(() => {
      navigationStateRequestInFlight = false;
    });
}

function createNavigationButton(
  id: string,
  title: string,
  iconPath: string,
  channel: string,
  initialDisabled = true,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.id = id;
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.disabled = initialDisabled;
  button.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    `<path d="${iconPath}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>` +
    '</svg>';
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (button.disabled) return;
    ipcRenderer.send(channel);
  });
  return button;
}

/**
 * Mounts the compact back/forward controls inside the top header, directly to
 * the left of the search box. Only runs in the top-level document; fullscreen
 * lyrics / header-less routes automatically lose the controls with the header.
 */
function ensureNavigationControls(): void {
  try {
    if (window !== window.top) return;
    const styleHost = document.head || document.documentElement;
    if (
      styleHost &&
      !document.getElementById(NAVIGATION_CONTROLS_STYLE_ID)
    ) {
      const style = document.createElement('style');
      style.id = NAVIGATION_CONTROLS_STYLE_ID;
      style.textContent = NAVIGATION_CONTROLS_CSS;
      styleHost.appendChild(style);
    }

    const logoSearch = document.querySelector('#pageHeader .logo-search');
    if (!logoSearch) return;
    const searchContent = logoSearch.querySelector('.search-content');
    if (!searchContent || searchContent.parentElement !== logoSearch) return;

    let controls = document.getElementById(
      NAVIGATION_CONTROLS_ID,
    ) as HTMLDivElement | null;
    const missingButtons =
      controls !== null &&
      (!controls.querySelector(`#${NAVIGATION_BACK_BTN_ID}`) ||
        !controls.querySelector(`#${NAVIGATION_RELOAD_BTN_ID}`));
    if (controls && missingButtons) {
      controls.remove();
      controls = null;
    }

    let created = false;
    if (!controls) {
      controls = document.createElement('div');
      controls.id = NAVIGATION_CONTROLS_ID;
      controls.setAttribute('role', 'group');
      controls.setAttribute('aria-label', '页面导航');
      controls.appendChild(
        createNavigationButton(
          NAVIGATION_BACK_BTN_ID,
          '返回',
          'M19 12H5m0 0 6-6m-6 6 6 6',
          IPC.BridgeNavigateBack,
          true,
        ),
      );
      controls.appendChild(
        createNavigationButton(
          NAVIGATION_RELOAD_BTN_ID,
          '刷新',
          'M20 12a8 8 0 1 1-2.34-5.66L20 8.5M20 4v4.5h-4.5',
          IPC.BridgeReload,
          false,
        ),
      );
      created = true;
    }

    if (
      controls.parentElement !== logoSearch ||
      controls.nextElementSibling !== searchContent
    ) {
      logoSearch.insertBefore(controls, searchContent);
    }
    applyNavigationState(navigationState);
    if (created) requestNavigationState();
  } catch {
    // Non-critical UI affordance; page navigation still works normally.
  }
}

if (isAllowedBridgePage()) {
  window.addEventListener('message', handlePreloadWindowMessage);

  ipcRenderer.on(IPC.BridgeCommand, (_event, command: unknown) => {
    executePlayerCommand(command);
  });

  ipcRenderer.on(IPC.EventNavStateChanged, (_event, raw: unknown) => {
    if (isNavigationState(raw)) applyNavigationState(raw);
  });

  ipcRenderer.on(IPC.EventLyricsVisibilityChanged, (_event, raw: unknown) => {
    if (typeof raw !== 'boolean') return;
    lyricsVisible = raw;
    applyLyricsButtonState();
  });

  ipcRenderer.on(IPC.EventAudioQualityChanged, (_event, raw: unknown) => {
    const next = sanitizeAudioQuality(raw);
    if (pendingLocalAudioQuality !== null && next !== pendingLocalAudioQuality) {
      // Ignore a delayed echo from an older rapid selection (A -> B race).
      return;
    }
    const changed = next !== preferredAudioQuality;
    preferredAudioQuality = next;
    applyAudioQualityButtonState();
    if (changed) {
      sendToMainWorld('reload-audio-quality', next);
      renderAudioQualityPopoverIfOpen();
    }
  });

  // ~2s calibration keeps Windows SMTC timeline state aligned with the real
  // media position for taskbar lyric integrations such as ANYNC/TaskbarLyrics.
  window.setInterval(() => {
    if (currentState.isPlaying && lastRawSnapshot?.hasMedia) {
      sendMediaSessionUpdate(currentState, true, true);
    }
  }, 2000);

  observeDomMetadata();
  ensureClientLinkHideStyle();
  ensureSettingsGearButton();
  ensureFooterControls();
  ensureNavigationControls();
  installSidebarPopoverFit();
  requestNavigationState();
  void ipcRenderer
    .invoke(IPC.BridgeGetLyricsVisible)
    .then((value: unknown) => {
      if (typeof value === 'boolean') {
        lyricsVisible = value;
        applyLyricsButtonState();
      }
    })
    .catch(() => undefined);
  void ipcRenderer
    .invoke(IPC.BridgeGetAudioQuality)
    .then((value: unknown) => {
      if (localAudioQualitySeq > 0 || pendingLocalAudioQuality !== null) return;
      preferredAudioQuality = sanitizeAudioQuality(value);
      applyAudioQualityButtonState();
      sendToMainWorld('set-audio-quality', preferredAudioQuality);
      renderAudioQualityPopoverIfOpen();
    })
    .catch(() => undefined);
  scanPersistedLyricsState(true);
  window.setTimeout(() => {
    scanPersistedLyricsState(true);
  }, 1600);
  injectMainWorldBridge();
}
