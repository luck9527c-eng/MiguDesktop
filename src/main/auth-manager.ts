import { randomUUID } from 'node:crypto';
import type {
  BrowserWindow,
  Cookie,
  Cookies,
  WebContents,
  WebFrameMain,
} from 'electron';
import { isRecord } from '../shared/defaults';
import { isMiguAuthRelayUrl } from '../shared/url-policy';
import {
  normalizeCredentialInput,
  type SavedCredentials,
} from './credential-store';

export const PAC_MTOKEN_CHECK_URL =
  'https://c.musicapp.migu.cn/mgateway/api/checkPacMtoken';
export const UTOKEN_VALIDATE_URL =
  'https://c.musicapp.migu.cn/user/h5/token-validate/v3.0';
export const PASSPORT_LOGIN_URL =
  'https://passport.migu.cn/login?sourceid=220029&callbackURL=https%3A%2F%2Fmusic.migu.cn%2Fv5%2F';
export const CLEAR_PAC_MTOKEN_URL_PATTERN =
  '*://*.migu.cn/mgateway/api/clearPacMtoken*';
export const MUSIC_V5_URL = 'https://music.migu.cn/v5/';

export const INITIAL_CHECK_DELAY_MS = 0;
export const AUTH_REQUEST_TIMEOUT_MS = 10_000;
export const RELAY_COOKIE_FALLBACK_TTL_MS = 2 * 60 * 60 * 1000;
export const PENDING_SUBMISSION_TTL_MS = 2 * 60 * 1000;
export const PENDING_SUBMISSION_POLL_MS = 1000;
export const MANUAL_LOGIN_POLL_MS = 1000;
export const AUTO_LOGIN_READY_TIMEOUT_MS = 15_000;
export const AUTO_LOGIN_OUTCOME_TIMEOUT_MS = 20_000;
export const AUTO_LOGIN_FORM_POLL_INTERVAL_MS = 100;
export const AUTO_LOGIN_OUTCOME_POLL_INTERVAL_MS = 150;
export const AUTO_LOGIN_POLL_INTERVAL_MS = AUTO_LOGIN_FORM_POLL_INTERVAL_MS;
export const AUTO_LOGIN_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const SCRIPT_TIMEOUT_MS = 5000;
const MAX_TOKEN_LENGTH = 4096;
const MAX_SESSION_ID_LENGTH = 1024;
const MAX_DEVICE_ID_LENGTH = 512;

export interface CredentialStoreLike {
  hasSaved(): boolean;
  load(): SavedCredentials | null;
  save(account: string, password: string): boolean;
  clear(): void;
}

export interface AuthCookiesLike
  extends Pick<Cookies, 'get' | 'set' | 'flushStore'> {
  remove?: Cookies['remove'];
}

export interface AuthHttpHeadersLike {
  get(name: string): string | null;
  getSetCookie?: () => string[];
}

export interface AuthHttpResponseLike {
  ok: boolean;
  status: number;
  headers: AuthHttpHeadersLike;
  json(): Promise<unknown>;
}

export interface AuthFetchInit {
  method: 'GET';
  headers: Record<string, string>;
  signal: AbortSignal;
  credentials: 'include';
}

export type AuthFetch = (
  url: string,
  init: AuthFetchInit,
) => Promise<AuthHttpResponseLike>;

export interface AuthLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface AuthTimerApi {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface LoginWindowCreateOptions {
  show: boolean;
  url: string;
}

export interface AuthManagerOptions {
  cookies: AuthCookiesLike;
  credentialStore: CredentialStoreLike;
  fetch: AuthFetch;
  getMainWindowWebContents: () => WebContents | null;
  reloadMainWindow: () => void;
  createLoginWindow: (options: LoginWindowCreateOptions) => BrowserWindow;
  shouldShowManualLoginWindow?: () => boolean;
  timers?: Partial<AuthTimerApi>;
  logger?: AuthLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  generateDeviceId?: () => string;
  requestTimeoutMs?: number;
  initialCheckDelayMs?: number;
  autoLoginReadyTimeoutMs?: number;
  autoLoginOutcomeTimeoutMs?: number;
  autoLoginPollIntervalMs?: number;
  autoLoginOutcomePollIntervalMs?: number;
  manualLoginPollMs?: number;
  scriptTimeoutMs?: number;
}

export interface LoginSessionCheckResult {
  loggedIn: boolean;
  reason:
    | 'valid'
    | 'no-token'
    | 'expired'
    | 'invalid-response'
    | 'network-error'
    | 'disposed';
  status: number | null;
  code: string;
}

export type AutoLoginOutcome =
  | 'success'
  | 'captcha'
  | 'secondary-verification'
  | 'invalid-credentials'
  | 'timeout'
  | 'error'
  | 'skipped';

export interface AutoLoginResult {
  outcome: AutoLoginOutcome;
  reason?: string;
}

export interface StartupAuthCheckOutcome {
  session: 'valid' | 'invalid' | 'error' | 'skipped';
  autoLogin: AutoLoginOutcome;
}

export interface AutoLoginLogMeta {
  outcome: string;
  reason?: string | null;
  hasSavedCredentials?: boolean;
}

export interface RememberMeLogMeta {
  remember: boolean;
  persisted: boolean;
}

export interface CapturedLoginSubmission {
  remember: boolean;
  account: string;
  password: string;
}

export interface LoginFormProbe {
  ready: boolean;
  captcha: boolean;
  secondary: boolean;
}

export interface AutoLoginSubmitResult {
  submitted: boolean;
  captcha: boolean;
  secondary: boolean;
  privacyFlag?: string;
  submitLabel?: string;
}

export interface LoginOutcomeProbe {
  captcha: boolean;
  secondary: boolean;
  errorText: string;
  diag?: string;
}

export interface LoginFrameObserverPrefill {
  account: string;
  hasSaved: boolean;
}

export type AuthErrorClassification =
  | 'invalid-credentials'
  | 'captcha'
  | 'none';

export const AUTO_LOGIN_SUBMIT_MARKER = 'migudesktop-auto-login-submit';
export const LOGIN_FRAME_OBSERVER_MARKER = 'migudesktop-remember-me-observer';

const DEFAULT_TIMERS: AuthTimerApi = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, delayMs) => setInterval(callback, delayMs),
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
};

const DEFAULT_LOGGER: AuthLogger = {
  info: (message) => console.info(message),
  warn: (message) => console.warn(message),
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isPassportLoginFrameUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.origin !== 'https://passport.migu.cn') return false;
    return parsed.pathname.startsWith('/login');
  } catch {
    return false;
  }
}

export function isMusicMainFrameUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return parsed.origin === 'https://music.migu.cn';
  } catch {
    return false;
  }
}

export function isMusicV5CallbackUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.origin !== 'https://music.migu.cn') return false;
    return parsed.pathname === '/v5' || parsed.pathname.startsWith('/v5/');
  } catch {
    return false;
  }
}

export function sanitizeTokenValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_TOKEN_LENGTH) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function sanitizeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_SESSION_ID_LENGTH) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function sanitizeDeviceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_DEVICE_ID_LENGTH) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(value)) return null;
  return value;
}

function parseSetCookieNameValue(
  setCookie: string,
): { name: string; value: string } | null {
  if (typeof setCookie !== 'string') return null;
  const semicolon = setCookie.indexOf(';');
  const pair = (
    semicolon === -1 ? setCookie : setCookie.slice(0, semicolon)
  ).trim();
  const equals = pair.indexOf('=');
  if (equals <= 0) return null;
  const name = pair.slice(0, equals).trim();
  let value = pair.slice(equals + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  if (!name) return null;
  return { name, value };
}

function parseSetCookieExpiry(
  setCookie: string,
  nowMs: number = Date.now(),
): number | null {
  if (typeof setCookie !== 'string' || !setCookie.trim()) return null;
  const attributes = setCookie.split(';');
  let maxAgeExpiresAt: number | null = null;
  let expiresAt: number | null = null;
  for (let i = 1; i < attributes.length; i += 1) {
    const part = attributes[i]?.trim();
    if (!part) continue;
    const equals = part.indexOf('=');
    if (equals <= 0) continue;
    const name = part.slice(0, equals).trim().toLowerCase();
    const value = part.slice(equals + 1).trim();
    if (name === 'max-age') {
      if (/^-?\d+$/.test(value)) {
        const seconds = Number(value);
        if (Number.isFinite(seconds)) {
          maxAgeExpiresAt = nowMs + seconds * 1000;
        }
      }
    } else if (name === 'expires') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) expiresAt = parsed;
    }
  }
  return maxAgeExpiresAt !== null ? maxAgeExpiresAt : expiresAt;
}

function parsePacMtokenSetCookies(
  setCookies: readonly string[],
  nowMs: number = Date.now(),
): { value: string | null; expiresAt: number | null } {
  let value: string | null = null;
  let expiresAt: number | null = null;
  if (!Array.isArray(setCookies)) return { value, expiresAt };
  for (const header of setCookies) {
    if (typeof header !== 'string') continue;
    const pair = parseSetCookieNameValue(header);
    if (!pair || pair.name !== 'pacmtoken') continue;
    value = sanitizeTokenValue(pair.value);
    expiresAt = parseSetCookieExpiry(header, nowMs);
  }
  return { value, expiresAt };
}

export function classifyAuthErrorText(text: unknown): AuthErrorClassification {
  if (typeof text !== 'string') return 'none';
  const trimmed = text.trim();
  if (!trimmed) return 'none';
  if (/(验证码|图形码|滑块|安全验证)/.test(trimmed)) {
    if (/(错误|不正确|失效|过期|请先|请输入|失败)/.test(trimmed)) {
      return 'captcha';
    }
    return 'none';
  }
  if (/(系统|网络|服务器|超时|繁忙|稍后)/.test(trimmed)) {
    return 'none';
  }
  if (
    /(密码错误|密码不正确|密码有误|账号或密码|帐号或密码|用户名或密码|手机号或密码|账号不存在|帐号不存在|用户不存在|未注册|账号已锁定|帐号已锁定|锁定|登录失败，请检查)/.test(
      trimmed,
    )
  ) {
    return 'invalid-credentials';
  }
  return 'none';
}

function sanitizeLogCode(code: unknown): string {
  if (typeof code !== 'string') return '';
  const trimmed = code.trim();
  if (!trimmed) return '';
  return /^[A-Za-z0-9_-]{1,32}$/.test(trimmed) ? trimmed : 'invalid';
}

