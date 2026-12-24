import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class FakeWebContents {
    sent: Array<{ channel: string; payload: unknown }> = [];
    setWindowOpenHandler = vi.fn();
    once = vi.fn();
    on = vi.fn();
    send = vi.fn((channel: string, payload: unknown) => {
      this.sent.push({ channel, payload });
    });
  }

  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = [];
    readonly webContents = new FakeWebContents();
    readonly options: Record<string, unknown>;
    readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    visible = false;
    minimized = false;
    destroyed = false;

    constructor(options: Record<string, unknown>) {
      this.options = options;
      FakeBrowserWindow.instances.push(this);
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      const set = this.listeners.get(event) ?? new Set();
      set.add(listener);
      this.listeners.set(event, set);
      return this;
    }

    once(event: string, listener: (...args: unknown[]) => void): this {
      const wrapper = (...args: unknown[]): void => {
        this.listeners.get(event)?.delete(wrapper);
        listener(...args);
      };
      return this.on(event, wrapper);
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(...args);
      }
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    isVisible(): boolean {
      return this.visible && !this.destroyed;
    }

    isMinimized(): boolean {
      return this.minimized && !this.destroyed;
    }

    restore = vi.fn(() => {
      this.minimized = false;
    });

    show(): void {
      if (!this.destroyed) this.visible = true;
    }

    hide(): void {
      this.visible = false;
    }

    center = vi.fn();
    focus = vi.fn();
    setMenu = vi.fn();
    setMenuBarVisibility = vi.fn();
    removeMenu = vi.fn();
    loadFile = vi.fn(() => Promise.resolve());

    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }

    close(): void {
      if (this.destroyed) return;
      const event = {
        defaultPrevented: false,
        preventDefault(): void {
          this.defaultPrevented = true;
        },
      };
      this.emit('close', event);
      if (!event.defaultPrevented) this.destroy();
    }
  }

  return {
    FakeBrowserWindow,
    screen: {
      getPrimaryDisplay: vi.fn(() => ({
        workAreaSize: { width: 1920, height: 1040 },
      })),
    },
  };
});

vi.mock('electron', () => ({
  BrowserWindow: mocks.FakeBrowserWindow,
  screen: mocks.screen,
}));

import { SettingsWindowController } from '../src/main/settings-window';

function setup() {
  const onHidden = vi.fn();
  const controller = new SettingsWindowController({
    preloadPath: 'settings-preload.js',
    htmlPath: 'settings.html',
    assetsDir: 'missing-assets',
    onHidden,
  });
  return { controller, onHidden };
}

function flushImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('SettingsWindowController on-demand renderer lifecycle', () => {
  beforeEach(() => {
    mocks.FakeBrowserWindow.instances.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses Chromium default backgroundThrottling (not disabled)', () => {
    const { controller } = setup();
    controller.show();
    const win = mocks.FakeBrowserWindow.instances.at(-1)!;
    const webPreferences = win.options.webPreferences as Record<
      string,
      unknown
    >;
    expect(webPreferences.backgroundThrottling).not.toBe(false);
    expect('backgroundThrottling' in webPreferences).toBe(false);
  });

  it('hides immediately, defers destroy via setImmediate, and notifies onHidden exactly once', async () => {
    const { controller, onHidden } = setup();
    controller.show();
    const win = mocks.FakeBrowserWindow.instances.at(-1)!;
    win.emit('ready-to-show');
    expect(controller.isVisible()).toBe(true);

    controller.hide();
    expect(controller.isVisible()).toBe(false);
    expect(win.visible).toBe(false);
    expect(win.destroyed).toBe(false);
    expect(onHidden).toHaveBeenCalledTimes(1);
    controller.hide();
    expect(onHidden).toHaveBeenCalledTimes(1);

    await flushImmediate();
    expect(win.destroyed).toBe(true);
    expect(onHidden).toHaveBeenCalledTimes(1);

    controller.show();
    const win2 = mocks.FakeBrowserWindow.instances.at(-1)!;
    expect(win2).not.toBe(win);
    expect(win2.destroyed).toBe(false);
    controller.hide();
    await flushImmediate();
    expect(win2.destroyed).toBe(true);
    expect(onHidden).toHaveBeenCalledTimes(2);
  });

  it('does not let a deferred destroy from an older window affect a newly shown window', async () => {
    const { controller, onHidden } = setup();
    controller.show();
    const win1 = mocks.FakeBrowserWindow.instances.at(-1)!;
    win1.emit('ready-to-show');

    controller.hide();
    expect(onHidden).toHaveBeenCalledTimes(1);
    controller.show();
    const win2 = mocks.FakeBrowserWindow.instances.at(-1)!;
    win2.emit('ready-to-show');
    expect(win2).not.toBe(win1);

    await flushImmediate();
    expect(win1.destroyed).toBe(true);
    expect(win2.destroyed).toBe(false);
    expect(controller.isVisible()).toBe(true);
    expect(onHidden).toHaveBeenCalledTimes(1);
  });

  it('reports minimized windows as not visible and restores them on show()', () => {
    const { controller } = setup();
    controller.show();
    const win = mocks.FakeBrowserWindow.instances.at(-1)!;
    win.emit('ready-to-show');
    expect(controller.isVisible()).toBe(true);

    win.minimized = true;
    expect(controller.isVisible()).toBe(false);

    win.focus.mockClear();
    controller.show();
    expect(win.restore).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(controller.isVisible()).toBe(true);
  });

  it('lets a normal close event destroy the window and notifies once', () => {
    const { controller, onHidden } = setup();
    controller.show();
    const win = mocks.FakeBrowserWindow.instances.at(-1)!;
    win.emit('ready-to-show');
    win.close();
    expect(win.destroyed).toBe(true);
    expect(onHidden).toHaveBeenCalledTimes(1);
    controller.hide();
    expect(onHidden).toHaveBeenCalledTimes(1);
  });
});
