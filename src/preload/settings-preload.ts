import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import {
  IPC,
  SETTINGS_WINDOW_GLOBAL,
  type SettingsApi,
} from '../shared/ipc';
import type {
  AppInfo,
  ApplyWindowSizeResult,
  AudioQuality,
  ClearWebDataResult,
  CloseAction,
  Settings,
  ShortcutAction,
  ShortcutStatusMap,
  ShortcutUpdateResult,
  StartupResult,
  UpdateState,
} from '../shared/types';

function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>;
}

function subscribe<T>(
  channel: string,
  listener: (payload: T) => void,
): () => void {
  if (typeof listener !== 'function') return () => {};
  const wrapped = (_event: IpcRendererEvent, payload: T): void => {
    listener(payload);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const api: SettingsApi = {
  getAppInfo: () => invoke<AppInfo>(IPC.AppGetInfo),
  getSettings: () => invoke<Settings>(IPC.SettingsGet),
  getShortcutStatuses: () => invoke<ShortcutStatusMap>(IPC.ShortcutsGetStatuses),
  getUpdaterState: () => invoke<UpdateState>(IPC.UpdaterGetState),

  onSettingsChanged: (listener) =>
    subscribe<Settings>(IPC.EventSettingsChanged, listener),
  onShortcutStatuses: (listener) =>
    subscribe<ShortcutStatusMap>(IPC.EventShortcutStatuses, listener),
  onUpdaterState: (listener) =>
    subscribe<UpdateState>(IPC.EventUpdaterState, listener),

  setCloseAction: (action: CloseAction) =>
    invoke<Settings>(IPC.SettingsSetCloseAction, action),
  setAutoCheckUpdates: (enabled: boolean) =>
    invoke<Settings>(IPC.SettingsSetAutoCheckUpdates, enabled),
  setLaunchAtStartup: (enabled: boolean) =>
    invoke<StartupResult>(IPC.SettingsSetLaunchAtStartup, enabled),
  applyWindowSize: (size) =>
    invoke<ApplyWindowSizeResult>(IPC.SettingsApplyWindowSize, size),
  resetWindowBounds: () =>
    invoke<ApplyWindowSizeResult>(IPC.SettingsResetWindowBounds),
  clearWebData: () => invoke<ClearWebDataResult>(IPC.SettingsClearWebData),
  closeWindow: () => invoke<void>(IPC.SettingsCloseWindow),
  setLyrics: (patch) => invoke<Settings>(IPC.SettingsSetLyrics, patch),
  setAudioQuality: (quality: AudioQuality) =>
    invoke<Settings>(IPC.SettingsSetAudioQuality, quality),

  setShortcutsEnabled: (enabled: boolean) =>
    invoke<ShortcutUpdateResult>(IPC.ShortcutsSetEnabled, enabled),
  setShortcut: (action: ShortcutAction, accelerator: string) =>
    invoke<ShortcutUpdateResult>(IPC.ShortcutsSetShortcut, action, accelerator),
  resetShortcuts: () => invoke<ShortcutUpdateResult>(IPC.ShortcutsReset),
  setShortcutRecording: (recording: boolean) =>
    invoke<void>(IPC.ShortcutsSetRecording, recording),

  checkForUpdates: () => invoke<UpdateState>(IPC.UpdaterCheck),
  downloadUpdate: () => invoke<UpdateState>(IPC.UpdaterDownload),
  installUpdate: () => invoke<boolean>(IPC.UpdaterInstall),
  openReleasePage: () => invoke<void>(IPC.UpdaterOpenRelease),
  openRepository: () => invoke<void>(IPC.AppOpenRepository),
};

contextBridge.exposeInMainWorld(SETTINGS_WINDOW_GLOBAL, api);
