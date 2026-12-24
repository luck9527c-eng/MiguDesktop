import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, Cookie, WebContents } from 'electron';
import {
  AUTO_LOGIN_FORM_PROBE_SCRIPT,
  AUTO_LOGIN_OUTCOME_PROBE_SCRIPT,
  AUTO_LOGIN_SUBMIT_MARKER,
  AuthManager,
  LOGIN_FRAME_OBSERVER_MARKER,
  PAC_MTOKEN_CHECK_URL,
  PASSPORT_LOGIN_URL,
  buildAutoLoginSubmitScript,
  buildLoginFrameObserverScript,
  classifyAuthErrorText,
  formatAuthEventMeta,
  formatAutoLoginLogMeta,
  formatRememberMeLogMeta,
  isMusicMainFrameUrl,
  isMusicV5CallbackUrl,
  isPassportLoginFrameUrl,
  sanitizeErrorMessage,
  type AuthCookiesLike,
  type AuthFetch,
  type AuthFetchInit,
  type AuthHttpResponseLike,
  type AuthManagerOptions,
  type CredentialStoreLike,
} from '../src/main/auth-manager';
import type { SavedCredentials } from '../src/main/credential-store';

class FakeCookies {
  private readonly cookies: Cookie[] = [];

  get = vi.fn(async (filter: { name?: string }) => {
    return this.cookies
      .filter((cookie) => !filter.name || cookie.name === filter.name)
      .map((cookie) => ({ ...cookie }));
  });

  set = vi.fn(
    async (details: {
      url: string;
      name?: string;
      value?: string;
      domain?: string;
      path?: string;
      secure?: boolean;
      httpOnly?: boolean;
      expirationDate?: number;
    }) => {
      const name = details.name ?? '';
      const domain = details.domain ?? '';
      const idx = this.cookies.findIndex(
        (c) => c.name === name && c.domain === domain,
      );
      const next: Cookie = {
        name,
        value: details.value ?? '',
        domain,
        path: details.path ?? '/',
        secure: details.secure === true,
        httpOnly: details.httpOnly === true,
        expirationDate: details.expirationDate,
        hostOnly: !domain.startsWith('.'),
        session: details.expirationDate === undefined,
        sameSite: 'unspecified',
      };
      if (idx >= 0) this.cookies[idx] = next;
      else this.cookies.push(next);
    },
  );

  remove = vi.fn(async (_url: string, name: string) => {
    for (let i = this.cookies.length - 1; i >= 0; i -= 1) {
      if (this.cookies[i]?.name === name && this.cookies[i]?.hostOnly) {
        this.cookies.splice(i, 1);
      }
    }
  });

  flushStore = vi.fn(async () => {});

  seed(name: string, value: string, details: Partial<Cookie> = {}): void {
    const domain = details.domain ?? '.migu.cn';
    const idx = this.cookies.findIndex(
      (c) => c.name === name && c.domain === domain,
    );
    const next: Cookie = {
      name,
      value,
      domain,
      path: details.path ?? '/',
      secure: details.secure ?? false,
      httpOnly: details.httpOnly ?? false,
      expirationDate: details.expirationDate,
      hostOnly: details.hostOnly ?? !domain.startsWith('.'),
      session: details.session ?? details.expirationDate === undefined,
      sameSite: details.sameSite ?? 'unspecified',
    };
    if (idx >= 0) this.cookies[idx] = next;
    else this.cookies.push(next);
  }

  value(name: string): string | undefined {
    const domainCookie = this.cookies.find(
      (c) => c.name === name && c.domain === '.migu.cn',
    );
    return (domainCookie ?? this.cookies.find((c) => c.name === name))?.value;
  }

  all(name: string): Cookie[] {
    return this.cookies.filter((c) => c.name === name);
  }
}

class FakeCredentialStore {
  saved: SavedCredentials | null = null;

  hasSaved = vi.fn(() => this.saved !== null);
  load = vi.fn(() => (this.saved ? { ...this.saved } : null));
  save = vi.fn((account: string, password: string) => {
    this.saved = { account: account.trim(), password, updatedAt: 1 };
    return true;
  });
  clear = vi.fn(() => {
    this.saved = null;
  });
}

function makeResponse(
  status: number,
  body: unknown,
  headers: Record<string, string | string[]> = {},
): AuthHttpResponseLike {
  const normalized = new Map<string, string[]>();
  for (const [name, value] of Object.entries(headers)) {
    normalized.set(name.toLowerCase(), Array.isArray(value) ? value : [value]);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => {
        const values = normalized.get(name.toLowerCase());
        if (!values || values.length === 0) return null;
        return values.join(', ');
      },
      getSetCookie: () => [...(normalized.get('set-cookie') ?? [])],
    },
    json: async () => body,
  };
}

function createFetch(
  handler: (
    url: string,
    init: AuthFetchInit,
    callIndex: number,
  ) => AuthHttpResponseLike | Promise<AuthHttpResponseLike>,
) {
  const calls: Array<{ url: string; init: AuthFetchInit }> = [];
  const fn = vi.fn(async (url: string, init: AuthFetchInit) => {
    calls.push({ url, init });
    return handler(url, init, calls.length - 1);
  });
  return { fetch: fn as unknown as AuthFetch, fn, calls };
}

function createMainWebContents(options: { url?: string } = {}) {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  let currentUrl = options.url ?? 'https://music.migu.cn/v5/';
  const executeJavaScript = vi.fn(
    async (_code: string, _userGesture?: boolean) => null,
  );
  const wc = {
    executeJavaScript,
    getURL: vi.fn(() => currentUrl),
    isDestroyed: vi.fn(() => false),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
    }),
    removeListener: vi.fn(
      (event: string, listener: (...args: unknown[]) => void) => {
        const list = handlers.get(event);
        if (!list) return;
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      },
    ),
    reload: vi.fn(),
    mainFrame: { framesInSubtree: [] },
  };
  return {
    wc: wc as unknown as WebContents,
    wcObject: wc,
    executeJavaScript,
    setUrl(next: string): void {
      currentUrl = next;
    },
    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(handlers.get(event) ?? [])]) {
        listener(...args);
      }
    },
  };
}

