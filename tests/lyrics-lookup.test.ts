import { describe, expect, it, vi } from 'vitest';
import {
  MIGU_BY_SONGIDS_URL,
  MIGU_SEARCH_ALL_URL,
  pickBestLyricsUrlFromBySongIds,
  pickBestLyricsUrlFromSearch,
  resolveMiguLyricsUrlFallback,
  type LyricsLookupFetch,
} from '../src/main/lyrics-lookup';

function jsonResponse(payload: unknown, ok = true, status = 200) {
  const body = JSON.stringify(payload);
  return {
    ok,
    status,
    headers: { get: () => String(Buffer.byteLength(body, 'utf8')) },
    text: async () => body,
  };
}

describe('Migu lyrics fallback lookup', () => {
  it('extracts lrcUrl from by-songids payloads using singerList (e.g. 挪威的森林)', () => {
    const payload = {
      code: '000000',
      data: [
        {
          songId: '3701',
          songName: '挪威的森林',
          singerList: [{ id: '1000006364', name: '伍佰 & China Blue' }],
          lrcUrl:
            'https://d.musicapp.migu.cn/data/oss/resource/00/4x/vx/1694570eacec4cb2b0eb2608b8be3bcf',
          mrcUrl: 'https://d.musicapp.migu.cn/data/oss/resource/00/25/dr/wn',
        },
      ],
    };

    expect(
      pickBestLyricsUrlFromBySongIds(payload, '挪威的森林', '伍佰 & China Blue'),
    ).toBe(
      'https://d.musicapp.migu.cn/data/oss/resource/00/4x/vx/1694570eacec4cb2b0eb2608b8be3bcf',
    );
  });

  it('picks exact studio match from search_all.do lyricUrl and rejects Live editions and wrong artists', () => {
    const payload = {
      songResultData: {
        result: [
          {
            id: '9999',
            name: '挪威的森林(Live)',
            singers: [{ name: '伍佰 & China Blue' }],
            lyricUrl: 'https://d.musicapp.migu.cn/data/oss/resource/live',
          },
          {
            id: '8888',
            name: '挪威的森林',
            singers: [{ name: '翻唱歌手' }],
            lyricUrl: 'https://d.musicapp.migu.cn/data/oss/resource/cover',
          },
          {
            id: '3701',
            name: '挪威的森林',
            singers: [{ name: '伍佰 & China Blue' }],
            lyricUrl:
              'http://d.musicapp.migu.cn/data/oss/resource/00/4x/vx/1694570eacec4cb2b0eb2608b8be3bcf',
          },
        ],
      },
    };

    expect(
      pickBestLyricsUrlFromSearch(payload, '挪威的森林', '伍佰 & China Blue'),
    ).toBe(
      'https://d.musicapp.migu.cn/data/oss/resource/00/4x/vx/1694570eacec4cb2b0eb2608b8be3bcf',
    );
  });

  it('rejects non-Migu or unsafe lyric URLs returned by lookup payloads', () => {
    const payload = {
      songResultData: {
        result: [
          {
            name: '挪威的森林',
            singers: [{ name: '伍佰 & China Blue' }],
            lyricUrl: 'https://evil.example.com/fake.lrc',
          },
        ],
      },
    };
    expect(
      pickBestLyricsUrlFromSearch(payload, '挪威的森林', '伍佰 & China Blue'),
    ).toBe('');
  });

  it('prefers by-songids when songId is present and falls back to search_all.do when needed', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.startsWith(MIGU_BY_SONGIDS_URL)) {
        return jsonResponse({ code: '000000', data: [] });
      }
      if (url.startsWith(MIGU_SEARCH_ALL_URL)) {
        return jsonResponse({
          songResultData: {
            result: [
              {
                name: '挪威的森林',
                singers: [{ name: '伍佰 & China Blue' }],
                lyricUrl:
                  'https://d.musicapp.migu.cn/data/oss/resource/00/4x/vx/1694570eacec4cb2b0eb2608b8be3bcf',
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as LyricsLookupFetch;

    const url = await resolveMiguLyricsUrlFallback({
      title: '挪威的森林',
      artist: '伍佰 & China Blue',
      songId: '3701',
      fetch: fetchMock,
    });
    expect(url).toBe(
      'https://d.musicapp.migu.cn/data/oss/resource/00/4x/vx/1694570eacec4cb2b0eb2608b8be3bcf',
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(`${MIGU_BY_SONGIDS_URL}?songId=3701`);
    expect(calls[1]).toContain(MIGU_SEARCH_ALL_URL);
  });

  it('returns empty string cleanly on network errors without throwing', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as LyricsLookupFetch;

    await expect(
      resolveMiguLyricsUrlFallback({
        title: '挪威的森林',
        artist: '伍佰 & China Blue',
        fetch: fetchMock,
      }),
    ).resolves.toBe('');
  });
});
