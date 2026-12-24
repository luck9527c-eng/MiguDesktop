import { Menu, Tray, type MenuItemConstructorOptions } from 'electron';
import { APP_NAME } from '../shared/defaults';
import type { PlaybackState, Settings } from '../shared/types';
import { truncateText } from './updater-utils';

export type SurfaceMode = 'main' | 'mini';

function escapeMenuLabel(text: string): string {
  return text.replace(/&/g, '&&');
}

export interface TrayManagerOptions {
  iconPath: string;
  getPlayback: () => PlaybackState;
  getSettings: () => Settings;
  getMode: () => SurfaceMode;
  onToggleActiveSurface: () => void;
  onPlayPause: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onToggleMiniPlayer: () => void;
  onShowMainWindow: () => void;
  onOpenSettings: () => void;
  onToggleLyrics: () => void;
  onToggleLyricsSurface: () => void;
  onToggleLyricsLock: () => void;
  onSetLaunchAtStartup: (enabled: boolean) => void;
  onCheckUpdates: () => void;
  onQuit: () => void;
}

export class TrayManager {
  private readonly tray: Tray;
  private lastRefreshKey = '';
  private destroyed = false;

  constructor(private readonly options: TrayManagerOptions) {
    this.tray = new Tray(options.iconPath);
    this.tray.setToolTip(APP_NAME);
    this.tray.on('click', () => {
      if (!this.destroyed) this.options.onToggleActiveSurface();
    });
    this.refresh();
  }

  /**
   * Rebuild tooltip + context menu only when a visible field changed. Playback
   * progress ticks (~500ms) must never rebuild native tray menus.
   */
  refresh(force = false): void {
    if (this.destroyed) return;
    const playback = this.options.getPlayback();
    const settings = this.options.getSettings();
    const mode = this.options.getMode();
    const key = [
      playback.title,
      playback.artist,
      playback.isPlaying ? '1' : '0',
      settings.launchAtStartup ? '1' : '0',
      settings.lyrics.visible ? '1' : '0',
      settings.lyrics.surface,
      settings.lyrics.locked ? '1' : '0',
      mode,
    ].join('\u0001');
    if (!force && key === this.lastRefreshKey) return;
    this.lastRefreshKey = key;

    const tooltip = playback.title
      ? `${APP_NAME} — ${playback.title}${playback.artist ? ` - ${playback.artist}` : ''}`
      : APP_NAME;
    this.tray.setToolTip(truncateText(tooltip, 120));
    this.tray.setContextMenu(
      Menu.buildFromTemplate(this.buildMenu(playback, settings, mode)),
    );
  }

  private buildMenu(
    playback: PlaybackState,
    settings: Settings,
    mode: SurfaceMode,
  ): MenuItemConstructorOptions[] {
    const trackLabel = playback.title
      ? escapeMenuLabel(
          truncateText(
            `当前曲目：${playback.title}${playback.artist ? ` - ${playback.artist}` : ''}`,
            72,
          ),
        )
      : '未在播放';

    return [
      { label: trackLabel, enabled: false },
      { type: 'separator' },
      {
        label: playback.isPlaying ? '暂停' : '播放',
        click: () => this.options.onPlayPause(),
      },
      { label: '上一首', click: () => this.options.onPrevious() },
      { label: '下一首', click: () => this.options.onNext() },
      { type: 'separator' },
      {
        label: mode === 'mini' ? '返回主窗口' : '切换到迷你播放器',
        click: () => this.options.onToggleMiniPlayer(),
      },
      {
        label: '显示主窗口',
        click: () => this.options.onShowMainWindow(),
      },
      { label: '设置...', click: () => this.options.onOpenSettings() },
      {
        label: settings.lyrics.visible ? '隐藏桌面歌词' : '显示桌面歌词',
        click: () => this.options.onToggleLyrics(),
      },
      {
        label:
          settings.lyrics.surface === 'taskbar'
            ? '切换为悬浮桌面歌词'
            : '切换为任务栏歌词',
        click: () => this.options.onToggleLyricsSurface(),
      },
      {
        label: settings.lyrics.locked ? '解锁桌面歌词' : '锁定桌面歌词',
        click: () => this.options.onToggleLyricsLock(),
      },
      {
        label: '开机自动启动',
        type: 'checkbox',
        checked: settings.launchAtStartup,
        click: (menuItem) => {
          this.options.onSetLaunchAtStartup(menuItem.checked === true);
        },
      },
      {
        label: '检查新版本',
        click: () => this.options.onCheckUpdates(),
      },
      { type: 'separator' },
      {
        label: `退出 ${APP_NAME}`,
        click: () => this.options.onQuit(),
      },
    ];
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      this.tray.destroy();
    } catch {
      // Ignore destroy errors during shutdown.
    }
  }
}
