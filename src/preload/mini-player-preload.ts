import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import {
  IPC,
  MINI_PLAYER_WINDOW_GLOBAL,
  type MiniPlayerApi,
} from '../shared/ipc';
import type { PlaybackState } from '../shared/types';

function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>;
}

const api: MiniPlayerApi = {
  getPlayback: () => invoke<PlaybackState>(IPC.MiniGetPlayback),
  onPlaybackChanged: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event: IpcRendererEvent, state: PlaybackState): void => {
      listener(state);
    };
    ipcRenderer.on(IPC.EventPlaybackChanged, wrapped);
    return () => {
      ipcRenderer.removeListener(IPC.EventPlaybackChanged, wrapped);
    };
  },
  playPause: () => invoke<void>(IPC.MiniPlayPause),
  previous: () => invoke<void>(IPC.MiniPrevious),
  next: () => invoke<void>(IPC.MiniNext),
  seek: (time: number) => invoke<void>(IPC.MiniSeek, time),
  restoreMain: () => invoke<void>(IPC.MiniRestoreMain),
  hideToTray: () => invoke<void>(IPC.MiniHideToTray),
};

contextBridge.exposeInMainWorld(MINI_PLAYER_WINDOW_GLOBAL, api);
