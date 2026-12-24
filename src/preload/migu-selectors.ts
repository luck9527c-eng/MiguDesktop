/**
 * Layer 2 of the Player Bridge: isolated Migu-specific DOM selectors and
 * metadata heuristics. Everything in this file is pure and testable without
 * Electron or a browser; the only runtime dependency is a querySelector-like
 * root (normally `document`).
 */

export interface ElementStyleLike {
  backgroundImage?: string;
  display?: string;
  visibility?: string;
  opacity?: string;
}

export interface RectLike {
  width: number;
  height: number;
}

export interface ElementLike {
  tagName?: string;
  childElementCount?: number;
  textContent?: string | null;
  innerText?: string | null;
  disabled?: boolean;
  hidden?: boolean;
  style?: ElementStyleLike | null;
  getAttribute?(name: string): string | null;
  getBoundingClientRect?(): RectLike;
  click?(): void;
  closest?(selector: string): unknown;
}

export interface QueryRoot {
  querySelector(selector: string): unknown;
  querySelectorAll?(selector: string): ArrayLike<unknown>;
}

export type MiguSelectorKey =
  | 'playPause'
  | 'previousTrack'
  | 'nextTrack'
  | 'title'
  | 'artist'
  | 'cover'
  | 'progressCurrent'
  | 'progressDuration';

export const MIGU_SELECTORS: Readonly<Record<MiguSelectorKey, readonly string[]>> = {
  playPause: [
    '.footer-player .play-box .custom-icon[title="播放"]',
    '.footer-player .play-box .custom-icon[title="暂停"]',
    '.footer-player .play-box [title="播放"]',
    '.footer-player .play-box [title="暂停"]',
    '[class*="player"] [class*="play-pause"]',
    '[class*="player"] [class*="playPause"]',
    '[class*="player"] [class*="play-btn"]',
    '[class*="player"] [class*="btn-play"]',
    '[class*="player"] [class*="control-play"]',
    '[class*="player"] [class*="play-control"]',
    '.player-bar .play',
    '.player .play',
    '.player-play',
    '.play-btn',
    '.btn-play',
    'button[aria-label="播放"]',
    'button[aria-label="暂停"]',
    '[role="button"][aria-label="播放"]',
    '[role="button"][aria-label="暂停"]',
    '[title="播放"]',
    '[title="暂停"]',
    '[data-action="play"]',
    '[data-action="pause"]',
    '[data-testid="play-toggle"]',
  ],
  previousTrack: [
    '.footer-player .play-box .custom-icon[title="上一首"]',
    '.footer-player [title="上一首"]',
    '[class*="player"] [class*="prev-btn"]',
    '[class*="player"] [class*="btn-prev"]',
    '[class*="player"] [class*="prev-song"]',
    '[class*="player"] [class*="song-prev"]',
    '.player-prev',
    '.prev-btn',
    'button[aria-label="上一首"]',
    '[role="button"][aria-label="上一首"]',
    '[title="上一首"]',
    '[data-action="prev"]',
    '[data-action="previous"]',
    '[data-testid="prev-track"]',
  ],
  nextTrack: [
    '.footer-player .play-box .custom-icon[title="下一首"]',
    '.footer-player [title="下一首"]',
    '[class*="player"] [class*="next-btn"]',
    '[class*="player"] [class*="btn-next"]',
    '[class*="player"] [class*="next-song"]',
    '[class*="player"] [class*="song-next"]',
    '.player-next',
    '.next-btn',
    'button[aria-label="下一首"]',
    '[role="button"][aria-label="下一首"]',
    '[title="下一首"]',
    '[data-action="next"]',
    '[data-testid="next-track"]',
  ],
  title: [
    '.footer-player .intro-box .song-name',
    '.footer-player .song-name',
    '[class*="player"] [class*="song-name"]',
    '[class*="player"] [class*="song-title"]',
    '[class*="player"] [class*="track-name"]',
    '[class*="player"] [class*="music-name"]',
    '.player-bar .title',
    '.player .title',
    '.song-name',
    '.song-title',
    '[data-testid="track-title"]',
    '[data-testid="song-title"]',
  ],
  artist: [
    '.footer-player .intros-bottom .singers-content',
    '.footer-player .singers-content .singers',
    '.footer-player .singers',
    '[class*="player"] [class*="singer-name"]',
    '[class*="player"] [class*="singer"]',
    '[class*="player"] [class*="artist-name"]',
    '[class*="player"] [class*="artist"]',
    '.player-bar .singer',
    '.player .singer',
    '.singer-name',
    '.artist-name',
    '[data-testid="track-artist"]',
  ],
  cover: [
    '.footer-player .left .default-cover img',
    '.footer-player .left .img-bg img',
    '.footer-player .left img',
    '[class*="player"] img[class*="cover"]',
    '[class*="player"] img[class*="album"]',
    '[class*="player"] [class*="cover"] img',
    '[class*="player"] [class*="album"] img',
    '.player-bar .cover img',
    '.player .cover img',
    'img.cover',
    'img.album-cover',
    '[data-testid="track-cover"]',
  ],
  progressCurrent: [
    '.footer-player .play-slider .time:first-of-type',
    '.footer-player .play-slider > .time:first-child',
    '[class*="player"] [class*="current-time"]',
    '[class*="player"] [class*="played-time"]',
    '[class*="player"] [class*="time-current"]',
    '.player .current-time',
    '.current-time',
    '[data-testid="current-time"]',
  ],
  progressDuration: [
    '.footer-player .play-slider .time:last-of-type',
    '.footer-player .play-slider > .time:last-child',
    '[class*="player"] [class*="duration"]',
    '[class*="player"] [class*="total-time"]',
    '[class*="player"] [class*="time-total"]',
    '.player .duration',
    '.duration',
    '[data-testid="duration"]',
  ],
};

