import type {
  AudioQuality,
  LyricsSettings,
  LyricsState,
  PlaybackState,
  Settings,
  ShortcutAction,
  ShortcutBindings,
  UpdateState,
  WindowBounds,
} from './types';
import { DEFAULT_AUDIO_QUALITY } from './audio-quality';

export const APP_NAME = 'MiguDesktop';
export const APP_ID = 'com.migudesktop.app';
export const APP_DESCRIPTION =
  'Windows desktop shell for Migu Music with tray lifecycle, Mini Player, system media controls and updates.';

export const HOME_URL = 'https://music.migu.cn/';

export const GITHUB_OWNER = 'luck9527c-eng';
export const GITHUB_REPO = 'MiguDesktop';
export const REPO_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;
export const RELEASES_PAGE_URL = `${REPO_URL}/releases`;
export const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;

export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_FILE_NAME = 'settings.json';
export const DEFAULT_AUDIO_QUALITY_SETTING: AudioQuality = DEFAULT_AUDIO_QUALITY;

export const DEFAULT_WINDOW_SIZE = { width: 1280, height: 800 } as const;
export const MIN_WINDOW_SIZE = { width: 900, height: 600 } as const;
export const MAX_WINDOW_SIZE = { width: 3840, height: 2160 } as const;
export const MINI_PLAYER_SIZE = { width: 340, height: 88 } as const;
export const MINI_PLAYER_MARGIN = 24;
export const LYRICS_WINDOW_SIZE = { width: 520, height: 116 } as const;
export const LYRICS_WINDOW_MIN_WIDTH = 420;
export const LYRICS_WINDOW_MAX_WIDTH = 1200;
export const LYRICS_BOTTOM_MARGIN = 28;
export const TASKBAR_LYRICS_WIDTH = 300;
export const TASKBAR_LYRICS_DEFAULT_HEIGHT = 48;
export const LYRICS_FONT_SIZE_MIN = 20;
export const LYRICS_FONT_SIZE_MAX = 44;
export const LYRICS_FONT_SIZE_DEFAULT = 28;
export const LYRICS_ACCENT_COLORS = [
  '#FF2E63',
  '#FFFFFF',
  '#38BDF8',
  '#FBBF24',
] as const;
export const DEFAULT_LYRICS_ACCENT_COLOR = LYRICS_ACCENT_COLORS[0];

export const UPDATE_CHECK_DELAY_MS = 5000;
export const UPDATE_REQUEST_TIMEOUT_MS = 10000;

export const SHORTCUT_ACTIONS = [
  'playPause',
  'previousTrack',
  'nextTrack',
  'toggleMiniPlayer',
  'toggleMainWindow',
  'toggleDesktopLyrics',
] as const satisfies readonly ShortcutAction[];

export const DEFAULT_ACCELERATORS: Readonly<ShortcutBindings> = {
  playPause: 'CommandOrControl+Alt+Space',
  previousTrack: 'CommandOrControl+Alt+Left',
  nextTrack: 'CommandOrControl+Alt+Right',
  toggleMiniPlayer: 'CommandOrControl+Alt+M',
  toggleMainWindow: 'CommandOrControl+Alt+H',
  toggleDesktopLyrics: 'CommandOrControl+Alt+L',
};

export const SHORTCUT_LABELS: Readonly<Record<ShortcutAction, string>> = {
  playPause: '播放 / 暂停',
  previousTrack: '上一首',
  nextTrack: '下一首',
  toggleMiniPlayer: '切换迷你播放器',
  toggleMainWindow: '显示 / 隐藏主窗口',
  toggleDesktopLyrics: '切换桌面歌词',
};

export const CLOSE_ACTION_LABELS = {
  'minimize-to-tray': '最小化到系统托盘',
  quit: '直接退出程序',
} as const;

export const DEFAULT_BOUNDS: Readonly<WindowBounds> = {
  x: null,
  y: null,
  width: DEFAULT_WINDOW_SIZE.width,
  height: DEFAULT_WINDOW_SIZE.height,
  isMaximized: false,
};

export const DEFAULT_SHORTCUT_BINDINGS: Readonly<ShortcutBindings> = {
  ...DEFAULT_ACCELERATORS,
};

