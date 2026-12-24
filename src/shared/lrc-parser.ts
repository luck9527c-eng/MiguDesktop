import type { LyricLine } from './types';

const TIME_TAG_PATTERN = /^\s*(\d{1,3}):(\d{1,2})(?:[.:](\d+))?\s*$/;
const METADATA_TAG_PATTERN = /^\s*[a-zA-Z#][a-zA-Z0-9_-]*\s*:/;
const OFFSET_PATTERN = /^\s*\[offset:\s*([+-]?\d+(?:\.\d+)?)\s*\]\s*$/im;

function timestampToMs(minutes: string, seconds: string, fraction?: string): number {
  const mins = Number(minutes);
  const secs = Number(seconds);
  const millis = fraction ? Number(fraction.slice(0, 3).padEnd(3, '0')) : 0;
  if (!Number.isFinite(mins) || !Number.isFinite(secs) || !Number.isFinite(millis)) {
    return Number.NaN;
  }
  return mins * 60_000 + secs * 1000 + millis;
}

function parseLine(line: string, offsetMs: number): LyricLine[] {
  const times: number[] = [];
  let index = 0;

  while (index < line.length) {
    while (index < line.length && /\s/.test(line.charAt(index))) index += 1;
    if (line.charAt(index) !== '[') break;
    const close = line.indexOf(']', index + 1);
    if (close === -1) break;
    const token = line.slice(index + 1, close);

    const timeMatch = TIME_TAG_PATTERN.exec(token);
    if (timeMatch) {
      const ms = timestampToMs(timeMatch[1] ?? '', timeMatch[2] ?? '', timeMatch[3]);
      if (Number.isFinite(ms)) times.push(ms);
      index = close + 1;
      continue;
    }

    if (times.length === 0 && METADATA_TAG_PATTERN.test(token)) {
      index = close + 1;
      continue;
    }

    break;
  }

  const text = line.slice(index).trim();
  if (times.length === 0 || !text) return [];

  return times.map((ms) => ({
    time: Math.max(0, ms - offsetMs) / 1000,
    text,
  }));
}

/**
 * Parse standard LRC text ([mm:ss.xx], [mm:ss.xxx], [mm:ss], multi-timestamp
 * lines) into time-sorted lyric lines. Metadata tags such as [ti:] / [ar:] /
 * [offset:] are ignored, while [offset:ms] shifts timestamps (positive values
 * make lyrics appear earlier, per the LRC convention).
 */
export function parseLrc(rawText: string): LyricLine[] {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];

  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const offsetMatch = OFFSET_PATTERN.exec(normalized);
  const parsedOffset = offsetMatch ? Number(offsetMatch[1]) : 0;
  const offsetMs = Number.isFinite(parsedOffset) ? parsedOffset : 0;

  const lines: LyricLine[] = [];
  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || OFFSET_PATTERN.test(trimmed)) continue;
    lines.push(...parseLine(trimmed, offsetMs));
  }

  return lines.sort((a, b) => a.time - b.time);
}

/**
 * Return the index of the active lyric line for `currentTime` (seconds).
 * Returns -1 when the time is before the first line or no lines exist.
 */
export function findActiveLyricIndex(
  lines: readonly LyricLine[],
  currentTime: number,
): number {
  if (lines.length === 0 || !Number.isFinite(currentTime)) return -1;
  if (currentTime < lines[0]!.time) return -1;

  let low = 0;
  let high = lines.length - 1;
  let active = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lines[mid]!.time <= currentTime) {
      active = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return active;
}
