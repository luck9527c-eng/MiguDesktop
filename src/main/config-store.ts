import fs from 'node:fs';
import path from 'node:path';
import {
  cloneSettings,
  createDefaultSettings,
  DEFAULT_ACCELERATORS,
  DEFAULT_LYRICS_ACCENT_COLOR,
  isRecord,
  LYRICS_FONT_SIZE_MAX,
  LYRICS_FONT_SIZE_MIN,
  MAX_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  SETTINGS_SCHEMA_VERSION,
  SHORTCUT_ACTIONS,
} from '../shared/defaults';
import type {
  CloseAction,
  LyricsSettings,
  ScreenPoint,
  Settings,
  ShortcutBindings,
  WindowBounds,
} from '../shared/types';
import { sanitizeAudioQuality } from '../shared/audio-quality';

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function finiteOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function sanitizeBounds(raw: unknown, defaults: WindowBounds): WindowBounds {
  if (!isRecord(raw)) return { ...defaults };
  const width = clampNumber(
    Math.round(finiteOrDefault(raw.width, defaults.width)),
    MIN_WINDOW_SIZE.width,
    MAX_WINDOW_SIZE.width,
  );
  const height = clampNumber(
    Math.round(finiteOrDefault(raw.height, defaults.height)),
    MIN_WINDOW_SIZE.height,
    MAX_WINDOW_SIZE.height,
  );
  const x =
    typeof raw.x === 'number' && Number.isFinite(raw.x) ? Math.round(raw.x) : null;
  const y =
    typeof raw.y === 'number' && Number.isFinite(raw.y) ? Math.round(raw.y) : null;
  return {
    x,
    y,
    width,
    height,
    isMaximized: raw.isMaximized === true,
  };
}

function sanitizeShortcuts(
  raw: unknown,
  defaults: Settings['shortcuts'],
): Settings['shortcuts'] {
  if (!isRecord(raw)) {
    return { enabled: defaults.enabled, bindings: { ...defaults.bindings } };
  }
  const rawBindings = isRecord(raw.bindings) ? raw.bindings : {};
  const bindings = {} as ShortcutBindings;
  for (const action of SHORTCUT_ACTIONS) {
    const candidate = rawBindings[action];
    if (typeof candidate === 'string') {
      // An explicitly empty string means "unassigned"; it must not silently
      // fall back to the default accelerator.
      bindings[action] = candidate.trim().slice(0, 80);
    } else {
      bindings[action] = defaults.bindings[action] ?? DEFAULT_ACCELERATORS[action];
    }
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    bindings,
  };
}

function sanitizeLyrics(
  raw: unknown,
  defaults: LyricsSettings,
): LyricsSettings {
  if (!isRecord(raw)) {
    return {
      ...defaults,
      position: defaults.position ? { ...defaults.position } : null,
    };
  }

  let position: ScreenPoint | null = null;
  if (
    isRecord(raw.position) &&
    typeof raw.position.x === 'number' &&
    Number.isFinite(raw.position.x) &&
    typeof raw.position.y === 'number' &&
    Number.isFinite(raw.position.y)
  ) {
    position = {
      x: Math.round(raw.position.x),
      y: Math.round(raw.position.y),
    };
  }

  const rawAccent =
    typeof raw.accentColor === 'string' ? raw.accentColor.trim() : '';
  const accentColor = /^#[0-9a-fA-F]{6}$/.test(rawAccent)
    ? rawAccent.toUpperCase()
    : DEFAULT_LYRICS_ACCENT_COLOR;

  const taskbarOffsetX =
    typeof raw.taskbarOffsetX === 'number' && Number.isFinite(raw.taskbarOffsetX)
      ? Math.round(raw.taskbarOffsetX)
      : null;

  return {
    visible:
      typeof raw.visible === 'boolean' ? raw.visible : defaults.visible,
    locked: typeof raw.locked === 'boolean' ? raw.locked : defaults.locked,
    surface:
      raw.surface === 'taskbar' || raw.surface === 'floating'
        ? raw.surface
        : defaults.surface,
    mode:
      raw.mode === 'single' || raw.mode === 'double' ? raw.mode : defaults.mode,
    fontSize: clampNumber(
      Math.round(finiteOrDefault(raw.fontSize, defaults.fontSize)),
      LYRICS_FONT_SIZE_MIN,
      LYRICS_FONT_SIZE_MAX,
    ),
    accentColor,
    position,
    taskbarAlign:
      raw.taskbarAlign === 'right' || raw.taskbarAlign === 'left'
        ? raw.taskbarAlign
        : defaults.taskbarAlign,
    taskbarOffsetX,
  };
}

