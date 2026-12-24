import { SHORTCUT_ACTIONS, SHORTCUT_LABELS } from '../shared/defaults';
import type {
  ShortcutAction,
  ShortcutBindings,
  ShortcutConfig,
  ShortcutStatus,
  ShortcutStatusMap,
} from '../shared/types';

export interface AcceleratorValidation {
  valid: boolean;
  accelerator: string;
  error?: string;
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export interface ShortcutRegistrar {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export type ShortcutHandlers = Record<ShortcutAction, () => void>;
export type ShortcutConflicts = Partial<Record<ShortcutAction, ShortcutAction[]>>;

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
  windows: 'Super',
  win: 'Super',
};

const MODIFIER_ORDER = [
  'CommandOrControl',
  'Command',
  'Control',
  'Alt',
  'Shift',
  'Super',
] as const;

const SPECIAL_KEY_ALIASES: Readonly<Record<string, string>> = {
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  return: 'Return',
  enter: 'Return',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pgup: 'PageUp',
  pagedown: 'PageDown',
  pgdn: 'PageDown',
  esc: 'Escape',
  escape: 'Escape',
  volumeup: 'VolumeUp',
  volumedown: 'VolumeDown',
  volumemute: 'VolumeMute',
  medianexttrack: 'MediaNextTrack',
  mediaprevioustrack: 'MediaPreviousTrack',
  mediastop: 'MediaStop',
  mediaplaypause: 'MediaPlayPause',
  printscreen: 'PrintScreen',
  plus: 'Plus',
};

const PUNCTUATION_KEYS = new Set([
  '-',
  '=',
  '[',
  ']',
  '\\',
  ';',
  "'",
  '`',
  ',',
  '.',
  '/',
]);

const MEDIA_KEYS = new Set([
  'MediaPlayPause',
  'MediaNextTrack',
  'MediaPreviousTrack',
  'MediaStop',
]);

const MODIFIER_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'OS',
  'Super',
  'Hyper',
  'Fn',
  'FnLock',
  'Symbol',
  'SymbolLock',
  'Dead',
  'Process',
]);

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return '未知错误';
}

function normalizeModifier(token: string): string | null {
  return MODIFIER_ALIASES[token.trim().toLowerCase()] ?? null;
}

function normalizeKeyToken(token: string): string | null {
  const raw = token.trim();
  if (!raw) return null;

  if (raw.length === 1) {
    if (/[a-zA-Z]/.test(raw)) return raw.toUpperCase();
    if (/[0-9]/.test(raw)) return raw;
    if (PUNCTUATION_KEYS.has(raw)) return raw;
    if (raw === '+') return 'Plus';
    return null;
  }

  const upper = raw.toUpperCase();
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(upper)) return upper;

  const lower = raw.toLowerCase();
  if (lower in SPECIAL_KEY_ALIASES) return SPECIAL_KEY_ALIASES[lower]!;
  if (/^num(?:[0-9]|dec|add|sub|mult|div)$/.test(lower)) return lower;
  return null;
}

function isBareKeyAllowed(key: string): boolean {
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(key) || MEDIA_KEYS.has(key);
}

/**
 * Validate and canonicalize an Electron accelerator string.
 * Global shortcuts are required to carry a modifier (except F-keys/media keys)
 * so a bare printable key can never hijack normal typing system-wide.
 */
export function validateAccelerator(accelerator: string): AcceleratorValidation {
  const raw = typeof accelerator === 'string' ? accelerator.trim() : '';
  if (!raw) {
    return { valid: false, accelerator: '', error: '快捷键不能为空' };
  }

  const tokens = raw.split('+').map((token) => token.trim());
  if (tokens.some((token) => token.length === 0)) {
    return { valid: false, accelerator: raw, error: '快捷键格式无效' };
  }

  const modifierTokens = tokens.slice(0, -1);
  const keyToken = tokens[tokens.length - 1]!;
  if (normalizeModifier(keyToken) !== null) {
    return { valid: false, accelerator: raw, error: '缺少主按键' };
  }

  const modifiers: string[] = [];
  for (const token of modifierTokens) {
    const modifier = normalizeModifier(token);
    if (!modifier) {
      return { valid: false, accelerator: raw, error: `未知的修饰键：${token}` };
    }
    if (modifiers.includes(modifier)) {
      return { valid: false, accelerator: raw, error: `修饰键重复：${modifier}` };
    }
    modifiers.push(modifier);
  }

  if (
    modifiers.includes('CommandOrControl') &&
    modifiers.includes('Control')
  ) {
    return {
      valid: false,
      accelerator: raw,
      error: '修饰键重复：CommandOrControl 与 Control 不能同时使用',
    };
  }

  const key = normalizeKeyToken(keyToken);
  if (!key) {
    return { valid: false, accelerator: raw, error: `不支持的按键：${keyToken}` };
  }

  if (modifiers.length === 0 && !isBareKeyAllowed(key)) {
    return {
      valid: false,
      accelerator: raw,
      error: '全局快捷键至少需要包含一个修饰键（Ctrl / Alt / Shift）',
    };
  }

  modifiers.sort(
    (a, b) => MODIFIER_ORDER.indexOf(a as (typeof MODIFIER_ORDER)[number]) -
      MODIFIER_ORDER.indexOf(b as (typeof MODIFIER_ORDER)[number]),
  );

  return {
    valid: true,
    accelerator: [...modifiers, key].join('+'),
  };
}