export interface MiguKeySpec {
  key: string;
  code: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

/**
 * Last-resort playback shortcuts for Migu's player when the control button is
 * absent from the DOM. Preload dispatches synthetic keydown events from here.
 */
export const MIGU_KEYBOARD_SHORTCUTS: Readonly<
  Record<'playPause' | 'previousTrack' | 'nextTrack', readonly MiguKeySpec[]>
> = {
  playPause: [
    { key: ' ', code: 'Space' },
    { key: 'k', code: 'KeyK' },
  ],
  previousTrack: [{ key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true, altKey: true }],
  nextTrack: [{ key: 'ArrowRight', code: 'ArrowRight', ctrlKey: true, altKey: true }],
};

const SITE_NAME_PATTERN =
  /^(?:咪咕音乐|咪咕|migu\s*music|migu\s*desktop|migudesktop|music\.migu\.cn)$/i;

export function cleanText(
  value: string | null | undefined,
  maxLength = 200,
): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.slice(0, maxLength).trim();
}

function cleanMetadataTitle(value: string | null | undefined): string {
  const text = cleanText(value, 200);
  if (!text) return '';
  return cleanText(
    text.replace(/\s*[-–—|]\s*(?:咪咕音乐|咪咕|Migu\s*Music|MiguDesktop)\s*$/i, ''),
    200,
  );
}