function createLoginWindowFake(scripts: {
  formProbe?: () => unknown;
  submit?: () => unknown;
  outcome?: () => unknown;
}) {
  let destroyed = false;
  const navHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const winHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const executeJavaScript = vi.fn(async (code: string) => {
    if (code === AUTO_LOGIN_FORM_PROBE_SCRIPT) {
      return scripts.formProbe
        ? scripts.formProbe()
        : { ready: true, captcha: false, secondary: false };
    }
    if (code.includes(AUTO_LOGIN_SUBMIT_MARKER)) {
      return scripts.submit
        ? scripts.submit()
        : { submitted: true, captcha: false, secondary: false };
    }
    if (code === AUTO_LOGIN_OUTCOME_PROBE_SCRIPT) {
      return scripts.outcome
        ? scripts.outcome()
        : { captcha: false, secondary: false, errorText: '' };
    }
    return null;
  });
  const webContents = {
    executeJavaScript,
    getURL: vi.fn(() => 'https://passport.migu.cn/login?sourceid=220029'),
    isDestroyed: vi.fn(() => destroyed),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = navHandlers.get(event) ?? [];
      list.push(listener);
      navHandlers.set(event, list);
    }),
    removeListener: vi.fn(
      (event: string, listener: (...args: unknown[]) => void) => {
        const list = navHandlers.get(event);
        if (!list) return;
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      },
    ),
    mainFrame: { framesInSubtree: [] },
    setUserAgent: vi.fn(),
  };
  const win = {
    webContents,
    show: vi.fn(),
    focus: vi.fn(),
    destroy: vi.fn(() => {
      destroyed = true;
      for (const listener of [...(navHandlers.get('destroyed') ?? [])]) {
        listener();
      }
      for (const listener of [...(winHandlers.get('closed') ?? [])]) {
        listener();
      }
    }),
    close: vi.fn(),
    isDestroyed: vi.fn(() => destroyed),
    once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = winHandlers.get(event) ?? [];
      list.push(listener);
      winHandlers.set(event, list);
    }),
    removeListener: vi.fn(
      (event: string, listener: (...args: unknown[]) => void) => {
        const list = winHandlers.get(event);
        if (!list) return;
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      },
    ),
  };
  return {
    win: win as unknown as BrowserWindow,
    rawWin: win,
    webContents,
    executeJavaScript,
    emitNav(event: string, url: string): void {
      for (const listener of [...(navHandlers.get(event) ?? [])]) {
        listener({}, url);
      }
    },
  };
}

function createManualTimers() {
  let nextId = 1;
  const timeouts = new Map<number, () => void>();
  const intervals = new Map<number, () => void>();
  const api = {
    setTimeout: vi.fn((callback: () => void, _delayMs: number) => {
      const id = nextId;
      nextId += 1;
      timeouts.set(id, callback);
      return id;
    }),
    clearTimeout: vi.fn((handle: unknown) => {
      timeouts.delete(handle as number);
    }),
    setInterval: vi.fn((callback: () => void, _delayMs: number) => {
      const id = nextId;
      nextId += 1;
      intervals.set(id, callback);
      return id;
    }),
    clearInterval: vi.fn((handle: unknown) => {
      intervals.delete(handle as number);
    }),
  };
  return {
    api,
    timeouts,
    intervals,
    fireIntervals(): void {
      for (const callback of [...intervals.values()]) callback();
    },
    fireTimeouts(): void {
      for (const [id, callback] of [...timeouts.entries()]) {
        timeouts.delete(id);
        callback();
      }
    },
  };
}

function createLogger() {
  const messages: string[] = [];
  return {
    logger: {
      info: vi.fn((message: string) => {
        messages.push(message);
      }),
      warn: vi.fn((message: string) => {
        messages.push(message);
      }),
    },
    messages,
  };
}

