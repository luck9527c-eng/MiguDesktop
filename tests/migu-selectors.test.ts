import { describe, expect, it } from 'vitest';
import {
  MIGU_KEYBOARD_SHORTCUTS,
  MIGU_SELECTORS,
  cleanText,
  deriveTitleFromMediaSrc,
  extractBackgroundImageUrl,
  extractMiguMetadata,
  extractText,
  findFirstUsable,
  isElementUsable,
  parseClockTime,
  parseDocumentTitle,
  queryFirst,
  readCoverUrl,
  resolveImageUrl,
  type ElementLike,
  type QueryRoot,
} from '../src/preload/migu-selectors';

interface MockElementOptions extends Partial<ElementLike> {
  attrs?: Record<string, string>;
}

function el(options: MockElementOptions = {}): ElementLike {
  const { attrs = {}, ...rest } = options;
  return {
    getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
    ...rest,
  };
}

function rootFrom(
  map: Record<string, ElementLike | ElementLike[] | 'throw'>,
): QueryRoot {
  return {
    querySelector(selector: string): unknown {
      const entry = map[selector];
      if (entry === 'throw') throw new Error('bad selector');
      if (!entry) return null;
      return Array.isArray(entry) ? (entry[0] ?? null) : entry;
    },
    querySelectorAll(selector: string): unknown[] {
      const entry = map[selector];
      if (entry === 'throw') throw new Error('bad selector');
      if (!entry) return [];
      return Array.isArray(entry) ? entry : [entry];
    },
  };
}

describe('selector tables', () => {
  it('exposes non-empty ordered candidate selectors for every control and field', () => {
    const keys = [
      'playPause',
      'previousTrack',
      'nextTrack',
      'title',
      'artist',
      'cover',
      'progressCurrent',
      'progressDuration',
    ] as const;
    for (const key of keys) {
      expect(MIGU_SELECTORS[key].length, key).toBeGreaterThan(2);
      for (const selector of MIGU_SELECTORS[key]) {
        expect(selector.trim().length, `${key}:${selector}`).toBeGreaterThan(0);
      }
    }
    expect(MIGU_SELECTORS.playPause.some((s) => s.includes('aria-label="播放"'))).toBe(
      true,
    );
    expect(MIGU_SELECTORS.previousTrack.some((s) => s.includes('上一首'))).toBe(
      true,
    );
    expect(MIGU_SELECTORS.nextTrack.some((s) => s.includes('下一首'))).toBe(true);
    expect(MIGU_KEYBOARD_SHORTCUTS.playPause.length).toBeGreaterThan(0);
    expect(MIGU_KEYBOARD_SHORTCUTS.previousTrack[0]?.key).toBe('ArrowLeft');
    expect(MIGU_KEYBOARD_SHORTCUTS.nextTrack[0]?.key).toBe('ArrowRight');
  });

  it('skips selectors that throw and falls back to the next candidate', () => {
    const fallback = el({ textContent: 'fallback' });
    const root = rootFrom({
      '.broken': 'throw',
      '.valid': fallback,
    });
    expect(queryFirst(root, ['.broken', '.valid'])).toBe(fallback);
    expect(queryFirst(root, ['.missing'])).toBeNull();
    expect(queryFirst(null, ['.valid'])).toBeNull();
  });
});

