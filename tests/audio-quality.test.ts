import { describe, expect, it } from 'vitest';
import {
  AUDIO_QUALITY_OPTIONS,
  AUDIO_QUALITY_ORDER,
  DEFAULT_AUDIO_QUALITY,
  ensureListenFallbackContentId,
  extractAudioFormatSongs,
  extractAudioFormatsFromRecord,
  formatAudioFileSize,
  getAudioQualityMeta,
  inferActualQualityFromMediaUrl,
  isLowerAudioQuality,
  resolveTargetToneFlag,
  rewriteListenRequestBody,
  rewriteListenRequestUrl,
  sanitizeAudioQuality,
} from '../src/shared/audio-quality';

const LIVE_SONG = {
  songId: '1146717385',
  contentId: '600930000008780064',
  songName: '不无非',
  singerName: '王菲',
  audioFormats: [
    {
      resourceType: '2',
      formatType: 'PQ',
      showTagsNew: [],
      isize: '3866333',
      asize: '3866333',
      iformat: '020007',
      aformat: '020007',
    },
    {
      resourceType: '2',
      formatType: 'HQ',
      showTagsNew: ['vip'],
      isize: '9665517',
      asize: '9665517',
      iformat: '020010',
      aformat: '020010',
    },
    {
      resourceType: 'E',
      formatType: 'SQ',
      showTagsNew: ['vip'],
      isize: '36003989',
      asize: '29660486',
      iformat: '011003',
      aformat: '011002',
    },
    {
      resourceType: '2',
      formatType: 'ZQ24',
      showTagsNew: ['tl-vip'],
      isize: '82384685',
      asize: '67581466',
      iformat: '011006',
      aformat: '011005',
    },
  ],
};

describe('audio quality metadata and sanitization', () => {
  it('supports exactly the four official quality tiers in high-to-low order', () => {
    expect(AUDIO_QUALITY_ORDER).toEqual(['ZQ24', 'SQ', 'HQ', 'PQ']);
    expect(AUDIO_QUALITY_OPTIONS.map((item) => item.quality)).toEqual([
      'ZQ24',
      'SQ',
      'HQ',
      'PQ',
    ]);
    expect(AUDIO_QUALITY_OPTIONS.map((item) => item.shortLabel)).toEqual([
      '至臻',
      '无损',
      '高品',
      '标准',
    ]);
    expect(AUDIO_QUALITY_OPTIONS.map((item) => item.label)).toEqual([
      '至臻 24bit',
      '无损 SQ',
      '高品 HQ',
      '标准 PQ',
    ]);
    expect(AUDIO_QUALITY_OPTIONS.map((item) => item.badge)).toEqual([
      'SVIP',
      'VIP',
      'VIP',
      '免费',
    ]);
    expect(AUDIO_QUALITY_OPTIONS.map((item) => item.formatHint)).toEqual([
      '24bit',
      'FLAC',
      '320k',
      '128k',
    ]);
    expect(getAudioQualityMeta('SQ').shortLabel).toBe('无损');
    expect(DEFAULT_AUDIO_QUALITY).toBe('PQ');
  });

  it('sanitizes unknown or malformed values back to PQ', () => {
    for (const quality of ['PQ', 'HQ', 'SQ', 'ZQ24'] as const) {
      expect(sanitizeAudioQuality(quality)).toBe(quality);
    }
    expect(sanitizeAudioQuality('ZQ')).toBe('PQ');
    expect(sanitizeAudioQuality(' hq ')).toBe('PQ');
    expect(sanitizeAudioQuality(null)).toBe('PQ');
    expect(sanitizeAudioQuality(undefined)).toBe('PQ');
    expect(sanitizeAudioQuality(24)).toBe('PQ');
    expect(isLowerAudioQuality('PQ', 'SQ')).toBe(true);
    expect(isLowerAudioQuality('SQ', 'SQ')).toBe(false);
    expect(isLowerAudioQuality('ZQ24', 'SQ')).toBe(false);
  });
});

