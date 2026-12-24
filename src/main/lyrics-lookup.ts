import { isRecord } from '../shared/defaults';
import {
  normalizeMiguLyricsUrl,
  readResponseTextWithLimit,
  type LimitedResponseLike,
} from '../shared/security-policy';

export const MIGU_BY_SONGIDS_URL =
  'https://c.musicapp.migu.cn/MIGUM3.0/resource/song/by-songids/v2.0';
export const MIGU_SEARCH_ALL_URL =
  'https://c.musicapp.migu.cn/v1.0/content/search_all.do';
const MAX_LOOKUP_RESPONSE_BYTES = 512 * 1024;
const LOOKUP_TIMEOUT_MS = 8_000;
const SONG_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface LyricsLookupFetchInit {
  method: 'GET';
  signal: AbortSignal;
  credentials: 'omit';
  headers: Record<string, string>;
}

export type LyricsLookupFetch = (
  url: string,
  init: LyricsLookupFetchInit,
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null } | null;
  body?: LimitedResponseLike['body'];
  text?(): Promise<string>;
}>;

export function normalizeLyricsMatchText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[\/／,，、&·•\-—_()（）《》「」【】\[\]]/g, '');
}

function readScalarText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function extractArtistText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => extractArtistText(item))
      .filter((item) => item.length > 0)
      .join(' / ');
  }
  if (isRecord(value)) {
    return extractArtistText(
      value.singerName ??
        value.artistName ??
        value.name ??
        value.artist ??
        value.title,
    );
  }
  return '';
}

function readRecordArtist(record: Record<string, unknown>): string {
  for (const key of [
    'singerList',
    'singers',
    'singerName',
    'singerNames',
    'artistName',
    'artist',
    'singer',
    'artists',
  ]) {
    const value = extractArtistText(record[key]);
    if (value) return value;
  }
  return '';
}

function readRecordLyricsUrl(record: Record<string, unknown>): string {
  for (const key of ['lrcUrl', 'lyricUrl', 'lrcurl', 'lyricurl']) {
    const url = normalizeMiguLyricsUrl(record[key]);
    if (url) return url;
  }
  return '';
}

function readRecordTitle(record: Record<string, unknown>): string {
  return readScalarText(
    record.songName ?? record.name ?? record.title ?? record.songTitle,
  );
}

function scoreCandidate(
  candidateTitle: string,
  candidateArtist: string,
  targetTitle: string,
  targetArtist: string,
): number {
  const normCandidateTitle = normalizeLyricsMatchText(candidateTitle);
  const normTargetTitle = normalizeLyricsMatchText(targetTitle);
  if (!normCandidateTitle || !normTargetTitle) return 0;
  if (normCandidateTitle !== normTargetTitle) return 0;

  const normCandidateArtist = normalizeLyricsMatchText(candidateArtist);
  const normTargetArtist = normalizeLyricsMatchText(targetArtist);
  if (!normTargetArtist) return 1;
  if (!normCandidateArtist) return 1;
  if (normCandidateArtist === normTargetArtist) return 3;
  if (
    normCandidateArtist.includes(normTargetArtist) ||
    normTargetArtist.includes(normCandidateArtist)
  ) {
    return 2;
  }
  return 0;
}

export function pickBestLyricsUrlFromBySongIds(
  payload: unknown,
  title: string,
  artist: string,
): string {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return '';
  let bestScore = 0;
  let bestUrl = '';
  for (const item of payload.data) {
    if (!isRecord(item)) continue;
    const url = readRecordLyricsUrl(item);
    if (!url) continue;
    const score = scoreCandidate(
      readRecordTitle(item),
      readRecordArtist(item),
      title,
      artist,
    );
    if (score > bestScore) {
      bestScore = score;
      bestUrl = url;
    }
  }
  return bestUrl;
}

export function pickBestLyricsUrlFromSearch(
  payload: unknown,
  title: string,
  artist: string,
): string {
  if (!isRecord(payload) || !isRecord(payload.songResultData)) return '';
  const list = payload.songResultData.result;
  if (!Array.isArray(list)) return '';
  let bestScore = 0;
  let bestUrl = '';
  for (const item of list) {
    if (!isRecord(item)) continue;
    const url = readRecordLyricsUrl(item);
    if (!url) continue;
    const score = scoreCandidate(
      readRecordTitle(item),
      readRecordArtist(item),
      title,
      artist,
    );
    if (score > bestScore) {
      bestScore = score;
      bestUrl = url;
      if (bestScore === 3) break;
    }
  }
  return bestUrl;
}

async function fetchLookupJson(
  url: string,
  fetchImpl: LyricsLookupFetch,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      credentials: 'omit',
      headers: { Accept: 'application/json, text/plain, */*' },
    });
    if (!response.ok) return null;
    const text = await readResponseTextWithLimit(
      response as LimitedResponseLike,
      MAX_LOOKUP_RESPONSE_BYTES,
    );
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveMiguLyricsUrlFallback(options: {
  title: string;
  artist: string;
  songId?: string;
  fetch: LyricsLookupFetch;
}): Promise<string> {
  const title = options.title.trim();
  const artist = options.artist.trim();
  const songId = typeof options.songId === 'string' ? options.songId.trim() : '';
  if (!title) return '';

  if (songId && SONG_ID_PATTERN.test(songId)) {
    const byIdUrl = `${MIGU_BY_SONGIDS_URL}?songId=${encodeURIComponent(songId)}`;
    const byIdJson = await fetchLookupJson(byIdUrl, options.fetch);
    const resolved = pickBestLyricsUrlFromBySongIds(byIdJson, title, artist);
    if (resolved) return resolved;
  }

  const query = artist ? `${title} ${artist}` : title;
  const searchUrl =
    `${MIGU_SEARCH_ALL_URL}?text=${encodeURIComponent(query)}` +
    '&pageNo=1&pageSize=6&isCopyright=1&sort=1&searchSwitch=%7B%22song%22%3A1%7D';
  const searchJson = await fetchLookupJson(searchUrl, options.fetch);
  return pickBestLyricsUrlFromSearch(searchJson, title, artist);
}