describe('music.migu.cn/v5 footer player selectors', () => {
  it('places the verified v5 selectors at the front of each candidate list', () => {
    expect(MIGU_SELECTORS.playPause.slice(0, 2)).toEqual([
      '.footer-player .play-box .custom-icon[title="播放"]',
      '.footer-player .play-box .custom-icon[title="暂停"]',
    ]);
    expect(MIGU_SELECTORS.previousTrack[0]).toBe(
      '.footer-player .play-box .custom-icon[title="上一首"]',
    );
    expect(MIGU_SELECTORS.nextTrack[0]).toBe(
      '.footer-player .play-box .custom-icon[title="下一首"]',
    );
    expect(MIGU_SELECTORS.title[0]).toBe('.footer-player .intro-box .song-name');
    expect(MIGU_SELECTORS.artist[0]).toBe(
      '.footer-player .intros-bottom .singers-content',
    );
    expect(MIGU_SELECTORS.cover[0]).toBe(
      '.footer-player .left .default-cover img',
    );
    expect(MIGU_SELECTORS.progressCurrent[0]).toBe(
      '.footer-player .play-slider .time:first-of-type',
    );
    expect(MIGU_SELECTORS.progressDuration[0]).toBe(
      '.footer-player .play-slider .time:last-of-type',
    );
  });

  it('resolves the active v5 footer controls, metadata and clock labels', () => {
    const playButton = el({
      tagName: 'DIV',
      attrs: { title: '播放' },
      getBoundingClientRect: () => ({ width: 48, height: 48 }),
    });
    const prevButton = el({
      tagName: 'DIV',
      attrs: { title: '上一首' },
      getBoundingClientRect: () => ({ width: 28, height: 28 }),
    });
    const nextButton = el({
      tagName: 'DIV',
      attrs: { title: '下一首' },
      getBoundingClientRect: () => ({ width: 28, height: 28 }),
    });
    const root = rootFrom({
      '.footer-player .play-box .custom-icon[title="播放"]': playButton,
      '.footer-player .play-box .custom-icon[title="上一首"]': prevButton,
      '.footer-player .play-box .custom-icon[title="下一首"]': nextButton,
      '.footer-player .intro-box .song-name': el({ innerText: '我不难过' }),
      '.footer-player .intros-bottom .singers-content': el({
        textContent: '李荣浩',
      }),
      '.footer-player .left .default-cover img': el({
        attrs: {
          src: 'https://d.musicapp.migu.cn/data/oss/resource/cover.webp',
        },
      }),
      '.footer-player .play-slider .time:first-of-type': el({
        textContent: '00:05',
      }),
      '.footer-player .play-slider .time:last-of-type': el({
        textContent: '04:58',
      }),
    });

    expect(findFirstUsable(root, MIGU_SELECTORS.playPause)).toBe(playButton);
    expect(findFirstUsable(root, MIGU_SELECTORS.previousTrack)).toBe(prevButton);
    expect(findFirstUsable(root, MIGU_SELECTORS.nextTrack)).toBe(nextButton);
    expect(
      extractMiguMetadata(root, { baseUrl: 'https://music.migu.cn/v5/' }),
    ).toEqual({
      title: '我不难过',
      artist: '李荣浩',
      coverUrl: 'https://d.musicapp.migu.cn/data/oss/resource/cover.webp',
    });
    expect(
      parseClockTime(extractText(root, MIGU_SELECTORS.progressCurrent)),
    ).toBe(5);
    expect(
      parseClockTime(extractText(root, MIGU_SELECTORS.progressDuration)),
    ).toBe(298);
  });
});

describe('usability and text extraction', () => {
  it('rejects disabled, hidden, aria-disabled and zero-sized controls', () => {
    expect(isElementUsable(null)).toBe(false);
    expect(isElementUsable(el({ disabled: true }))).toBe(false);
    expect(isElementUsable(el({ hidden: true }))).toBe(false);
    expect(isElementUsable(el({ attrs: { 'aria-disabled': 'true' } }))).toBe(false);
    expect(isElementUsable(el({ attrs: { 'aria-hidden': 'true' } }))).toBe(false);
    expect(isElementUsable(el({ style: { display: 'none' } }))).toBe(false);
    expect(isElementUsable(el({ style: { visibility: 'hidden' } }))).toBe(false);
    expect(
      isElementUsable(
        el({ getBoundingClientRect: () => ({ width: 0, height: 0 }) }),
      ),
    ).toBe(false);
    expect(
      isElementUsable(
        el({ getBoundingClientRect: () => ({ width: 24, height: 24 }) }),
      ),
    ).toBe(true);
    expect(isElementUsable(el())).toBe(true);
  });

  it('finds the first usable match across all elements and selectors', () => {
    const usable = el({
      tagName: 'BUTTON',
      getBoundingClientRect: () => ({ width: 28, height: 28 }),
    });
    const root = rootFrom({
      '.primary': [
        el({ disabled: true }),
        el({ attrs: { hidden: '' } }),
        el({ getBoundingClientRect: () => ({ width: 0, height: 0 }) }),
        usable,
      ],
      '.secondary': el({ tagName: 'DIV' }),
    });
    expect(findFirstUsable(root, ['.primary', '.secondary'])).toBe(usable);
    expect(findFirstUsable(rootFrom({ '.x': [el({ disabled: true })] }), ['.x'])).toBeNull();
    expect(findFirstUsable(null, ['.x'])).toBeNull();
  });

  it('normalizes text, ignores empty matches and falls through candidates', () => {
    expect(cleanText('  Hello\u00a0  world\u200b  ')).toBe('Hello world');
    expect(cleanText(null)).toBe('');
    expect(cleanText('abcdef', 3)).toBe('abc');

    const root = rootFrom({
      '.first': [el({ textContent: '   ' })],
      '.second': el({ innerText: '  夜曲  ' }),
    });
    expect(extractText(root, ['.first', '.second'])).toBe('夜曲');
    expect(extractText(rootFrom({}), ['.first'])).toBe('');
    expect(extractText(null, ['.first'])).toBe('');

    let innerTextAccessed = false;
    const leafElement: ElementLike = {
      childElementCount: 0,
      textContent: '  晴天  ',
      get innerText() {
        innerTextAccessed = true;
        return 'forced-reflow';
      },
    };
    expect(extractText(rootFrom({ '.leaf': leafElement }), ['.leaf'])).toBe('晴天');
    expect(innerTextAccessed).toBe(false);
  });
});

