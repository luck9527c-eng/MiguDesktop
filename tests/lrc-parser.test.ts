import { describe, expect, it } from 'vitest';
import {
  findActiveLyricIndex,
  parseLrc,
} from '../src/shared/lrc-parser';
import type { LyricLine } from '../src/shared/types';

describe('parseLrc', () => {
  it('parses mm:ss.xx, mm:ss.xxx and mm:ss timestamps', () => {
    const lines = parseLrc(
      [
        '[00:12.34]第一句',
        '[00:15.678]第二句',
        '[01:02]第三句',
        '[01:03.5]第四句',
      ].join('\n'),
    );
    expect(lines).toEqual([
      { time: 12.34, text: '第一句' },
      { time: 15.678, text: '第二句' },
      { time: 62, text: '第三句' },
      { time: 63.5, text: '第四句' },
    ]);
  });

  it('expands multi-timestamp lines and sorts by time', () => {
    const lines = parseLrc(
      [
        '[01:23.45][00:12.34]重复副歌',
        '[00:30.00]主歌',
      ].join('\n'),
    );
    expect(lines).toEqual([
      { time: 12.34, text: '重复副歌' },
      { time: 30, text: '主歌' },
      { time: 83.45, text: '重复副歌' },
    ]);
  });

  it('filters metadata tags, blank lines and lines without text', () => {
    const lines = parseLrc(
      [
        '\uFEFF[ti:测试歌曲]',
        '[ar:测试歌手]',
        '[al:测试专辑]',
        '[by:lrc author]',
        '[offset:0]',
        '',
        '   ',
        '[00:01.00]',
        '[00:02.00]   ',
        '[00:03.00]有效歌词',
        '这是一行没有时间戳的说明',
      ].join('\r\n'),
    );
    expect(lines).toEqual([{ time: 3, text: '有效歌词' }]);
  });

  it('applies [offset:ms] to every lyric timestamp', () => {
    const earlier = parseLrc('[offset:500]\n[00:01.00]第一句\n[00:10.00]第二句');
    expect(earlier).toEqual([
      { time: 0.5, text: '第一句' },
      { time: 9.5, text: '第二句' },
    ]);

    const later = parseLrc('[offset:-250]\n[00:01.00]第一句');
    expect(later).toEqual([{ time: 1.25, text: '第一句' }]);

    const clamped = parseLrc('[offset:2000]\n[00:01.00]第一句');
    expect(clamped).toEqual([{ time: 0, text: '第一句' }]);
  });

  it('ignores malformed or non-time tag-only lines', () => {
    expect(parseLrc('')).toEqual([]);
    expect(parseLrc('[ti:only metadata]\n[ar:artist]')).toEqual([]);
    expect(parseLrc('[00:xx.00]invalid\n[00:05.00]valid')).toEqual([
      { time: 5, text: 'valid' },
    ]);
  });

  it('preserves bracketed labels after timestamps instead of stripping them as metadata', () => {
    const lines = parseLrc('[00:12.34][Rap: Jay] 歌词\n[00:15.00][Chorus: All] 副歌');
    expect(lines).toEqual([
      { time: 12.34, text: '[Rap: Jay] 歌词' },
      { time: 15, text: '[Chorus: All] 副歌' },
    ]);
  });

  it('parses 4+ fractional digits and colon-separated sub-seconds', () => {
    const lines = parseLrc(
      [
        '[00:12.3450]四位小数',
        '[00:15.123456]六位小数',
        '[00:20:34]冒号两位',
        '[00:25:678]冒号三位',
      ].join('\n'),
    );
    expect(lines).toEqual([
      { time: 12.345, text: '四位小数' },
      { time: 15.123, text: '六位小数' },
      { time: 20.34, text: '冒号两位' },
      { time: 25.678, text: '冒号三位' },
    ]);
  });
});

describe('findActiveLyricIndex', () => {
  const lines: LyricLine[] = [
    { time: 5, text: 'a' },
    { time: 10, text: 'b' },
    { time: 10.5, text: 'c' },
    { time: 20, text: 'd' },
  ];

  it('returns -1 before the first lyric or for empty/invalid input', () => {
    expect(findActiveLyricIndex([], 10)).toBe(-1);
    expect(findActiveLyricIndex(lines, -1)).toBe(-1);
    expect(findActiveLyricIndex(lines, 4.999)).toBe(-1);
    expect(findActiveLyricIndex(lines, Number.NaN)).toBe(-1);
    expect(findActiveLyricIndex(lines, Number.POSITIVE_INFINITY)).toBe(-1);
    expect(findActiveLyricIndex(lines, Number.NEGATIVE_INFINITY)).toBe(-1);
  });

  it('finds the active line at and between timestamps', () => {
    expect(findActiveLyricIndex(lines, 5)).toBe(0);
    expect(findActiveLyricIndex(lines, 7.5)).toBe(0);
    expect(findActiveLyricIndex(lines, 10)).toBe(1);
    expect(findActiveLyricIndex(lines, 10.25)).toBe(1);
    expect(findActiveLyricIndex(lines, 10.5)).toBe(2);
    expect(findActiveLyricIndex(lines, 19.99)).toBe(2);
    expect(findActiveLyricIndex(lines, 20)).toBe(3);
    expect(findActiveLyricIndex(lines, 999)).toBe(3);
  });
});