function formatLogStatus(status: number | null | undefined): string {
  return typeof status === 'number' && Number.isFinite(status)
    ? String(Math.trunc(status))
    : 'none';
}

function formatSubmitLabel(label: string | undefined): string {
  const trimmed = (label ?? '').trim();
  if (!trimmed) return 'none';
  if (trimmed === '登录') return 'login';
  if (trimmed === '登录中') return 'logging-in';
  if (trimmed === '验证中') return 'verifying';
  const safe = sanitizeLogCode(trimmed);
  return safe && safe !== 'invalid' ? safe : 'other';
}

export function sanitizeErrorMessage(error: unknown): string {
  let text = '';
  if (error instanceof Error) {
    text = `${error.name}: ${error.message}`;
  } else if (typeof error === 'string') {
    text = error;
  } else if (isRecord(error) && typeof error.message === 'string') {
    text = error.message;
  } else {
    text = 'unknown error';
  }
  text = text
    .replace(
      /((?:token|utoken|pacmtoken|password|account|deviceid|usessionid)=)[^&#\s]*/gi,
      '$1[redacted]',
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 200) || 'unknown error';
}

export function formatAutoLoginLogMeta(meta: AutoLoginLogMeta): string {
  const outcome = sanitizeLogCode(meta.outcome) || 'unknown';
  let line = `auto-login outcome=${outcome}`;
  if (typeof meta.hasSavedCredentials === 'boolean') {
    line += ` savedCredentials=${meta.hasSavedCredentials}`;
  }
  if (meta.reason) {
    line += ` reason="${sanitizeErrorMessage(meta.reason)}"`;
  }
  return line;
}

export function formatRememberMeLogMeta(meta: RememberMeLogMeta): string {
  return `remember-me persisted=${meta.persisted === true} remember=${
    meta.remember === true
  }`;
}

export function formatAuthEventMeta(event: string): string {
  return `auth event=${sanitizeLogCode(event) || 'unknown'}`;
}

export function parseCapturedLoginSubmission(
  raw: unknown,
): CapturedLoginSubmission | null {
  if (!isRecord(raw) || typeof raw.remember !== 'boolean') return null;
  const normalized = normalizeCredentialInput(raw.account, raw.password);
  if (!normalized) return null;
  return {
    remember: raw.remember,
    account: normalized.account,
    password: normalized.password,
  };
}

function isCancelledLoginCapture(raw: unknown): boolean {
  return isRecord(raw) && raw.cancelled === true;
}

export function parseLoginFormProbe(raw: unknown): LoginFormProbe {
  if (!isRecord(raw)) {
    return { ready: false, captcha: false, secondary: false };
  }
  return {
    ready: raw.ready === true,
    captcha: raw.captcha === true,
    secondary: raw.secondary === true,
  };
}

export function parseAutoLoginSubmitResult(raw: unknown): AutoLoginSubmitResult {
  if (!isRecord(raw)) {
    return { submitted: false, captcha: false, secondary: false };
  }
  return {
    submitted: raw.submitted === true,
    captcha: raw.captcha === true,
    secondary: raw.secondary === true,
    privacyFlag:
      typeof raw.privacyFlag === 'string'
        ? raw.privacyFlag.slice(0, 8)
        : undefined,
    submitLabel:
      typeof raw.submitLabel === 'string'
        ? raw.submitLabel.replace(/\s+/g, ' ').trim().slice(0, 24)
        : undefined,
  };
}

export function parseLoginOutcomeProbe(raw: unknown): LoginOutcomeProbe {
  if (!isRecord(raw)) {
    return { captcha: false, secondary: false, errorText: '' };
  }
  return {
    captcha: raw.captcha === true,
    secondary: raw.secondary === true,
    errorText:
      typeof raw.errorText === 'string' ? raw.errorText.slice(0, 400) : '',
    diag: typeof raw.diag === 'string' ? raw.diag.slice(0, 240) : undefined,
  };
}

const VISIBLE_HELPER_SCRIPT = String.raw`
  const isVisible = (el) => {
    if (!el || el.hidden) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (
      style &&
      (style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        Number(style.opacity) === 0)
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return !!rect && rect.width > 0 && rect.height > 0;
  };
  const anyVisible = (root, selector) => {
    if (!root || typeof root.querySelectorAll !== 'function') return false;
    const list = root.querySelectorAll(selector);
    for (let i = 0; i < list.length; i += 1) {
      if (isVisible(list[i])) return true;
    }
    return false;
  };
`;

const CAPTCHA_OVERLAY_SELECTOR =
  '.nc-container, .geetest_holder, .slide-verify, .yidun_popup, .tcaptcha-transform, [class*="captcha" i] iframe, [id*="captcha" i] iframe, [class*="slide-verify" i], [id*="slide-verify" i], [class*="slider-verify" i], [id*="slider-verify" i]';

const DETECT_CHALLENGE_SCRIPT = String.raw`
  const detectChallenge = (formScope) => {
    const scope = formScope || document;
    const bodyText = document.body ? String(document.body.innerText || '') : '';
    const slideOverlay =
      anyVisible(document, ${JSON.stringify(CAPTCHA_OVERLAY_SELECTOR)}) ||
      /(请先进行安全验证|安全验证|拖动滑块|向右滑动)/.test(bodyText);
    const captcha =
      anyVisible(scope, '.form-item.cc, #J_ImgCodePsd') ||
      anyVisible(document, '#J_ImgCodePsd') ||
      slideOverlay;
    const secondary = anyVisible(
      document,
      '#J_ReVerfy, form[action*="/authn/second/dynamicpassword"], #J_MsgCodeReVerfy',
    );
    return { captcha, secondary, slideOverlay };
  };
`;

export const AUTO_LOGIN_FORM_PROBE_SCRIPT = String.raw`(() => {
  try {
    if (
      location.protocol !== 'https:' ||
      location.origin !== 'https://passport.migu.cn' ||
      location.pathname.indexOf('/login') !== 0
    ) {
      return { ready: false, captcha: false, secondary: false };
    }
    if (document.readyState === 'loading') {
      return { ready: false, captcha: false, secondary: false };
    }
    ${VISIBLE_HELPER_SCRIPT}
    ${DETECT_CHALLENGE_SCRIPT}
    let form = document.querySelector('form.J_ValidPsdForm');
    if (!form || !isVisible(form)) {
      const tab = document.querySelector('li.accountLg');
      if (tab && typeof tab.click === 'function') tab.click();
      form = document.querySelector('form.J_ValidPsdForm');
    }
    const { captcha, secondary } = detectChallenge(form);
    const account = document.querySelector('#J_AccountPsd');
    const password = document.querySelector('#J_PasswordPsd');
    const ready =
      !!form &&
      !!account &&
      !!password &&
      isVisible(form) &&
      isVisible(account) &&
      isVisible(password);
    return { ready, captcha, secondary };
  } catch (error) {
    return { ready: false, captcha: false, secondary: false };
  }
})()`;

export function buildAutoLoginSubmitScript(credentials: {
  account: string;
  password: string;
}): string {
  const payload = JSON.stringify({
    account: credentials.account,
    password: credentials.password,
  });
  return (
    `/* ${AUTO_LOGIN_SUBMIT_MARKER} */\n` +
    String.raw`((payload) => {
  try {
    if (
      location.protocol !== 'https:' ||
      location.origin !== 'https://passport.migu.cn' ||
      location.pathname.indexOf('/login') !== 0
    ) {
      return { submitted: false, captcha: false, secondary: false };
    }
    ${VISIBLE_HELPER_SCRIPT}
    ${DETECT_CHALLENGE_SCRIPT}
    const form = document.querySelector('form.J_ValidPsdForm');
    const { captcha, secondary } = detectChallenge(form);
    if (captcha || secondary) {
      return { submitted: false, captcha, secondary };
    }
    if (!form) return { submitted: false, captcha: false, secondary: false };
    const accountInput =
      form.querySelector('#J_AccountPsd') || document.querySelector('#J_AccountPsd');
    const passwordInput =
      form.querySelector('#J_PasswordPsd') || document.querySelector('#J_PasswordPsd');
    const submit =
      form.querySelector('input.login-submit') ||
      document.querySelector('form.J_ValidPsdForm input.login-submit');
    if (!accountInput || !passwordInput || !submit) {
      return { submitted: false, captcha: false, secondary: false };
    }
    const setValue = (el, value) => {
      try {
        const proto = Object.getPrototypeOf(el);
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        if (desc && typeof desc.set === 'function') desc.set.call(el, value);
        else el.value = value;
      } catch (error) {
        el.value = value;
      }
      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (error) {}
      try {
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (error) {}
      try {
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      } catch (error) {}
    };
    setValue(accountInput, payload.account);
    setValue(passwordInput, payload.password);
    // passport.migu.cn loginPage.js hides .J_mobileIsReadPrivacy and validates
    // the global hidden input #J_mobileReadPrivacy === "1" inside beforeSubmit.
    const privacy = form.querySelector('.J_mobileIsReadPrivacy');
    const privacyUi =
      privacy &&
      privacy.nextElementSibling &&
      privacy.nextElementSibling.classList &&
      privacy.nextElementSibling.classList.contains('checkbox')
        ? privacy.nextElementSibling
        : form.querySelector('.J_mobileIsReadPrivacy + .checkbox');
    let clickedPrivacyUi = false;
    if (privacyUi && !privacyUi.classList.contains('checked')) {
      try {
        if (typeof privacyUi.click === 'function') {
          privacyUi.click();
          clickedPrivacyUi = true;
        }
      } catch (error) {}
    }
    if (privacy && !privacy.checked) {
      if (!clickedPrivacyUi) {
        try {
          privacy.click();
        } catch (error) {}
      }
      if (!privacy.checked) {
        privacy.checked = true;
        try {
          privacy.dispatchEvent(new Event('change', { bubbles: true }));
        } catch (error) {}
      }
    }
    if (privacyUi && !privacyUi.classList.contains('checked')) {
      try {
        privacyUi.classList.add('checked');
      } catch (error) {}
    }
    const privacyFlag = document.getElementById('J_mobileReadPrivacy');
    if (privacyFlag) {
      privacyFlag.value = '1';
    }
    if (typeof submit.click !== 'function') {
      return { submitted: false, captcha: false, secondary: false };
    }
    submit.click();
    return {
      submitted: true,
      captcha: false,
      secondary: false,
      privacyFlag: privacyFlag ? String(privacyFlag.value || '') : 'missing',
      submitLabel: String(submit.value || '').trim().slice(0, 24),
    };
  } catch (error) {
    return { submitted: false, captcha: false, secondary: false };
  }
})(${payload})`
  );
}

export const AUTO_LOGIN_OUTCOME_PROBE_SCRIPT = String.raw`(() => {
  try {
    if (
      location.protocol !== 'https:' ||
      location.origin !== 'https://passport.migu.cn' ||
      location.pathname.indexOf('/login') !== 0
    ) {
      return {
        captcha: false,
        secondary: false,
        errorText: '',
        diag: 'other-origin',
      };
    }
    ${VISIBLE_HELPER_SCRIPT}
    ${DETECT_CHALLENGE_SCRIPT}
    const psdForm = document.querySelector('form.J_ValidPsdForm');
    const { captcha, secondary, slideOverlay } = detectChallenge(psdForm);
    const tipAlert = document.querySelector('#J_TipAlert');
    const tipMark = document.querySelector('.J_LoginTipMark');
    const validWrong = document.querySelector('.Validform_wrong');
    const submitBtn = document.querySelector('form.J_ValidPsdForm input.login-submit');
    const privacyFlag = document.getElementById('J_mobileReadPrivacy');
    const imgType = document.querySelector('.j_imgtype');
    let errorText = '';
    const nodes = document.querySelectorAll(
      '#J_TipAlert, .J_LoginTipMark, .Validform_wrong, .tipError, .login-error, .error-tip, .form-error, .el-message, .el-message__content, .J_error, .error, [class*="error"]',
    );
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!isVisible(el)) continue;
      const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (
        /(密码错误|密码不正确|密码有误|账号或密码|帐号或密码|用户名或密码|手机号或密码|账号不存在|帐号不存在|用户不存在|未注册|锁定|验证码)/.test(
          text,
        )
      ) {
        errorText = text.slice(0, 200);
        break;
      }
    }
    const diag =
      'submit=' + (submitBtn ? String(submitBtn.value || '').trim().slice(0, 16) : 'none') +
      ' disabled=' + (submitBtn && submitBtn.disabled ? '1' : '0') +
      ' privacy=' + (privacyFlag ? String(privacyFlag.value || '') : 'none') +
      ' imgType=' + (imgType ? String(imgType.value || '') : 'none') +
      ' tipAlert=' + (isVisible(tipAlert) ? '1' : '0') +
      ' tipMark=' + (isVisible(tipMark) ? '1' : '0') +
      ' validWrong=' + (isVisible(validWrong) ? '1' : '0') +
      ' reVerfy=' + (secondary ? '1' : '0') +
      ' slide=' + (slideOverlay ? '1' : '0');
    return { captcha, secondary, errorText, diag };
  } catch (error) {
    return { captcha: false, secondary: false, errorText: '', diag: 'probe-error' };
  }
})()`;

/**
 * Injection + capture script for the official passport.migu.cn login frame.
 * The script is idempotent, renders only the "记住账号并自动登录" checkbox,
 * never receives the saved password, and resolves its returned Promise with
 * `{ remember, account, password }` on the next form submit / submit click /
 * Enter key, or `{ cancelled: true }` if the user switches away from the
 * password login tab.
 */
export function buildLoginFrameObserverScript(
  prefill: LoginFrameObserverPrefill,
): string {
  const payload = JSON.stringify({
    account: prefill.account,
    hasSaved: prefill.hasSaved === true,
  });
  return (
    `/* ${LOGIN_FRAME_OBSERVER_MARKER} */\n` +
    String.raw`((prefill) => {
  try {
    if (
      location.protocol !== 'https:' ||
      location.origin !== 'https://passport.migu.cn' ||
      location.pathname.indexOf('/login') !== 0
    ) {
      return null;
    }
    const w = window;
    const stateKey = '__miguDesktopRememberMe';
    const state =
      w[stateKey] ||
      (w[stateKey] = {
        installed: false,
        initialized: false,
        resolvers: [],
        observer: null,
        pollTimer: null,
        prefill,
      });
    state.prefill = prefill;
    const setNativeValue = (el, value) => {
      try {
        const proto = Object.getPrototypeOf(el);
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        if (desc && typeof desc.set === 'function') desc.set.call(el, value);
        else el.value = value;
      } catch (error) {
        el.value = value;
      }
      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (error) {}
      try {
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (error) {}
    };
    const ensureInjected = () => {
      const form = document.querySelector('form.J_ValidPsdForm');
      if (!form) return null;
      let wrap = document.getElementById('migudesktop-remember-me-wrap');
      if (!wrap) {
        const remRow = form.querySelector('.form-rempsd');
        const submitItem =
          form.querySelector('.form-item0') ||
          (form.querySelector('input.login-submit')
            ? form.querySelector('input.login-submit').closest('.form-item')
            : null);
        const w340 = form.querySelector('.w340');
        wrap = document.createElement('div');
        wrap.id = 'migudesktop-remember-me-wrap';
        wrap.style.cssText = remRow
          ? 'display:inline-flex;align-items:center;float:left;margin:0;padding:0;font-size:13px;line-height:1.4;color:#666;user-select:none;'
          : 'display:flex;align-items:center;justify-content:flex-start;margin:10px 0 12px;padding:0;font-size:13px;line-height:1.4;color:#666;user-select:none;width:100%;';
        const label = document.createElement('label');
        label.htmlFor = 'migudesktop-remember-me';
        // Explicitly reset passport.migu.cn .form-item label float/negative-margin rules.
        label.style.cssText =
          'display:inline-flex;align-items:center;gap:6px;float:none;width:auto;max-width:none;margin:0;padding:0;text-align:left;line-height:1.4;white-space:nowrap;overflow:visible;cursor:pointer;color:#666;font-size:13px;position:static;';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = 'migudesktop-remember-me';
        checkbox.style.cssText =
          'display:inline-block;float:none;position:static;margin:0;padding:0;width:14px;height:14px;min-width:14px;cursor:pointer;accent-color:#e11377;vertical-align:middle;';
        const text = document.createElement('span');
        text.textContent = '记住账号并自动登录';
        text.style.cssText =
          'display:inline;float:none;margin:0;padding:0;line-height:1.4;color:#666;font-size:13px;white-space:nowrap;';
        label.appendChild(checkbox);
        label.appendChild(text);
        wrap.appendChild(label);
        if (remRow) {
          remRow.style.display = 'flex';
          remRow.style.alignItems = 'center';
          remRow.style.justifyContent = 'space-between';
          remRow.style.marginTop = '-4px';
          remRow.style.marginBottom = '16px';
          remRow.style.overflow = 'visible';
          remRow.insertBefore(wrap, remRow.firstChild);
        } else if (submitItem && submitItem.parentNode) {
          submitItem.parentNode.insertBefore(wrap, submitItem);
        } else if (w340) {
          w340.appendChild(wrap);
        } else {
          form.appendChild(wrap);
        }
        state.initialized = true;
        if (state.observer) {
          try {
            state.observer.disconnect();
          } catch (error) {}
          state.observer = null;
        }
        const currentPrefill = state.prefill || prefill;
        if (currentPrefill.hasSaved && checkbox) {
          checkbox.checked = true;
          try {
            checkbox.dispatchEvent(new Event('change', { bubbles: true }));
          } catch (error) {}
        }
        const accountInput =
          form.querySelector('#J_AccountPsd') || document.querySelector('#J_AccountPsd');
        if (currentPrefill.account && accountInput && !accountInput.value) {
          setNativeValue(accountInput, currentPrefill.account);
        }
      }
      return form;
    };
    const readPayload = () => {
      const form = document.querySelector('form.J_ValidPsdForm');
      if (!form) return null;
      const accountInput =
        form.querySelector('#J_AccountPsd') || document.querySelector('#J_AccountPsd');
      const passwordInput =
        form.querySelector('#J_PasswordPsd') || document.querySelector('#J_PasswordPsd');
      const checkbox = document.getElementById('migudesktop-remember-me');
      const account =
        accountInput && typeof accountInput.value === 'string'
          ? accountInput.value.trim()
          : '';
      const password =
        passwordInput && typeof passwordInput.value === 'string'
          ? passwordInput.value
          : '';
      if (!account || !password) return null;
      return {
        remember: !!(checkbox && checkbox.checked),
        account,
        password,
      };
    };
    const resolveWith = (value) => {
      const resolvers = state.resolvers;
      state.resolvers = [];
      for (let i = 0; i < resolvers.length; i += 1) {
        try {
          resolvers[i](value);
        } catch (error) {}
      }
    };
    const resolvePayload = () => {
      const payloadValue = readPayload();
      if (!payloadValue) return;
      resolveWith(payloadValue);
    };
    if (!state.installed) {
      state.installed = true;
      document.addEventListener(
        'submit',
        (event) => {
          try {
            const target = event && event.target;
            if (target && target.matches && target.matches('form.J_ValidPsdForm')) {
              resolvePayload();
            }
          } catch (error) {}
        },
        true,
      );
      document.addEventListener(
        'click',
        (event) => {
          try {
            const target = event && event.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.closest('form.J_ValidPsdForm input.login-submit')) {
              resolvePayload();
              return;
            }
            // If user switches to SMS/QR/third-party login after a failed
            // password attempt, cancel any pending password capture so a wrong
            // password cannot be persisted on non-password login success.
            const tab = target.closest('li');
            if (
              tab &&
              tab.parentElement &&
              tab.parentElement.querySelector('li.accountLg') &&
              !tab.classList.contains('accountLg')
            ) {
              resolveWith({ cancelled: true });
            }
          } catch (error) {}
        },
        true,
      );
      document.addEventListener(
        'keydown',
        (event) => {
          try {
            if (!event || event.key !== 'Enter') return;
            const target = event.target;
            if (
              target &&
              typeof target.closest === 'function' &&
              target.closest('form.J_ValidPsdForm')
            ) {
              resolvePayload();
            }
          } catch (error) {}
        },
        true,
      );
      if (typeof MutationObserver === 'function' && document.documentElement) {
        try {
          state.observer = new MutationObserver(() => {
            try {
              ensureInjected();
            } catch (error) {}
          });
          state.observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
          });
        } catch (error) {
          state.observer = null;
        }
      }
    }
    ensureInjected();
    if (!state.initialized && state.pollTimer === null) {
      let tries = 0;
      state.pollTimer = setInterval(() => {
        tries += 1;
        ensureInjected();
        if (state.initialized || tries >= 40) {
          clearInterval(state.pollTimer);
          state.pollTimer = null;
        }
      }, 250);
    }
    return new Promise((resolve) => {
      const previous = state.resolvers;
      state.resolvers = [resolve];
      for (let i = 0; i < previous.length; i += 1) {
        try {
          previous[i](null);
        } catch (error) {}
      }
      ensureInjected();
    });
  } catch (error) {
    return null;
  }
})(${payload})`
  );
}

function safeWebContentsDestroyed(webContents: WebContents | null): boolean {
  if (!webContents) return true;
  try {
    return typeof webContents.isDestroyed === 'function'
      ? webContents.isDestroyed()
      : false;
  } catch {
    return true;
  }
}

function safeGetUrl(webContents: WebContents | null): string {
  if (!webContents) return '';
  try {
    if (
      typeof webContents.isDestroyed === 'function' &&
      webContents.isDestroyed()
    ) {
      return '';
    }
    return typeof webContents.getURL === 'function'
      ? String(webContents.getURL() || '')
      : '';
  } catch {
    return '';
  }
}

function safeOriginPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 120);
  } catch {
    return rawUrl ? 'invalid-url' : 'empty';
  }
}