function getAttributeSafe(element: ElementLike, name: string): string | null {
  if (typeof element.getAttribute !== 'function') return null;
  try {
    const value = element.getAttribute(name);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function asElementLike(value: unknown): ElementLike | null {
  if (value && typeof value === 'object') return value as ElementLike;
  return null;
}

function queryAll(root: QueryRoot, selector: string): ElementLike[] {
  const elements: ElementLike[] = [];
  if (typeof root.querySelectorAll === 'function') {
    try {
      const list = root.querySelectorAll(selector);
      for (let index = 0; index < list.length; index++) {
        const candidate = asElementLike(list[index]);
        if (candidate) elements.push(candidate);
      }
      return elements;
    } catch {
      // Fall through to querySelector for simple/mock roots.
    }
  }
  try {
    const single = asElementLike(root.querySelector(selector));
    if (single) elements.push(single);
  } catch {
    // Invalid selector in a specific page variant: skip it.
  }
  return elements;
}

export function queryFirst(
  root: QueryRoot | null | undefined,
  selectors: readonly string[],
): ElementLike | null {
  if (!root) return null;
  for (const selector of selectors) {
    const matches = queryAll(root, selector);
    if (matches.length > 0) return matches[0]!;
  }
  return null;
}

export function isElementUsable(element: ElementLike | null | undefined): boolean {
  if (!element) return false;
  if (element.disabled === true) return false;
  if (element.hidden === true) return false;
  if (getAttributeSafe(element, 'disabled') !== null) return false;
  if (getAttributeSafe(element, 'aria-disabled') === 'true') return false;
  if (getAttributeSafe(element, 'aria-hidden') === 'true') return false;
  if (getAttributeSafe(element, 'hidden') !== null) return false;

  const style = element.style;
  if (style) {
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0'
    ) {
      return false;
    }
  }

  if (typeof element.getBoundingClientRect === 'function') {
    try {
      const rect = element.getBoundingClientRect();
      if (
        rect &&
        Number.isFinite(rect.width) &&
        Number.isFinite(rect.height) &&
        rect.width <= 0 &&
        rect.height <= 0
      ) {
        return false;
      }
    } catch {
      // Treat geometry failures as usable rather than losing a control.
    }
  }
  return true;
}

export function findFirstUsable(
  root: QueryRoot | null | undefined,
  selectors: readonly string[],
): ElementLike | null {
  if (!root) return null;
  for (const selector of selectors) {
    const matches = queryAll(root, selector);
    for (const candidate of matches) {
      if (isElementUsable(candidate)) return candidate;
    }
  }
  return null;
}

export function extractText(
  root: QueryRoot | null | undefined,
  selectors: readonly string[],
  maxLength = 200,
): string {
  if (!root) return '';
  for (const selector of selectors) {
    const matches = queryAll(root, selector);
    for (const element of matches) {
      let raw: string | null | undefined;
      if (element.childElementCount === 0) {
        raw =
          typeof element.textContent === 'string' && element.textContent.trim()
            ? element.textContent
            : element.innerText;
      } else {
        raw =
          typeof element.innerText === 'string' && element.innerText.trim()
            ? element.innerText
            : element.textContent;
      }
      const text = cleanText(raw, maxLength);
      if (text) return text;
    }
  }
  return '';
}

export function extractBackgroundImageUrl(
  backgroundImage: string | null | undefined,
): string {
  if (typeof backgroundImage !== 'string' || !backgroundImage) return '';
  const match = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(backgroundImage);
  return match && match[2] ? match[2].trim() : '';
}

export function resolveImageUrl(
  raw: string | null | undefined,
  baseUrl?: string,
): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return '';
  if (trimmed.startsWith('data:image/')) return trimmed;
  try {
    const parsed =
      baseUrl && baseUrl.trim()
        ? new URL(trimmed, baseUrl)
        : new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return '';
}

function readElementImageUrl(element: ElementLike, baseUrl?: string): string {
  const attributes = ['data-src', 'data-original', 'data-lazy-src', 'src'];
  for (const name of attributes) {
    const value = getAttributeSafe(element, name);
    const resolved = resolveImageUrl(value, baseUrl);
    if (resolved) return resolved;
  }

  const srcset = getAttributeSafe(element, 'srcset');
  if (srcset) {
    const first = srcset.split(',')[0]?.trim().split(/\s+/)[0];
    const resolved = resolveImageUrl(first, baseUrl);
    if (resolved) return resolved;
  }

  const styleImage =
    element.style?.backgroundImage ?? getAttributeSafe(element, 'style');
  const background = extractBackgroundImageUrl(styleImage);
  return resolveImageUrl(background, baseUrl);
}

export function readCoverUrl(
  root: QueryRoot | null | undefined,
  baseUrl?: string,
): string {
  if (!root) return '';
  for (const selector of MIGU_SELECTORS.cover) {
    const matches = queryAll(root, selector);
    for (const element of matches) {
      const url = readElementImageUrl(element, baseUrl);
      if (url) return url;
    }
  }
  return '';
}

export function parseClockTime(value: string | number | null | undefined): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : 0;
  }
  if (typeof value !== 'string') return 0;
  const raw = value.trim();
  if (!raw) return 0;
  const parts = raw.split(':').map((part) => part.trim());
  if (parts.some((part) => !/^\d+$/.test(part))) return 0;

  let seconds = 0;
  if (parts.length === 1) {
    seconds = Number(parts[0]);
  } else if (parts.length === 2) {
    seconds = Number(parts[0]) * 60 + Number(parts[1]);
  } else if (parts.length === 3) {
    seconds = Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  } else {
    return 0;
  }
  if (!Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.round(seconds * 1000) / 1000;
}