export function createDefaultLyricsSettings(): LyricsSettings {
  return {
    visible: false,
    locked: false,
    surface: 'floating',
    mode: 'double',
    fontSize: LYRICS_FONT_SIZE_DEFAULT,
    accentColor: DEFAULT_LYRICS_ACCENT_COLOR,
    position: null,
    taskbarAlign: 'left',
    taskbarOffsetX: null,
  };
}

export function createDefaultSettings(): Settings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    closeAction: 'minimize-to-tray',
    bounds: { ...DEFAULT_BOUNDS },
    miniPlayerPosition: null,
    lyrics: createDefaultLyricsSettings(),
    audioQuality: DEFAULT_AUDIO_QUALITY,
    shortcuts: {
      enabled: true,
      bindings: { ...DEFAULT_ACCELERATORS },
    },
    launchAtStartup: false,
    autoCheckUpdates: true,
  };
}

export function cloneSettings(settings: Settings): Settings {
  return {
    schemaVersion: settings.schemaVersion,
    closeAction: settings.closeAction,
    bounds: { ...settings.bounds },
    miniPlayerPosition: settings.miniPlayerPosition
      ? { ...settings.miniPlayerPosition }
      : null,
    lyrics: {
      ...settings.lyrics,
      position: settings.lyrics.position ? { ...settings.lyrics.position } : null,
    },
    audioQuality: settings.audioQuality,
    shortcuts: {
      enabled: settings.shortcuts.enabled,
      bindings: { ...settings.shortcuts.bindings },
    },
    launchAtStartup: settings.launchAtStartup,
    autoCheckUpdates: settings.autoCheckUpdates,
  };
}

export function createIdleLyricsState(now = Date.now()): LyricsState {
  return {
    trackKey: '',
    title: '',
    artist: '',
    lrcUrl: '',
    status: 'idle',
    lines: [],
    updatedAt: now,
  };
}

export function createIdlePlaybackState(now = Date.now()): PlaybackState {
  return {
    title: '',
    artist: '',
    coverUrl: '',
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    canControl: false,
    updatedAt: now,
  };
}

export function createIdleUpdateState(currentVersion: string): UpdateState {
  return {
    status: 'idle',
    currentVersion,
    latestVersion: null,
    releaseNotes: '',
    releaseUrl: '',
    progressPercent: 0,
    errorMessage: '',
    checkedAt: null,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

const RASTER_DATA_IMAGE_PATTERN =
  /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);base64,/i;
const MAX_PAST_UPDATED_AT_SKEW_MS = 60_000;
const MAX_FUTURE_UPDATED_AT_SKEW_MS = 5_000;

function toNonNegativeNumber(value: unknown): number {
  let num: number;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    num = Number(trimmed);
  } else {
    return 0;
  }
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 1000) / 1000;
}

function sanitizeCoverUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw) return '';
  if (RASTER_DATA_IMAGE_PATTERN.test(raw)) {
    return raw.length <= 500_000 ? raw : '';
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Ignore malformed or relative artwork URLs.
  }
  return '';
}

export function sanitizePlaybackState(
  input: unknown,
  previous?: PlaybackState,
  now = Date.now(),
): PlaybackState {
  const base = previous ?? createIdlePlaybackState(now);
  if (!isRecord(input)) return { ...base, updatedAt: now };

  const duration = toNonNegativeNumber(input.duration);
  let currentTime = toNonNegativeNumber(input.currentTime);
  if (duration > 0) currentTime = Math.min(currentTime, duration);

  const rawUpdatedAt = input.updatedAt;
  const updatedAt =
    typeof rawUpdatedAt === 'number' &&
    Number.isFinite(rawUpdatedAt) &&
    rawUpdatedAt > 0 &&
    rawUpdatedAt >= now - MAX_PAST_UPDATED_AT_SKEW_MS &&
    rawUpdatedAt <= now + MAX_FUTURE_UPDATED_AT_SKEW_MS
      ? rawUpdatedAt
      : now;

  return {
    title: cleanText(input.title, 200),
    artist: cleanText(input.artist, 160),
    coverUrl: sanitizeCoverUrl(input.coverUrl),
    isPlaying: input.isPlaying === true,
    currentTime,
    duration,
    canControl: input.canControl === true,
    updatedAt,
  };
}
