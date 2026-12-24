import { describe, expect, it, vi } from 'vitest';
import {
  isAllowedBridgePageHostname,
  isAllowedMainWindowPermission,
  isAllowedMusicPageUrl,
  isBridgeLyricsTitleMatch,
  normalizeLyricsTitle,
  normalizeMiguLyricsUrl,
  readResponseTextWithLimit,
  resolveMiguLyricsRedirectUrl,
  type LimitedResponseLike,
} from '../src/shared/security-policy';

describe('main-window permission policy', () => {
  const page = 'https://music.migu.cn/v5/';
  const requesting = 'https://music.migu.cn/v5/#/song/123';

  it('allows only fullscreen and mediaKeySystem on the official HTTPS v5 page', () => {
    expect(isAllowedMainWindowPermission('fullscreen', requesting, page)).toBe(
      true,
    );
    expect(
      isAllowedMainWindowPermission('mediaKeySystem', requesting, page),
    ).toBe(true);
    for (const permission of [
      'media',
      'geolocation',
      'notifications',
      'clipboard-read',
      'clipboard-sanitized-write',
      'display-capture',
      'openExternal',
      'midi',
      'midiSysex',
      'hid',
      'usb',
      'serial',
      'pointerLock',
      'unknown',
    ]) {
      expect(isAllowedMainWindowPermission(permission, requesting, page)).toBe(
        false,
      );
    }
  });

  it('rejects third-party frames, non-HTTPS pages, lookalike hosts and ports', () => {
    expect(
      isAllowedMainWindowPermission(
        'fullscreen',
        'https://ads.example/embed',
        page,
      ),
    ).toBe(false);
    expect(
      isAllowedMainWindowPermission(
        'fullscreen',
        requesting,
        'https://ads.example/',
      ),
    ).toBe(false);
    expect(
      isAllowedMainWindowPermission(
        'fullscreen',
        'http://music.migu.cn/v5/',
        'http://music.migu.cn/v5/',
      ),
    ).toBe(false);
    expect(
      isAllowedMainWindowPermission(
        'fullscreen',
        'https://music.migu.cn.evil.example/v5/',
        'https://music.migu.cn.evil.example/',
      ),
    ).toBe(false);
    expect(
      isAllowedMainWindowPermission(
        'fullscreen',
        'https://h5.nf.migu.cn/',
        'https://h5.nf.migu.cn/',
      ),
    ).toBe(false);
    expect(
      isAllowedMainWindowPermission(
        'fullscreen',
        'https://user:pass@music.migu.cn/v5/',
        page,
      ),
    ).toBe(false);
    expect(
      isAllowedMainWindowPermission(
        'fullscreen',
        'https://music.migu.cn:8443/v5/',
        page,
      ),
    ).toBe(false);
    expect(isAllowedMainWindowPermission('fullscreen', '', page)).toBe(false);
    expect(isAllowedMainWindowPermission('fullscreen', requesting, '')).toBe(
      false,
    );
  });

  it('validates page URLs and bridge hostnames', () => {
    expect(isAllowedMusicPageUrl('https://music.migu.cn/')).toBe(true);
    expect(isAllowedMusicPageUrl('https://music.migu.cn.')).toBe(true);
    expect(isAllowedMusicPageUrl('https://music.migu.cn/v5/#/x')).toBe(true);
    expect(isAllowedMusicPageUrl('http://music.migu.cn/')).toBe(false);
    expect(isAllowedMusicPageUrl('https://music.migu.cn:444/')).toBe(false);
    expect(isAllowedMusicPageUrl('not a url')).toBe(false);
    expect(isAllowedBridgePageHostname('music.migu.cn')).toBe(true);
    expect(isAllowedBridgePageHostname('MUSIC.MIGU.CN.')).toBe(true);
    expect(isAllowedBridgePageHostname('h5.nf.migu.cn')).toBe(false);
    expect(isAllowedBridgePageHostname('music.migu.cn.evil.test')).toBe(false);
  });
});

