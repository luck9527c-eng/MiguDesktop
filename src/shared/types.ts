export type CloseAction = 'minimize-to-tray' | 'quit';

export type ShortcutAction =
  | 'playPause'
  | 'previousTrack'
  | 'nextTrack'
  | 'toggleMiniPlayer'
  | 'toggleMainWindow'
  | 'toggleDesktopLyrics';

export type ShortcutBindings = Record<ShortcutAction, string>;

export interface ShortcutConfig {
  enabled: boolean;
  bindings: ShortcutBindings;
}

export interface ShortcutStatus {
  accelerator: string;
  registered: boolean;
  error?: string;
}

export type ShortcutStatusMap = Record<ShortcutAction, ShortcutStatus>;

export interface WindowBounds {
  x: number | null;
  y: number | null;
  width: number;
  height: number;
  isMaximized: boolean;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export type LyricsMode = 'double' | 'single';
export type LyricsSurface = 'floating' | 'taskbar';
export type TaskbarLyricsAlign = 'left' | 'right';
export type TaskbarTheme = 'light' | 'dark';
export type AudioQuality = 'PQ' | 'HQ' | 'SQ' | 'ZQ24';

export interface LyricsSettings {
  visible: boolean;
  locked: boolean;
  surface: LyricsSurface;
  mode: LyricsMode;
  fontSize: number;
  accentColor: string;
  position: ScreenPoint | null;
  taskbarAlign: TaskbarLyricsAlign;
  taskbarOffsetX: number | null;
}

export interface Settings {
  schemaVersion: number;
  closeAction: CloseAction;
  bounds: WindowBounds;
  miniPlayerPosition: ScreenPoint | null;
  lyrics: LyricsSettings;
  audioQuality: AudioQuality;
  shortcuts: ShortcutConfig;
  launchAtStartup: boolean;
  autoCheckUpdates: boolean;
}

export interface PlaybackState {
  title: string;
  artist: string;
  coverUrl: string;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  canControl: boolean;
  updatedAt: number;
}

export interface LyricLine {
  time: number;
  text: string;
}

export type LyricsStatus = 'idle' | 'loading' | 'ready' | 'empty';

export interface LyricsState {
  trackKey: string;
  title: string;
  artist: string;
  lrcUrl: string;
  status: LyricsStatus;
  lines: LyricLine[];
  updatedAt: number;
}

export type LyricsCommand =
  | 'previous'
  | 'playPause'
  | 'next'
  | 'fontDown'
  | 'fontUp'
  | 'toggleMode'
  | 'toggleSurface'
  | 'lock'
  | 'close';

export interface LyricsSnapshot {
  lyrics: LyricsState;
  playback: PlaybackState;
  settings: LyricsSettings;
  taskbarTheme?: TaskbarTheme | null;
}

export interface BridgeLyricsPayload {
  trackKey: string;
  title: string;
  artist: string;
  songId?: string;
  lrcUrl: string;
  rawLrc: string;
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  releaseNotes: string;
  releaseUrl: string;
  progressPercent: number;
  errorMessage: string;
  checkedAt: number | null;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  isPackaged: boolean;
  repoUrl: string;
  electronVersion: string;
}

export interface StartupApplyResult {
  supported: boolean;
  applied: boolean;
  message: string;
}

export interface StartupResult extends StartupApplyResult {
  settings: Settings;
}

export interface ApplyWindowSizeResult {
  ok: boolean;
  settings: Settings;
  bounds: WindowBounds;
  error?: string;
}

export interface ShortcutUpdateResult {
  settings: Settings;
  statuses: ShortcutStatusMap;
  status?: ShortcutStatus;
}

export interface ClearWebDataResult {
  success: boolean;
  error?: string;
}

export type PlayerCommand =
  | { action: 'playPause' }
  | { action: 'previousTrack' }
  | { action: 'nextTrack' }
  | { action: 'seek'; time: number };

export interface NavigationState {
  canGoBack: boolean;
  canGoForward: boolean;
}