export function parseDocumentTitle(raw: string | null | undefined): {
  title: string;
  artist: string;
} {
  const text = cleanText(raw, 300);
  if (!text) return { title: '', artist: '' };

  const segments = text
    .split(/\s+[-–—|·]\s+|\s*[_|]\s*/)
    .map((segment) => cleanText(segment, 200))
    .filter((segment) => segment.length > 0 && !SITE_NAME_PATTERN.test(segment));

  if (segments.length === 0) return { title: '', artist: '' };
  return {
    title: cleanMetadataTitle(segments[0]),
    artist: segments.length > 1 ? cleanMetadataTitle(segments[1]) : '',
  };
}

export function deriveTitleFromMediaSrc(src: string | null | undefined): string {
  if (typeof src !== 'string') return '';
  const raw = src.trim();
  if (!raw || raw.startsWith('blob:') || raw.startsWith('data:')) return '';
  try {
    const url = new URL(raw);
    const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
    if (!last) return '';
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch {
      // Keep the raw path segment when percent-decoding fails.
    }
    const withoutExt = decoded.replace(/\.[a-z0-9]{2,5}$/i, '');
    const title = cleanText(withoutExt.replace(/[_+]+/g, ' '), 120);
    if (!title) return '';
    // Hash-like file names are not meaningful track titles.
    if (/^[0-9a-f-]{16,}$/i.test(title)) return '';
    return title;
  } catch {
    return '';
  }
}

export interface MiguMetadataOptions {
  baseUrl?: string;
  documentTitle?: string;
  mediaSrc?: string;
  mediaTitle?: string;
}

export interface MiguMetadata {
  title: string;
  artist: string;
  coverUrl: string;
}

/**
 * Extract normalized track metadata from the official Migu DOM, with
 * document.title and media-source fallbacks for SPA transitions or DOM renames.
 */
export function extractMiguMetadata(
  root: QueryRoot | null | undefined,
  options: MiguMetadataOptions = {},
): MiguMetadata {
  const parsedTitle = parseDocumentTitle(options.documentTitle);
  const domTitle = cleanMetadataTitle(
    extractText(root, MIGU_SELECTORS.title, 200),
  );
  const titleFromDocument = !domTitle && Boolean(parsedTitle.title);

  let title =
    domTitle ||
    parsedTitle.title ||
    cleanMetadataTitle(options.mediaTitle) ||
    deriveTitleFromMediaSrc(options.mediaSrc);

  const canUseParsedArtist =
    Boolean(parsedTitle.artist) &&
    (titleFromDocument ||
      (Boolean(title) &&
        Boolean(parsedTitle.title) &&
        title.toLowerCase() === parsedTitle.title.toLowerCase()));

  let artist =
    cleanText(extractText(root, MIGU_SELECTORS.artist, 160), 160) ||
    (canUseParsedArtist ? parsedTitle.artist : '');

  if (artist && title && artist === title) {
    artist =
      canUseParsedArtist && parsedTitle.artist !== title
        ? parsedTitle.artist
        : '';
  }

  const coverUrl = readCoverUrl(root, options.baseUrl);
  title = cleanText(title, 200);
  artist = cleanText(artist, 160);

  if (!title) return { title: '', artist: '', coverUrl };
  return { title, artist, coverUrl };
}