function extractRelayToken(rawUrl: string): string | null {
  if (!isMiguAuthRelayUrl(rawUrl)) return null;
  try {
    return sanitizeTokenValue(new URL(rawUrl).searchParams.get('token'));
  } catch {
    return null;
  }
}

function findWebFrame(
  webContents: WebContents,
  processId: number,
  routingId: number,
): WebFrameMain | null {
  try {
    const frames = webContents.mainFrame?.framesInSubtree ?? [];
    for (const frame of frames) {
      if (
        frame &&
        frame.processId === processId &&
        frame.routingId === routingId
      ) {
        return frame;
      }
    }
  } catch {
    // Frame tree may be unavailable while navigating.
  }
  return null;
}

function cookieExpiresAtMs(cookie: Cookie | null | undefined): number | null {
  if (
    !cookie ||
    typeof cookie.expirationDate !== 'number' ||
    !Number.isFinite(cookie.expirationDate) ||
    cookie.expirationDate <= 0
  ) {
    return null;
  }
  return Math.round(cookie.expirationDate * 1000);
}

function readSetCookieHeaders(
  headers: AuthHttpHeadersLike | null | undefined,
): string[] {
  if (!headers) return [];
  try {
    if (typeof headers.getSetCookie === 'function') {
      const list = headers.getSetCookie();
      if (Array.isArray(list)) {
        return list.filter(
          (value): value is string => typeof value === 'string',
        );
      }
    }
  } catch {
    // Fall through to the single header reader.
  }
  try {
    const single = headers.get('set-cookie');
    return typeof single === 'string' && single.trim() ? [single] : [];
  } catch {
    return [];
  }
}

