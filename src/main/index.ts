import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  globalShortcut,
  safeStorage,
  session,
  shell,
} from 'electron';
import {
  APP_ID,
  APP_NAME,
  DEFAULT_ACCELERATORS,
  LYRICS_FONT_SIZE_MAX,
  LYRICS_FONT_SIZE_MIN,
  REPO_URL,
  SETTINGS_FILE_NAME,
  UPDATE_CHECK_DELAY_MS,
  cloneSettings,
  createIdleLyricsState,
  createIdlePlaybackState,
  isRecord,
  sanitizePlaybackState,
} from '../shared/defaults';
import { IPC } from '../shared/ipc';
import { parseLrc } from '../shared/lrc-parser';
import type {
  AudioQuality,
  AppInfo,
  LyricLine,
  LyricsCommand,
  LyricsSettings,
  LyricsSnapshot,
  LyricsState,
  PlaybackState,
  PlayerCommand,
  ScreenPoint,
  Settings,
  ShortcutStatusMap,
  StartupResult,
  WindowBounds,
} from '../shared/types';
import { sanitizeAudioQuality } from '../shared/audio-quality';
import {
  isAllowedMainWindowPermission,
  isBridgeLyricsTitleMatch,
  MAX_LYRICS_BYTES,
  MAX_LYRICS_RAW_BYTES,
  normalizeMiguLyricsUrl,
  readResponseTextWithLimit,
  resolveMiguLyricsRedirectUrl,
  type LimitedResponseLike,
} from '../shared/security-policy';
import { AuthManager, CLEAR_PAC_MTOKEN_URL_PATTERN } from './auth-manager';
import { createAuthLoginWindow } from './auth-login-window';
import { ConfigStore, sanitizeSettings } from './config-store';
import {
  AUTH_CREDENTIALS_FILE_NAME,
  CredentialStore,
} from './credential-store';
import { registerIpcHandlers, type IpcRuntime } from './ipc-handlers';
import {
  planLyricsWindowSync,
  type LyricsWindowSyncPlan,
} from './lyrics-sync';
import { resolveMiguLyricsUrlFallback } from './lyrics-lookup';
import { LyricsWindowController } from './lyrics-window';
import { MainWindowController } from './main-window';
import { MiniPlayerController } from './mini-player-window';
import { SettingsWindowController } from './settings-window';
import { ShortcutManager } from './shortcut-manager';
import { StartupManager, type StartupAppLike } from './startup-manager';
import { TrayManager, type SurfaceMode } from './tray-manager';
import { UpdaterManager } from './updater-manager';
import { getErrorMessage, summarizeReleaseNotes } from './updater-utils';
import { validateRequestedWindowSize } from './window-bounds';

function cleanUserAgent(userAgent: string): string {
  return userAgent
    .replace(/\s+(?:Electron|MiguDesktop)\/\S+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Prevent Chromium's NativeWinOcclusionTracker from hiding the lyrics
// window's Chrome_RenderWidgetHostHWND (vis=False) when the Windows 11 Start
// Menu temporarily covers the taskbar strip, which would permanently break
// mouse clicks and horizontal dragging even after the strip re-surfaces.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

let quitting = false;
let secondInstanceHandler: (() => void) | null = null;
let secondInstancePending = false;

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (secondInstanceHandler) secondInstanceHandler();
    else secondInstancePending = true;
  });

  // Tray application: closing/hiding every window must not terminate the app.
  app.on('window-all-closed', () => {
    // Intentionally empty; exit happens only through quitApp() / app.quit().
  });

  app
    .whenReady()
    .then(bootstrap)
    .catch((error: unknown) => {
      console.error('[MiguDesktop] Fatal startup error:', error);
      try {
        dialog.showErrorBox(
          `${APP_NAME} 启动失败`,
          getErrorMessage(error, '未知启动错误'),
        );
      } catch {
        // Ignore dialog failures in headless sessions.
      }
      app.exit(1);
    });
}