describe('clock and document title parsing', () => {
  it('parses m:ss, h:mm:ss and numeric clock labels', () => {
    expect(parseClockTime('03:45')).toBe(225);
    expect(parseClockTime('1:02:03')).toBe(3723);
    expect(parseClockTime('00:00')).toBe(0);
    expect(parseClockTime('90')).toBe(90);
    expect(parseClockTime(' 04:05 ')).toBe(245);
    expect(parseClockTime('bad')).toBe(0);
    expect(parseClockTime('')).toBe(0);
    expect(parseClockTime(-5)).toBe(0);
    expect(parseClockTime(12.5)).toBe(12.5);
    expect(parseClockTime(Number.NaN)).toBe(0);
  });

  it('parses Migu document titles and strips site suffixes', () => {
    expect(parseDocumentTitle('晴天 - 周杰伦 - 咪咕音乐')).toEqual({
      title: '晴天',
      artist: '周杰伦',
    });
    expect(parseDocumentTitle('Shape of You - Ed Sheeran')).toEqual({
      title: 'Shape of You',
      artist: 'Ed Sheeran',
    });
    expect(parseDocumentTitle('夜曲_周杰伦_咪咕音乐')).toEqual({
      title: '夜曲',
      artist: '周杰伦',
    });
    expect(parseDocumentTitle('稻香 | 周杰伦 | Migu Music')).toEqual({
      title: '稻香',
      artist: '周杰伦',
    });
    expect(parseDocumentTitle('MiguDesktop')).toEqual({ title: '', artist: '' });
    expect(parseDocumentTitle('咪咕音乐')).toEqual({ title: '', artist: '' });
    expect(parseDocumentTitle('Migu Music')).toEqual({ title: '', artist: '' });
    expect(parseDocumentTitle('')).toEqual({ title: '', artist: '' });
    expect(parseDocumentTitle(null)).toEqual({ title: '', artist: '' });
  });
});

describe('cover URL resolution', () => {
  it('prefers lazy-load attributes, resolves relative URLs and falls back to background-image', () => {
    const lazy = el({
      attrs: {
        'data-src': '//cdn.example.com/cover.jpg',
        src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
      },
    });
    const root = rootFrom({
      '[class*="player"] img[class*="cover"]': lazy,
    });
    expect(readCoverUrl(root, 'https://music.migu.cn/player')).toBe(
      'https://cdn.example.com/cover.jpg',
    );

    const bg = rootFrom({
      'img.cover': el({ style: { backgroundImage: 'url("/img/bg.webp")' } }),
    });
    expect(readCoverUrl(bg, 'https://music.migu.cn/player')).toBe(
      'https://music.migu.cn/img/bg.webp',
    );
    expect(readCoverUrl(null, 'https://music.migu.cn/')).toBe('');
  });

  it('extracts background-image URLs with or without quotes', () => {
    expect(extractBackgroundImageUrl('url("https://a.test/x.jpg")')).toBe(
      'https://a.test/x.jpg',
    );
    expect(extractBackgroundImageUrl("url('/a.png')")).toBe('/a.png');
    expect(extractBackgroundImageUrl('none')).toBe('');
    expect(extractBackgroundImageUrl(null)).toBe('');
  });

  it('resolves only safe image URLs', () => {
    expect(resolveImageUrl('https://a.test/cover.webp')).toBe(
      'https://a.test/cover.webp',
    );
    expect(resolveImageUrl('/covers/a.png', 'https://music.migu.cn/x')).toBe(
      'https://music.migu.cn/covers/a.png',
    );
    expect(resolveImageUrl('data:image/png;base64,AAAA')).toBe(
      'data:image/png;base64,AAAA',
    );
    expect(resolveImageUrl('javascript:alert(1)', 'https://music.migu.cn/')).toBe(
      '',
    );
    expect(resolveImageUrl('file:///C:/secret.png')).toBe('');
    expect(resolveImageUrl('blob:https://music.migu.cn/abc')).toBe('');
    expect(resolveImageUrl('')).toBe('');
    expect(resolveImageUrl(null)).toBe('');
  });
});