function extractResponseCode(json: unknown): string {
  if (!isRecord(json)) return '';
  const code = json.code;
  if (typeof code === 'string') return code;
  if (typeof code === 'number' && Number.isFinite(code)) return String(code);
  return '';
}

interface PendingLoginSubmission extends CapturedLoginSubmission {
  capturedAt: number;
}

export class AuthManager {
  private readonly timers: AuthTimerApi;
  private readonly logger: AuthLogger;
  private readonly requestTimeoutMs: number;
  private readonly initialCheckDelayMs: number;
  private readonly autoLoginReadyTimeoutMs: number;
  private readonly autoLoginOutcomeTimeoutMs: number;
  private readonly autoLoginFormPollIntervalMs: number;
  private readonly autoLoginOutcomePollIntervalMs: number;
  private readonly manualLoginPollMs: number;
  private readonly scriptTimeoutMs: number;
  private readonly observedWebContents = new WeakSet<object>();

  private disposed = false;
  private started = false;
  private initialTimer: unknown = null;
  private checkInProgress = false;
  private autoLoginInProgress = false;
  private autoLoginBlocked = false;
  private autoLoginCooldownUntil = 0;
  private autoLoginWindow: BrowserWindow | null = null;
  private deferredManualLoginShow = false;
  private startDeferredManualPoll: (() => void) | null = null;
  private manualRelayCleanup: (() => void) | null = null;
  private mainStorageSyncCleanup: (() => void) | null = null;
  private logoutGeneration = 0;
  private fallbackDeviceId: string | null = null;

  private pendingSubmission: PendingLoginSubmission | null = null;
  private pendingBaselineToken = '';
  private pendingBaselineReady = false;
  private pendingGeneration = 0;
  private pendingExpiryTimer: unknown = null;
  private pendingPollTimer: unknown = null;

  constructor(private readonly options: AuthManagerOptions) {
    this.timers = { ...DEFAULT_TIMERS, ...options.timers };
    this.logger = options.logger ?? DEFAULT_LOGGER;
    this.requestTimeoutMs = options.requestTimeoutMs ?? AUTH_REQUEST_TIMEOUT_MS;
    this.initialCheckDelayMs =
      options.initialCheckDelayMs ?? INITIAL_CHECK_DELAY_MS;
    this.autoLoginReadyTimeoutMs =
      options.autoLoginReadyTimeoutMs ?? AUTO_LOGIN_READY_TIMEOUT_MS;
    this.autoLoginOutcomeTimeoutMs =
      options.autoLoginOutcomeTimeoutMs ?? AUTO_LOGIN_OUTCOME_TIMEOUT_MS;
    this.autoLoginFormPollIntervalMs =
      options.autoLoginPollIntervalMs ?? AUTO_LOGIN_FORM_POLL_INTERVAL_MS;
    this.autoLoginOutcomePollIntervalMs =
      options.autoLoginOutcomePollIntervalMs ??
      options.autoLoginPollIntervalMs ??
      AUTO_LOGIN_OUTCOME_POLL_INTERVAL_MS;
    this.manualLoginPollMs = options.manualLoginPollMs ?? MANUAL_LOGIN_POLL_MS;
    this.scriptTimeoutMs = options.scriptTimeoutMs ?? SCRIPT_TIMEOUT_MS;
  }

  private logInfo(message: string): void {
    try {
      this.logger.info(`[MiguDesktop] ${message}`);
    } catch {
      // Logging must never break auth handling.
    }
  }

  private logWarn(message: string): void {
    try {
      this.logger.warn(`[MiguDesktop] ${message}`);
    } catch {
      // Logging must never break auth handling.
    }
  }