describe('Migu lyrics URL and redirect policy', () => {
  it('normalizes Migu lyrics URLs to HTTPS and rejects unsafe targets', () => {
    expect(
      normalizeMiguLyricsUrl('http://d.musicapp.migu.cn/lrc/123.lrc'),
    ).toBe('https://d.musicapp.migu.cn/lrc/123.lrc');
    expect(
      normalizeMiguLyricsUrl('https://music.migu.cn/lrc/123.lrc?x=1'),
    ).toBe('https://music.migu.cn/lrc/123.lrc?x=1');
    expect(
      normalizeMiguLyricsUrl('https://music.migu.cn:443/lrc/123.lrc'),
    ).toBe('https://music.migu.cn/lrc/123.lrc');
    expect(normalizeMiguLyricsUrl('https://migu.cn/lrc')).toBe(
      'https://migu.cn/lrc',
    );
    expect(normalizeMiguLyricsUrl('http://music.migu.cn:8080/lrc')).toBe('');
    expect(normalizeMiguLyricsUrl('https://music.migu.cn:8443/lrc')).toBe('');
    expect(normalizeMiguLyricsUrl('https://user@music.migu.cn/lrc')).toBe('');
    expect(normalizeMiguLyricsUrl('http://example.com/lrc')).toBe('');
    expect(normalizeMiguLyricsUrl('https://example.com/lrc')).toBe('');
    expect(normalizeMiguLyricsUrl('https://music.migu.cn.evil.com/lrc')).toBe(
      '',
    );
    expect(normalizeMiguLyricsUrl('file:///etc/passwd')).toBe('');
    expect(normalizeMiguLyricsUrl('javascript:alert(1)')).toBe('');
    expect(normalizeMiguLyricsUrl(123)).toBe('');
    expect(normalizeMiguLyricsUrl('')).toBe('');
  });

  it('resolves relative Location headers and enforces the redirect hop budget', () => {
    const base = 'https://d.musicapp.migu.cn/lrc/old.lrc';
    expect(resolveMiguLyricsRedirectUrl(base, '/lrc/new.lrc', 0)).toBe(
      'https://d.musicapp.migu.cn/lrc/new.lrc',
    );
    expect(
      resolveMiguLyricsRedirectUrl(
        base,
        'http://d.musicapp.migu.cn/lrc/next.lrc',
        1,
      ),
    ).toBe('https://d.musicapp.migu.cn/lrc/next.lrc');
    expect(
      resolveMiguLyricsRedirectUrl(base, 'https://evil.example/lrc', 0),
    ).toBe('');
    expect(resolveMiguLyricsRedirectUrl(base, '//evil.example/lrc', 0)).toBe(
      '',
    );
    expect(resolveMiguLyricsRedirectUrl(base, 'javascript:alert(1)', 0)).toBe(
      '',
    );
    expect(resolveMiguLyricsRedirectUrl(base, '', 0)).toBe('');
    expect(resolveMiguLyricsRedirectUrl(base, null, 0)).toBe('');
    expect(resolveMiguLyricsRedirectUrl(base, '/lrc/new.lrc', 2)).toBe(
      'https://d.musicapp.migu.cn/lrc/new.lrc',
    );
    expect(resolveMiguLyricsRedirectUrl(base, '/lrc/new.lrc', 3)).toBe('');
    expect(resolveMiguLyricsRedirectUrl(base, '/lrc/new.lrc', -1)).toBe('');
    expect(resolveMiguLyricsRedirectUrl('https://evil.example/a', '/b', 0)).toBe(
      '',
    );
  });
});