/**
 * Coerce arbitrary JSON into a valid, complete Settings object. Unknown keys are
 * dropped and invalid values fall back to defaults.
 */
export function sanitizeSettings(raw: unknown): Settings {
  const defaults = createDefaultSettings();
  if (!isRecord(raw)) return defaults;

  const closeAction: CloseAction =
    raw.closeAction === 'quit' || raw.closeAction === 'minimize-to-tray'
      ? raw.closeAction
      : defaults.closeAction;

  let miniPlayerPosition = defaults.miniPlayerPosition;
  if (
    isRecord(raw.miniPlayerPosition) &&
    typeof raw.miniPlayerPosition.x === 'number' &&
    Number.isFinite(raw.miniPlayerPosition.x) &&
    typeof raw.miniPlayerPosition.y === 'number' &&
    Number.isFinite(raw.miniPlayerPosition.y)
  ) {
    miniPlayerPosition = {
      x: Math.round(raw.miniPlayerPosition.x),
      y: Math.round(raw.miniPlayerPosition.y),
    };
  }

  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    closeAction,
    bounds: sanitizeBounds(raw.bounds, defaults.bounds),
    miniPlayerPosition,
    lyrics: sanitizeLyrics(raw.lyrics, defaults.lyrics),
    audioQuality: sanitizeAudioQuality(raw.audioQuality),
    shortcuts: sanitizeShortcuts(raw.shortcuts, defaults.shortcuts),
    launchAtStartup:
      typeof raw.launchAtStartup === 'boolean'
        ? raw.launchAtStartup
        : defaults.launchAtStartup,
    autoCheckUpdates:
      typeof raw.autoCheckUpdates === 'boolean'
        ? raw.autoCheckUpdates
        : defaults.autoCheckUpdates,
  };
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Atomics.wait is unavailable only in unusual environments; skipping the
    // short retry delay is harmless.
  }
}

function renameWithRetry(from: string, to: string): void {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (
        attempt === 3 ||
        (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')
      ) {
        throw error;
      }
      sleepSync(20 * (attempt + 1));
    }
  }
  throw lastError;
}

/**
 * Persist a file atomically: write a unique sibling temp file, fsync it, then
 * rename it over the target. A crash can never leave a half-written settings.
 */
export function writeFileAtomic(
  filePath: string,
  contents: string | Uint8Array,
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, contents, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameWithRetry(tempPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures while cleaning up.
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Temp file may already have been renamed or never created.
    }
    throw error;
  }
}

export class ConfigStore {
  private cached: Settings;

  constructor(private readonly filePath: string) {
    this.cached = createDefaultSettings();
  }

  getFilePath(): string {
    return this.filePath;
  }

  /**
   * Load settings from disk. Missing or corrupt files are replaced with safe
   * defaults instead of crashing the app.
   */
  load(): Settings {
    let shouldPersistDefaults = false;
    try {
      const rawText = fs.readFileSync(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      if (!isRecord(parsed)) shouldPersistDefaults = true;
      this.cached = sanitizeSettings(parsed);
      if (shouldPersistDefaults) {
        try {
          this.persist(this.cached);
        } catch (error) {
          console.warn('[MiguDesktop] Failed to rewrite invalid settings:', error);
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      this.cached = createDefaultSettings();
      if (code === 'ENOENT' || error instanceof SyntaxError) {
        try {
          this.persist(this.cached);
        } catch (persistError) {
          console.warn(
            '[MiguDesktop] Failed to create default settings:',
            persistError,
          );
        }
      } else {
        console.warn('[MiguDesktop] Failed to read settings:', error);
      }
    }
    return this.get();
  }

  get(): Settings {
    return cloneSettings(this.cached);
  }

  set(next: Settings): Settings {
    const sanitized = sanitizeSettings(next);
    this.persist(sanitized);
    this.cached = sanitized;
    return this.get();
  }

  update(updater: (current: Settings) => Settings): Settings {
    return this.set(updater(this.get()));
  }

  private persist(settings: Settings): void {
    writeFileAtomic(this.filePath, `${JSON.stringify(settings, null, 2)}\n`);
  }
}