  private nowMs(): number {
    try {
      const value = this.options.now ? this.options.now() : Date.now();
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value;
      }
    } catch {
      // Fall back to the system clock below.
    }
    return Date.now();
  }

  private sleep(ms: number): Promise<void> {
    const sleep = this.options.sleep ?? defaultSleep;
    try {
      return Promise.resolve(sleep(ms)).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  /**
   * Schedule a single startup login-state check. We intentionally do not run
   * periodic token-renewal timers; auto-login only runs on startup when the
   * user is logged out and has saved credentials.
   */
  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.initialTimer = this.timers.setTimeout(() => {
      this.initialTimer = null;
      void this.runScheduledStartupCheck();
    }, this.initialCheckDelayMs);
  }

  private async runScheduledStartupCheck(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.runStartupAuthCheck();
    } catch (error) {
      this.logWarn(
        `Startup auth check failed: ${sanitizeErrorMessage(error)}`,
      );
    }
  }

  private createWakeableWaiter(): {
    wake: () => void;
    wait: (ms: number) => Promise<void>;
  } {
    let woken = false;
    let resolver: (() => void) | null = null;
    return {
      wake: () => {
        woken = true;
        if (resolver) {
          const fn = resolver;
          resolver = null;
          fn();
        }
      },
      wait: (ms: number) => {
        if (woken) {
          woken = false;
          return Promise.resolve();
        }
        if (this.options.sleep) {
          return new Promise<void>((resolve) => {
            let settled = false;
            const finish = (): void => {
              if (settled) return;
              settled = true;
              if (resolver === finish) resolver = null;
              woken = false;
              resolve();
            };
            resolver = finish;
            void this.sleep(ms).then(finish);
          });
        }
        return new Promise<void>((resolve) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            if (resolver === finish) resolver = null;
            woken = false;
            resolve();
          };
          resolver = finish;
          timer = setTimeout(finish, ms);
          try {
            (timer as unknown as { unref?: () => void }).unref?.();
          } catch {
            // Ignore unref failures on non-Node timers.
          }
        });
      },
    };
  }

  private clearMainStorageSync(): void {
    if (this.mainStorageSyncCleanup) {
      try {
        this.mainStorageSyncCleanup();
      } catch {
        // Ignore cleanup failures.
      }
      this.mainStorageSyncCleanup = null;
    }
  }

  private showAutoLoginWindow(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    try {
      win.show();
    } catch {
      // Window may be closing concurrently.
    }
    try {
      win.focus();
    } catch {
      // Window may be closing concurrently.
    }
  }

  notifyMainWindowShown(): void {
    if (this.disposed || !this.deferredManualLoginShow) return;
    const win = this.autoLoginWindow;
    if (!win || win.isDestroyed()) {
      this.deferredManualLoginShow = false;
      this.startDeferredManualPoll = null;
      return;
    }
    this.deferredManualLoginShow = false;
    const startPoll = this.startDeferredManualPoll;
    this.startDeferredManualPoll = null;
    startPoll?.();
    this.showAutoLoginWindow(win);
    this.logInfo(formatAuthEventMeta('manual-login-window-shown'));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    if (this.initialTimer !== null) {
      this.timers.clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    this.clearPendingSubmission();
    this.clearMainStorageSync();
    this.destroyAutoLoginWindow(this.autoLoginWindow);
    this.autoLoginInProgress = false;
  }

  handleExplicitLogout(): void {
    this.logoutGeneration += 1;
    try {
      this.credentialStore().clear();
    } catch {
      // Credential removal is best-effort.
    }
    this.autoLoginBlocked = true;
    this.autoLoginCooldownUntil = 0;
    this.clearPendingSubmission();
    this.clearMainStorageSync();
    this.destroyAutoLoginWindow(this.autoLoginWindow);
    this.logInfo(formatAuthEventMeta('explicit-logout'));
  }

  clearSavedCredentials(): void {
    this.logoutGeneration += 1;
    try {
      this.credentialStore().clear();
    } catch {
      // Credential removal is best-effort.
    }
    this.autoLoginBlocked = true;
    this.autoLoginCooldownUntil = 0;
    this.clearPendingSubmission();
    this.clearMainStorageSync();
    this.destroyAutoLoginWindow(this.autoLoginWindow);
    this.logInfo(formatAuthEventMeta('saved-credentials-cleared'));
  }

  private credentialStore(): CredentialStoreLike {
    return this.options.credentialStore;
  }

  private async readCookieValue(name: string): Promise<string> {
    const cookie = await this.findCookie(name);
    const value = cookie?.value;
    return typeof value === 'string' ? value.trim() : '';
  }

  private async findCookie(name: string): Promise<Cookie | null> {
    try {
      const list = await this.options.cookies.get({
        url: 'https://music.migu.cn/',
        name,
      });
      if (Array.isArray(list)) {
        let fallback: Cookie | null = null;
        for (const cookie of list) {
          if (!cookie || cookie.name !== name) continue;
          if (cookie.domain === '.migu.cn') return cookie;
          if (!fallback) fallback = cookie;
        }
        return fallback;
      }
    } catch {
      // Missing cookie jar data is treated as "no cookie".
    }
    return null;
  }

  private async writeSessionCookie(
    name: string,
    value: string,
    expiresAtMs: number,
    existing: Cookie | null,
  ): Promise<void> {
    // Avoid a stale host-only cookie on music.migu.cn shadowing our .migu.cn cookie.
    if (existing?.hostOnly && typeof this.options.cookies.remove === 'function') {
      try {
        await this.options.cookies.remove('https://music.migu.cn/', name);
      } catch {
        // Ignore removal errors and proceed to set the .migu.cn cookie.
      }
    }
    await this.options.cookies.set({
      url: 'https://music.migu.cn/',
      name,
      value,
      domain: '.migu.cn',
      path: '/',
      secure: existing ? existing.secure === true : true,
      httpOnly: false,
      expirationDate: Math.max(1, Math.floor(expiresAtMs / 1000)),
    });
  }

  private async requestJson(
    url: string,
    headers: Record<string, string>,
  ): Promise<{
    status: number;
    ok: boolean;
    headers: AuthHttpHeadersLike;
    json: unknown;
  } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await this.options.fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        credentials: 'include',
      });
      let json: unknown = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      return {
        status: typeof response.status === 'number' ? response.status : 0,
        ok: response.ok === true,
        headers: response.headers,
        json,
      };
    } catch (error) {
      this.logWarn(`Auth request failed: ${sanitizeErrorMessage(error)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read-only login state verification. Never mutates or renews cookies.
   */
  async checkLoginSession(): Promise<LoginSessionCheckResult> {
    if (this.disposed) {
      return {
        loggedIn: false,
        reason: 'disposed',
        status: null,
        code: '',
      };
    }
    const cookie = await this.findCookie('pacmtoken');
    const token = sanitizeTokenValue(cookie?.value);
    if (!cookie || !token) {
      this.logInfo('session-check result=no-token');
      return {
        loggedIn: false,
        reason: 'no-token',
        status: null,
        code: '',
      };
    }
    const expiresAt = cookieExpiresAtMs(cookie);
    if (expiresAt !== null && expiresAt <= this.nowMs()) {
      this.logInfo('session-check result=expired');
      return {
        loggedIn: false,
        reason: 'expired',
        status: null,
        code: '',
      };
    }

    const response = await this.requestJson(PAC_MTOKEN_CHECK_URL, {
      pacmtoken: token,
    });
    if (this.disposed) {
      return {
        loggedIn: false,
        reason: 'disposed',
        status: null,
        code: '',
      };
    }
    if (!response) {
      this.logWarn('session-check result=network-error');
      return {
        loggedIn: false,
        reason: 'network-error',
        status: null,
        code: '',
      };
    }

    const code = extractResponseCode(response.json);
    if (!response.ok || code !== '000000') {
      this.logInfo(
        `session-check status=${formatLogStatus(response.status)} code=${sanitizeLogCode(code) || 'none'} result=invalid`,
      );
      return {
        loggedIn: false,
        reason: 'invalid-response',
        status: response.status,
        code,
      };
    }

    this.autoLoginBlocked = false;
    this.logInfo(
      `session-check status=${formatLogStatus(response.status)} code=${sanitizeLogCode(code) || 'none'} result=valid`,
    );
    return {
      loggedIn: true,
      reason: 'valid',
      status: response.status,
      code,
    };
  }

  private getFallbackDeviceId(): string {
    if (this.fallbackDeviceId) return this.fallbackDeviceId;
    let candidate: unknown = null;
    try {
      candidate = this.options.generateDeviceId
        ? this.options.generateDeviceId()
        : randomUUID();
    } catch {
      candidate = null;
    }
    const sanitized = sanitizeDeviceId(candidate);
    this.fallbackDeviceId = sanitized ?? randomUUID();
    return this.fallbackDeviceId;
  }

  /**
   * Complete passport.migu.cn -> y.migu.cn/app/v3/p/api/auth/?token=... relay
   * exchange inside our isolated login window so the new session cookies and
   * localStorage land cleanly before reloading the main window.
   */
  private async exchangeRelayTokenAndPersist(
    utoken: string,
    expectedLogoutGen: number,
  ): Promise<boolean> {
    if (this.disposed || this.logoutGeneration !== expectedLogoutGen) {
      return false;
    }
    const cookieDeviceId = sanitizeDeviceId(
      await this.readCookieValue('migu-device-uuid'),
    );
    const deviceId = cookieDeviceId ?? this.getFallbackDeviceId();
    const url = `${UTOKEN_VALIDATE_URL}?token=${encodeURIComponent(
      utoken,
    )}&type=2&sourceId=220029`;
    const response = await this.requestJson(url, { deviceId });
    if (
      this.disposed ||
      this.logoutGeneration !== expectedLogoutGen ||
      !response
    ) {
      return false;
    }

    const code = extractResponseCode(response.json);
    const rawData =
      isRecord(response.json) && response.json.data ? response.json.data : null;
    const dataRecord = isRecord(rawData) ? rawData : null;
    const headerToken = sanitizeTokenValue(response.headers.get('pacmtoken'));
    const setCookies = readSetCookieHeaders(response.headers);
    const now = this.nowMs();
    const setCookieInfo = parsePacMtokenSetCookies(setCookies, now);
    const newToken = headerToken ?? sanitizeTokenValue(setCookieInfo.value);
    if (!response.ok || code !== '000000' || !rawData || !newToken) {
      this.logWarn(
        `relay-exchange status=${formatLogStatus(response.status)} code=${sanitizeLogCode(code) || 'none'} result=invalid`,
      );
      return false;
    }

    const usessionId = dataRecord
      ? sanitizeSessionId(dataRecord.usessionId)
      : null;
    const existingPac = await this.findCookie('pacmtoken');
    const existingSid = usessionId
      ? await this.findCookie('mg_auth_sid')
      : null;
    if (this.disposed || this.logoutGeneration !== expectedLogoutGen) {
      return false;
    }
    const serverExpiresAt = setCookieInfo.expiresAt;
    const expiresAt =
      typeof serverExpiresAt === 'number' &&
      Number.isFinite(serverExpiresAt) &&
      serverExpiresAt > now
        ? serverExpiresAt
        : now + RELAY_COOKIE_FALLBACK_TTL_MS;
    try {
      await this.writeSessionCookie(
        'pacmtoken',
        newToken,
        expiresAt,
        existingPac,
      );
      if (usessionId) {
        await this.writeSessionCookie(
          'mg_auth_sid',
          usessionId,
          expiresAt,
          existingSid,
        );
      }
      await this.options.cookies.flushStore();
    } catch (error) {
      this.logWarn(
        `Failed to persist login session cookies: ${sanitizeErrorMessage(
          error,
        )}`,
      );
      return false;
    }

    if (this.disposed || this.logoutGeneration !== expectedLogoutGen) {
      return false;
    }
    const mainWc = this.options.getMainWindowWebContents();
    if (mainWc && !safeWebContentsDestroyed(mainWc)) {
      const storagePayload: Record<string, string> = {
        mg_auth_utoken: utoken,
        mg_auth_utoken9: utoken,
      };
      if (usessionId) {
        storagePayload.mg_auth_sid = usessionId;
        storagePayload.mg_auth_sid9 = usessionId;
      }
      const stringField = (key: string): string => {
        if (!dataRecord) return '';
        const value = dataRecord[key];
        if (typeof value === 'string') return value;
        if (typeof value === 'number' && Number.isFinite(value)) {
          return String(value);
        }
        return '';
      };
      const passId = stringField('passId');
      const msisdn = stringField('msisdn');
      const userId = stringField('userId');
      const authType = stringField('authType');
      if (passId) storagePayload.mg_auth_pid = passId;
      if (msisdn) storagePayload.mg_auth_msisdn = msisdn;
      if (userId) storagePayload.mg_auth_uid = userId;
      if (authType) storagePayload.mg_auth_authType = authType;
      const syncScript = `(() => { try { if (location.origin !== 'https://music.migu.cn') return; const data = ${JSON.stringify(
        storagePayload,
      )}; const keys = Object.keys(localStorage); for (let i = 0; i < keys.length; i += 1) { const existing = keys[i]; if (/^mg_auth_utoken\\d*$/.test(existing)) localStorage.setItem(existing, data.mg_auth_utoken); if (data.mg_auth_sid && /^mg_auth_sid\\d*$/.test(existing)) localStorage.setItem(existing, data.mg_auth_sid); } for (const k of Object.keys(data)) { localStorage.setItem(k, data[k]); } } catch {} })()`;
      if (isMusicMainFrameUrl(safeGetUrl(mainWc))) {
        this.clearMainStorageSync();
        await this.runScriptWithTimeout(mainWc, syncScript, this.scriptTimeoutMs);
      } else {
        this.scheduleDeferredMainStorageSync(
          mainWc,
          syncScript,
          expectedLogoutGen,
        );
      }
    }

    return !this.disposed && this.logoutGeneration === expectedLogoutGen;
  }

  private scheduleDeferredMainStorageSync(
    mainWc: WebContents,
    syncScript: string,
    expectedLogoutGen: number,
  ): void {
    this.clearMainStorageSync();
    if (typeof mainWc.on !== 'function') return;
    let synced = false;
    const trySync = (): void => {
      if (synced) return;
      if (
        this.isCancelledByLogoutOrDispose(expectedLogoutGen) ||
        safeWebContentsDestroyed(mainWc)
      ) {
        this.clearMainStorageSync();
        return;
      }
      if (!isMusicMainFrameUrl(safeGetUrl(mainWc))) return;
      synced = true;
      this.clearMainStorageSync();
      void this.runScriptWithTimeout(mainWc, syncScript, this.scriptTimeoutMs);
    };
    try {
      mainWc.on('dom-ready', trySync);
      mainWc.on('did-navigate', trySync);
      this.mainStorageSyncCleanup = () => {
        const emitter = mainWc as unknown as {
          removeListener?: (
            event: string,
            listener: (...args: unknown[]) => void,
          ) => void;
        };
        if (typeof emitter?.removeListener === 'function') {
          emitter.removeListener('dom-ready', trySync);
          emitter.removeListener('did-navigate', trySync);
        }
      };
    } catch {
      this.mainStorageSyncCleanup = null;
    }
  }

  async runStartupAuthCheck(): Promise<StartupAuthCheckOutcome> {
    const outcome: StartupAuthCheckOutcome = {
      session: 'skipped',
      autoLogin: 'skipped',
    };
    if (this.disposed || this.checkInProgress) return outcome;
    this.checkInProgress = true;
    try {
      const hasSavedCreds = this.credentialStore().hasSaved();
      this.logInfo(`startup-auth start hasSavedCredentials=${hasSavedCreds}`);
      if (!hasSavedCreds || this.autoLoginBlocked) {
        return outcome;
      }

      const check = await this.checkLoginSession();
      if (check.loggedIn) {
        outcome.session = 'valid';
        return outcome;
      }
      if (check.reason === 'network-error' || check.reason === 'disposed') {
        outcome.session = 'error';
        return outcome;
      }
      outcome.session = 'invalid';
      if (this.disposed || this.autoLoginBlocked) return outcome;

      const auto = await this.attemptAutoLogin();
      outcome.autoLogin = auto.outcome;
      return outcome;
    } finally {
      this.checkInProgress = false;
    }
  }

  private runScriptWithTimeout(
    webContents: WebContents,
    code: string,
    timeoutMs: number,
  ): Promise<unknown> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(null);
      }, timeoutMs);
      try {
        (timer as unknown as { unref?: () => void }).unref?.();
      } catch {
        // Ignore unref failures for non-Node timers.
      }
      let scriptPromise: Promise<unknown>;
      try {
        scriptPromise = webContents.executeJavaScript(code, true);
      } catch {
        clearTimeout(timer);
        resolve(null);
        return;
      }
      Promise.resolve(scriptPromise).then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
  }

  private reloadMainWindowSafely(): void {
    try {
      this.options.reloadMainWindow();
    } catch (error) {
      this.logWarn(
        `Failed to reload main window: ${sanitizeErrorMessage(error)}`,
      );
    }
  }

  private isCancelledByLogoutOrDispose(startLogoutGen: number): boolean {
    return this.disposed || this.logoutGeneration !== startLogoutGen;
  }

  async attemptAutoLogin(): Promise<AutoLoginResult> {
    if (this.disposed) return { outcome: 'skipped', reason: 'disposed' };
    if (this.autoLoginBlocked) return { outcome: 'skipped', reason: 'paused' };
    if (this.autoLoginInProgress) {
      return { outcome: 'skipped', reason: 'in-progress' };
    }
    if (this.nowMs() < this.autoLoginCooldownUntil) {
      return { outcome: 'skipped', reason: 'cooldown' };
    }
    const saved = this.credentialStore().load();
    if (!saved) return { outcome: 'skipped', reason: 'no-saved-credentials' };
    const credentials = normalizeCredentialInput(saved.account, saved.password);
    if (!credentials) {
      return { outcome: 'skipped', reason: 'invalid-saved-credentials' };
    }

    const startLogoutGen = this.logoutGeneration;
    this.autoLoginInProgress = true;
    let win: BrowserWindow | null = null;
    let cleanupRelayListeners: (() => void) | null = null;
    try {
      win = this.options.createLoginWindow({
        show: false,
        url: PASSPORT_LOGIN_URL,
      });
      this.autoLoginWindow = win;
      this.attachLoginFrameObservers(win.webContents);

      const ready = await this.waitForAutoLoginForm(win, startLogoutGen);
      if (this.isCancelledByLogoutOrDispose(startLogoutGen)) {
        this.destroyAutoLoginWindow(win);
        return { outcome: 'skipped', reason: 'logout-or-disposed' };
      }
      const baselineToken = await this.readCookieValue('pacmtoken');
      if (this.isCancelledByLogoutOrDispose(startLogoutGen)) {
        this.destroyAutoLoginWindow(win);
        return { outcome: 'skipped', reason: 'logout-or-disposed' };
      }
      if (ready === 'captcha' || ready === 'secondary') {
        const kind: AutoLoginOutcome =
          ready === 'captcha' ? 'captcha' : 'secondary-verification';
        this.pauseAutoLogin(win, kind, baselineToken);
        return { outcome: kind };
      }
      if (ready !== 'ready') {
        this.abandonAutoLoginWindow(win, ready);
        return { outcome: 'timeout', reason: ready };
      }

      // Main-process origin check before sending plaintext credentials to the
      // renderer process.
      if (!isPassportLoginFrameUrl(safeGetUrl(win.webContents))) {
        this.abandonAutoLoginWindow(win, 'unexpected-origin-before-submit');
        return { outcome: 'timeout', reason: 'unexpected-origin-before-submit' };
      }

      // Attach relay URL listeners BEFORE submitting so fast redirects are
      // never missed and immediately wake the outcome observer.
      const relayRef = { token: '' };
      const outcomeWaiter = this.createWakeableWaiter();
      const onRelayUrl = (_event: unknown, navUrl: string): void => {
        const token = extractRelayToken(navUrl);
        if (token) {
          relayRef.token = token;
          outcomeWaiter.wake();
          return;
        }
        if (isMusicV5CallbackUrl(navUrl)) {
          outcomeWaiter.wake();
        }
      };
      const onOutcomeLoad = (): void => {
        outcomeWaiter.wake();
      };
      try {
        if (typeof win.webContents.on === 'function') {
          win.webContents.on('will-navigate', onRelayUrl);
          win.webContents.on('did-navigate', onRelayUrl);
          win.webContents.on('will-redirect', onRelayUrl);
          win.webContents.on('did-finish-load', onOutcomeLoad);
          cleanupRelayListeners = () => {
            try {
              const emitter = win?.webContents as unknown as {
                removeListener?: (
                  event: string,
                  listener: (...args: unknown[]) => void,
                ) => void;
              };
              if (typeof emitter?.removeListener === 'function') {
                emitter.removeListener(
                  'will-navigate',
                  onRelayUrl as (...args: unknown[]) => void,
                );
                emitter.removeListener(
                  'did-navigate',
                  onRelayUrl as (...args: unknown[]) => void,
                );
                emitter.removeListener(
                  'will-redirect',
                  onRelayUrl as (...args: unknown[]) => void,
                );
                emitter.removeListener('did-finish-load', onOutcomeLoad);
              }
            } catch {
              // Ignore cleanup errors on destroyed windows.
            }
          };
        }
      } catch {
        // Polling below still inspects win.webContents.getURL().
      }

      const submitRaw = await this.runScriptWithTimeout(
        win.webContents,
        buildAutoLoginSubmitScript(credentials),
        this.scriptTimeoutMs,
      );
      if (this.isCancelledByLogoutOrDispose(startLogoutGen)) {
        this.destroyAutoLoginWindow(win);
        return { outcome: 'skipped', reason: 'logout-or-disposed' };
      }
      const submit = parseAutoLoginSubmitResult(submitRaw);
      if (submit.captcha || submit.secondary) {
        const kind: AutoLoginOutcome = submit.captcha
          ? 'captcha'
          : 'secondary-verification';
        this.pauseAutoLogin(win, kind, baselineToken);
        return { outcome: kind };
      }
      if (!submit.submitted) {
        this.abandonAutoLoginWindow(win, 'submit-failed');
        return { outcome: 'timeout', reason: 'submit-failed' };
      }
      this.logInfo(
        `auto-login submitted privacy=${submit.privacyFlag ?? 'unknown'} label=${formatSubmitLabel(submit.submitLabel)}`,
      );

      const observed = await this.observeAutoLoginOutcome(
        win,
        baselineToken,
        relayRef,
        startLogoutGen,
        outcomeWaiter,
      );
      if (this.isCancelledByLogoutOrDispose(startLogoutGen)) {
        this.destroyAutoLoginWindow(win);
        return { outcome: 'skipped', reason: 'logout-or-disposed' };
      }
      if (observed === 'success') {
        this.destroyAutoLoginWindow(win);
        this.autoLoginBlocked = false;
        try {
          await this.options.cookies.flushStore();
        } catch (error) {
          this.logWarn(
            `Failed to flush cookies after auto-login: ${sanitizeErrorMessage(
              error,
            )}`,
          );
        }
        this.logInfo(formatAutoLoginLogMeta({ outcome: 'success' }));
        this.reloadMainWindowSafely();
        return { outcome: 'success' };
      }
      if (observed === 'captcha' || observed === 'secondary') {
        const kind: AutoLoginOutcome =
          observed === 'captcha' ? 'captcha' : 'secondary-verification';
        this.pauseAutoLogin(win, kind, baselineToken);
        return { outcome: kind };
      }
      if (observed === 'invalid-credentials') {
        this.pauseAutoLogin(win, 'invalid-credentials', baselineToken);
        return { outcome: 'invalid-credentials' };
      }
      if (observed === 'disposed') {
        this.destroyAutoLoginWindow(win);
        return { outcome: 'skipped', reason: 'logout-or-disposed' };
      }
      this.abandonAutoLoginWindow(win, observed);
      return { outcome: 'timeout', reason: observed };
    } catch (error) {
      const reason = sanitizeErrorMessage(error);
      if (win) this.destroyAutoLoginWindow(win);
      this.autoLoginCooldownUntil = this.nowMs() + AUTO_LOGIN_RETRY_COOLDOWN_MS;
      this.logWarn(formatAutoLoginLogMeta({ outcome: 'error', reason }));
      return { outcome: 'error', reason };
    } finally {
      cleanupRelayListeners?.();
      this.autoLoginInProgress = false;
    }
  }

  private async waitForAutoLoginForm(
    win: BrowserWindow,
    startLogoutGen: number,
  ): Promise<'ready' | 'captcha' | 'secondary' | 'timeout' | 'window-closed'> {
    const deadline = this.nowMs() + this.autoLoginReadyTimeoutMs;
    const maxAttempts = Math.max(
      1,
      Math.ceil(
        this.autoLoginReadyTimeoutMs / this.autoLoginFormPollIntervalMs,
      ) + 2,
    );
    const waiter = this.createWakeableWaiter();
    const onReadyEvent = (): void => {
      waiter.wake();
    };
    let cleanupListeners: (() => void) | null = null;
    try {
      if (typeof win.webContents?.on === 'function') {
        win.webContents.on('dom-ready', onReadyEvent);
        win.webContents.on('did-finish-load', onReadyEvent);
        cleanupListeners = () => {
          try {
            const emitter = win.webContents as unknown as {
              removeListener?: (
                event: string,
                listener: (...args: unknown[]) => void,
              ) => void;
            };
            if (typeof emitter?.removeListener === 'function') {
              emitter.removeListener('dom-ready', onReadyEvent);
              emitter.removeListener('did-finish-load', onReadyEvent);
            }
          } catch {
            // Ignore cleanup errors on destroyed windows.
          }
        };
      }
    } catch {
      // Fallback polling still runs below.
    }
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (this.isCancelledByLogoutOrDispose(startLogoutGen)) return 'timeout';
        if (win.isDestroyed()) return 'window-closed';
        const raw = await this.runScriptWithTimeout(
          win.webContents,
          AUTO_LOGIN_FORM_PROBE_SCRIPT,
          this.scriptTimeoutMs,
        );
        const probe = parseLoginFormProbe(raw);
        if (probe.captcha) return 'captcha';
        if (probe.secondary) return 'secondary';
        if (probe.ready) return 'ready';
        if (this.nowMs() >= deadline) return 'timeout';
        await waiter.wait(this.autoLoginFormPollIntervalMs);
      }
      return 'timeout';
    } finally {
      cleanupListeners?.();
    }
  }

  private async observeAutoLoginOutcome(
    win: BrowserWindow,
    baselineToken: string,
    relayRef: { token: string },
    startLogoutGen: number,
    waiter: { wait: (ms: number) => Promise<void> },
  ): Promise<
    | 'success'
    | 'captcha'
    | 'secondary'
    | 'invalid-credentials'
    | 'timeout'
    | 'disposed'
    | 'window-closed'
  > {
    const deadline = this.nowMs() + this.autoLoginOutcomeTimeoutMs;
    const maxAttempts = Math.max(
      1,
      Math.ceil(
        this.autoLoginOutcomeTimeoutMs / this.autoLoginOutcomePollIntervalMs,
      ) + 2,
    );
    let callbackSeen = false;
    const attemptedRelayTokens = new Set<string>();
    let lastDiag = '';
    let lastSafeUrl = '';
    const logFinalDiag = (tag: string): void => {
      this.logWarn(
        `auto-login observe=${tag} url=${lastSafeUrl || 'none'} callbackSeen=${callbackSeen} ${lastDiag || 'diag=none'}`,
      );
    };

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.isCancelledByLogoutOrDispose(startLogoutGen)) return 'disposed';
      if (win.isDestroyed()) return 'window-closed';
      const currentToken = await this.readCookieValue('pacmtoken');
      if (currentToken && currentToken !== baselineToken) return 'success';
      const currentUrl = safeGetUrl(win.webContents);
      lastSafeUrl = safeOriginPath(currentUrl);
      const relayToken = relayRef.token || extractRelayToken(currentUrl);
      if (relayToken && !attemptedRelayTokens.has(relayToken)) {
        attemptedRelayTokens.add(relayToken);
        this.logInfo(`auto-login relay-exchange url=${lastSafeUrl}`);
        const exchanged = await this.exchangeRelayTokenAndPersist(
          relayToken,
          startLogoutGen,
        );
        if (exchanged) return 'success';
      }
      if (isMusicV5CallbackUrl(currentUrl)) {
        if (!callbackSeen) {
          callbackSeen = true;
          this.logInfo(`auto-login callback url=${lastSafeUrl}`);
        }
        // Fallback: if /v5/ already has migu-utoken stored in localStorage
        // (written by music.migu.cn/app/v3/p/api/auth/), exchange it directly.
        if (isMusicMainFrameUrl(currentUrl)) {
          const fallbackRaw = await this.runScriptWithTimeout(
            win.webContents,
            `(() => { try { if (location.origin !== 'https://music.migu.cn') return ''; return localStorage.getItem('migu-utoken') || ''; } catch { return ''; } })()`,
            this.scriptTimeoutMs,
          );
          const fallbackToken = sanitizeTokenValue(fallbackRaw);
          if (fallbackToken && !attemptedRelayTokens.has(fallbackToken)) {
            attemptedRelayTokens.add(fallbackToken);
            this.logInfo('auto-login relay-exchange source=localStorage');
            const exchanged = await this.exchangeRelayTokenAndPersist(
              fallbackToken,
              startLogoutGen,
            );
            if (exchanged) return 'success';
          }
        }
        if (this.nowMs() >= deadline) {
          logFinalDiag('timeout-on-callback');
          return 'timeout';
        }
        await waiter.wait(this.autoLoginOutcomePollIntervalMs);
        continue;
      }
      if (!callbackSeen) {
        const raw = await this.runScriptWithTimeout(
          win.webContents,
          AUTO_LOGIN_OUTCOME_PROBE_SCRIPT,
          this.scriptTimeoutMs,
        );
        const probe = parseLoginOutcomeProbe(raw);
        if (probe.diag) lastDiag = probe.diag;
        if (probe.captcha) {
          logFinalDiag('captcha');
          return 'captcha';
        }
        if (probe.secondary) {
          logFinalDiag('secondary');
          return 'secondary';
        }
        const errorKind = classifyAuthErrorText(probe.errorText);
        if (errorKind === 'captcha') {
          logFinalDiag('captcha-error-text');
          return 'captcha';
        }
        if (errorKind === 'invalid-credentials') {
          logFinalDiag('invalid-credentials');
          return 'invalid-credentials';
        }
      }
      if (this.nowMs() >= deadline) {
        logFinalDiag('timeout');
        return 'timeout';
      }
      await waiter.wait(this.autoLoginOutcomePollIntervalMs);
    }
    logFinalDiag('timeout');
    return 'timeout';
  }

  private clearManualRelayListener(): void {
    this.startDeferredManualPoll = null;
    if (this.manualRelayCleanup) {
      try {
        this.manualRelayCleanup();
      } catch {
        // Ignore listener teardown failures.
      }
      this.manualRelayCleanup = null;
    }
  }

  private pauseAutoLogin(
    win: BrowserWindow,
    outcome: AutoLoginOutcome,
    baselineToken: string,
  ): void {
    this.autoLoginBlocked = true;
    this.autoLoginWindow = win;
    this.clearManualRelayListener();
    const startLogoutGen = this.logoutGeneration;
    let exchangeInFlight = false;
    let completed = false;
    const triedTokens = new Set<string>();

    const finishManualSuccess = async (): Promise<void> => {
      if (completed) return;
      if (this.isCancelledByLogoutOrDispose(startLogoutGen)) return;
      completed = true;
      this.clearManualRelayListener();
      try {
        await this.options.cookies.flushStore();
      } catch (error) {
        this.logWarn(
          `Failed to flush cookies after manual login: ${sanitizeErrorMessage(
            error,
          )}`,
        );
      }
      this.destroyAutoLoginWindow(win);
      this.autoLoginBlocked = false;
      this.logInfo(formatAutoLoginLogMeta({ outcome: 'manual-success' }));
      this.reloadMainWindowSafely();
    };

    const tryExchangeRelay = (token: string): void => {
      if (completed || exchangeInFlight || triedTokens.has(token)) return;
      triedTokens.add(token);
      exchangeInFlight = true;
      void this.exchangeRelayTokenAndPersist(token, startLogoutGen)
        .then((ok) => {
          if (!ok) return;
          void finishManualSuccess();
        })
        .finally(() => {
          exchangeInFlight = false;
        });
    };

    const checkManualCompletion = async (): Promise<void> => {
      if (completed || this.isCancelledByLogoutOrDispose(startLogoutGen)) {
        return;
      }
      if (win.isDestroyed()) {
        this.clearManualRelayListener();
        return;
      }
      const currentToken = await this.readCookieValue('pacmtoken');
      if (currentToken && currentToken !== baselineToken) {
        await finishManualSuccess();
        return;
      }
      const currentUrl = safeGetUrl(win.webContents);
      const relayToken = extractRelayToken(currentUrl);
      if (relayToken) {
        tryExchangeRelay(relayToken);
        return;
      }
      if (isMusicV5CallbackUrl(currentUrl) && isMusicMainFrameUrl(currentUrl)) {
        const fallbackRaw = await this.runScriptWithTimeout(
          win.webContents,
          `(() => { try { if (location.origin !== 'https://music.migu.cn') return ''; return localStorage.getItem('migu-utoken') || ''; } catch { return ''; } })()`,
          this.scriptTimeoutMs,
        );
        const fallbackToken = sanitizeTokenValue(fallbackRaw);
        if (fallbackToken) tryExchangeRelay(fallbackToken);
      }
    };

    const onManualNav = (_event: unknown, navUrl: string): void => {
      if (completed || this.isCancelledByLogoutOrDispose(startLogoutGen)) {
        return;
      }
      const relayToken = extractRelayToken(navUrl);
      if (relayToken) {
        tryExchangeRelay(relayToken);
        return;
      }
      if (isMusicV5CallbackUrl(navUrl)) {
        void checkManualCompletion();
      }
    };

    const onClosed = (): void => {
      this.clearManualRelayListener();
      if (this.autoLoginWindow === win) this.autoLoginWindow = null;
    };

    let pollTimer: unknown = null;
    const startPollTimer = (): void => {
      if (pollTimer !== null || completed || this.disposed || win.isDestroyed()) {
        return;
      }
      pollTimer = this.timers.setInterval(() => {
        void checkManualCompletion();
      }, this.manualLoginPollMs);
    };
    try {
      if (typeof win.webContents?.on === 'function') {
        win.webContents.on('will-navigate', onManualNav);
        win.webContents.on('did-navigate', onManualNav);
        win.webContents.on('will-redirect', onManualNav);
      }
      if (
        typeof (
          win as unknown as { once?: (e: string, fn: () => void) => void }
        ).once === 'function'
      ) {
        (win as unknown as { once: (e: string, fn: () => void) => void }).once(
          'closed',
          onClosed,
        );
      }

      this.manualRelayCleanup = () => {
        if (pollTimer !== null) {
          this.timers.clearInterval(pollTimer);
          pollTimer = null;
        }
        const emitter = win.webContents as unknown as {
          removeListener?: (
            event: string,
            listener: (...args: unknown[]) => void,
          ) => void;
        };
        if (typeof emitter?.removeListener === 'function') {
          emitter.removeListener(
            'will-navigate',
            onManualNav as (...args: unknown[]) => void,
          );
          emitter.removeListener(
            'did-navigate',
            onManualNav as (...args: unknown[]) => void,
          );
          emitter.removeListener(
            'will-redirect',
            onManualNav as (...args: unknown[]) => void,
          );
        }
        const winEmitter = win as unknown as {
          removeListener?: (
            event: string,
            listener: (...args: unknown[]) => void,
          ) => void;
        };
        if (typeof winEmitter?.removeListener === 'function') {
          winEmitter.removeListener('closed', onClosed);
        }
      };
    } catch {
      if (pollTimer !== null) {
        this.timers.clearInterval(pollTimer);
        pollTimer = null;
      }
      this.manualRelayCleanup = null;
    }

    let shouldShow = true;
    if (this.options.shouldShowManualLoginWindow) {
      try {
        shouldShow = this.options.shouldShowManualLoginWindow() === true;
      } catch {
        shouldShow = true;
      }
    }
    if (shouldShow) {
      this.deferredManualLoginShow = false;
      this.startDeferredManualPoll = null;
      startPollTimer();
      this.showAutoLoginWindow(win);
    } else {
      this.deferredManualLoginShow = true;
      this.startDeferredManualPoll = startPollTimer;
    }
    this.logWarn(
      `${formatAutoLoginLogMeta({ outcome })}${shouldShow ? '' : ' deferred=true'}`,
    );
  }

  private abandonAutoLoginWindow(
    win: BrowserWindow | null,
    reason: string,
  ): void {
    this.destroyAutoLoginWindow(win);
    this.autoLoginCooldownUntil = this.nowMs() + AUTO_LOGIN_RETRY_COOLDOWN_MS;
    this.logWarn(formatAutoLoginLogMeta({ outcome: 'timeout', reason }));
  }

  private destroyAutoLoginWindow(win: BrowserWindow | null): void {
    this.clearManualRelayListener();
    if (this.autoLoginWindow === win) {
      this.autoLoginWindow = null;
      this.deferredManualLoginShow = false;
    }
    if (!win) return;
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      // Ignore window teardown failures.
    }
  }

  /**
   * Observe official passport.migu.cn login frames inside any window (the
   * embedded v5 login iframe, auth popups, or our fallback login window).
   * Credentials are captured over the executeJavaScript promise channel and
   * only persisted once a fresh pacmtoken cookie appears.
   */
  attachLoginFrameObservers(webContents: WebContents): void {
    if (this.disposed || !webContents) return;
    try {
      if (
        typeof webContents.isDestroyed === 'function' &&
        webContents.isDestroyed()
      ) {
        return;
      }
    } catch {
      return;
    }
    const key = webContents as unknown as object;
    if (this.observedWebContents.has(key)) return;
    this.observedWebContents.add(key);

    if (typeof webContents.on === 'function') {
      try {
        webContents.on(
          'did-frame-finish-load',
          (_event, _isMainFrame, processId, routingId) => {
            if (this.disposed) return;
            const frame = findWebFrame(webContents, processId, routingId);
            if (frame && isPassportLoginFrameUrl(frame.url)) {
              this.armLoginFrame(frame, webContents);
            }
          },
        );
        webContents.on('destroyed', () => {
          // A login popup can close immediately after setting pacmtoken; check
          // for success once instead of discarding a valid Remember Me capture.
          if (this.pendingSubmission !== null) {
            void this.checkPendingLoginSuccess(
              this.pendingSubmission,
              this.pendingGeneration,
            );
          }
        });
      } catch {
        // Listener registration failure should not break window startup.
      }
    }
    try {
      const frames = webContents.mainFrame?.framesInSubtree ?? [];
      for (const frame of frames) {
        if (frame && isPassportLoginFrameUrl(frame.url)) {
          this.armLoginFrame(frame, webContents);
        }
      }
    } catch {
      // Frame tree may be unavailable during early startup.
    }
  }

  private isAutoLoginWebContents(webContents: WebContents): boolean {
    const win = this.autoLoginWindow;
    if (!win) return false;
    try {
      return !win.isDestroyed() && win.webContents === webContents;
    } catch {
      return false;
    }
  }

  private armLoginFrame(
    frame: WebFrameMain,
    ownerWebContents: WebContents,
  ): void {
    if (this.disposed) return;
    try {
      if (frame.isDestroyed() || !isPassportLoginFrameUrl(frame.url)) return;
    } catch {
      return;
    }
    const saved = this.credentialStore().load();
    const script = buildLoginFrameObserverScript({
      account: saved?.account ?? '',
      hasSaved: saved !== null,
    });
    let armedBaselineToken = '';
    let armedBaselineReady = false;
    void this.readCookieValue('pacmtoken').then((token) => {
      armedBaselineToken = token;
      armedBaselineReady = true;
    });
    let promise: Promise<unknown>;
    try {
      promise = frame.executeJavaScript(script, true);
    } catch {
      return;
    }
    Promise.resolve(promise).then(
      (result) => {
        if (this.disposed) return;
        if (isCancelledLoginCapture(result)) {
          if (
            !(
              this.autoLoginInProgress &&
              this.isAutoLoginWebContents(ownerWebContents)
            )
          ) {
            this.clearPendingSubmission();
          }
        } else {
          const captured = parseCapturedLoginSubmission(result);
          if (!captured) return;
          // Ignore programmatic clicks from our own hidden auto-login window,
          // while still capturing manual submissions in the main window or
          // user-opened popups.
          if (
            !(
              this.autoLoginInProgress &&
              this.isAutoLoginWebContents(ownerWebContents)
            )
          ) {
            this.handleCapturedLoginSubmission(
              captured,
              armedBaselineReady ? armedBaselineToken : undefined,
            );
          }
        }
        try {
          if (!frame.isDestroyed() && isPassportLoginFrameUrl(frame.url)) {
            this.armLoginFrame(frame, ownerWebContents);
          }
        } catch {
          // Frame disappeared after resolving the submission.
        }
      },
      () => {
        // Frame navigated or was destroyed before the form was submitted.
      },
    );
  }

  private handleCapturedLoginSubmission(
    submission: CapturedLoginSubmission,
    armedBaselineToken?: string,
  ): void {
    if (this.disposed) return;
    const normalized = parseCapturedLoginSubmission(submission);
    if (!normalized) return;
    this.clearPendingSubmission();
    const pending: PendingLoginSubmission = {
      ...normalized,
      capturedAt: this.nowMs(),
    };
    this.pendingSubmission = pending;
    this.pendingBaselineToken = armedBaselineToken ?? '';
    this.pendingBaselineReady = armedBaselineToken !== undefined;
    const generation = ++this.pendingGeneration;

    this.pendingExpiryTimer = this.timers.setTimeout(() => {
      if (this.pendingGeneration !== generation) return;
      this.clearPendingSubmission();
      this.logInfo(formatAuthEventMeta('remember-me-expired'));
    }, PENDING_SUBMISSION_TTL_MS);
    this.pendingPollTimer = this.timers.setInterval(() => {
      if (this.pendingGeneration !== generation) return;
      void this.checkPendingLoginSuccess(pending, generation);
    }, PENDING_SUBMISSION_POLL_MS);

    if (armedBaselineToken === undefined) {
      void this.readCookieValue('pacmtoken').then((baseline) => {
        if (this.pendingGeneration !== generation) return;
        if (this.pendingSubmission !== pending) return;
        this.pendingBaselineToken = baseline;
        this.pendingBaselineReady = true;
      });
    }
  }

  private async checkPendingLoginSuccess(
    pending: PendingLoginSubmission,
    generation: number,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.pendingGeneration !== generation) return;
    if (this.pendingSubmission !== pending) return;
    if (!this.pendingBaselineReady) return;
    const currentToken = await this.readCookieValue('pacmtoken');
    if (this.disposed) return;
    if (this.pendingGeneration !== generation) return;
    if (this.pendingSubmission !== pending) return;
    if (!currentToken || currentToken === this.pendingBaselineToken) return;
    await this.completePendingLogin(pending, generation);
  }

  private async completePendingLogin(
    pending: PendingLoginSubmission,
    generation: number,
  ): Promise<void> {
    if (this.pendingGeneration !== generation) return;
    const remember = pending.remember;
    let persisted = false;
    try {
      if (remember) {
        persisted = this.credentialStore().save(
          pending.account,
          pending.password,
        );
      } else {
        this.credentialStore().clear();
        persisted = true;
      }
    } catch {
      persisted = false;
    }
    if (this.pendingGeneration === generation) {
      this.clearPendingSubmission();
    }
    this.autoLoginBlocked = false;
    this.autoLoginCooldownUntil = 0;
    if (this.deferredManualLoginShow && this.autoLoginWindow) {
      this.destroyAutoLoginWindow(this.autoLoginWindow);
    }
    try {
      await this.options.cookies.flushStore();
    } catch (error) {
      this.logWarn(
        `Failed to flush cookies after login: ${sanitizeErrorMessage(error)}`,
      );
    }
    this.logInfo(formatRememberMeLogMeta({ remember, persisted }));
  }

  private clearPendingSubmission(): void {
    this.pendingGeneration += 1;
    this.pendingSubmission = null;
    this.pendingBaselineToken = '';
    this.pendingBaselineReady = false;
    if (this.pendingExpiryTimer !== null) {
      this.timers.clearTimeout(this.pendingExpiryTimer);
      this.pendingExpiryTimer = null;
    }
    if (this.pendingPollTimer !== null) {
      this.timers.clearInterval(this.pendingPollTimer);
      this.pendingPollTimer = null;
    }
  }
}