describe('bounded response reader', () => {
  it('reads chunks below the limit and decodes UTF-8', async () => {
    const encoder = new TextEncoder();
    const chunks = [encoder.encode('hello '), encoder.encode('world')];
    const response: LimitedResponseLike = {
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () =>
            chunks.length > 0
              ? { done: false, value: chunks.shift() }
              : { done: true },
          cancel: vi.fn(async () => undefined),
        }),
      },
    };
    await expect(readResponseTextWithLimit(response, 64)).resolves.toBe(
      'hello world',
    );
  });

  it('rejects Content-Length above the limit before reading the body and cancels the stream', async () => {
    const read = vi.fn();
    const readerCancel = vi.fn(async () => undefined);
    const response: LimitedResponseLike = {
      headers: { get: (name) => (name === 'content-length' ? '100' : null) },
      body: {
        getReader: () => ({
          read,
          cancel: readerCancel,
        }),
      },
    };
    await expect(readResponseTextWithLimit(response, 32)).rejects.toThrow(
      /exceeds/i,
    );
    expect(read).not.toHaveBeenCalled();
    expect(readerCancel).toHaveBeenCalledTimes(1);

    const bodyCancel = vi.fn(async () => undefined);
    const getReader = vi.fn();
    const streamResponse: LimitedResponseLike = {
      headers: { get: (name) => (name === 'content-length' ? '100' : null) },
      body: {
        locked: false,
        cancel: bodyCancel,
        getReader,
      },
    };
    await expect(readResponseTextWithLimit(streamResponse, 32)).rejects.toThrow(
      /exceeds/i,
    );
    expect(bodyCancel).toHaveBeenCalledTimes(1);
    expect(getReader).not.toHaveBeenCalled();

    const lockedCancel = vi.fn(async () => undefined);
    const lockedResponse: LimitedResponseLike = {
      headers: { get: (name) => (name === 'content-length' ? '100' : null) },
      body: {
        locked: true,
        cancel: lockedCancel,
        getReader: vi.fn(),
      },
    };
    await expect(readResponseTextWithLimit(lockedResponse, 32)).rejects.toThrow(
      /exceeds/i,
    );
    expect(lockedCancel).not.toHaveBeenCalled();
  });

  it('cancels the stream immediately when the byte budget is exceeded', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode('1234'),
      encoder.encode('5678'),
      encoder.encode('never-read'),
    ];
    const cancel = vi.fn(async () => undefined);
    const releaseLock = vi.fn();
    const read = vi.fn(async () =>
      chunks.length > 0
        ? { done: false, value: chunks.shift() }
        : { done: true },
    );
    const response: LimitedResponseLike = {
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read,
          cancel,
          releaseLock,
        }),
      },
    };
    await expect(readResponseTextWithLimit(response, 5)).rejects.toThrow(
      /exceeds/i,
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(chunks.length).toBe(1);
  });

  it('falls back to response.text() only when no stream body is available', async () => {
    const text = vi.fn(async () => 'plain lyrics');
    const response: LimitedResponseLike = {
      headers: { get: () => null },
      body: null,
      text,
    };
    await expect(readResponseTextWithLimit(response, 32)).resolves.toBe(
      'plain lyrics',
    );
    const oversized: LimitedResponseLike = {
      headers: { get: () => null },
      body: null,
      text: async () => 'x'.repeat(40),
    };
    await expect(readResponseTextWithLimit(oversized, 32)).rejects.toThrow(
      /exceeds/i,
    );
  });
});

describe('bridge lyrics title matching', () => {
  it('matches normalized titles against the current playback title', () => {
    expect(normalizeLyricsTitle('  Hello   World  ')).toBe('hello world');
    expect(isBridgeLyricsTitleMatch('  Hello   World ', 'hello world')).toBe(
      true,
    );
    expect(isBridgeLyricsTitleMatch('Hello World', 'Another Song')).toBe(false);
    expect(isBridgeLyricsTitleMatch('', '')).toBe(false);
    expect(isBridgeLyricsTitleMatch('Song', '')).toBe(false);
  });
});