describe('extractAudioFormatsFromRecord', () => {
  it('parses live v5 audioFormats fields and sorts from high to low', () => {
    const formats = extractAudioFormatsFromRecord(LIVE_SONG);
    expect(formats.map((item) => item.quality)).toEqual([
      'ZQ24',
      'SQ',
      'HQ',
      'PQ',
    ]);
    const byQuality = Object.fromEntries(
      formats.map((item) => [item.quality, item]),
    );
    expect(byQuality.ZQ24).toMatchObject({
      formatType: 'ZQ24',
      sizeBytes: 67581466,
      sizeLabel: '64.5 MB',
      fileType: 'FLAC',
      vip: true,
      tags: ['tl-vip'],
    });
    expect(byQuality.SQ).toMatchObject({
      sizeBytes: 29660486,
      sizeLabel: '28.3 MB',
      fileType: 'FLAC',
      vip: true,
      tags: ['vip'],
    });
    expect(byQuality.HQ).toMatchObject({
      sizeBytes: 9665517,
      fileType: 'MP3',
      vip: true,
    });
    expect(byQuality.PQ).toMatchObject({
      sizeBytes: 3866333,
      sizeLabel: '3.7 MB',
      vip: false,
    });
  });

  it('accepts legacy newRateFormats/rateFormats fields and size aliases', () => {
    expect(
      extractAudioFormatsFromRecord({
        newRateFormats: [
          {
            formatType: 'SQ',
            androidSize: 33973862,
            iosSize: 35000000,
            fileType: 'FLAC',
            vip: true,
          },
          { formatType: 'Z3D', size: 1000 },
          { formatType: 'PQ', size: '128000', tags: [] },
        ],
      }),
    ).toEqual([
      {
        quality: 'SQ',
        formatType: 'SQ',
        sizeBytes: 33973862,
        sizeLabel: '32.4 MB',
        fileType: 'FLAC',
        vip: true,
        tags: [],
      },
      {
        quality: 'PQ',
        formatType: 'PQ',
        sizeBytes: 128000,
        sizeLabel: '0.1 MB',
        fileType: 'MP3',
        vip: false,
        tags: [],
      },
    ]);
    expect(
      extractAudioFormatsFromRecord({
        rateFormats: [
          { formatType: 'HQ', size: '10.0 MB', androidSize: 10_000_000 },
        ],
      }),
    ).toEqual([
      {
        quality: 'HQ',
        formatType: 'HQ',
        sizeBytes: 10485760,
        sizeLabel: '10.0 MB',
        fileType: 'MP3',
        vip: false,
        tags: [],
      },
    ]);
    expect(extractAudioFormatsFromRecord({ audioFormats: [] })).toEqual([]);
    expect(extractAudioFormatsFromRecord({})).toEqual([]);
    expect(extractAudioFormatsFromRecord(null)).toEqual([]);
  });

  it('finds song records nested inside a by-songids payload', () => {
    const songs = extractAudioFormatSongs({
      code: '000000',
      data: [
        LIVE_SONG,
        {
          songId: '2',
          songName: '晴天',
          singerList: [{ name: '周杰伦' }],
          audioFormats: [{ formatType: 'HQ', asize: '10792962' }],
        },
      ],
    });
    expect(songs).toHaveLength(2);
    expect(songs[0]).toMatchObject({
      songId: '1146717385',
      contentId: '600930000008780064',
      title: '不无非',
      artist: '王菲',
    });
    expect(songs[1]).toMatchObject({
      songId: '2',
      title: '晴天',
      artist: '周杰伦',
    });
  });

  it('formats byte sizes as MB labels', () => {
    expect(formatAudioFileSize(33_973_862)).toBe('32.4 MB');
    expect(formatAudioFileSize(0)).toBe('');
    expect(formatAudioFileSize(null)).toBe('');
  });
});