function setupManager(
  options: {
    fetchHandler?: (
      url: string,
      init: AuthFetchInit,
      callIndex: number,
    ) => AuthHttpResponseLike | Promise<AuthHttpResponseLike>;
    credentialStore?: FakeCredentialStore;
    cookies?: FakeCookies;
    mainWebContents?: ReturnType<typeof createMainWebContents>;
    createLoginWindow?: AuthManagerOptions['createLoginWindow'];
    shouldShowManualLoginWindow?: AuthManagerOptions['shouldShowManualLoginWindow'];
    timers?: AuthManagerOptions['timers'];
    now?: () => number;
    sleep?: AuthManagerOptions['sleep'];
  } = {},
) {
  const cookies = options.cookies ?? new FakeCookies();
  const credentialStore = options.credentialStore ?? new FakeCredentialStore();
  const timers = createManualTimers();
  const fetchDef = createFetch(
    options.fetchHandler ?? (() => makeResponse(200, { code: '999999' })),
  );
  const main = options.mainWebContents ?? createMainWebContents();
  const reloadMainWindow = vi.fn();
  const { logger, messages } = createLogger();
  const createLoginWindow = vi.fn(
    options.createLoginWindow ?? (() => createLoginWindowFake({}).win),
  );
  const manager = new AuthManager({
    cookies: cookies as unknown as AuthCookiesLike,
    credentialStore: credentialStore as unknown as CredentialStoreLike,
    fetch: fetchDef.fetch,
    getMainWindowWebContents: () => main.wc,
    reloadMainWindow,
    createLoginWindow,
    shouldShowManualLoginWindow: options.shouldShowManualLoginWindow,
    timers: options.timers ?? timers.api,
    logger,
    now: options.now ?? (() => 1_700_000_000_000),
    sleep: options.sleep ?? (async () => {}),
  });
  return {
    manager,
    cookies,
    credentialStore,
    fetchDef,
    main,
    reloadMainWindow,
    createLoginWindow,
    logger,
    messages,
    timers,
  };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function createPassportFrame(
  url = 'https://passport.migu.cn/login?sourceid=220029',
) {
  let destroyed = false;
  const resolvers: Array<(value: unknown) => void> = [];
  const scripts: string[] = [];
  const executeJavaScript = vi.fn((code: string, _userGesture?: boolean) => {
    scripts.push(code);
    return new Promise<unknown>((resolve) => {
      resolvers.push(resolve);
    });
  });
  const frame = {
    url,
    processId: 11,
    routingId: 22,
    isDestroyed: vi.fn(() => destroyed),
    executeJavaScript,
  };
  return {
    frame,
    executeJavaScript,
    scripts,
    resolvers,
    setUrl(next: string): void {
      frame.url = next;
    },
    setDestroyed(value: boolean): void {
      destroyed = value;
    },
  };
}

function createObserverWebContents(frames: unknown[]) {
  const webContents = {
    isDestroyed: vi.fn(() => false),
    on: vi.fn(),
    mainFrame: { framesInSubtree: frames },
  };
  return {
    webContents: webContents as unknown as WebContents,
    webContentsObject: webContents,
  };
}

describe('AuthManager startup one-shot check (no periodic token renewal)', () => {
  it('schedules only a zero-delay one-shot startup timeout and never sets a periodic keepalive interval', () => {
    const { manager, timers } = setupManager();
    manager.start();
    expect(timers.api.setTimeout).toHaveBeenCalledTimes(1);
    expect(timers.api.setTimeout).toHaveBeenCalledWith(expect.any(Function), 0);
    expect(timers.api.setInterval).not.toHaveBeenCalled();

    manager.dispose();
    expect(timers.timeouts.size).toBe(0);
  });

  it('skips network check entirely on startup when no credentials are saved', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'EXISTING_PAC');
    const { manager, fetchDef, createLoginWindow } = setupManager({ cookies });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome).toEqual({ session: 'skipped', autoLogin: 'skipped' });
    expect(fetchDef.calls).toHaveLength(0);
    expect(createLoginWindow).not.toHaveBeenCalled();
  });

  it('performs a read-only session check and never mutates cookies when already logged in', async () => {
    const now = 1_700_000_000_000;
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'VALID_PAC_SECRET', {
      expirationDate: Math.floor((now + 3600_000) / 1000),
    });
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const { manager, fetchDef, createLoginWindow, reloadMainWindow, messages } =
      setupManager({
        cookies,
        credentialStore,
        now: () => now,
        fetchHandler: () =>
          makeResponse(200, { code: '000000' }, { pacmtoken: 'ROTATED_TOKEN' }),
      });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome).toEqual({ session: 'valid', autoLogin: 'skipped' });
    expect(fetchDef.calls).toHaveLength(1);
    expect(fetchDef.calls[0]!.url).toBe(PAC_MTOKEN_CHECK_URL);
    expect(cookies.set).not.toHaveBeenCalled();
    expect(cookies.flushStore).not.toHaveBeenCalled();
    expect(createLoginWindow).not.toHaveBeenCalled();
    expect(reloadMainWindow).not.toHaveBeenCalled();
    expect(messages.join('\n')).not.toContain('VALID_PAC_SECRET');
    expect(messages.join('\n')).not.toContain('ROTATED_TOKEN');
  });

  it('short-circuits on network-error without triggering auto-login or reloading the main window', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'VALID_PAC_SECRET');
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const { manager, createLoginWindow, reloadMainWindow } = setupManager({
      cookies,
      credentialStore,
      fetchHandler: () => {
        throw new Error('ECONNRESET');
      },
    });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome).toEqual({ session: 'error', autoLogin: 'skipped' });
    expect(createLoginWindow).not.toHaveBeenCalled();
    expect(reloadMainWindow).not.toHaveBeenCalled();
  });

  it('skips the network check and goes straight to auto-login when local pacmtoken is already expired', async () => {
    const now = 1_700_000_000_000;
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'EXPIRED_LOCAL_PAC', {
      expirationDate: Math.floor((now - 60_000) / 1000),
    });
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const login = createLoginWindowFake({
      formProbe: () => ({ ready: true, captcha: false, secondary: false }),
      submit: () => {
        cookies.seed('pacmtoken', 'FRESH_PAC');
        return { submitted: true, captcha: false, secondary: false };
      },
    });
    const { manager, fetchDef, reloadMainWindow } = setupManager({
      cookies,
      credentialStore,
      now: () => now,
      createLoginWindow: () => login.win,
    });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome).toEqual({ session: 'invalid', autoLogin: 'success' });
    expect(fetchDef.calls).toHaveLength(0);
    expect(reloadMainWindow).toHaveBeenCalledTimes(1);
  });
});