describe('extractMiguMetadata', () => {
  it('extracts DOM title, artist and lazy cover with priority over document title', () => {
    const root = rootFrom({
      '[class*="player"] [class*="song-name"]': el({ innerText: '  晴天  ' }),
      '[class*="player"] [class*="singer-name"]': el({ textContent: '周杰伦' }),
      '[class*="player"] img[class*="cover"]': el({
        attrs: { 'data-src': '//cdn.example.com/cover.jpg' },
      }),
    });
    expect(
      extractMiguMetadata(root, {
        baseUrl: 'https://music.migu.cn/player',
        documentTitle: '其他歌曲 - 其他歌手 - 咪咕音乐',
      }),
    ).toEqual({
      title: '晴天',
      artist: '周杰伦',
      coverUrl: 'https://cdn.example.com/cover.jpg',
    });
  });

  it('falls back to document title and a relative img.cover URL', () => {
    const root = rootFrom({
      'img.cover': el({ attrs: { src: '/covers/a.png' } }),
    });
    expect(
      extractMiguMetadata(root, {
        baseUrl: 'https://music.migu.cn/player',
        documentTitle: '稻香 - 周杰伦 - 咪咕音乐',
      }),
    ).toEqual({
      title: '稻香',
      artist: '周杰伦',
      coverUrl: 'https://music.migu.cn/covers/a.png',
    });
  });

  it('does not borrow a stale documentTitle artist when DOM title differs', () => {
    const root = rootFrom({
      '[class*="player"] [class*="song-name"]': el({ textContent: '新歌' }),
    });
    expect(
      extractMiguMetadata(root, {
        documentTitle: '旧歌 - 旧歌手 - 咪咕音乐',
      }),
    ).toEqual({ title: '新歌', artist: '', coverUrl: '' });

    expect(
      extractMiguMetadata(root, {
        documentTitle: '新歌 - 正确歌手 - 咪咕音乐',
      }),
    ).toEqual({ title: '新歌', artist: '正确歌手', coverUrl: '' });
  });

  it('avoids treating a duplicated title element as the artist', () => {
    const root = rootFrom({
      '[class*="player"] [class*="song-name"]': el({ textContent: 'Mojito' }),
      '[class*="player"] [class*="artist-name"]': el({ textContent: 'Mojito' }),
    });
    expect(
      extractMiguMetadata(root, {
        documentTitle: 'Mojito - 周杰伦 - 咪咕音乐',
      }),
    ).toEqual({ title: 'Mojito', artist: '周杰伦', coverUrl: '' });
  });

  it('falls back to media metadata and derives a title from the media path', () => {
    expect(
      extractMiguMetadata(rootFrom({}), { mediaTitle: '来自媒体的标题' }).title,
    ).toBe('来自媒体的标题');

    expect(
      extractMiguMetadata(rootFrom({}), {
        mediaSrc: 'https://cdn.example.com/audio/%E5%A4%9C%E6%9B%B2.mp3',
      }),
    ).toEqual({
      title: '夜曲',
      artist: '',
      coverUrl: '',
    });
  });

  it('returns an empty identity when no metadata source is available', () => {
    expect(
      extractMiguMetadata(rootFrom({}), {
        baseUrl: 'https://music.migu.cn/',
        documentTitle: 'MiguDesktop',
        mediaSrc: 'blob:https://music.migu.cn/1234',
      }),
    ).toEqual({ title: '', artist: '', coverUrl: '' });
  });

  it('derives readable titles only from meaningful file names', () => {
    expect(
      deriveTitleFromMediaSrc('https://cdn.example.com/audio/%E6%99%B4%E5%A4%A9.mp3'),
    ).toBe('晴天');
    expect(
      deriveTitleFromMediaSrc('https://cdn.example.com/audio/hello_world.flac'),
    ).toBe('hello world');
    expect(deriveTitleFromMediaSrc('blob:https://music.migu.cn/abc')).toBe('');
    expect(deriveTitleFromMediaSrc('data:audio/mp3;base64,AAAA')).toBe('');
    expect(
      deriveTitleFromMediaSrc(
        'https://cdn.example.com/audio/0123456789abcdef01234567.mp3',
      ),
    ).toBe('');
    expect(deriveTitleFromMediaSrc('')).toBe('');
    expect(deriveTitleFromMediaSrc(null)).toBe('');
  });
});
