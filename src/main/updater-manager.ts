import { autoUpdater } from 'electron-updater';
import {
  APP_NAME,
  createIdleUpdateState,
  RELEASES_PAGE_URL,
  REPO_URL,
  UPDATE_REQUEST_TIMEOUT_MS,
} from '../shared/defaults';
import type { UpdateState } from '../shared/types';
import {
  buildReleaseUrl,
  formatReleaseNotes,
  getErrorMessage,
  GITHUB_LATEST_RELEASE_API,
  isNewerVersion,
  normalizeVersion,
  parseGitHubRelease,
} from './updater-utils';

export interface UpdaterManagerOptions {
  currentVersion: string;
  isPackaged: boolean;
  onStateChanged: (state: UpdateState) => void;
  openExternal: (url: string) => Promise<void>;
  onBeforeInstall: () => void;
  onInstallFailed?: () => void;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

export class UpdaterManager {
  private state: UpdateState;
  private checkPromise: Promise<UpdateState> | null = null;
  private downloadPromise: Promise<UpdateState> | null = null;
  private downloading = false;
  private installing = false;
  private installErrorCount = 0;
  private updaterMetadataReady = false;
  private lastUpdaterError: unknown = null;

  constructor(private readonly options: UpdaterManagerOptions) {
    this.state = createIdleUpdateState(options.currentVersion);
    this.configure();
  }