describe('AuthManager auto-login', () => {
  function setupAutoLogin(
    scripts: Parameters<typeof createLoginWindowFake>[0],
    options: {
      fetchHandler?: (
        url: string,
        init: AuthFetchInit,
        callIndex: number,
      ) => AuthHttpResponseLike | Promise<AuthHttpResponseLike>;
      now?: () => number;
      cookies?: FakeCookies;
    } = {},
  ) {
    const cookies = options.cookies ?? new FakeCookies();
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const main = createMainWebContents();
    const login = createLoginWindowFake(scripts);
    const setup = setupManager({
      cookies,
      credentialStore,
      mainWebContents: main,
      createLoginWindow: () => login.win,
      fetchHandler: options.fetchHandler,
      now: options.now,
    });
    return { ...setup, login, main };
  }

  it('clears saved credentials, destroys any open login window, and skips auto-login after explicit logout', async () => {
    const {
      manager,
      login,
      credentialStore,
      createLoginWindow,
      fetchDef,
      messages,
    } = setupAutoLogin({
      formProbe: () => ({ ready: false, captcha: true, secondary: false }),
    });

    const paused = await manager.runStartupAuthCheck();
    expect(paused.autoLogin).toBe('captcha');
    expect(login.rawWin.isDestroyed()).toBe(false);

    manager.handleExplicitLogout();
    expect(credentialStore.clear).toHaveBeenCalledTimes(1);
    expect(credentialStore.saved).toBeNull();
    expect(login.rawWin.destroy).toHaveBeenCalledTimes(1);

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('skipped');
    expect(createLoginWindow).toHaveBeenCalledTimes(1);
    expect(fetchDef.calls).toHaveLength(0);

    const logText = messages.join('\n');
    expect(logText).toContain('event=explicit-logout');
    expect(logText).not.toContain('13800138000');
    expect(logText).not.toContain('PASSWORD_SECRET');
  });

  it('pauses, shows the login window, and keeps credentials on wrong-password outcome', async () => {
    const { manager, login, credentialStore, createLoginWindow, messages } =
      setupAutoLogin({
        formProbe: () => ({ ready: true, captcha: false, secondary: false }),
        submit: () => ({ submitted: true, captcha: false, secondary: false }),
        outcome: () => ({
          captcha: false,
          secondary: false,
          errorText: '账号或密码错误',
        }),
      });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('invalid-credentials');
    expect(createLoginWindow).toHaveBeenCalledTimes(1);
    expect(createLoginWindow.mock.calls[0]![0]).toEqual({
      show: false,
      url: PASSPORT_LOGIN_URL,
    });
    expect(login.rawWin.show).toHaveBeenCalledTimes(1);
    expect(login.rawWin.focus).toHaveBeenCalledTimes(1);
    expect(login.rawWin.destroy).not.toHaveBeenCalled();
    expect(credentialStore.clear).not.toHaveBeenCalled();
    expect(credentialStore.saved).toEqual({
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    });

    const submitCall = login.executeJavaScript.mock.calls.find(([code]) =>
      code.includes(AUTO_LOGIN_SUBMIT_MARKER),
    );
    expect(submitCall).toBeDefined();
    expect(submitCall![0]).toContain('PASSWORD_SECRET');
    expect(submitCall![0]).toContain("getElementById('J_mobileReadPrivacy')");
    expect(submitCall![0]).toContain('.J_mobileIsReadPrivacy + .checkbox');

    const logText = messages.join('\n');
    expect(logText).toContain('outcome=invalid-credentials');
    expect(logText).not.toContain('13800138000');
    expect(logText).not.toContain('PASSWORD_SECRET');

    const second = await manager.runStartupAuthCheck();
    expect(second.autoLogin).toBe('skipped');
    expect(createLoginWindow).toHaveBeenCalledTimes(1);
  });

  it('treats captcha error text as captcha instead of invalid-credentials and ignores system errors', async () => {
    const captchaCtx = setupAutoLogin({
      formProbe: () => ({ ready: true, captcha: false, secondary: false }),
      submit: () => ({ submitted: true, captcha: false, secondary: false }),
      outcome: () => ({
        captcha: false,
        secondary: false,
        errorText: '图形验证码不正确',
      }),
    });
    const captchaOutcome = await captchaCtx.manager.runStartupAuthCheck();
    expect(captchaOutcome.autoLogin).toBe('captcha');
    expect(captchaCtx.login.rawWin.show).toHaveBeenCalledTimes(1);

    const sysErrCtx = setupAutoLogin({
      formProbe: () => ({ ready: true, captcha: false, secondary: false }),
      submit: () => ({ submitted: true, captcha: false, secondary: false }),
      outcome: () => ({
        captcha: false,
        secondary: false,
        errorText: '系统错误，请稍后再试',
      }),
    });
    const sysOutcome = await sysErrCtx.manager.runStartupAuthCheck();
    expect(sysOutcome.autoLogin).toBe('timeout');
    expect(sysErrCtx.login.rawWin.show).not.toHaveBeenCalled();
    expect(sysErrCtx.login.rawWin.destroy).toHaveBeenCalledTimes(1);
  });

  it('refuses to send plaintext credentials if the login window navigated away from passport.migu.cn/login before submit', async () => {
    const context = setupAutoLogin({
      formProbe: () => {
        context.login.webContents.getURL.mockReturnValue(
          'https://cmpassport.com/other',
        );
        return { ready: true, captcha: false, secondary: false };
      },
    });

    const outcome = await context.manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('timeout');
    expect(
      context.login.executeJavaScript.mock.calls.some(([code]) =>
        code.includes(AUTO_LOGIN_SUBMIT_MARKER),
      ),
    ).toBe(false);
    expect(context.login.rawWin.destroy).toHaveBeenCalledTimes(1);
  });

  it('pauses and shows the login window without clearing credentials when captcha is detected before submit', async () => {
    const { manager, login, credentialStore, messages } = setupAutoLogin({
      formProbe: () => ({ ready: false, captcha: true, secondary: false }),
    });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('captcha');
    expect(
      login.executeJavaScript.mock.calls.some(([code]) =>
        code.includes(AUTO_LOGIN_SUBMIT_MARKER),
      ),
    ).toBe(false);
    expect(login.rawWin.show).toHaveBeenCalledTimes(1);
    expect(login.rawWin.focus).toHaveBeenCalledTimes(1);
    expect(login.rawWin.destroy).not.toHaveBeenCalled();
    expect(credentialStore.clear).not.toHaveBeenCalled();
    expect(credentialStore.saved?.password).toBe('PASSWORD_SECRET');
    const logText = messages.join('\n');
    expect(logText).toContain('outcome=captcha');
    expect(logText).not.toContain('PASSWORD_SECRET');
  });

  it('pauses and shows the login window on secondary verification detected after submit', async () => {
    const { manager, login, credentialStore, messages } = setupAutoLogin({
      formProbe: () => ({ ready: true, captcha: false, secondary: false }),
      submit: () => ({ submitted: true, captcha: false, secondary: false }),
      outcome: () => ({ captcha: false, secondary: true, errorText: '' }),
    });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('secondary-verification');
    expect(login.rawWin.show).toHaveBeenCalledTimes(1);
    expect(login.rawWin.focus).toHaveBeenCalledTimes(1);
    expect(login.rawWin.destroy).not.toHaveBeenCalled();
    expect(credentialStore.clear).not.toHaveBeenCalled();
    expect(credentialStore.saved?.password).toBe('PASSWORD_SECRET');
    const logText = messages.join('\n');
    expect(logText).toContain('outcome=secondary-verification');
    expect(logText).not.toContain('PASSWORD_SECRET');
  });

  it('destroys the hidden login window quietly on timeout without wiping credentials', async () => {
    const { manager, login, credentialStore, messages } = setupAutoLogin({
      formProbe: () => ({ ready: false, captcha: false, secondary: false }),
    });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('timeout');
    expect(login.rawWin.destroy).toHaveBeenCalledTimes(1);
    expect(login.rawWin.show).not.toHaveBeenCalled();
    expect(credentialStore.clear).not.toHaveBeenCalled();
    expect(credentialStore.saved?.password).toBe('PASSWORD_SECRET');
    const logText = messages.join('\n');
    expect(logText).toContain('outcome=timeout');
    expect(logText).not.toContain('PASSWORD_SECRET');
  });

  it('does NOT falsely treat a stale baseline pacmtoken as success when /v5/ callback times out', async () => {
    let now = 1_700_000_000_000;
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'EXPIRED_STALE_TOKEN');
    const context = setupAutoLogin(
      {
        formProbe: () => ({ ready: true, captcha: false, secondary: false }),
        submit: () => {
          context.login.webContents.getURL.mockReturnValue(
            'https://music.migu.cn/v5/',
          );
          now += 60_000;
          return { submitted: true, captcha: false, secondary: false };
        },
      },
      {
        cookies,
        now: () => now,
        fetchHandler: () => makeResponse(200, { code: '999999' }),
      },
    );

    const outcome = await context.manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('timeout');
    expect(context.reloadMainWindow).not.toHaveBeenCalled();
    expect(context.login.rawWin.destroy).toHaveBeenCalledTimes(1);
  });

  it('closes the hidden window, flushes cookies, and reloads the main window on success', async () => {
    let cookiesRef: FakeCookies | null = null;
    const context = setupAutoLogin({
      formProbe: () => ({ ready: true, captcha: false, secondary: false }),
      submit: () => {
        cookiesRef?.seed('pacmtoken', 'FRESH_AUTO_PAC');
        return { submitted: true, captcha: false, secondary: false };
      },
    });
    cookiesRef = context.cookies;

    const outcome = await context.manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('success');
    expect(context.login.rawWin.destroy).toHaveBeenCalledTimes(1);
    expect(context.login.rawWin.show).not.toHaveBeenCalled();
    expect(context.cookies.flushStore).toHaveBeenCalled();
    expect(context.reloadMainWindow).toHaveBeenCalledTimes(1);
    expect(context.credentialStore.clear).not.toHaveBeenCalled();
    expect(context.credentialStore.saved?.password).toBe('PASSWORD_SECRET');
    const logText = context.messages.join('\n');
    expect(logText).toContain('outcome=success');
    expect(logText).not.toContain('FRESH_AUTO_PAC');
    expect(logText).not.toContain('PASSWORD_SECRET');
  });

  it('waits on the music v5 callback URL until a fresh pacmtoken cookie is written', async () => {
    let cookiesRef: FakeCookies | null = null;
    let pollCount = 0;
    const context = setupAutoLogin({
      formProbe: () => ({ ready: true, captcha: false, secondary: false }),
      submit: () => {
        context.login.rawWin.webContents.getURL.mockReturnValue(
          'https://music.migu.cn/v5/?token=TEMP',
        );
        return { submitted: true, captcha: false, secondary: false };
      },
      outcome: () => {
        pollCount += 1;
        return { captcha: false, secondary: false, errorText: '' };
      },
    });
    cookiesRef = context.cookies;
    let getCalls = 0;
    const origGet = context.cookies.get.bind(context.cookies);
    context.cookies.get = (async (filter: { url?: string; name?: string }) => {
      if (filter.name === 'pacmtoken') {
        getCalls += 1;
        if (getCalls >= 5) {
          cookiesRef?.seed('pacmtoken', 'DELAYED_V5_PAC');
        }
      }
      return origGet(filter);
    }) as typeof context.cookies.get;

    const outcome = await context.manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('success');
    expect(pollCount).toBe(0);
    expect(context.reloadMainWindow).toHaveBeenCalledTimes(1);
    expect(context.login.rawWin.destroy).toHaveBeenCalledTimes(1);
  });

  it('completes relay token exchange, removes conflicting host-only cookie, closes popup, and reloads main window after manual captcha login', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'OLD_HOST_ONLY', {
      domain: 'music.migu.cn',
      hostOnly: true,
    });
    const context = setupAutoLogin(
      {
        formProbe: () => ({ ready: false, captcha: true, secondary: false }),
      },
      {
        cookies,
        fetchHandler: (url) => {
          if (url === PAC_MTOKEN_CHECK_URL) {
            return makeResponse(200, { code: '999999' });
          }
          return makeResponse(
            200,
            {
              code: '000000',
              data: { usessionId: 'MANUAL_SID_SECRET', userId: 12345 },
            },
            { pacmtoken: 'MANUAL_PAC_SECRET' },
          );
        },
      },
    );

    const outcome = await context.manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('captcha');
    expect(context.login.rawWin.show).toHaveBeenCalledTimes(1);
    expect(context.reloadMainWindow).not.toHaveBeenCalled();

    context.login.emitNav(
      'will-redirect',
      'https://y.migu.cn/app/v3/p/api/auth/index.html?token=MANUAL_UTOKEN_SECRET&callbackURL=https%3A%2F%2Fmusic.migu.cn%2Fv5%2F',
    );
    await flushAsync();

    expect(cookies.remove).toHaveBeenCalledWith(
      'https://music.migu.cn/',
      'pacmtoken',
    );
    expect(cookies.value('pacmtoken')).toBe('MANUAL_PAC_SECRET');
    expect(cookies.value('mg_auth_sid')).toBe('MANUAL_SID_SECRET');
    const sidSetCall = cookies.set.mock.calls.find(
      (call) => call[0].name === 'mg_auth_sid',
    );
    expect(sidSetCall?.[0].secure).toBe(true);
    expect(context.login.rawWin.destroy).toHaveBeenCalledTimes(1);
    expect(context.reloadMainWindow).toHaveBeenCalledTimes(1);
    const syncCall = context.main.executeJavaScript.mock.calls.find(
      ([code]) =>
        code.includes('mg_auth_utoken9') &&
        code.includes('localStorage.setItem') &&
        code.includes('"mg_auth_uid":"12345"'),
    );
    expect(syncCall).toBeDefined();
    expect(context.messages.join('\n')).toContain('outcome=manual-success');
    expect(context.messages.join('\n')).not.toContain('MANUAL_UTOKEN_SECRET');
    expect(context.messages.join('\n')).not.toContain('MANUAL_PAC_SECRET');
  });

  it('closes the paused popup and reloads main window when manual login sets pacmtoken directly without a relay ?token=', async () => {
    const context = setupAutoLogin({
      formProbe: () => ({ ready: false, captcha: true, secondary: false }),
    });

    const outcome = await context.manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('captcha');
    expect(context.login.rawWin.show).toHaveBeenCalledTimes(1);

    // User completes QR/SMS login and lands on /v5/ with a new pacmtoken cookie directly.
    context.cookies.seed('pacmtoken', 'DIRECT_MANUAL_PAC');
    context.login.webContents.getURL.mockReturnValue(
      'https://music.migu.cn/v5/',
    );
    context.login.emitNav('did-navigate', 'https://music.migu.cn/v5/');
    await flushAsync();

    expect(context.login.rawWin.destroy).toHaveBeenCalledTimes(1);
    expect(context.reloadMainWindow).toHaveBeenCalledTimes(1);
    expect(context.timers.intervals.size).toBe(0);
    expect(context.messages.join('\n')).toContain('outcome=manual-success');
  });

  it('wakes immediately on dom-ready and will-redirect without waiting for fallback poll sleep', async () => {
    const cookies = new FakeCookies();
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    let formReady = false;
    const login = createLoginWindowFake({
      formProbe: () => ({ ready: formReady, captcha: false, secondary: false }),
      submit: () => ({ submitted: true, captcha: false, secondary: false }),
    });
    const pendingSleeps: Array<() => void> = [];
    const { manager, reloadMainWindow } = setupManager({
      cookies,
      credentialStore,
      createLoginWindow: () => login.win,
      sleep: () =>
        new Promise<void>((resolve) => {
          pendingSleeps.push(resolve);
        }),
      fetchHandler: () =>
        makeResponse(
          200,
          { code: '000000', data: { usessionId: 'FAST_SID' } },
          { pacmtoken: 'FAST_PAC' },
        ),
    });

    const runPromise = manager.runStartupAuthCheck();
    await flushAsync();
    // Waiting in form probe because sleep never resolved yet; fire dom-ready to wake immediately.
    expect(pendingSleeps.length).toBe(1);
    formReady = true;
    login.emitNav('dom-ready', 'https://passport.migu.cn/login');
    await flushAsync();

    // Waiting in outcome observer; fire will-redirect with relay token to wake immediately.
    expect(pendingSleeps.length).toBe(2);
    login.emitNav(
      'will-redirect',
      'https://y.migu.cn/app/v3/p/api/auth/index.html?token=FAST_RELAY_TOKEN',
    );
    const outcome = await runPromise;
    expect(outcome.autoLogin).toBe('success');
    expect(cookies.value('pacmtoken')).toBe('FAST_PAC');
    expect(reloadMainWindow).toHaveBeenCalledTimes(1);
  });

  it('defers localStorage sync until main window reaches https://music.migu.cn during parallel startup', async () => {
    const cookies = new FakeCookies();
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const main = createMainWebContents({ url: 'about:blank' });
    const login = createLoginWindowFake({
      formProbe: () => ({ ready: true, captcha: false, secondary: false }),
      submit: () => {
        login.emitNav(
          'will-redirect',
          'https://y.migu.cn/app/v3/p/api/auth/index.html?token=EARLY_RELAY_TOKEN',
        );
        return { submitted: true, captcha: false, secondary: false };
      },
    });
    const { manager, reloadMainWindow } = setupManager({
      cookies,
      credentialStore,
      mainWebContents: main,
      createLoginWindow: () => login.win,
      fetchHandler: () =>
        makeResponse(
          200,
          { code: '000000', data: { usessionId: 'EARLY_SID', userId: 'u42' } },
          { pacmtoken: 'EARLY_PAC' },
        ),
    });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('success');
    expect(reloadMainWindow).toHaveBeenCalledTimes(1);
    // Not synced while main window is still on about:blank.
    expect(main.executeJavaScript).not.toHaveBeenCalled();

    // Once main window navigates to https://music.migu.cn/v5/ and fires dom-ready, sync executes.
    main.setUrl('https://music.migu.cn/v5/');
    main.emit('dom-ready');
    await flushAsync();
    expect(main.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(main.executeJavaScript.mock.calls[0]![0]).toContain('mg_auth_utoken9');
    expect(main.executeJavaScript.mock.calls[0]![0]).toContain('EARLY_SID');
  });

  it('defers showing the manual login window during hidden tray startup until the main window is shown', async () => {
    const cookies = new FakeCookies();
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const login = createLoginWindowFake({
      formProbe: () => ({ ready: false, captcha: true, secondary: false }),
    });
    const { manager, messages, timers } = setupManager({
      cookies,
      credentialStore,
      createLoginWindow: () => login.win,
      shouldShowManualLoginWindow: () => false,
    });

    const outcome = await manager.runStartupAuthCheck();
    expect(outcome.autoLogin).toBe('captcha');
    expect(login.rawWin.show).not.toHaveBeenCalled();
    expect(login.rawWin.focus).not.toHaveBeenCalled();
    expect(timers.intervals.size).toBe(0);
    expect(messages.join('\n')).toContain('deferred=true');

    // User opens main window from system tray -> deferred login window is now presented and polling starts.
    manager.notifyMainWindowShown();
    expect(login.rawWin.show).toHaveBeenCalledTimes(1);
    expect(login.rawWin.focus).toHaveBeenCalledTimes(1);
    expect(timers.intervals.size).toBe(1);
  });
});

