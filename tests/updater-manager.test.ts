import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const autoUpdater = {
    autoDownload: false,
    autoInstallOnAppQuit: true,
    allowPrerelease: false,
    allowDowngrade: false,
    logger: null as unknown,
    on: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
      handlers.set(event, callback);
    }),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  };
  return { autoUpdater, handlers };
});

vi.mock('electron-updater', () => ({ autoUpdater: mocks.autoUpdater }));

import { UpdaterManager } from '../src/main/updater-manager';

function createManager(
  overrides: Partial<ConstructorParameters<typeof UpdaterManager>[0]> = {},
): {
  manager: UpdaterManager;
  onStateChanged: ReturnType<typeof vi.fn>;
  onBeforeInstall: ReturnType<typeof vi.fn>;
  onInstallFailed: ReturnType<typeof vi.fn>;
} {
  const onStateChanged = vi.fn();
  const onBeforeInstall = vi.fn();
  const onInstallFailed = vi.fn();
  const manager = new UpdaterManager({
    currentVersion: '1.0.0',
    isPackaged: true,
    onStateChanged,
    openExternal: vi.fn(async () => undefined),
    onBeforeInstall,
    onInstallFailed,
    ...overrides,
  });
  return { manager, onStateChanged, onBeforeInstall, onInstallFailed };
}