  private configure(): void {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.logger = null;

    autoUpdater.on('checking-for-update', () => {
      if (this.state.status === 'idle' || this.state.status === 'not-available') {
        this.setState({ status: 'checking', progressPercent: 0, errorMessage: '' });
      }
    });

    autoUpdater.on('update-available', (info) => {
      const version = normalizeVersion(String(info.version ?? ''));
      if (!version) return;
      this.updaterMetadataReady = true;
      if (
        this.state.status === 'downloading' ||
        this.state.status === 'downloaded'
      ) {
        return;
      }
      this.setState({
        status: 'available',
        latestVersion: version,
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        releaseUrl: buildReleaseUrl(version),
        progressPercent: 0,
        errorMessage: '',
        checkedAt: Date.now(),
      });
    });

    autoUpdater.on('update-not-available', (info) => {
      if (
        this.state.status === 'downloading' ||
        this.state.status === 'downloaded'
      ) {
        return;
      }
      this.updaterMetadataReady = false;
      const version =
        normalizeVersion(String(info.version ?? '')) || this.state.currentVersion;
      this.setState({
        status: 'not-available',
        latestVersion: version,
        releaseNotes: '',
        releaseUrl: buildReleaseUrl(version),
        progressPercent: 0,
        errorMessage: '',
        checkedAt: Date.now(),
      });
    });

    autoUpdater.on('download-progress', (progress) => {
      if (this.state.status !== 'downloading' && this.state.status !== 'available') {
        return;
      }
      const raw = Number(progress.percent);
      const percent = Number.isFinite(raw)
        ? Math.min(100, Math.max(0, Math.round(raw)))
        : 0;
      this.setState({
        status: 'downloading',
        progressPercent: percent,
        errorMessage: '',
      });
    });

    autoUpdater.on('update-downloaded', () => {
      this.setState({
        status: 'downloaded',
        progressPercent: 100,
        errorMessage: '',
      });
    });

    autoUpdater.on('error', (error) => {
      this.lastUpdaterError = error;
      if (this.installing) {
        this.installErrorCount += 1;
        this.installing = false;
        this.setState({
          status: 'error',
          progressPercent: 0,
          errorMessage: `安装更新失败：${getErrorMessage(error)}`,
        });
        try {
          this.options.onInstallFailed?.();
        } catch (callbackError) {
          console.warn(
            '[MiguDesktop] Updater onInstallFailed callback failed:',
            callbackError,
          );
        }
        return;
      }
      if (this.downloading || this.downloadPromise) {
        if (this.state.status !== 'error') {
          this.setState({
            status: 'error',
            progressPercent: 0,
            errorMessage: `下载更新失败：${getErrorMessage(error)}。可点击“在浏览器打开 Release 页”手动下载安装包。`,
          });
        }
      } else if (!this.checkPromise) {
        this.setState({
          status: 'error',
          progressPercent: 0,
          errorMessage: `检查更新失败：${getErrorMessage(error)}`,
          checkedAt: Date.now(),
        });
      }
    });
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  private setState(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    try {
      this.options.onStateChanged(this.getState());
    } catch (error) {
      console.warn('[MiguDesktop] Updater state listener failed:', error);
    }
  }

  /**
   * Manual or automatic check. Packaged builds try electron-updater first and
   * silently fall back to the GitHub Releases REST API (also used in dev) when
   * the updater cannot reach GitHub or has no app-update.yml.
   */
  check(): Promise<UpdateState> {
    if (
      this.downloadPromise ||
      this.installing ||
      this.state.status === 'downloaded'
    ) {
      return Promise.resolve(this.getState());
    }
    if (this.checkPromise) return this.checkPromise;
    this.checkPromise = this.doCheck().finally(() => {
      this.checkPromise = null;
    });
    return this.checkPromise;
  }

  private async doCheck(): Promise<UpdateState> {
    this.lastUpdaterError = null;
    this.updaterMetadataReady = false;
    this.installing = false;
    this.setState({
      status: 'checking',
      progressPercent: 0,
      errorMessage: '',
    });

    try {
      if (this.options.isPackaged) {
        try {
          const result = await autoUpdater.checkForUpdates();
          if (this.state.status === 'checking') {
            const version = result
              ? normalizeVersion(String(result.updateInfo?.version ?? ''))
              : '';
            if (!version) {
              throw (
                this.lastUpdaterError ??
                new Error('electron-updater 未返回有效的版本信息')
              );
            }
            if (isNewerVersion(version, this.state.currentVersion)) {
              this.updaterMetadataReady = true;
              this.setState({
                status: 'available',
                latestVersion: version,
                releaseNotes: formatReleaseNotes(
                  result?.updateInfo?.releaseNotes,
                ),
                releaseUrl: buildReleaseUrl(version),
                progressPercent: 0,
                errorMessage: '',
                checkedAt: Date.now(),
              });
            } else {
              this.updaterMetadataReady = false;
              this.setState({
                status: 'not-available',
                latestVersion: version,
                releaseNotes: '',
                releaseUrl: buildReleaseUrl(version),
                progressPercent: 0,
                errorMessage: '',
                checkedAt: Date.now(),
              });
            }
          }
          if (
            this.state.status === 'available' ||
            this.state.status === 'not-available'
          ) {
            return this.getState();
          }
          throw (
            this.lastUpdaterError ??
            new Error('electron-updater 未返回可用的更新状态')
          );
        } catch {
          // Fall through to the GitHub Releases REST API fallback below.
        }
      }

      return await this.checkViaGitHubApi();
    } catch (error) {
      this.setState({
        status: 'error',
        progressPercent: 0,
        errorMessage: `检查更新失败：${getErrorMessage(error)}`,
        checkedAt: Date.now(),
      });
      return this.getState();
    }
  }

  private async checkViaGitHubApi(): Promise<UpdateState> {
    this.updaterMetadataReady = false;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      UPDATE_REQUEST_TIMEOUT_MS,
    );
    try {
      const fetcher = this.options.fetch ?? globalThis.fetch;
      const response = await fetcher(GITHUB_LATEST_RELEASE_API, {
        method: 'GET',
        credentials: 'omit',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `${APP_NAME}/${this.state.currentVersion}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`GitHub API 请求失败（HTTP ${response.status}）`);
      }
      const payload: unknown = await response.json();
      const release = parseGitHubRelease(payload, this.state.currentVersion);
      const checkedAt = Date.now();
      if (release.isNewer) {
        this.setState({
          status: 'available',
          latestVersion: release.version,
          releaseNotes: release.notes,
          releaseUrl: release.htmlUrl,
          progressPercent: 0,
          errorMessage: '',
          checkedAt,
        });
      } else {
        this.setState({
          status: 'not-available',
          latestVersion: release.version,
          releaseNotes: '',
          releaseUrl: release.htmlUrl,
          progressPercent: 0,
          errorMessage: '',
          checkedAt,
        });
      }
      return this.getState();
    } catch (error) {
      const isAbort =
        error instanceof Error &&
        (error.name === 'AbortError' || /aborted/i.test(error.message));
      if (isAbort) {
        throw new Error(
          `连接 GitHub 超时（${Math.round(UPDATE_REQUEST_TIMEOUT_MS / 1000)} 秒）`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Download the update through electron-updater after explicit user consent.
   * In dev mode (or if download fails) the Release page remains the fallback.
   */
  download(): Promise<UpdateState> {
    if (this.downloadPromise) return this.downloadPromise;
    if (this.state.status !== 'available') {
      return Promise.resolve(this.getState());
    }
    if (!this.options.isPackaged) {
      this.setState({
        status: 'error',
        progressPercent: 0,
        errorMessage:
          '当前为开发模式，无法使用应用内自动安装。请点击“在浏览器打开 Release 页”下载安装包。',
      });
      return Promise.resolve(this.getState());
    }

    this.installing = false;
    this.downloading = true;
    this.setState({
      status: 'downloading',
      progressPercent: 0,
      errorMessage: '',
    });
    this.downloadPromise = this.doDownload().finally(() => {
      this.downloading = false;
      this.downloadPromise = null;
    });
    return this.downloadPromise;
  }

  private async doDownload(): Promise<UpdateState> {
    try {
      if (!this.updaterMetadataReady) {
        const result = await autoUpdater.checkForUpdates();
        if (this.state.status === 'error') {
          return this.getState();
        }
        const version = result
          ? normalizeVersion(String(result.updateInfo?.version ?? ''))
          : '';
        if (version && isNewerVersion(version, this.state.currentVersion)) {
          this.updaterMetadataReady = true;
        }
      }
      if (!this.updaterMetadataReady) {
        throw new Error('未能从更新源获取新版本安装包元数据（latest.yml）');
      }
      await autoUpdater.downloadUpdate();
      if (this.state.status === 'error') {
        return this.getState();
      }
      if (this.state.status !== 'downloaded') {
        this.setState({
          status: 'downloaded',
          progressPercent: 100,
          errorMessage: '',
        });
      }
      return this.getState();
    } catch (error) {
      if (this.state.status !== 'error') {
        this.setState({
          status: 'error',
          progressPercent: 0,
          errorMessage: `下载更新失败：${getErrorMessage(error)}。可点击“在浏览器打开 Release 页”手动下载安装包。`,
        });
      }
      return this.getState();
    }
  }

  /** Quit and install a previously downloaded update. */
  install(): boolean {
    if (this.state.status !== 'downloaded' || this.installing) return false;
    this.installing = true;
    const prevErrorCount = this.installErrorCount;
    try {
      this.options.onBeforeInstall();
      autoUpdater.quitAndInstall(false, true);
      if (this.installErrorCount !== prevErrorCount) {
        this.installing = false;
        return false;
      }
      return true;
    } catch (error) {
      this.installing = false;
      if (this.installErrorCount === prevErrorCount) {
        this.setState({
          status: 'error',
          progressPercent: 0,
          errorMessage: `安装更新失败：${getErrorMessage(error)}`,
        });
        try {
          this.options.onInstallFailed?.();
        } catch (callbackError) {
          console.warn(
            '[MiguDesktop] Updater onInstallFailed callback failed:',
            callbackError,
          );
        }
      }
      return false;
    }
  }

  async openRelease(): Promise<void> {
    const candidate = this.state.releaseUrl;
    const safe =
      typeof candidate === 'string' && candidate.startsWith(`${REPO_URL}/releases`)
        ? candidate
        : RELEASES_PAGE_URL;
    await this.options.openExternal(safe);
  }
}