describe('AuthManager remember-me frame injection and capture', () => {
  it('injects the remember-me checkbox without secrets and persists only after a fresh pacmtoken appears', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'BASELINE_PAC_SECRET');
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const timers = createManualTimers();
    const { manager, messages } = setupManager({
      cookies,
      credentialStore,
      timers: timers.api,
      now: () => 1_700_000_000_000,
    });

    const passport = createPassportFrame();
    const host = createObserverWebContents([passport.frame]);
    manager.attachLoginFrameObservers(host.webContents);
    manager.attachLoginFrameObservers(host.webContents);

    expect(passport.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(host.webContentsObject.on).toHaveBeenCalledWith(
      'did-frame-finish-load',
      expect.any(Function),
    );
    const injectScript = passport.scripts[0]!;
    expect(injectScript).toContain(LOGIN_FRAME_OBSERVER_MARKER);
    expect(injectScript).toContain('记住账号并自动登录');
    expect(injectScript).toContain('migudesktop-remember-me-wrap');
    expect(injectScript).toContain("form.querySelector('.form-rempsd')");
    expect(injectScript).toContain('https://passport.migu.cn');
    expect(injectScript).toContain('13800138000');
    expect(injectScript).not.toContain('PASSWORD_SECRET');

    passport.resolvers[0]!({
      remember: true,
      account: '13800138000',
      password: 'PASSWORD_SECRET',
    });
    await flushAsync();

    expect(passport.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(timers.api.setInterval).toHaveBeenCalledTimes(1);
    expect(timers.api.setTimeout).toHaveBeenCalledTimes(1);
    expect(credentialStore.save).not.toHaveBeenCalled();
    expect(cookies.flushStore).not.toHaveBeenCalled();

    cookies.seed('pacmtoken', 'NEW_PAC_AFTER_LOGIN');
    timers.fireIntervals();
    await flushAsync();

    expect(credentialStore.save).toHaveBeenCalledWith(
      '13800138000',
      'PASSWORD_SECRET',
    );
    expect(credentialStore.clear).not.toHaveBeenCalled();
    expect(cookies.flushStore).toHaveBeenCalledTimes(1);
    expect(timers.intervals.size).toBe(0);
    expect(timers.timeouts.size).toBe(0);
    const logText = messages.join('\n');
    expect(logText).toContain('remember-me persisted=true remember=true');
    expect(logText).not.toContain('13800138000');
    expect(logText).not.toContain('PASSWORD_SECRET');
  });

  it('cancels pending password capture when user switches to another login tab so a wrong password is never saved on SMS/QR login', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'BASELINE_PAC_SECRET');
    const credentialStore = new FakeCredentialStore();
    const timers = createManualTimers();
    const { manager } = setupManager({
      cookies,
      credentialStore,
      timers: timers.api,
    });
    const passport = createPassportFrame();
    const host = createObserverWebContents([passport.frame]);
    manager.attachLoginFrameObservers(host.webContents);
    await flushAsync();

    // User submits wrong password first.
    passport.resolvers[0]!({
      remember: true,
      account: '13800138000',
      password: 'WRONG_PASSWORD',
    });
    await flushAsync();

    // User switches to SMS/QR login tab -> observer sends cancelled signal.
    passport.resolvers[1]!({ cancelled: true });
    await flushAsync();

    // User completes SMS/QR login and pacmtoken updates.
    cookies.seed('pacmtoken', 'SMS_LOGIN_PAC');
    timers.fireIntervals();
    await flushAsync();

    expect(credentialStore.save).not.toHaveBeenCalled();
    expect(credentialStore.saved).toBeNull();
  });

  it('does not drop manual Remember Me submissions in another window while background auto-login is running', async () => {
    const cookies = new FakeCookies();
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'OLD_PASSWORD',
      updatedAt: 1,
    };
    const timers = createManualTimers();
    let releaseFormProbe!: () => void;
    const formProbeGate = new Promise<void>((resolve) => {
      releaseFormProbe = resolve;
    });
    const login = createLoginWindowFake({
      formProbe: async () => {
        await formProbeGate;
        return { ready: false, captcha: false, secondary: false };
      },
    });
    const { manager } = setupManager({
      cookies,
      credentialStore,
      timers: timers.api,
      createLoginWindow: () => login.win,
    });

    // Attach observer to the main window (different WebContents from autoLoginWindow).
    const mainPassport = createPassportFrame();
    const mainHost = createObserverWebContents([mainPassport.frame]);
    manager.attachLoginFrameObservers(mainHost.webContents);
    await flushAsync();

    // Start background auto-login (blocks on formProbeGate).
    const autoPromise = manager.attemptAutoLogin();
    await flushAsync();

    // While auto-login is running, user manually logs in via the main window.
    mainPassport.resolvers[0]!({
      remember: true,
      account: '13800138000',
      password: 'NEW_MANUAL_PASSWORD',
    });
    await flushAsync();

    // Auto-login finishes (timeout) - must NOT wipe main window's pending submission!
    releaseFormProbe();
    await autoPromise;

    cookies.seed('pacmtoken', 'MANUAL_SUCCESS_PAC');
    timers.fireIntervals();
    await flushAsync();

    expect(credentialStore.save).toHaveBeenCalledWith(
      '13800138000',
      'NEW_MANUAL_PASSWORD',
    );
  });

  it('clears saved credentials after a successful login when remember is unchecked', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'BASELINE_PAC_SECRET');
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const timers = createManualTimers();
    const { manager } = setupManager({
      cookies,
      credentialStore,
      timers: timers.api,
      now: () => 1_700_000_000_000,
    });
    const passport = createPassportFrame();
    const host = createObserverWebContents([passport.frame]);
    manager.attachLoginFrameObservers(host.webContents);

    passport.resolvers[0]!({
      remember: false,
      account: '13800138000',
      password: 'PASSWORD_SECRET',
    });
    await flushAsync();
    cookies.seed('pacmtoken', 'NEW_PAC_AFTER_LOGIN');
    timers.fireIntervals();
    await flushAsync();

    expect(credentialStore.clear).toHaveBeenCalledTimes(1);
    expect(credentialStore.save).not.toHaveBeenCalled();
    expect(credentialStore.saved).toBeNull();
    expect(cookies.flushStore).toHaveBeenCalledTimes(1);
    expect(timers.intervals.size).toBe(0);
  });

  it('expires pending submissions after the TTL without persisting credentials', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'BASELINE_PAC_SECRET');
    const credentialStore = new FakeCredentialStore();
    credentialStore.saved = {
      account: '13800138000',
      password: 'PASSWORD_SECRET',
      updatedAt: 1,
    };
    const timers = createManualTimers();
    const { manager, messages } = setupManager({
      cookies,
      credentialStore,
      timers: timers.api,
      now: () => 1_700_000_000_000,
    });
    const passport = createPassportFrame();
    const host = createObserverWebContents([passport.frame]);
    manager.attachLoginFrameObservers(host.webContents);

    passport.resolvers[0]!({
      remember: true,
      account: '13800138000',
      password: 'PASSWORD_SECRET',
    });
    await flushAsync();
    timers.fireTimeouts();
    await flushAsync();

    expect(credentialStore.save).not.toHaveBeenCalled();
    expect(credentialStore.clear).not.toHaveBeenCalled();
    expect(timers.intervals.size).toBe(0);
    expect(messages.join('\n')).toContain('event=remember-me-expired');
  });

  it('still persists remember-me if the login popup closes immediately after setting pacmtoken', async () => {
    const cookies = new FakeCookies();
    cookies.seed('pacmtoken', 'BASELINE_PAC_SECRET');
    const credentialStore = new FakeCredentialStore();
    const timers = createManualTimers();
    const { manager } = setupManager({
      cookies,
      credentialStore,
      timers: timers.api,
      now: () => 1_700_000_000_000,
    });
    const passport = createPassportFrame();
    const host = createObserverWebContents([passport.frame]);
    const handlers = new Map<string, (...args: unknown[]) => void>();
    host.webContentsObject.on.mockImplementation(
      (event: string, listener: (...args: unknown[]) => void) => {
        handlers.set(event, listener);
      },
    );
    manager.attachLoginFrameObservers(host.webContents);
    await flushAsync();

    cookies.seed('pacmtoken', 'NEW_FAST_PAC');
    passport.resolvers[0]!({
      remember: true,
      account: '13800138000',
      password: 'PASSWORD_SECRET',
    });
    await flushAsync();
    handlers.get('destroyed')?.();
    await flushAsync();

    expect(credentialStore.save).toHaveBeenCalledWith(
      '13800138000',
      'PASSWORD_SECRET',
    );
    expect(cookies.flushStore).toHaveBeenCalledTimes(1);
  });

  it('re-arms when a passport login frame finishes loading and ignores other frames', () => {
    const cookies = new FakeCookies();
    const credentialStore = new FakeCredentialStore();
    const { manager } = setupManager({ cookies, credentialStore });
    const passport = createPassportFrame();
    const frames = [passport.frame];
    const host = createObserverWebContents(frames);
    const listeners: Array<(...args: unknown[]) => void> = [];
    host.webContentsObject.on.mockImplementation(
      (_event: string, listener: (...args: unknown[]) => void) => {
        listeners.push(listener);
      },
    );
    manager.attachLoginFrameObservers(host.webContents);

    listeners[0]!({}, false, 11, 22);
    expect(passport.executeJavaScript).toHaveBeenCalledTimes(2);

    passport.setUrl('https://passport.migu.cn/register');
    listeners[0]!({}, false, 11, 22);
    expect(passport.executeJavaScript).toHaveBeenCalledTimes(2);
  });
});

