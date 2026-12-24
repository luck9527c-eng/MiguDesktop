import { describe, expect, it } from 'vitest';
import {
  classifyUrl,
  isAuthPopupHost,
  isMiguAuthRelayUrl,
  isMiguHost,
} from '../src/shared/url-policy';

describe('URL policy host helpers', () => {
  it('matches domains on hostname boundaries only', () => {
    expect(isMiguHost('music.migu.cn')).toBe(true);
    expect(isMiguHost('migu.cn')).toBe(true);
    expect(isMiguHost('MUSIC.MIGU.CN')).toBe(true);
    expect(isMiguHost('h5.nf.migu.cn')).toBe(true);
    expect(isMiguHost('passport.migu.cn')).toBe(true);
    expect(isMiguHost('notmigu.cn')).toBe(false);
    expect(isMiguHost('migu.cn.evil.com')).toBe(false);
    expect(isMiguHost('evil-migu.cn')).toBe(false);
    expect(isMiguHost('')).toBe(false);
  });

  it('recognizes known auth/SSO hosts including subdomains', () => {
    expect(isAuthPopupHost('passport.migu.cn')).toBe(true);
    expect(isAuthPopupHost('login.10086.cn')).toBe(true);
    expect(isAuthPopupHost('cmpassport.com')).toBe(true);
    expect(isAuthPopupHost('a.cmpassport.com')).toBe(true);
    expect(isAuthPopupHost('open.weixin.qq.com')).toBe(true);
    expect(isAuthPopupHost('graph.qq.com')).toBe(true);
    expect(isAuthPopupHost('api.weibo.com')).toBe(true);
    expect(isAuthPopupHost('auth.alipay.com')).toBe(true);
    expect(isAuthPopupHost('evil-open.weixin.qq.com.attacker.test')).toBe(false);
    expect(isAuthPopupHost('fakeweibo.com')).toBe(false);
  });

  it('allows only the official y.migu.cn and music.migu.cn SSO relay paths', () => {
    expect(
      isMiguAuthRelayUrl(
        'https://y.migu.cn/app/v3/p/api/auth/index.html?callbackURL=https%3A%2F%2Fmusic.migu.cn%2Fv5%2F',
      ),
    ).toBe(true);
    expect(
      isMiguAuthRelayUrl(
        'https://music.migu.cn/app/v3/p/api/auth/?token=abc',
      ),
    ).toBe(true);
    expect(
      isMiguAuthRelayUrl(
        'https://music.migu.cn/app/v3/p/api/auth?token=abc',
      ),
    ).toBe(true);
    expect(isMiguAuthRelayUrl('http://y.migu.cn/app/v3/p/api/auth/index.html')).toBe(false);
    expect(isMiguAuthRelayUrl('https://y.migu.cn/app/v3/p/other')).toBe(false);
    expect(isMiguAuthRelayUrl('https://music.migu.cn/app/v3/p/other')).toBe(false);
    expect(isMiguAuthRelayUrl('https://y.migu.cn.evil.com/app/v3/p/api/auth/index.html')).toBe(false);
  });
});