describe('UpdaterManager', () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.autoUpdater.on.mockClear();
    mocks.autoUpdater.checkForUpdates.mockReset();
    mocks.autoUpdater.downloadUpdate.mockReset();
    mocks.autoUpdater.quitAndInstall.mockReset();
  });

  it('returns the current downloading state from check() without starting another check', async () => {
    let resolveDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      resolveDownload = resolve;
    });
    mocks.autoUpdater.downloadUpdate.mockImplementation(() => downloadGate);
    mocks.autoUpdater.checkForUpdates.mockResolvedValue({
      updateInfo: { version: '1.0.0', releaseNotes: '' },
    });

    const { manager } = createManager();
    const updateAvailable = mocks.handlers.get('update-available');
    expect(updateAvailable).toBeTypeOf('function');
    updateAvailable!({ version: '1.0.1', releaseNotes: 'Bug fixes' });
    expect(manager.getState().status).toBe('available');

    const downloadPromise = manager.download();
    expect(manager.getState().status).toBe('downloading');

    const checkState = await manager.check();
    expect(checkState.status).toBe('downloading');
    expect(checkState.latestVersion).toBe('1.0.1');
    expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();

    resolveDownload();
    await downloadPromise;
    expect(manager.getState().status).toBe('downloaded');
  });

  it('still runs a normal check after a failed download clears downloadPromise', async () => {
    let rejectDownload!: (err: Error) => void;
    const downloadGate = new Promise<void>((_resolve, reject) => {
      rejectDownload = reject;
    });
    mocks.autoUpdater.downloadUpdate.mockImplementation(() => downloadGate);
    mocks.autoUpdater.checkForUpdates.mockResolvedValue({
      updateInfo: { version: '1.0.0', releaseNotes: '' },
    });

    const { manager } = createManager();
    mocks.handlers.get('update-available')?.({
      version: '1.0.1',
      releaseNotes: '',
    });
    const downloadPromise = manager.download();
    rejectDownload(new Error('network interrupted'));
    await downloadPromise;
    expect(manager.getState().status).toBe('error');

    const state = await manager.check();
    expect(mocks.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('not-available');
  });

  it('uses custom fetch option and falls back to GitHub API when autoUpdater returns null or unparsable version', async () => {
    const customFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.2.0',
        body: 'GitHub release notes',
        html_url: 'https://github.com/luck9527c-eng/MiguDesktop/releases/tag/v1.2.0',
      }),
    })) as unknown as (url: string, init?: RequestInit) => Promise<Response>;

    mocks.autoUpdater.checkForUpdates.mockResolvedValueOnce(null);
    const { manager } = createManager({ fetch: customFetch });
    const state1 = await manager.check();
    expect(customFetch).toHaveBeenCalledTimes(1);
    expect(state1.status).toBe('available');
    expect(state1.latestVersion).toBe('1.2.0');

    mocks.autoUpdater.checkForUpdates.mockResolvedValueOnce({
      updateInfo: { version: 'not-a-semver', releaseNotes: '' },
    });
    const state2 = await manager.check();
    expect(customFetch).toHaveBeenCalledTimes(2);
    expect(state2.status).toBe('available');
    expect(state2.latestVersion).toBe('1.2.0');
  });

  it('populates autoUpdater metadata before downloadUpdate when update came from GitHub API fallback', async () => {
    const customFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.3.0',
        body: 'Notes',
        html_url: 'https://github.com/luck9527c-eng/MiguDesktop/releases/tag/v1.3.0',
      }),
    })) as unknown as (url: string, init?: RequestInit) => Promise<Response>;

    const callOrder: string[] = [];
    mocks.autoUpdater.checkForUpdates
      .mockRejectedValueOnce(new Error('network blip'))
      .mockImplementationOnce(async () => {
        callOrder.push('checkForUpdates');
        return { updateInfo: { version: '1.3.0', releaseNotes: 'Notes' } };
      });
    mocks.autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      callOrder.push('downloadUpdate');
    });

    const { manager } = createManager({ fetch: customFetch });
    const checkState = await manager.check();
    expect(checkState.status).toBe('available');

    const downloadState = await manager.download();
    expect(callOrder).toEqual(['checkForUpdates', 'downloadUpdate']);
    expect(downloadState.status).toBe('downloaded');
  });

  it('deduplicates error state emissions during an active download', async () => {
    const { manager, onStateChanged } = createManager();
    mocks.handlers.get('update-available')?.({
      version: '1.1.0',
      releaseNotes: '',
    });
    onStateChanged.mockClear();

    mocks.autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      const err = new Error('connection reset');
      mocks.handlers.get('error')?.(err);
      throw err;
    });

    const state = await manager.download();
    expect(state.status).toBe('error');
    const errorStates = onStateChanged.mock.calls
      .map((call) => call[0])
      .filter((s) => s.status === 'error');
    expect(errorStates).toHaveLength(1);
    expect(errorStates[0].errorMessage).toContain('connection reset');
  });

  it('calls onInstallFailed and returns false when quitAndInstall throws or emits error', async () => {
    const { manager, onBeforeInstall, onInstallFailed } = createManager();
    mocks.handlers.get('update-available')?.({
      version: '1.1.0',
      releaseNotes: '',
    });
    mocks.autoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
    await manager.download();
    expect(manager.getState().status).toBe('downloaded');

    mocks.autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('installer locked');
    });
    expect(manager.install()).toBe(false);
    expect(onBeforeInstall).toHaveBeenCalledTimes(1);
    expect(onInstallFailed).toHaveBeenCalledTimes(1);
    expect(manager.getState().status).toBe('error');
    expect(manager.getState().errorMessage).toContain('安装更新失败');

    // Re-enter downloaded state and test synchronous 'error' event without throw
    mocks.handlers.get('update-downloaded')?.();
    expect(manager.getState().status).toBe('downloaded');
    mocks.autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      mocks.handlers.get('error')?.(new Error('spawn failed'));
    });
    expect(manager.install()).toBe(false);
    expect(onInstallFailed).toHaveBeenCalledTimes(2);
    expect(manager.getState().status).toBe('error');
    expect(manager.getState().errorMessage).toContain('安装更新失败：spawn failed');
  });

  it('invokes onInstallFailed when autoUpdater emits error asynchronously after install()', async () => {
    const { manager, onInstallFailed } = createManager();
    mocks.handlers.get('update-downloaded')?.();
    mocks.autoUpdater.quitAndInstall.mockImplementationOnce(() => undefined);

    expect(manager.install()).toBe(true);
    expect(onInstallFailed).not.toHaveBeenCalled();

    mocks.handlers.get('error')?.(new Error('async installer failure'));
    expect(onInstallFailed).toHaveBeenCalledTimes(1);
    expect(manager.getState().status).toBe('error');
    expect(manager.getState().errorMessage).toContain(
      '安装更新失败：async installer failure',
    );
  });

  it('guards check() when status is downloaded or install is in progress, and rejects re-entrant install()', async () => {
    const { manager } = createManager();
    mocks.handlers.get('update-available')?.({
      version: '1.1.0',
      releaseNotes: 'Ready',
    });
    mocks.autoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
    await manager.download();
    expect(manager.getState().status).toBe('downloaded');

    const checkedWhileDownloaded = await manager.check();
    expect(checkedWhileDownloaded.status).toBe('downloaded');
    expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();

    mocks.autoUpdater.quitAndInstall.mockImplementation(() => undefined);
    expect(manager.install()).toBe(true);
    expect(manager.install()).toBe(false);
    expect(mocks.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect((await manager.check()).status).toBe('downloaded');
  });

  it('fails cleanly instead of calling downloadUpdate when fallback metadata refresh cannot find newer latest.yml', async () => {
    const customFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.4.0',
        body: 'Notes',
        html_url: 'https://github.com/luck9527c-eng/MiguDesktop/releases/tag/v1.4.0',
      }),
    })) as unknown as (url: string, init?: RequestInit) => Promise<Response>;

    mocks.autoUpdater.checkForUpdates
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ updateInfo: { version: '1.0.0', releaseNotes: '' } });

    const { manager } = createManager({ fetch: customFetch });
    await manager.check();
    const state = await manager.download();
    expect(mocks.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(state.status).toBe('error');
    expect(state.errorMessage).toContain('latest.yml');
  });
});