describe('resolveTargetToneFlag', () => {
  it('never exceeds the user preference and degrades to the best supported tier', () => {
    expect(resolveTargetToneFlag('ZQ24', ['SQ', 'HQ', 'PQ'])).toBe('SQ');
    expect(resolveTargetToneFlag('ZQ24', ['HQ', 'PQ'])).toBe('HQ');
    expect(resolveTargetToneFlag('ZQ24', ['PQ'])).toBe('PQ');
    expect(resolveTargetToneFlag('SQ', ['ZQ24', 'HQ', 'PQ'])).toBe('HQ');
    expect(resolveTargetToneFlag('HQ', ['ZQ24', 'SQ', 'HQ', 'PQ'])).toBe('HQ');
    expect(resolveTargetToneFlag('PQ', ['ZQ24', 'SQ', 'PQ'])).toBe('PQ');
  });

  it('keeps the preferred toneFlag when formats are not cached yet', () => {
    expect(resolveTargetToneFlag('ZQ24')).toBe('ZQ24');
    expect(resolveTargetToneFlag('SQ', undefined)).toBe('SQ');
    expect(resolveTargetToneFlag('HQ', [])).toBe('HQ');
    expect(resolveTargetToneFlag('ZQ24', ['PQ', 'PQ'])).toBe('PQ');
    expect(resolveTargetToneFlag('PQ', ['SQ'])).toBe('PQ');
  });
});

describe('listen request rewriting', () => {
  const baseUrl =
    'https://app.c.nf.migu.cn/strategy/pc/listen/v2.0?scene=&netType=01&resourceType=2&copyrightId=69098500007&contentId=600930000008780064&toneFlag=PQ';

  it('only rewrites toneFlag on the listen endpoint and preserves all other params', () => {
    expect(rewriteListenRequestUrl(baseUrl, 'SQ')).toBe(
      baseUrl.replace('toneFlag=PQ', 'toneFlag=SQ'),
    );
    expect(
      rewriteListenRequestUrl(`${baseUrl}&lowerQualityContentId=keep-me`, 'ZQ24'),
    ).toBe(
      `${baseUrl.replace('toneFlag=PQ', 'toneFlag=ZQ24')}&lowerQualityContentId=keep-me`,
    );
    expect(rewriteListenRequestUrl(baseUrl, 'invalid' as never)).toContain(
      'toneFlag=PQ',
    );
  });

  it('returns non-listen URLs untouched and handles relative/hash/missing toneFlag', () => {
    expect(
      rewriteListenRequestUrl(
        'https://app.c.nf.migu.cn/MIGUM3.0/resource/song/by-songids/v2.0?songId=1&toneFlag=PQ',
        'SQ',
      ),
    ).toBe(
      'https://app.c.nf.migu.cn/MIGUM3.0/resource/song/by-songids/v2.0?songId=1&toneFlag=PQ',
    );
    expect(
      rewriteListenRequestUrl('/strategy/pc/listen/v2.0?contentId=1&toneFlag=PQ#hash', 'HQ'),
    ).toBe('/strategy/pc/listen/v2.0?contentId=1&toneFlag=HQ#hash');
    expect(
      rewriteListenRequestUrl('/strategy/pc/listen/v2.0?contentId=1', 'HQ'),
    ).toBe('/strategy/pc/listen/v2.0?contentId=1&toneFlag=HQ');
    expect(rewriteListenRequestUrl('', 'SQ')).toBe('');
  });

  it('adds lowerQualityContentId fallback without overwriting an existing one', () => {
    const withFallback = ensureListenFallbackContentId(baseUrl);
    expect(withFallback).toBe(
      `${baseUrl}&lowerQualityContentId=600930000008780064`,
    );
    expect(
      ensureListenFallbackContentId(
        `${baseUrl}&lowerQualityContentId=existing`,
      ),
    ).toBe(`${baseUrl}&lowerQualityContentId=existing`);
    expect(
      ensureListenFallbackContentId(
        `${baseUrl}&lowerQualityContentId=&extra=1`,
      ),
    ).toBe(`${baseUrl}&lowerQualityContentId=600930000008780064&extra=1`);
    expect(ensureListenFallbackContentId('/strategy/pc/listen/v2.0?scene=')).toBe(
      '/strategy/pc/listen/v2.0?scene=',
    );
    expect(
      ensureListenFallbackContentId(
        'https://app.c.nf.migu.cn/MIGUM3.0/resource/song/by-songids/v2.0?contentId=1',
      ),
    ).toBe(
      'https://app.c.nf.migu.cn/MIGUM3.0/resource/song/by-songids/v2.0?contentId=1',
    );
  });

  it('rewrites JSON and form POST bodies while preserving fallback fields', () => {
    expect(
      rewriteListenRequestBody(
        JSON.stringify({
          contentId: '1',
          toneFlag: 'PQ',
          lowerQualityContentId: 'fallback',
        }),
        'SQ',
      ),
    ).toBe(
      JSON.stringify({
        contentId: '1',
        toneFlag: 'SQ',
        lowerQualityContentId: 'fallback',
      }),
    );
    expect(
      rewriteListenRequestBody('contentId=1&toneFlag=PQ&scene=', 'ZQ24'),
    ).toBe('contentId=1&toneFlag=ZQ24&scene=');
    expect(
      rewriteListenRequestBody('  toneFlag=PQ&contentId=1  ', 'HQ'),
    ).toBe('toneFlag=HQ&contentId=1');
    expect(rewriteListenRequestBody('contentId=1', 'HQ')).toBe(
      'contentId=1&toneFlag=HQ',
    );
    expect(rewriteListenRequestBody('raw-body', 'SQ')).toBe('raw-body');
    expect(rewriteListenRequestBody('', 'SQ')).toBe('');
  });
});

