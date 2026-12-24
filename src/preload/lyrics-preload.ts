import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import {
  IPC,
  LYRICS_WINDOW_GLOBAL,
  type LyricsApi,
} from '../shared/ipc';
import type {
  LyricsCommand,
  LyricsSettings,
  LyricsSnapshot,
  LyricsState,
  PlaybackState,
  TaskbarTheme,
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

const api: LyricsApi = {
  getSnapshot: () => invoke<LyricsSnapshot>(IPC.LyricsGetSnapshot),
  onLyricsState: (listener) =>
    subscribe<LyricsState>(IPC.EventLyricsStateChanged, listener),
  onPlaybackChanged: (listener) =>
    subscribe<PlaybackState>(IPC.EventPlaybackChanged, listener),
  onSettingsChanged: (listener) =>
    subscribe<LyricsSettings>(IPC.EventLyricsSettingsChanged, listener),
  onTaskbarThemeChanged: (listener) =>
    subscribe<TaskbarTheme | null>(IPC.EventTaskbarThemeChanged, listener),
  command: (command: LyricsCommand) =>
    invoke<void>(IPC.LyricsCommand, command),
  startDrag: () => ipcRenderer.send(IPC.LyricsDragStart),
  dragMove: () => ipcRenderer.send(IPC.LyricsDragMove),
  endDrag: () => ipcRenderer.send(IPC.LyricsDragEnd),
  setMouseThrough: (ignore: boolean) =>
    ipcRenderer.send(IPC.LyricsSetMouseThrough, ignore === true),
};

contextBridge.exposeInMainWorld(LYRICS_WINDOW_GLOBAL, api);