describe('AuthManager pure helpers', () => {
  it('generates syntactically valid page scripts', () => {
    expect(() => new Function(AUTO_LOGIN_FORM_PROBE_SCRIPT)).not.toThrow();
    expect(() => new Function(AUTO_LOGIN_OUTCOME_PROBE_SCRIPT)).not.toThrow();
    expect(() =>
      new Function(
        buildAutoLoginSubmitScript({ account: 'user', password: 'p"`$\\\'w' }),
      ),
    ).not.toThrow();
    expect(() =>
      new Function(
        buildLoginFrameObserverScript({ account: 'user', hasSaved: true }),
      ),
    ).not.toThrow();
  });

  it('matches only exact https://passport.migu.cn/login frames', () => {
    expect(
      isPassportLoginFrameUrl(
        'https://passport.migu.cn/login?sourceid=220029&callbackURL=https%3A%2F%2Fmusic.migu.cn%2Fv5%2F',
      ),
    ).toBe(true);
    expect(isPassportLoginFrameUrl('https://passport.migu.cn/login/sms')).toBe(
      true,
    );
    expect(isPassportLoginFrameUrl('http://passport.migu.cn/login')).toBe(
      false,
    );
    expect(isPassportLoginFrameUrl('https://passport.migu.cn/register')).toBe(
      false,
    );
    expect(
      isPassportLoginFrameUrl('https://passport.migu.cn.evil.example/login'),
    ).toBe(false);
    expect(
      isPassportLoginFrameUrl('https://user:pass@passport.migu.cn/login'),
    ).toBe(false);
    expect(
      isPassportLoginFrameUrl('https://passport.migu.cn:8443/login'),
    ).toBe(false);
    expect(isPassportLoginFrameUrl('https://music.migu.cn/login')).toBe(false);
    expect(isPassportLoginFrameUrl('javascript:alert(1)')).toBe(false);
    expect(isPassportLoginFrameUrl(null)).toBe(false);
  });

  it('matches the main frame and v5 callback origins strictly', () => {
    expect(isMusicMainFrameUrl('https://music.migu.cn/v5/')).toBe(true);
    expect(isMusicMainFrameUrl('https://music.migu.cn/')).toBe(true);
    expect(isMusicMainFrameUrl('http://music.migu.cn/v5/')).toBe(false);
    expect(
      isMusicMainFrameUrl('https://music.migu.cn.evil.example/v5/'),
    ).toBe(false);
    expect(isMusicMainFrameUrl('https://passport.migu.cn/login')).toBe(false);
    expect(isMusicMainFrameUrl('https://music.migu.cn:444/v5/')).toBe(false);
    expect(isMusicV5CallbackUrl('https://music.migu.cn/v5/')).toBe(true);
    expect(isMusicV5CallbackUrl('https://music.migu.cn/v5/#/home')).toBe(true);
    expect(isMusicV5CallbackUrl('https://music.migu.cn/')).toBe(false);
    expect(isMusicV5CallbackUrl('https://music.migu.cn/v5evil/')).toBe(false);
  });

  it('classifies visible login error text without misclassifying captcha or system errors', () => {
    expect(classifyAuthErrorText('账号或密码错误')).toBe('invalid-credentials');
    expect(classifyAuthErrorText('密码错误')).toBe('invalid-credentials');
    expect(classifyAuthErrorText('用户名或密码不正确')).toBe(
      'invalid-credentials',
    );
    expect(classifyAuthErrorText('账号不存在')).toBe('invalid-credentials');
    expect(classifyAuthErrorText('验证码错误')).toBe('captcha');
    expect(classifyAuthErrorText('图形验证码不正确')).toBe('captcha');
    expect(classifyAuthErrorText('系统错误，请稍后再试')).toBe('none');
    expect(classifyAuthErrorText('网络错误')).toBe('none');
    expect(classifyAuthErrorText('验证码已发送')).toBe('none');
    expect(classifyAuthErrorText('')).toBe('none');
    expect(classifyAuthErrorText(null)).toBe('none');
  });

  it('never leaks token, account, or password values through sanitized log helpers', () => {
    const autoMeta = formatAutoLoginLogMeta({
      outcome: 'invalid-credentials',
      reason: 'password=FORM_PASSWORD_SECRET',
      account: 'ACCOUNT_SECRET',
      password: 'PASSWORD_SECRET',
    } as unknown as Parameters<typeof formatAutoLoginLogMeta>[0]);
    expect(autoMeta).toContain('outcome=invalid-credentials');
    expect(autoMeta).not.toContain('ACCOUNT_SECRET');
    expect(autoMeta).not.toContain('PASSWORD_SECRET');
    expect(autoMeta).not.toContain('FORM_PASSWORD_SECRET');

    expect(formatRememberMeLogMeta({ remember: true, persisted: true })).toBe(
      'remember-me persisted=true remember=true',
    );
    expect(formatAuthEventMeta('explicit-logout')).toBe(
      'auth event=explicit-logout',
    );

    const sanitizedError = sanitizeErrorMessage(
      new Error(
        'GET https://c.musicapp.migu.cn/user?token=UTOKEN_QUERY_SECRET&type=2 password=PASS_QUERY_SECRET&account=ACCOUNT_QUERY_SECRET',
      ),
    );
    expect(sanitizedError).not.toContain('UTOKEN_QUERY_SECRET');
    expect(sanitizedError).not.toContain('PASS_QUERY_SECRET');
    expect(sanitizedError).not.toContain('ACCOUNT_QUERY_SECRET');
    expect(sanitizedError.length).toBeLessThanOrEqual(200);
  });
});