/**
 * Hardware media transport keys are owned by Chromium's MediaSession/SMTC
 * integration. Registering them in globalShortcut as well causes double toggles.
 */
export function isSystemManagedMediaAccelerator(accelerator: string): boolean {
  const tokens = accelerator
    .split('+')
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const key = normalizeKeyToken(tokens[tokens.length - 1]!);
  return key !== null && MEDIA_KEYS.has(key);
}

function mapEventKey(event: KeyboardEventLike): string | null {
  const code = event.code ?? '';
  const key = event.key;

  const mediaMap: Record<string, string> = {
    MediaTrackNext: 'MediaNextTrack',
    MediaTrackPrevious: 'MediaPreviousTrack',
    MediaPlayPause: 'MediaPlayPause',
    MediaStop: 'MediaStop',
    MediaNextTrack: 'MediaNextTrack',
    MediaPreviousTrack: 'MediaPreviousTrack',
  };
  if (key in mediaMap) return mediaMap[key]!;

  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `num${code.slice(6)}`;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;

  const namedByCode: Record<string, string> = {
    Space: 'Space',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Enter: 'Return',
    NumpadEnter: 'Return',
    Escape: 'Escape',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    PrintScreen: 'PrintScreen',
    NumpadAdd: 'numadd',
    NumpadSubtract: 'numsub',
    NumpadMultiply: 'nummult',
    NumpadDivide: 'numdiv',
    NumpadDecimal: 'numdec',
    Equal: key === '+' ? 'Plus' : '=',
    Minus: '-',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Backquote: '`',
    Comma: ',',
    Period: '.',
    Slash: '/',
  };
  if (code in namedByCode) return namedByCode[code]!;

  const namedByKey: Record<string, string> = {
    ' ': 'Space',
    Spacebar: 'Space',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Enter: 'Return',
    Escape: 'Escape',
    Esc: 'Escape',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Up: 'Up',
    Down: 'Down',
    Left: 'Left',
    Right: 'Right',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    PrintScreen: 'PrintScreen',
    '+': 'Plus',
  };
  if (key in namedByKey) return namedByKey[key]!;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key;
  if (key.length === 1) {
    if (/[a-zA-Z]/.test(key)) return key.toUpperCase();
    if (/[0-9]/.test(key)) return key;
    if (PUNCTUATION_KEYS.has(key)) return key;
  }
  return null;
}

/**
 * Convert a browser keyboard event from the recording box into an Electron
 * accelerator. Returns null for modifier-only presses and unsupported keys.
 */
export function keyboardEventToAccelerator(
  event: KeyboardEventLike,
): string | null {
  if (!event || typeof event.key !== 'string' || !event.key) return null;
  if (MODIFIER_KEYS.has(event.key)) return null;
  if (/^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/.test(event.code ?? '')) {
    return null;
  }

  const key = mapEventKey(event);
  if (!key) return null;

  const modifiers: string[] = [];
  if (event.ctrlKey) modifiers.push('CommandOrControl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (event.metaKey) modifiers.push('Super');

  return [...modifiers, key].join('+');
}

/** Pretty display for Windows users (Ctrl instead of CommandOrControl). */
export function formatAcceleratorForDisplay(accelerator: string): string {
  if (!accelerator) return '';
  return accelerator
    .split('+')
    .map((token) => {
      switch (token.toLowerCase()) {
        case 'commandorcontrol':
        case 'cmdorctrl':
        case 'control':
        case 'ctrl':
          return 'Ctrl';
        case 'command':
        case 'cmd':
        case 'super':
        case 'meta':
        case 'win':
        case 'windows':
          return 'Win';
        case 'option':
          return 'Alt';
        default:
          return token;
      }
    })
    .join('+');
}

function canonicalizeAcceleratorForConflict(
  accelerator: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'darwin') {
    return accelerator;
  }
  const tokens = accelerator.split('+');
  const key = tokens.pop()!;
  const modifiers = tokens.map((token) =>
    token === 'CommandOrControl' ? 'Control' : token,
  );
  modifiers.sort(
    (a, b) =>
      MODIFIER_ORDER.indexOf(a as (typeof MODIFIER_ORDER)[number]) -
      MODIFIER_ORDER.indexOf(b as (typeof MODIFIER_ORDER)[number]),
  );
  return [...modifiers, key].join('+');
}