describe('inferActualQualityFromMediaUrl', () => {
  it('recognizes Migu CDN media URL quality signals', () => {
    expect(
      inferActualQualityFromMediaUrl(
        'https://freetyst.nf.migu.cn/public/2026/标清高清/MP3_128_16_Stero/69098500007142122.mp3?channelid=02',
      ),
    ).toBe('PQ');
    expect(
      inferActualQualityFromMediaUrl(
        'https://freetyst.nf.migu.cn/public/MP3_320_16_Stero/track.mp3',
      ),
    ).toBe('HQ');
    expect(
      inferActualQualityFromMediaUrl(
        'https://d.musicapp.migu.cn/data/resource/00/65/song.flac',
      ),
    ).toBe('SQ');
    expect(
      inferActualQualityFromMediaUrl(
        'https://d.musicapp.migu.cn/data/resource/ZQ24/song.flac',
      ),
    ).toBe('ZQ24');
    expect(
      inferActualQualityFromMediaUrl(
        'https://d.musicapp.migu.cn/data/resource/24bit/song.flac',
      ),
    ).toBe('ZQ24');
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/audio/track_320.mp3',
      ),
    ).toBe('HQ');
    expect(
      inferActualQualityFromMediaUrl('https://cdn.example.com/audio/track.mp3'),
    ).toBeNull();
    expect(
      inferActualQualityFromMediaUrl('https://cdn.example.com/audio/master.m3u8'),
    ).toBeNull();
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/audio/song_remastered.mp3',
      ),
    ).toBeNull();
    expect(
      inferActualQualityFromMediaUrl(
        'https://hq.cdn.example.com/audio/track.mp3?sig=ab_sq_cd',
      ),
    ).toBeNull();
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/audio/myhiresong.mp3',
      ),
    ).toBeNull();
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/public/sq/MP3_128_16_Stero/song.mp3',
      ),
    ).toBe('PQ');
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/public/pq/MP3_320_16_Stero/song.mp3',
      ),
    ).toBe('HQ');
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/public/hq/song.flac',
      ),
    ).toBe('SQ');
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/stream?toneFlag=HQ',
      ),
    ).toBe('HQ');
    expect(
      inferActualQualityFromMediaUrl(
        'https://cdn.example.com/song.flac?formatType=ZQ24',
      ),
    ).toBe('ZQ24');
    expect(inferActualQualityFromMediaUrl('')).toBeNull();
    expect(inferActualQualityFromMediaUrl(undefined as never)).toBeNull();
  });
});