describe('classifyUrl', () => {
  it('allows only the music.migu.cn seed and v5 SPA routes as migu-internal', () => {
    const allowed = [
      'https://music.migu.cn',
      'https://music.migu.cn/',
      'https://music.migu.cn/?from=desktop',
      'https://music.migu.cn/v5',
      'https://music.migu.cn/v5/',
      'https://music.migu.cn/v5/?from=desktop#/musicLibrary',
      'https://music.migu.cn/v5/#/',
      'https://music.migu.cn/v5/#/musicLibrary',
      'https://music.migu.cn/v5/#/playlist?playlistId=123',
      'https://music.migu.cn/v5/#/singerDetail?id=112&playlistType=singerSongs',
      'https://music.migu.cn/v5#/song/1',
      'https://music.migu.cn/v5/#/download/clients',
      'https://music.migu.cn/v5/#/playlist?next=/download/client',
      'HTTPS://MUSIC.MIGU.CN/v5/#/playlist?playlistId=123',
      'http://music.migu.cn/v5/',
    ];
    for (const url of allowed) {
      expect(classifyUrl(url), url).toMatchObject({
        kind: 'migu-internal',
        action: 'navigate-main',
      });
    }
    expect(classifyUrl('https://music.migu.cn/')).toMatchObject({
      url: 'https://music.migu.cn/',
      hostname: 'music.migu.cn',
      protocol: 'https:',
    });
    expect(classifyUrl('/v5/#/musicLibrary', 'https://music.migu.cn/')).toMatchObject({
      kind: 'migu-internal',
      action: 'navigate-main',
      url: 'https://music.migu.cn/v5/#/musicLibrary',
    });
    expect(classifyUrl('/v5/')).toMatchObject({
      kind: 'migu-internal',
      action: 'navigate-main',
      url: 'https://music.migu.cn/v5/',
    });
  });

  it('classifies the download-client page and its subpaths as external', () => {
    const excluded = [
      'https://music.migu.cn/v5/#/download/client',
      'https://music.migu.cn/v5/#/download/client?from=banner',
      'https://music.migu.cn/v5/#/download/client/',
      'https://music.migu.cn/v5/#/download/client/pc',
      'https://music.migu.cn/v5/#/download/client%2Fpc',
      'https://music.migu.cn/v5/#/DOWNLOAD/CLIENT',
      'https://music.migu.cn/#/download/client',
      'https://music.migu.cn/v5/?from=x#/download/client',
      'https://music.migu.cn/v5/download/client',
      'https://music.migu.cn/v5/download/client/pc',
      'https://music.migu.cn/v5/#//download/client',
      'https://music.migu.cn/v5/#/v5/download/client',
      'https://music.migu.cn/v5/#/v5/download/client/pc',
      'https://music.migu.cn/v5/#///v5//download//client',
      'https://music.migu.cn/v5//download/client',
      'https://music.migu.cn/v5///download//client/',
      'https://music.migu.cn/v5/%2fdownload/client',
    ];
    for (const url of excluded) {
      expect(classifyUrl(url), url).toMatchObject({
        kind: 'external',
        action: 'open-external',
      });
    }
  });

  it('classifies non-v5 Migu hosts and pages as external', () => {
    const external = [
      'https://h5.nf.migu.cn/app/v4/n/member/home/index.html?cfrom=MineTab',
      'https://h5.nf.migu.cn/app/v5/p/download-music/index.html?cfrom=014002G',
      'https://kf.migu.cn/web/?seq=1112100256337',
      'https://pbs.migu.cn/',
      'https://www.migu.cn/',
      'https://www.migu.cn/about/join.html',
      'https://m.music.migu.cn/#/song/1',
      'https://music.migu.cn/v3/',
      'https://music.migu.cn/v3/#/home',
      'https://music.migu.cn/player/123',
      'https://music.migu.cn/v5abc',
      'https://music.migu.cn/download/client',
      'https://music.migu.cn/v5/../v3/',
      'https://music.migu.cn/player/456',
      'https://migu.cn/v5/',
      'https://fake-music.migu.cn/v5/',
      'https://music.migu.cn.evil.com/v5/',
      'https://music.migu.cn@evil.com/v5/',
      'https://evil.com/music.migu.cn/v5/',
    ];
    for (const url of external) {
      expect(classifyUrl(url), url).toMatchObject({
        kind: 'external',
        action: 'open-external',
      });
    }
    expect(classifyUrl('/player/456', 'https://music.migu.cn/')).toMatchObject({
      kind: 'external',
      action: 'open-external',
      url: 'https://music.migu.cn/player/456',
    });
    expect(classifyUrl('HTTPS://MUSIC.MIGU.CN/Path')).toMatchObject({
      kind: 'external',
      action: 'open-external',
      hostname: 'music.migu.cn',
      protocol: 'https:',
    });
  });

  it('classifies known auth/SSO URLs as auth-popup before internal', () => {
    expect(classifyUrl('https://passport.migu.cn/login?source=music')).toMatchObject({
      kind: 'auth-popup',
      action: 'open-auth-popup',
      hostname: 'passport.migu.cn',
    });
    expect(classifyUrl('https://login.10086.cn/login.html').kind).toBe(
      'auth-popup',
    );
    expect(
      classifyUrl('https://open.weixin.qq.com/connect/qrconnect?appid=x').kind,
    ).toBe('auth-popup');
    expect(
      classifyUrl('https://graph.qq.com/oauth2.0/authorize?client_id=x').kind,
    ).toBe('auth-popup');
    expect(classifyUrl('https://xui.ptlogin2.qq.com/cgi-bin/xlogin').kind).toBe(
      'auth-popup',
    );
    expect(classifyUrl('https://api.weibo.com/oauth2/authorize').kind).toBe(
      'auth-popup',
    );
    expect(classifyUrl('https://auth.alipay.com/login/index.htm').kind).toBe(
      'auth-popup',
    );
    expect(classifyUrl('//passport.migu.cn/login').kind).toBe('auth-popup');
    expect(classifyUrl('https://passport.migu.cn/v5/#/download/client').kind).toBe(
      'auth-popup',
    );
  });

  it('classifies third-party http(s) URLs as external', () => {
    expect(classifyUrl('https://www.baidu.com/s?wd=migu')).toMatchObject({
      kind: 'external',
      action: 'open-external',
      hostname: 'www.baidu.com',
    });
    expect(classifyUrl('http://example.com/').kind).toBe('external');
    expect(classifyUrl('https://evil-migu.cn/').kind).toBe('external');
    expect(classifyUrl('https://migu.cn.evil.com/').kind).toBe('external');
    expect(classifyUrl('https://passport.migu.cn.attacker.test/').kind).toBe(
      'external',
    );
  });

  it('rejects credentials, non-default ports, and non-HTTPS auth URLs from internal/auth classification', () => {
    const downgraded = [
      'https://user:pass@music.migu.cn/v5/',
      'https://user@music.migu.cn/v5/',
      'https://music.migu.cn:8443/v5/',
      'http://music.migu.cn:8080/v5/',
      'http://passport.migu.cn/login?source=music',
      'http://open.weixin.qq.com/connect/qrconnect?appid=x',
      'https://user:pass@passport.migu.cn/login',
      'https://passport.migu.cn:8443/login',
    ];
    for (const url of downgraded) {
      expect(classifyUrl(url), url).toMatchObject({
        kind: 'external',
        action: 'open-external',
      });
    }
    expect(classifyUrl('https://passport.migu.cn:443/login').kind).toBe(
      'auth-popup',
    );
    expect(classifyUrl('https://music.migu.cn:443/v5/').kind).toBe(
      'migu-internal',
    );
  });

  it('rejects unsafe protocols and invalid URLs', () => {
    for (const raw of [
      'javascript:alert(1)',
      'file:///C:/Windows/System32/calc.exe',
      'data:text/html,<h1>x</h1>',
      'vbscript:msgbox(1)',
      'mailto:test@example.com',
      'ftp://music.migu.cn/v5/',
      'about:blank',
      'chrome://settings',
      '',
      '   ',
      'http://[::1',
    ]) {
      const decision = classifyUrl(raw);
      expect(decision.kind, raw).toBe('unsafe');
      expect(decision.action, raw).toBe('block');
    }
  });
});