async function bootstrap(): Promise<void> {
  quitting = false;
  app.setAppUserModelId(APP_ID);
  Menu.setApplicationMenu(null);
  const appSession = session.defaultSession;
  // Default-deny all renderer permission requests. Only low-risk capabilities
  // needed by the official v5 SPA are allowed, and only when both the top-level
  // WebContents URL and the requesting frame URL are https://music.migu.cn.
  appSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      try {
        const allowed = isAllowedMainWindowPermission(
          permission,
          details?.requestingUrl,
          webContents?.getURL(),
        );
        callback(allowed);
      } catch {
        callback(false);
      }
    },
  );
  appSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      try {
        const requestingUrl = details?.requestingUrl || requestingOrigin;
        return isAllowedMainWindowPermission(
          permission,
          requestingUrl,
          webContents?.getURL(),
        );
      } catch {
        return false;
      }
    },
  );
  app.on('browser-window-created', (_event, window: BrowserWindow) => {
    // Calling setMenu(null) on a frameless transparent window on Windows can
    // cause DWM to repaint a ghost native caption bar; Menu.setApplicationMenu(null)
    // already ensures no menu bar exists anywhere.
    if (window.title) {
      window.setMenu(null);
    }
    // Windows shutdown/logoff can arrive first as a close query that the user
    // may still cancel (`query-session-end`), and later as the final
    // `session-end`. Only flush pending state on `query-session-end`, reserving
    // full teardown (`quitting = true`, disposing tray/shortcuts/auth) for
    // `session-end`, `before-quit`, and `will-quit`.
    window.on('query-session-end', handleQuerySessionEnd);
    window.on('session-end', handleSessionShutdown);
  });

  let userAgent = app.userAgentFallback;
  try {
    userAgent = cleanUserAgent(app.userAgentFallback);
    app.userAgentFallback = userAgent;
  } catch {
    userAgent = cleanUserAgent(app.userAgentFallback);
  }
  session.defaultSession.setUserAgent(userAgent);

  const distRoot = path.join(__dirname, '..');
  const assetsDir = path.join(distRoot, 'assets');
  const preloadDir = path.join(distRoot, 'preload');
  const rendererDir = path.join(distRoot, 'renderer');

  const configStore = new ConfigStore(
    path.join(app.getPath('userData'), SETTINGS_FILE_NAME),
  );
  const credentialStore = new CredentialStore({
    filePath: path.join(app.getPath('userData'), AUTH_CREDENTIALS_FILE_NAME),
    safeStorage,
  });
  let settings: Settings = configStore.load();
  let playbackState: PlaybackState = createIdlePlaybackState();
  let lyricsState: LyricsState = createIdleLyricsState();
  let lyricsRequestSeq = 0;
  let lastBridgeLyricsKey = '';
  let lastSyncedLyricsSettings: LyricsSettings | null = null;
  const lyricsLinesCache = new Map<string, LyricLine[]>();
  const lyricsFetchInFlight = new Map<string, Promise<LyricLine[]>>();
  const lyricsLookupCache = new Map<string, string>();
  let activeMode: SurfaceMode = 'main';

  let mainWindowController!: MainWindowController;
  let miniPlayerController!: MiniPlayerController;
  let lyricsWindowController: LyricsWindowController | null = null;
  let settingsWindowController!: SettingsWindowController;
  let trayManager!: TrayManager;
  let shortcutManager!: ShortcutManager;
  let updaterManager!: UpdaterManager;
  let startupManager!: StartupManager;
  let authManager: AuthManager | null = null;
  let shutdownPrepared = false;

  function flushPendingState(): void {
    try {
      mainWindowController?.flushPendingBounds();
    } catch {
      // Ignore bounds flush failures during shutdown.
    }
    try {
      miniPlayerController?.flushPendingPosition();
    } catch {
      // Ignore position flush failures during shutdown.
    }
    try {
      lyricsWindowController?.flushPendingPosition();
    } catch {
      // Ignore position flush failures during shutdown.
    }
    try {
      void appSession.cookies.flushStore().catch(() => undefined);
    } catch {
      // Ignore cookie flush failures during shutdown.
    }
  }

  function handleQuerySessionEnd(): void {
    flushPendingState();
  }

  function handleSessionShutdown(): void {
    prepareForShutdown();
  }

  function prepareForShutdown(): void {
    quitting = true;
    flushPendingState();
    if (shutdownPrepared) return;
    shutdownPrepared = true;
    try {
      authManager?.dispose();
    } catch {
      // Ignore auth manager disposal failures during shutdown.
    }
    try {
      shortcutManager?.dispose();
    } catch {
      // Ignore shortcut disposal failures during shutdown.
    }
    try {
      trayManager?.destroy();
    } catch {
      // Ignore tray disposal failures during shutdown.
    }
    try {
      lyricsWindowController?.disposeTaskbarIntegration();
    } catch {
      // Ignore Win32 hook disposal failures during shutdown.
    }
  }

  const persistSettings = (
    next: Settings,
    options: { selfPositionWrite?: boolean } = {},
  ): Settings => {
    const previousAudioQuality = settings.audioQuality;
    try {
      settings = configStore.set(next);
    } catch (error) {
      console.error('[MiguDesktop] Failed to persist settings:', error);
      settings = sanitizeSettings(next);
    }
    settingsWindowController?.send(
      IPC.EventSettingsChanged,
      cloneSettings(settings),
    );
    if (settings.audioQuality !== previousAudioQuality) {
      mainWindowController?.sendAudioQuality(settings.audioQuality);
    }
    trayManager?.refresh();
    syncLyricsWindowState(options);
    return cloneSettings(settings);
  };

  const sendPlayerCommand = (command: PlayerCommand): void => {
    mainWindowController?.sendPlayerCommand(command);
  };

  const applyPlaybackUpdate = (next: PlaybackState): void => {
    playbackState = next;
    mainWindowController?.updateThumbar(next);
    miniPlayerController?.sendPlayback(next);
    lyricsWindowController?.sendPlayback(next);
    trayManager?.refresh();
  };

  function cloneLyricsSettings(lyrics: LyricsSettings): LyricsSettings {
    return {
      visible: lyrics.visible,
      locked: lyrics.locked,
      surface: lyrics.surface,
      mode: lyrics.mode,
      fontSize: lyrics.fontSize,
      accentColor: lyrics.accentColor,
      position: lyrics.position ? { ...lyrics.position } : null,
      taskbarAlign: lyrics.taskbarAlign,
      taskbarOffsetX: lyrics.taskbarOffsetX,
    };
  }

  function cloneLyricsState(state: LyricsState): LyricsState {
    return {
      ...state,
      lines: state.lines.map((line) => ({ ...line })),
    };
  }

  function setLyricsState(next: LyricsState): void {
    lyricsState = cloneLyricsState(next);
    lyricsWindowController?.sendLyricsState(lyricsState);
  }

  function applyLyricsWindowSyncPlan(plan: LyricsWindowSyncPlan): void {
    if (plan.skip || !lyricsWindowController) return;
    if (plan.setLocked) {
      lyricsWindowController.setLocked(settings.lyrics.locked);
    }
    if (plan.layoutAction === 'show') {
      lyricsWindowController.show();
    } else if (plan.layoutAction === 'sync') {
      lyricsWindowController.syncLayout();
    } else if (plan.layoutAction === 'hide') {
      lyricsWindowController.hide();
    }
    // Push after layout so a hidden-but-reused window becomes visible before
    // send* runs; the controller intentionally drops IPC while hidden.
    if (plan.sendSettings) {
      lyricsWindowController.sendSettings(cloneLyricsSettings(settings.lyrics));
    }
    if (plan.resendLyricsState) {
      lyricsWindowController.sendLyricsState(cloneLyricsState(lyricsState));
    }
    if (plan.resendPlayback) {
      lyricsWindowController.sendPlayback({ ...playbackState });
    }
  }

  function syncLyricsWindowState(
    options: { selfPositionWrite?: boolean } = {},
  ): void {
    if (!lyricsWindowController) {
      mainWindowController?.sendLyricsVisibility(settings.lyrics.visible);
      return;
    }
    const plan = planLyricsWindowSync({
      previous: lastSyncedLyricsSettings,
      next: settings.lyrics,
      windowExists: lyricsWindowController.getWebContents() !== null,
      windowVisible: lyricsWindowController.isVisible(),
      selfPositionWrite: options.selfPositionWrite === true,
    });
    if (plan.skip && !plan.updateSyncedSettings) return;
    applyLyricsWindowSyncPlan(plan);
    if (plan.updateSyncedSettings) {
      lastSyncedLyricsSettings = cloneLyricsSettings(settings.lyrics);
    }
    if (plan.updateMainVisibility) {
      mainWindowController?.sendLyricsVisibility(settings.lyrics.visible);
    }
  }

  function updateLyricsSettings(
    patch: Partial<LyricsSettings>,
    allowPosition = false,
    options: { selfPositionWrite?: boolean } = {},
  ): Settings {
    if (!isRecord(patch)) return cloneSettings(settings);
    const nextLyrics: LyricsSettings = { ...settings.lyrics };
    if (typeof patch.visible === 'boolean') nextLyrics.visible = patch.visible;
    if (typeof patch.locked === 'boolean') nextLyrics.locked = patch.locked;
    if (patch.surface === 'floating' || patch.surface === 'taskbar') {
      nextLyrics.surface = patch.surface;
    }
    if (patch.mode === 'single' || patch.mode === 'double') {
      nextLyrics.mode = patch.mode;
    }
    if (patch.taskbarAlign === 'left' || patch.taskbarAlign === 'right') {
      if (patch.taskbarAlign !== settings.lyrics.taskbarAlign) {
        nextLyrics.taskbarOffsetX = null;
      }
      nextLyrics.taskbarAlign = patch.taskbarAlign;
    }
    if (patch.taskbarOffsetX === null) {
      nextLyrics.taskbarOffsetX = null;
    } else if (
      typeof patch.taskbarOffsetX === 'number' &&
      Number.isFinite(patch.taskbarOffsetX)
    ) {
      nextLyrics.taskbarOffsetX = Math.round(patch.taskbarOffsetX);
    }
    if (typeof patch.fontSize === 'number' && Number.isFinite(patch.fontSize)) {
      nextLyrics.fontSize = Math.min(
        LYRICS_FONT_SIZE_MAX,
        Math.max(LYRICS_FONT_SIZE_MIN, Math.round(patch.fontSize)),
      );
    }
    if (typeof patch.accentColor === 'string') {
      const normalizedAccent = patch.accentColor.trim().toUpperCase();
      if (/^#[0-9A-F]{6}$/.test(normalizedAccent)) {
        nextLyrics.accentColor = normalizedAccent;
      }
    }
    if (allowPosition) {
      if (patch.position === null) {
        nextLyrics.position = null;
      } else if (
        isRecord(patch.position) &&
        typeof patch.position.x === 'number' &&
        Number.isFinite(patch.position.x) &&
        typeof patch.position.y === 'number' &&
        Number.isFinite(patch.position.y)
      ) {
        nextLyrics.position = {
          x: Math.round(patch.position.x),
          y: Math.round(patch.position.y),
        };
      }
    }
    const positionSame =
      !nextLyrics.position && !settings.lyrics.position
        ? true
        : !!nextLyrics.position &&
          !!settings.lyrics.position &&
          nextLyrics.position.x === settings.lyrics.position.x &&
          nextLyrics.position.y === settings.lyrics.position.y;
    if (
      nextLyrics.visible === settings.lyrics.visible &&
      nextLyrics.locked === settings.lyrics.locked &&
      nextLyrics.surface === settings.lyrics.surface &&
      nextLyrics.mode === settings.lyrics.mode &&
      nextLyrics.fontSize === settings.lyrics.fontSize &&
      nextLyrics.accentColor === settings.lyrics.accentColor &&
      nextLyrics.taskbarAlign === settings.lyrics.taskbarAlign &&
      nextLyrics.taskbarOffsetX === settings.lyrics.taskbarOffsetX &&
      positionSame
    ) {
      return cloneSettings(settings);
    }
    return persistSettings({ ...settings, lyrics: nextLyrics }, options);
  }

  function toggleDesktopLyricsVisibility(): void {
    updateLyricsSettings({ visible: !settings.lyrics.visible });
  }

  function fetchLyricsLines(lrcUrl: string): Promise<LyricLine[]> {
    const normalizedUrl = normalizeMiguLyricsUrl(lrcUrl);
    if (!normalizedUrl) {
      return Promise.reject(new Error('Invalid Migu lyrics URL'));
    }
    const cacheKey = normalizedUrl;
    const cached = lyricsLinesCache.get(cacheKey);
    if (cached) return Promise.resolve(cached.map((line) => ({ ...line })));
    const inFlight = lyricsFetchInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const task = (async (): Promise<LyricLine[]> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        let currentUrl = normalizedUrl;
        let response: Response | null = null;
        for (let redirectCount = 0; ; redirectCount += 1) {
          const candidate = await appSession.fetch(currentUrl, {
            method: 'GET',
            signal: controller.signal,
            redirect: 'manual',
            credentials: 'omit',
            headers: { Accept: 'text/plain, */*' },
          });
          if ([301, 302, 303, 307, 308].includes(candidate.status)) {
            const nextUrl = resolveMiguLyricsRedirectUrl(
              currentUrl,
              candidate.headers.get('location'),
              redirectCount,
            );
            if (!nextUrl) {
              try {
                await candidate.body?.cancel();
              } catch {
                // Ignore redirect body cleanup failures.
              }
              throw new Error(
                'Lyrics redirect target is not an allowed HTTPS Migu URL',
              );
            }
            try {
              await candidate.body?.cancel();
            } catch {
              // Ignore redirect body cleanup failures.
            }
            currentUrl = nextUrl;
            continue;
          }
          response = candidate;
          break;
        }
        if (!response.ok) {
          throw new Error(`Lyrics request failed with HTTP ${response.status}`);
        }
        if (response.url && !normalizeMiguLyricsUrl(response.url)) {
          throw new Error('Lyrics response URL is not an allowed HTTPS Migu URL');
        }
        const text = await readResponseTextWithLimit(
          response as unknown as LimitedResponseLike,
          MAX_LYRICS_BYTES,
        );
        const lines = parseLrc(text);
        lyricsLinesCache.set(cacheKey, lines);
        if (lyricsLinesCache.size > 60) {
          const oldest = lyricsLinesCache.keys().next().value;
          if (typeof oldest === 'string') lyricsLinesCache.delete(oldest);
        }
        return lines.map((line) => ({ ...line }));
      } finally {
        clearTimeout(timer);
      }
    })();

    const tracked = task.finally(() => {
      lyricsFetchInFlight.delete(cacheKey);
    });
    lyricsFetchInFlight.set(cacheKey, tracked);
    return tracked;
  }

  function handleBridgeLyrics(raw: unknown): void {
    if (!isRecord(raw)) return;
    const title =
      typeof raw.title === 'string'
        ? raw.title.replace(/\s+/g, ' ').trim().slice(0, 200)
        : '';
    const artist =
      typeof raw.artist === 'string'
        ? raw.artist.replace(/\s+/g, ' ').trim().slice(0, 160)
        : '';
    const rawTrackKey =
      typeof raw.trackKey === 'string' ? raw.trackKey.trim().slice(0, 300) : '';
    if (!title && !rawTrackKey) {
      lastBridgeLyricsKey = '';
      lyricsRequestSeq += 1;
      setLyricsState(createIdleLyricsState());
      return;
    }
    if (!title || !isBridgeLyricsTitleMatch(title, playbackState.title)) {
      // Only lyrics for the track that is actually playing may update state or
      // trigger a network fetch. Normalize/sanitize messages for the previous
      // track are dropped (the main window state update precedes lyrics IPC).
      return;
    }
    const trackKey = `${title}\u0001${artist}`;

    const lrcUrl = normalizeMiguLyricsUrl(raw.lrcUrl);
    const songId =
      typeof raw.songId === 'string'
        ? raw.songId.trim().slice(0, 64)
        : '';
    const rawLrcCandidate =
      typeof raw.rawLrc === 'string' ? raw.rawLrc : '';
    if (rawLrcCandidate.trim() && !lrcUrl) {
      // Never accept unsourced raw lyric text; it must be paired with a
      // validated https://*.migu.cn URL.
      return;
    }
    const rawLrc = lrcUrl
      ? rawLrcCandidate.slice(0, MAX_LYRICS_RAW_BYTES)
      : '';
    const signature = [trackKey, title, artist, songId, lrcUrl, rawLrc].join('\u0001');
    if (signature === lastBridgeLyricsKey) return;
    lastBridgeLyricsKey = signature;
    const requestId = ++lyricsRequestSeq;

    const loadLinesFromUrl = (resolvedUrl: string): void => {
      const cached = lyricsLinesCache.get(resolvedUrl);
      if (cached) {
        setLyricsState({
          trackKey,
          title,
          artist,
          lrcUrl: resolvedUrl,
          status: cached.length > 0 ? 'ready' : 'empty',
          lines: cached.map((line) => ({ ...line })),
          updatedAt: Date.now(),
        });
        return;
      }
      setLyricsState({
        trackKey,
        title,
        artist,
        lrcUrl: resolvedUrl,
        status: 'loading',
        lines: [],
        updatedAt: Date.now(),
      });
      void fetchLyricsLines(resolvedUrl)
        .then((lines) => {
          if (requestId !== lyricsRequestSeq) return;
          if (
            lyricsState.trackKey !== trackKey ||
            lyricsState.lrcUrl !== resolvedUrl
          ) {
            return;
          }
          setLyricsState({
            trackKey,
            title,
            artist,
            lrcUrl: resolvedUrl,
            status: lines.length > 0 ? 'ready' : 'empty',
            lines,
            updatedAt: Date.now(),
          });
        })
        .catch((error: unknown) => {
          if (requestId !== lyricsRequestSeq) return;
          lastBridgeLyricsKey = '';
          if (
            lyricsState.trackKey !== trackKey ||
            lyricsState.lrcUrl !== resolvedUrl
          ) {
            return;
          }
          console.warn('[MiguDesktop] Failed to fetch Migu lyrics:', error);
          setLyricsState({
            trackKey,
            title,
            artist,
            lrcUrl: resolvedUrl,
            status: 'empty',
            lines: [],
            updatedAt: Date.now(),
          });
        });
    };

    if (rawLrc.trim()) {
      const lines = parseLrc(rawLrc);
      setLyricsState({
        trackKey,
        title,
        artist,
        lrcUrl,
        status: lines.length > 0 ? 'ready' : 'empty',
        lines,
        updatedAt: Date.now(),
      });
      return;
    }

    if (lrcUrl) {
      loadLinesFromUrl(lrcUrl);
      return;
    }

    const lookupCacheKey = `${trackKey}\u0001${songId}`;
    if (lyricsLookupCache.has(lookupCacheKey)) {
      const cachedUrl = lyricsLookupCache.get(lookupCacheKey) ?? '';
      if (cachedUrl) {
        loadLinesFromUrl(cachedUrl);
        return;
      }
      setLyricsState({
        trackKey,
        title,
        artist,
        lrcUrl: '',
        status: 'empty',
        lines: [],
        updatedAt: Date.now(),
      });
      return;
    }

    setLyricsState({
      trackKey,
      title,
      artist,
      lrcUrl: '',
      status: 'loading',
      lines: [],
      updatedAt: Date.now(),
    });
    void resolveMiguLyricsUrlFallback({
      title,
      artist,
      songId: songId || undefined,
      fetch: (url, init) => appSession.fetch(url, init),
    })
      .then((fallbackUrl) => {
        if (requestId !== lyricsRequestSeq) return;
        if (lyricsState.trackKey !== trackKey) return;
        if (fallbackUrl) {
          lyricsLookupCache.set(lookupCacheKey, fallbackUrl);
          if (lyricsLookupCache.size > 120) {
            const oldest = lyricsLookupCache.keys().next().value;
            if (typeof oldest === 'string') lyricsLookupCache.delete(oldest);
          }
          loadLinesFromUrl(fallbackUrl);
          return;
        }
        setLyricsState({
          trackKey,
          title,
          artist,
          lrcUrl: '',
          status: 'empty',
          lines: [],
          updatedAt: Date.now(),
        });
      })
      .catch(() => {
        if (requestId !== lyricsRequestSeq) return;
        lastBridgeLyricsKey = '';
        if (lyricsState.trackKey !== trackKey) return;
        setLyricsState({
          trackKey,
          title,
          artist,
          lrcUrl: '',
          status: 'empty',
          lines: [],
          updatedAt: Date.now(),
        });
      });
  }

  function enterMiniMode(): void {
    activeMode = 'mini';
    mainWindowController.hideForMini();
    miniPlayerController.show();
    trayManager.refresh();
  }

  function restoreMainFromMini(): void {
    activeMode = 'main';
    miniPlayerController.hide();
    mainWindowController.showAndFocus();
    trayManager.refresh();
  }

  function toggleMiniPlayerMode(): void {
    if (activeMode === 'mini') restoreMainFromMini();
    else enterMiniMode();
  }

  function showMainWindow(): void {
    if (activeMode === 'mini') {
      restoreMainFromMini();
      return;
    }
    mainWindowController.showAndFocus();
    trayManager.refresh();
  }

  function toggleMainWindowVisibility(): void {
    if (activeMode === 'mini') {
      restoreMainFromMini();
      return;
    }
    if (mainWindowController.isVisible() && !mainWindowController.isMinimized()) {
      mainWindowController.hideToTray();
    } else {
      mainWindowController.showAndFocus();
    }
  }

  function toggleActiveSurfaceFromTray(): void {
    if (activeMode === 'mini') {
      miniPlayerController.toggle();
      return;
    }
    if (mainWindowController.isVisible() && !mainWindowController.isMinimized()) {
      mainWindowController.hideToTray();
    } else {
      mainWindowController.showAndFocus();
    }
  }

  function quitApp(): void {
    if (quitting) return;
    prepareForShutdown();
    app.quit();
  }

  function handleSecondInstance(): void {
    if (activeMode === 'mini' && miniPlayerController.isVisible()) {
      miniPlayerController.focusOrShow();
      return;
    }
    if (activeMode === 'mini') {
      restoreMainFromMini();
      return;
    }
    mainWindowController.showAndFocus();
  }

  function applyShortcuts(): ShortcutStatusMap {
    const statuses = shortcutManager.apply(settings.shortcuts, {
      playPause: () => sendPlayerCommand({ action: 'playPause' }),
      previousTrack: () => sendPlayerCommand({ action: 'previousTrack' }),
      nextTrack: () => sendPlayerCommand({ action: 'nextTrack' }),
      toggleMiniPlayer: () => toggleMiniPlayerMode(),
      toggleMainWindow: () => toggleMainWindowVisibility(),
      toggleDesktopLyrics: () => toggleDesktopLyricsVisibility(),
    });
    settingsWindowController.send(IPC.EventShortcutStatuses, statuses);
    return statuses;
  }

  function openSettingsWindow(): void {
    settingsWindowController.show();
  }

  function openSettingsAndCheckUpdates(): void {
    settingsWindowController.show();
    void updaterManager.check().catch((error: unknown) => {
      console.warn('[MiguDesktop] Manual update check failed:', error);
    });
  }

  async function runAutomaticUpdateCheck(): Promise<void> {
    if (quitting) return;
    const state = await updaterManager.check();
    if (quitting || state.status !== 'available') return;
    if (settingsWindowController.isVisible()) return;

    const response = await dialog
      .showMessageBox({
        type: 'info',
        title: '发现新版本',
        message: `发现新版本 v${state.latestVersion ?? ''}`,
        detail: `当前版本 v${app.getVersion()}。\n\n${summarizeReleaseNotes(
          state.releaseNotes,
          600,
        )}\n\n是否打开“设置”查看并安装更新？`,
        buttons: ['查看更新', '稍后提醒'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .catch(() => ({ response: 1 }));
    if (response.response === 0 && !quitting) {
      settingsWindowController.show();
    }
  }

  shortcutManager = new ShortcutManager(globalShortcut);
  startupManager = new StartupManager(
    app as unknown as StartupAppLike,
    process.execPath,
    process.platform,
  );

  miniPlayerController = new MiniPlayerController({
    preloadPath: path.join(preloadDir, 'mini-player-preload.js'),
    htmlPath: path.join(rendererDir, 'mini-player', 'index.html'),
    getPosition: () => settings.miniPlayerPosition,
    savePosition: (position: ScreenPoint) => {
      const changed =
        settings.miniPlayerPosition === null ||
        settings.miniPlayerPosition.x !== position.x ||
        settings.miniPlayerPosition.y !== position.y;
      if (!changed) return;
      persistSettings({ ...settings, miniPlayerPosition: position });
    },
    isQuitting: () => quitting,
  });

  settingsWindowController = new SettingsWindowController({
    preloadPath: path.join(preloadDir, 'settings-preload.js'),
    htmlPath: path.join(rendererDir, 'settings', 'index.html'),
    assetsDir,
    onHidden: () => {
      if (shortcutManager.isSuspended()) {
        shortcutManager.resume();
        applyShortcuts();
      }
    },
  });

  lyricsWindowController = new LyricsWindowController({
    preloadPath: path.join(preloadDir, 'lyrics-preload.js'),
    htmlPath: path.join(rendererDir, 'lyrics', 'index.html'),
    getSurface: () => settings.lyrics.surface,
    getPosition: () => settings.lyrics.position,
    savePosition: (position) => {
      const current = settings.lyrics.position;
      if (current && current.x === position.x && current.y === position.y) return;
      updateLyricsSettings({ position }, true, { selfPositionWrite: true });
    },
    getTaskbarAlign: () => settings.lyrics.taskbarAlign,
    getTaskbarOffsetX: () => settings.lyrics.taskbarOffsetX,
    saveTaskbarOffsetX: (offsetX) => {
      if (settings.lyrics.taskbarOffsetX === offsetX) return;
      updateLyricsSettings(
        { taskbarOffsetX: offsetX },
        false,
        { selfPositionWrite: true },
      );
    },
    getLocked: () => settings.lyrics.locked,
    onCloseRequested: () => {
      if (settings.lyrics.visible) updateLyricsSettings({ visible: false });
    },
    isQuitting: () => quitting,
  });

  updaterManager = new UpdaterManager({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    fetch: (url, init) => appSession.fetch(url, init),
    onStateChanged: (state) => {
      settingsWindowController.send(IPC.EventUpdaterState, state);
    },
    openExternal: (url) => shell.openExternal(url),
    onBeforeInstall: () => {
      quitting = true;
    },
    onInstallFailed: () => {
      quitting = false;
    },
  });

  const trayIconIco = path.join(assetsDir, 'tray-icon.ico');
  const trayIconPng = path.join(assetsDir, 'tray-icon.png');
  const trayIconPath = fs.existsSync(trayIconIco) ? trayIconIco : trayIconPng;

  trayManager = new TrayManager({
    iconPath: trayIconPath,
    getPlayback: () => playbackState,
    getSettings: () => settings,
    getMode: () => activeMode,
    onToggleActiveSurface: () => toggleActiveSurfaceFromTray(),
    onPlayPause: () => sendPlayerCommand({ action: 'playPause' }),
    onPrevious: () => sendPlayerCommand({ action: 'previousTrack' }),
    onNext: () => sendPlayerCommand({ action: 'nextTrack' }),
    onToggleMiniPlayer: () => toggleMiniPlayerMode(),
    onShowMainWindow: () => showMainWindow(),
    onOpenSettings: () => openSettingsWindow(),
    onToggleLyrics: () => toggleDesktopLyricsVisibility(),
    onToggleLyricsSurface: () => {
      updateLyricsSettings({
        visible: true,
        surface: settings.lyrics.surface === 'taskbar' ? 'floating' : 'taskbar',
      });
    },
    onToggleLyricsLock: () => {
      updateLyricsSettings({ locked: !settings.lyrics.locked });
    },
    onSetLaunchAtStartup: (enabled) => {
      void runtime.setLaunchAtStartup(enabled);
    },
    onCheckUpdates: () => openSettingsAndCheckUpdates(),
    onQuit: () => quitApp(),
  });

  const runtime: IpcRuntime = {
    getSettings: () => cloneSettings(settings),
    getAppInfo: (): AppInfo => ({
      name: APP_NAME,
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      repoUrl: REPO_URL,
      electronVersion: process.versions.electron ?? '',
    }),
    getShortcutStatuses: () => shortcutManager.getStatuses(),
    openRepository: async () => {
      await shell.openExternal(REPO_URL);
    },
    setCloseAction: (action) => {
      if (action !== 'quit' && action !== 'minimize-to-tray') {
        throw new Error('Invalid close action');
      }
      return persistSettings({ ...settings, closeAction: action });
    },
    setAutoCheckUpdates: (enabled) =>
      persistSettings({ ...settings, autoCheckUpdates: enabled === true }),
    setLaunchAtStartup: async (enabled): Promise<StartupResult> => {
      const value = enabled === true;
      const result = startupManager.setEnabled(value);
      if (!result.supported || result.applied) {
        settings = persistSettings({ ...settings, launchAtStartup: value });
      } else {
        trayManager.refresh(true);
      }
      return { ...result, settings: cloneSettings(settings) };
    },
    applyBoundsSize: async (width, height) => {
      const workArea = mainWindowController.getCurrentDisplayWorkArea();
      const validation = validateRequestedWindowSize(width, height, workArea);
      if (!validation.ok) {
        return {
          ok: false,
          settings: cloneSettings(settings),
          bounds: { ...settings.bounds },
          error: validation.error,
        };
      }
      const bounds = mainWindowController.applySize(
        validation.width,
        validation.height,
      );
      settings = persistSettings({ ...settings, bounds });
      return { ok: true, settings: cloneSettings(settings), bounds };
    },
    resetBounds: () => {
      const bounds = mainWindowController.resetBoundsToDefault();
      settings = persistSettings({ ...settings, bounds });
      return { ok: true, settings: cloneSettings(settings), bounds };
    },
    clearWebData: async () => {
      try {
        authManager?.clearSavedCredentials();
        await mainWindowController.clearWebSession();
        applyPlaybackUpdate(createIdlePlaybackState());
        lyricsRequestSeq += 1;
        lastBridgeLyricsKey = '';
        lyricsLookupCache.clear();
        setLyricsState(createIdleLyricsState());
        return { success: true };
      } catch (error) {
        return { success: false, error: getErrorMessage(error) };
      }
    },
    closeSettingsWindow: () => settingsWindowController.hide(),
    setLyrics: (patch) => updateLyricsSettings(patch),
    getAudioQuality: () => settings.audioQuality,
    setAudioQuality: (quality: AudioQuality) => {
      const nextQuality = sanitizeAudioQuality(quality);
      if (nextQuality === settings.audioQuality) return cloneSettings(settings);
      return persistSettings({ ...settings, audioQuality: nextQuality });
    },
    setShortcutsEnabled: (enabled) => {
      settings = persistSettings({
        ...settings,
        shortcuts: { ...settings.shortcuts, enabled: enabled === true },
      });
      const statuses = applyShortcuts();
      return { settings: cloneSettings(settings), statuses };
    },
    setShortcut: (action, accelerator) => {
      const value = typeof accelerator === 'string' ? accelerator.trim() : '';
      const bindings = { ...settings.shortcuts.bindings, [action]: value };
      settings = persistSettings({
        ...settings,
        shortcuts: { ...settings.shortcuts, bindings },
      });
      const statuses = applyShortcuts();
      return {
        settings: cloneSettings(settings),
        statuses,
        status: statuses[action],
      };
    },
    resetShortcuts: () => {
      settings = persistSettings({
        ...settings,
        shortcuts: {
          ...settings.shortcuts,
          bindings: { ...DEFAULT_ACCELERATORS },
        },
      });
      const statuses = applyShortcuts();
      return { settings: cloneSettings(settings), statuses };
    },
    setShortcutRecording: (recording) => {
      if (recording) {
        shortcutManager.suspend();
      } else if (shortcutManager.isSuspended()) {
        shortcutManager.resume();
        applyShortcuts();
      }
    },
    getNavigationState: () => mainWindowController.getNavigationState(),
    navigateBack: () => mainWindowController.goBack(),
    navigateForward: () => mainWindowController.goForward(),
    reloadMain: () => mainWindowController.reload(),
    getPlayback: () => ({ ...playbackState }),
    miniPlayPause: () => sendPlayerCommand({ action: 'playPause' }),
    miniPrevious: () => sendPlayerCommand({ action: 'previousTrack' }),
    miniNext: () => sendPlayerCommand({ action: 'nextTrack' }),
    miniSeek: (time) => {
      if (Number.isFinite(time)) {
        sendPlayerCommand({ action: 'seek', time: Math.max(0, time) });
      }
    },
    miniRestoreMain: () => restoreMainFromMini(),
    miniHideToTray: () => {
      miniPlayerController.hide();
      trayManager.refresh();
    },
    isSettingsSender: (webContents) =>
      settingsWindowController.isSender(webContents),
    isMiniSender: (webContents) => miniPlayerController.isSender(webContents),
    isMainSender: (webContents) => mainWindowController.isSender(webContents),
    isLyricsSender: (webContents) =>
      lyricsWindowController?.isSender(webContents) === true,
    ingestBridgeState: (raw) => {
      const next = sanitizePlaybackState(raw, playbackState);
      const hasActiveTrack =
        next.title.trim().length > 0 &&
        (next.isPlaying || next.currentTime > 0 || next.duration > 0);
      const nextTitle = next.title.trim();
      const nextArtist = next.artist.trim();
      if (
        hasActiveTrack &&
        (nextTitle !== lyricsState.title || nextArtist !== lyricsState.artist)
      ) {
        // Show the new track with a loading placeholder immediately instead of
        // leaving the previous song's lyrics on screen while Migu resolves them.
        lyricsRequestSeq += 1;
        lastBridgeLyricsKey = '';
        setLyricsState({
          trackKey: `${nextTitle}\u0001${nextArtist}`,
          title: nextTitle,
          artist: nextArtist,
          lrcUrl: '',
          status: 'loading',
          lines: [],
          updatedAt: Date.now(),
        });
      }
      applyPlaybackUpdate(next);
    },
    ingestBridgeLyrics: (raw) => handleBridgeLyrics(raw),
    openSettingsFromBridge: () => openSettingsWindow(),
    toggleDesktopLyrics: () => toggleDesktopLyricsVisibility(),
    getDesktopLyricsVisible: () => settings.lyrics.visible,
    getLyricsSnapshot: () => ({
      lyrics: cloneLyricsState(lyricsState),
      playback: { ...playbackState },
      settings: cloneLyricsSettings(settings.lyrics),
      taskbarTheme: lyricsWindowController?.getTaskbarTheme() ?? null,
    }),
    handleLyricsCommand: (command) => {
      if (typeof command !== 'string') return;
      switch (command as LyricsCommand) {
        case 'previous':
          sendPlayerCommand({ action: 'previousTrack' });
          break;
        case 'next':
          sendPlayerCommand({ action: 'nextTrack' });
          break;
        case 'playPause':
          sendPlayerCommand({ action: 'playPause' });
          break;
        case 'fontDown':
          updateLyricsSettings({ fontSize: settings.lyrics.fontSize - 2 });
          break;
        case 'fontUp':
          updateLyricsSettings({ fontSize: settings.lyrics.fontSize + 2 });
          break;
        case 'toggleMode':
          updateLyricsSettings({
            mode: settings.lyrics.mode === 'double' ? 'single' : 'double',
          });
          break;
        case 'toggleSurface':
          updateLyricsSettings({
            surface:
              settings.lyrics.surface === 'taskbar' ? 'floating' : 'taskbar',
          });
          break;
        case 'lock':
          if (!settings.lyrics.locked) updateLyricsSettings({ locked: true });
          break;
        case 'close':
          if (settings.lyrics.visible) updateLyricsSettings({ visible: false });
          break;
        default:
          break;
      }
    },
    startLyricsDrag: () => lyricsWindowController?.startDrag(),
    moveLyricsDrag: () => lyricsWindowController?.moveDrag(),
    endLyricsDrag: () => lyricsWindowController?.endDrag(),
    setLyricsMouseThrough: (ignore: boolean) =>
      lyricsWindowController?.setMouseThrough(ignore),
  };

  registerIpcHandlers(runtime, updaterManager);

  const authLogPath = path.join(app.getPath('userData'), 'auth.log');
  let authLogChain: Promise<void> = Promise.resolve();
  const writeAuthLog = (level: 'INFO' | 'WARN', message: string): void => {
    const line = `${new Date().toISOString()} [${level}] ${message}\n`;
    authLogChain = authLogChain
      .then(async () => {
        let existingSize = 0;
        try {
          existingSize = (await fs.promises.stat(authLogPath)).size;
        } catch {
          existingSize = 0;
        }
        if (existingSize > 128 * 1024) {
          const rawTail = (await fs.promises.readFile(authLogPath)).subarray(
            -64 * 1024,
          );
          const firstNewline = rawTail.indexOf(0x0a);
          const tail =
            firstNewline !== -1 && firstNewline + 1 < rawTail.length
              ? rawTail.subarray(firstNewline + 1)
              : rawTail;
          await fs.promises.writeFile(authLogPath, tail);
        }
        await fs.promises.appendFile(authLogPath, line, 'utf8');
      })
      .catch(() => {
        // File logging must never break auth handling.
      });
  };

  authManager = new AuthManager({
    cookies: appSession.cookies,
    credentialStore,
    fetch: (url, init) => appSession.fetch(url, init),
    getMainWindowWebContents: () =>
      mainWindowController ? mainWindowController.getWebContents() : null,
    reloadMainWindow: () => mainWindowController?.reload(),
    shouldShowManualLoginWindow: () =>
      mainWindowController ? mainWindowController.isPresentedToUser() : true,
    createLoginWindow: (options) =>
      createAuthLoginWindow({
        show: options.show,
        url: options.url,
        userAgent,
        onLog: (msg) => {
          console.warn(`[MiguDesktop] ${msg}`);
          writeAuthLog('WARN', `[MiguDesktop] ${msg}`);
        },
      }),
    logger: {
      info: (message) => {
        console.info(message);
        writeAuthLog('INFO', message);
      },
      warn: (message) => {
        console.warn(message);
        writeAuthLog('WARN', message);
      },
    },
  });
  appSession.webRequest.onBeforeRequest(
    { urls: [CLEAR_PAC_MTOKEN_URL_PATTERN] },
    (_details, callback) => {
      try {
        authManager?.handleExplicitLogout();
      } catch {
        // Credential bookkeeping must not block the explicit logout request.
      }
      callback({});
    },
  );

  mainWindowController = new MainWindowController({
    preloadPath: path.join(preloadDir, 'migu-bridge.js'),
    assetsDir,
    startHidden: process.argv.includes('--hidden'),
    getUserAgent: () => userAgent,
    getSettings: () => settings,
    saveBounds: (bounds: WindowBounds) => {
      const previous = settings.bounds;
      if (
        previous.x === bounds.x &&
        previous.y === bounds.y &&
        previous.width === bounds.width &&
        previous.height === bounds.height &&
        previous.isMaximized === bounds.isMaximized
      ) {
        return;
      }
      persistSettings({ ...settings, bounds });
    },
    isQuitting: () => quitting,
    onQuitRequested: () => quitApp(),
    onToggleMiniPlayer: () => toggleMiniPlayerMode(),
    onOpenSettings: () => openSettingsWindow(),
    onCheckUpdates: () => openSettingsAndCheckUpdates(),
    onAttachAuthWebContents: (webContents) => {
      authManager?.attachLoginFrameObservers(webContents);
    },
    onMainWindowShown: () => {
      authManager?.notifyMainWindowShown();
    },
  });

  // Start startup auth check immediately in parallel with loading the main
  // window instead of waiting for did-finish-load + a fixed delay.
  authManager.start();

  app.on('before-quit', () => {
    prepareForShutdown();
  });
  app.on('will-quit', () => {
    prepareForShutdown();
  });

  syncLyricsWindowState();
  applyShortcuts();

  if (settings.launchAtStartup && app.isPackaged) {
    const startupResult = startupManager.setEnabled(true);
    if (!startupResult.applied && startupResult.message) {
      console.warn('[MiguDesktop] Startup sync failed:', startupResult.message);
    }
  }

  secondInstanceHandler = handleSecondInstance;
  if (secondInstancePending) {
    secondInstancePending = false;
    handleSecondInstance();
  }

  if (app.isPackaged && settings.autoCheckUpdates) {
    setTimeout(() => {
      void runAutomaticUpdateCheck().catch((error: unknown) => {
        console.warn('[MiguDesktop] Automatic update check failed:', error);
      });
    }, UPDATE_CHECK_DELAY_MS);
  }
}