export function findDuplicateAccelerators(
  bindings: ShortcutBindings,
  platform: NodeJS.Platform = process.platform,
): ShortcutConflicts {
  const groups = new Map<string, ShortcutAction[]>();
  for (const action of SHORTCUT_ACTIONS) {
    const raw = (bindings[action] ?? '').trim();
    if (!raw) continue;
    const validation = validateAccelerator(raw);
    if (!validation.valid) continue;
    const key = canonicalizeAcceleratorForConflict(
      validation.accelerator,
      platform,
    );
    const group = groups.get(key);
    if (group) group.push(action);
    else groups.set(key, [action]);
  }

  const conflicts: ShortcutConflicts = {};
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const action of group) {
      conflicts[action] = group.filter((other) => other !== action);
    }
  }
  return conflicts;
}

function createEmptyStatuses(): ShortcutStatusMap {
  return {
    playPause: { accelerator: '', registered: false },
    previousTrack: { accelerator: '', registered: false },
    nextTrack: { accelerator: '', registered: false },
    toggleMiniPlayer: { accelerator: '', registered: false },
    toggleMainWindow: { accelerator: '', registered: false },
    toggleDesktopLyrics: { accelerator: '', registered: false },
  };
}

function cloneStatuses(statuses: ShortcutStatusMap): ShortcutStatusMap {
  const copy = {} as ShortcutStatusMap;
  for (const action of SHORTCUT_ACTIONS) {
    copy[action] = { ...statuses[action] };
  }
  return copy;
}

export class ShortcutManager {
  private readonly managed = new Set<string>();
  private statuses: ShortcutStatusMap = createEmptyStatuses();
  private handlers: ShortcutHandlers | null = null;
  private suspended = false;

  constructor(private readonly registrar: ShortcutRegistrar) {}

  /**
   * Reconcile the configured bindings with the OS. Never throws for invalid,
   * duplicated, media-key or OS-occupied accelerators; each problem is exposed
   * through the per-action status map instead.
   */
  apply(config: ShortcutConfig, handlers: ShortcutHandlers): ShortcutStatusMap {
    this.unregisterManaged();
    this.handlers = handlers;
    this.suspended = false;

    const statuses = createEmptyStatuses();
    const validations = new Map<ShortcutAction, AcceleratorValidation>();

    for (const action of SHORTCUT_ACTIONS) {
      const raw = (config.bindings[action] ?? '').trim();
      const status: ShortcutStatus = { accelerator: raw, registered: false };
      statuses[action] = status;
      if (!raw) continue;
      const validation = validateAccelerator(raw);
      validations.set(action, validation);
      if (validation.valid) status.accelerator = validation.accelerator;
    }

    if (!config.enabled) {
      this.statuses = statuses;
      return cloneStatuses(statuses);
    }

    const conflicts = findDuplicateAccelerators(config.bindings);
    const pending: Array<{ action: ShortcutAction; accelerator: string }> = [];

    for (const action of SHORTCUT_ACTIONS) {
      const raw = (config.bindings[action] ?? '').trim();
      if (!raw) continue;
      const status = statuses[action];
      const validation = validations.get(action);

      if (!validation || !validation.valid) {
        status.error = validation?.error ?? '快捷键格式无效';
        continue;
      }
      const conflictActions = conflicts[action];
      if (conflictActions && conflictActions.length > 0) {
        const labels = conflictActions.map((other) => SHORTCUT_LABELS[other]);
        status.error = `与「${labels.join('、')}」的快捷键重复`;
        continue;
      }
      if (isSystemManagedMediaAccelerator(validation.accelerator)) {
        status.error =
          '媒体播放键由 Windows 系统媒体控制（SMTC）接管，请改用其他组合键';
        continue;
      }
      pending.push({ action, accelerator: validation.accelerator });
    }

    for (const { action, accelerator } of pending) {
      const status = statuses[action];
      try {
        const registered = this.registrar.register(accelerator, () => {
          this.handlers?.[action]?.();
        });
        if (registered) {
          status.registered = true;
          this.managed.add(accelerator);
        } else {
          status.error = '快捷键已被系统或其他应用占用';
        }
      } catch (error) {
        status.error = `快捷键注册失败：${errorMessage(error)}`;
      }
    }

    this.statuses = statuses;
    return cloneStatuses(statuses);
  }

  getStatuses(): ShortcutStatusMap {
    return cloneStatuses(this.statuses);
  }

  /**
   * Temporarily unregister every custom accelerator while the Settings Window
   * records a new key combination, so an already-bound shortcut cannot fire and
   * steal focus mid-recording. Call resume() + apply() to restore bindings.
   */
  suspend(): void {
    if (this.suspended) return;
    this.unregisterManaged();
    this.suspended = true;
  }

  resume(): void {
    this.suspended = false;
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  unregisterAll(): void {
    this.unregisterManaged();
    this.statuses = createEmptyStatuses();
    this.handlers = null;
  }

  dispose(): void {
    this.unregisterManaged();
    this.handlers = null;
    this.suspended = false;
  }

  private unregisterManaged(): void {
    for (const accelerator of this.managed) {
      try {
        this.registrar.unregister(accelerator);
      } catch {
        // Unregister should never crash shutdown/reconfiguration.
      }
    }
    this.managed.clear();
  }
}
