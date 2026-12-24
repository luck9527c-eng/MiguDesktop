import type { StartupApplyResult } from '../shared/types';
import { getErrorMessage } from './updater-utils';

export interface LoginItemSettingsInput {
  openAtLogin: boolean;
  path?: string;
  args?: string[];
}

export interface StartupAppLike {
  readonly isPackaged: boolean;
  setLoginItemSettings(settings: LoginItemSettingsInput): void;
  getLoginItemSettings(options?: {
    path?: string;
    args?: string[];
  }): {
    openAtLogin: boolean;
    executableWillLaunchAtLogin?: boolean;
  };
}

/**
 * Windows Launch at Startup via app.setLoginItemSettings. In unpackaged dev mode
 * we never register electron.exe as a login item; the setting is still persisted
 * and a friendly notice is returned.
 */
export class StartupManager {
  constructor(
    private readonly app: StartupAppLike,
    private readonly execPath: string = process.execPath,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  setEnabled(enabled: boolean): StartupApplyResult {
    if (this.platform !== 'win32') {
      return {
        supported: false,
        applied: false,
        message: '仅 Windows 支持开机自动启动。',
      };
    }
    if (!this.app.isPackaged) {
      return {
        supported: false,
        applied: false,
        message: '开发模式下不会写入系统开机启动项，安装版中此设置会生效。',
      };
    }

    try {
      this.app.setLoginItemSettings({
        openAtLogin: enabled,
        path: this.execPath,
        args: ['--hidden'],
      });

      let effective = true;
      try {
        const actual = this.app.getLoginItemSettings({
          path: this.execPath,
          args: ['--hidden'],
        });
        effective = enabled
          ? actual.openAtLogin && actual.executableWillLaunchAtLogin !== false
          : !actual.openAtLogin;
      } catch {
        // Some Windows configurations cannot read back the entry; trust set.
        effective = true;
      }

      return {
        supported: true,
        applied: effective,
        message: effective
          ? enabled
            ? '已启用开机自动启动（静默启动到系统托盘）。'
            : '已关闭开机自动启动。'
          : '系统未能修改开机启动项，请检查任务管理器中的启动设置。',
      };
    } catch (error) {
      return {
        supported: true,
        applied: false,
        message: `设置开机自动启动失败：${getErrorMessage(error)}`,
      };
    }
  }
}
