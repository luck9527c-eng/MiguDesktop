import { describe, expect, it } from 'vitest';
import {
  ShortcutManager,
  findDuplicateAccelerators,
  formatAcceleratorForDisplay,
  isSystemManagedMediaAccelerator,
  keyboardEventToAccelerator,
  validateAccelerator,
  type ShortcutHandlers,
  type ShortcutRegistrar,
} from '../src/main/shortcut-manager';
import {
  DEFAULT_ACCELERATORS,
  SHORTCUT_ACTIONS,
} from '../src/shared/defaults';
import type { ShortcutBindings, ShortcutConfig } from '../src/shared/types';

class FakeRegistrar implements ShortcutRegistrar {
  readonly registered = new Map<string, () => void>();
  readonly calls: string[] = [];
  readonly occupied = new Set<string>();
  readonly throws = new Set<string>();

  register(accelerator: string, callback: () => void): boolean {
    this.calls.push(`register:${accelerator}`);
    if (this.throws.has(accelerator)) throw new Error('registrar exploded');
    if (this.occupied.has(accelerator) || this.registered.has(accelerator)) {
      return false;
    }
    this.registered.set(accelerator, callback);
    return true;
  }

  unregister(accelerator: string): void {
    this.calls.push(`unregister:${accelerator}`);
    this.registered.delete(accelerator);
  }
}

function config(
  overrides: Partial<ShortcutBindings> = {},
  enabled = true,
): ShortcutConfig {
  return {
    enabled,
    bindings: { ...DEFAULT_ACCELERATORS, ...overrides },
  };
}

function makeHandlers(log: string[]): ShortcutHandlers {
  return {
    playPause: () => log.push('playPause'),
    previousTrack: () => log.push('previousTrack'),
    nextTrack: () => log.push('nextTrack'),
    toggleMiniPlayer: () => log.push('toggleMiniPlayer'),
    toggleMainWindow: () => log.push('toggleMainWindow'),
    toggleDesktopLyrics: () => log.push('toggleDesktopLyrics'),
  };
}

describe('validateAccelerator', () => {
  it('accepts and canonicalizes valid Electron accelerators', () => {
    expect(validateAccelerator('CmdOrCtrl+Alt+Space')).toEqual({
      valid: true,
      accelerator: 'CommandOrControl+Alt+Space',
    });
    expect(validateAccelerator('shift+ctrl+p')).toEqual({
      valid: true,
      accelerator: 'Control+Shift+P',
    });
    expect(validateAccelerator('Option+CommandOrControl+Left')).toEqual({
      valid: true,
      accelerator: 'CommandOrControl+Alt+Left',
    });
    expect(validateAccelerator('F5').valid).toBe(true);
    expect(validateAccelerator('Alt+Enter')).toEqual({
      valid: true,
      accelerator: 'Alt+Return',
    });
    expect(validateAccelerator('Super+,').valid).toBe(true);
    expect(validateAccelerator('Ctrl+Shift+Plus').valid).toBe(true);
    expect(validateAccelerator('MediaPlayPause').valid).toBe(true);
  });

  it('rejects malformed, unknown and unsafe bare accelerators', () => {
    const cases: Array<[string, string]> = [
      ['', '不能为空'],
      ['Ctrl+Alt', '缺少主按键'],
      ['Ctrl+Ctrl+A', '修饰键重复'],
      ['CommandOrControl+Control+A', '修饰键重复'],
      ['CmdOrCtrl+Ctrl+Space', '修饰键重复'],
      ['Ctrl+Banana', '不支持的按键'],
      ['Bogus+A', '未知的修饰键'],
      ['A', '修饰键'],
      ['1', '修饰键'],
      ['Ctrl+Alt+', '格式无效'],
      ['Ctrl++', '格式无效'],
    ];
    for (const [accelerator, fragment] of cases) {
      const result = validateAccelerator(accelerator);
      expect(result.valid, accelerator).toBe(false);
      expect(result.error, accelerator).toContain(fragment);
    }
  });

  it('detects system-managed media transport keys', () => {
    expect(isSystemManagedMediaAccelerator('MediaPlayPause')).toBe(true);
    expect(isSystemManagedMediaAccelerator('MediaNextTrack')).toBe(true);
    expect(isSystemManagedMediaAccelerator('MediaPreviousTrack')).toBe(true);
    expect(isSystemManagedMediaAccelerator('MediaStop')).toBe(true);
    expect(isSystemManagedMediaAccelerator('CommandOrControl+Alt+Space')).toBe(
      false,
    );
  });
});

describe('keyboardEventToAccelerator', () => {
  it('maps common Windows recording combinations', () => {
    expect(
      keyboardEventToAccelerator({
        key: ' ',
        code: 'Space',
        ctrlKey: true,
        altKey: true,
      }),
    ).toBe('CommandOrControl+Alt+Space');
    expect(
      keyboardEventToAccelerator({
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        ctrlKey: true,
        altKey: true,
      }),
    ).toBe('CommandOrControl+Alt+Left');
    expect(
      keyboardEventToAccelerator({
        key: 'm',
        code: 'KeyM',
        ctrlKey: true,
        altKey: true,
      }),
    ).toBe('CommandOrControl+Alt+M');
    expect(
      keyboardEventToAccelerator({
        key: 'M',
        code: 'KeyM',
        ctrlKey: true,
        shiftKey: true,
      }),
    ).toBe('CommandOrControl+Shift+M');
    expect(
      keyboardEventToAccelerator({ key: 'F8', code: 'F8' }),
    ).toBe('F8');
    expect(
      keyboardEventToAccelerator({ key: '+', code: 'Equal', shiftKey: true }),
    ).toBe('Shift+Plus');
    expect(
      keyboardEventToAccelerator({
        key: '7',
        code: 'Numpad7',
        altKey: true,
      }),
    ).toBe('Alt+num7');
  });

  it('ignores modifier-only presses and unsupported keys', () => {
    expect(
      keyboardEventToAccelerator({ key: 'Control', code: 'ControlLeft', ctrlKey: true }),
    ).toBeNull();
    expect(
      keyboardEventToAccelerator({ key: 'Alt', code: 'AltRight', altKey: true }),
    ).toBeNull();
    expect(
      keyboardEventToAccelerator({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }),
    ).toBeNull();
    expect(
      keyboardEventToAccelerator({ key: 'Unidentified', code: '' }),
    ).toBeNull();
  });
});

describe('findDuplicateAccelerators', () => {
  it('reports every action sharing the same normalized accelerator', () => {
    const conflicts = findDuplicateAccelerators({
      ...DEFAULT_ACCELERATORS,
      playPause: 'Ctrl+Alt+X',
      nextTrack: 'control + option + x',
      previousTrack: '',
    });
    expect(conflicts.playPause).toEqual(['nextTrack']);
    expect(conflicts.nextTrack).toEqual(['playPause']);
    expect(conflicts.previousTrack).toBeUndefined();
    expect(conflicts.toggleMiniPlayer).toBeUndefined();
    expect(conflicts.toggleDesktopLyrics).toBeUndefined();
  });

  it('treats CommandOrControl and Control as equivalent on non-macOS platforms', () => {
    const bindings: ShortcutBindings = {
      ...DEFAULT_ACCELERATORS,
      playPause: 'CommandOrControl+Alt+X',
      nextTrack: 'Control+Alt+X',
    };
    const winConflicts = findDuplicateAccelerators(bindings, 'win32');
    expect(winConflicts.playPause).toEqual(['nextTrack']);
    expect(winConflicts.nextTrack).toEqual(['playPause']);

    const macConflicts = findDuplicateAccelerators(bindings, 'darwin');
    expect(macConflicts.playPause).toBeUndefined();
    expect(macConflicts.nextTrack).toBeUndefined();
  });
});

describe('ShortcutManager', () => {
  it('registers all default accelerators and dispatches to the right handler', () => {
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    const log: string[] = [];
    const statuses = manager.apply(config(), makeHandlers(log));

    for (const action of SHORTCUT_ACTIONS) {
      expect(statuses[action].registered).toBe(true);
      expect(statuses[action].error).toBeUndefined();
      expect(statuses[action].accelerator).toBe(DEFAULT_ACCELERATORS[action]);
    }
    expect(DEFAULT_ACCELERATORS.toggleDesktopLyrics).toBe(
      'CommandOrControl+Alt+L',
    );
    expect(registrar.registered.size).toBe(6);

    for (const action of SHORTCUT_ACTIONS) {
      const callback = registrar.registered.get(DEFAULT_ACCELERATORS[action]);
      expect(callback).toBeTypeOf('function');
      callback?.();
    }
    expect(log).toEqual([...SHORTCUT_ACTIONS]);
  });

  it('reports internal duplicates without registering the conflicting actions', () => {
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    const statuses = manager.apply(
      config({ playPause: 'Ctrl+Alt+X', nextTrack: 'Control+Alt+X' }),
      makeHandlers([]),
    );

    expect(statuses.playPause.registered).toBe(false);
    expect(statuses.nextTrack.registered).toBe(false);
    expect(statuses.playPause.error).toContain('重复');
    expect(statuses.playPause.error).toContain('下一首');
    expect(statuses.nextTrack.error).toContain('播放 / 暂停');
    expect(registrar.registered.has('Control+Alt+X')).toBe(false);
    expect(registrar.registered.size).toBe(4);
  });

  it('detects CommandOrControl vs Control conflicts when applying on non-macOS', () => {
    if (process.platform === 'darwin') return;
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    const statuses = manager.apply(
      config({
        playPause: 'CommandOrControl+Alt+X',
        nextTrack: 'Ctrl+Alt+X',
      }),
      makeHandlers([]),
    );
    expect(statuses.playPause.registered).toBe(false);
    expect(statuses.nextTrack.registered).toBe(false);
    expect(statuses.playPause.error).toContain('重复');
    expect(statuses.nextTrack.error).toContain('重复');
    expect(registrar.registered.size).toBe(4);
  });

  it('records OS-occupied accelerators returned as false instead of throwing', () => {
    const registrar = new FakeRegistrar();
    registrar.occupied.add('CommandOrControl+Alt+M');
    const manager = new ShortcutManager(registrar);
    const statuses = manager.apply(config(), makeHandlers([]));

    expect(statuses.toggleMiniPlayer.registered).toBe(false);
    expect(statuses.toggleMiniPlayer.error).toContain('占用');
    expect(statuses.playPause.registered).toBe(true);
    expect(statuses.toggleMainWindow.registered).toBe(true);
    expect(registrar.registered.has('CommandOrControl+Alt+M')).toBe(false);
  });

  it('captures registrar exceptions as a per-action error', () => {
    const registrar = new FakeRegistrar();
    registrar.throws.add('CommandOrControl+Alt+H');
    const manager = new ShortcutManager(registrar);
    const statuses = manager.apply(config(), makeHandlers([]));

    expect(statuses.toggleMainWindow.registered).toBe(false);
    expect(statuses.toggleMainWindow.error).toContain('注册失败');
    expect(statuses.toggleMainWindow.error).toContain('registrar exploded');
    expect(statuses.playPause.registered).toBe(true);
  });

  it('blocks invalid syntax and SMTC media transport keys', () => {
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    const statuses = manager.apply(
      config({ playPause: 'Ctrl+Alt', previousTrack: 'MediaPlayPause' }),
      makeHandlers([]),
    );

    expect(statuses.playPause.registered).toBe(false);
    expect(statuses.playPause.error).toContain('缺少主按键');
    expect(statuses.previousTrack.registered).toBe(false);
    expect(statuses.previousTrack.error).toContain('SMTC');
    expect(registrar.calls).not.toContain('register:MediaPlayPause');
    expect(registrar.calls).not.toContain('register:Ctrl+Alt');
    expect(registrar.registered.size).toBe(4);
  });

  it('treats an empty accelerator as intentionally unassigned', () => {
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    const statuses = manager.apply(config({ nextTrack: '' }), makeHandlers([]));

    expect(statuses.nextTrack).toEqual({ accelerator: '', registered: false });
    expect(statuses.playPause.registered).toBe(true);
    expect(registrar.registered.size).toBe(5);
    expect(registrar.calls.some((call) => call === 'register:')).toBe(false);
  });

  it('unregisters everything when the master toggle is disabled', () => {
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    manager.apply(config(), makeHandlers([]));
    expect(registrar.registered.size).toBe(6);

    const statuses = manager.apply(config({}, false), makeHandlers([]));
    for (const action of SHORTCUT_ACTIONS) {
      expect(statuses[action].registered).toBe(false);
      expect(statuses[action].error).toBeUndefined();
    }
    expect(registrar.registered.size).toBe(0);
    expect(registrar.calls.filter((call) => call.startsWith('unregister:'))).toHaveLength(6);
  });

  it('reconfigures cleanly and getStatuses returns defensive copies', () => {
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    manager.apply(config(), makeHandlers([]));
    const newConfig = config({ playPause: 'Ctrl+Shift+P' });
    const statuses = manager.apply(newConfig, makeHandlers([]));

    expect(registrar.registered.has(DEFAULT_ACCELERATORS.playPause)).toBe(false);
    expect(registrar.registered.has('Control+Shift+P')).toBe(true);
    expect(statuses.playPause.accelerator).toBe('Control+Shift+P');
    expect(registrar.registered.size).toBe(6);

    statuses.playPause.registered = false;
    expect(manager.getStatuses().playPause.registered).toBe(true);

    manager.unregisterAll();
    expect(registrar.registered.size).toBe(0);
    expect(manager.getStatuses().playPause.registered).toBe(false);
  });

  it('suspends registrations while recording keys and restores them via apply', () => {
    const registrar = new FakeRegistrar();
    const manager = new ShortcutManager(registrar);
    manager.apply(config(), makeHandlers([]));
    expect(registrar.registered.size).toBe(6);

    manager.suspend();
    expect(manager.isSuspended()).toBe(true);
    expect(registrar.registered.size).toBe(0);
    manager.suspend();
    expect(registrar.registered.size).toBe(0);

    manager.resume();
    expect(manager.isSuspended()).toBe(false);
    expect(registrar.registered.size).toBe(0);

    const statuses = manager.apply(config(), makeHandlers([]));
    expect(manager.isSuspended()).toBe(false);
    expect(registrar.registered.size).toBe(6);
    expect(statuses.playPause.registered).toBe(true);
  });
});

describe('formatAcceleratorForDisplay', () => {
  it('renders CommandOrControl as Ctrl for Windows users', () => {
    expect(formatAcceleratorForDisplay('CommandOrControl+Alt+Space')).toBe(
      'Ctrl+Alt+Space',
    );
    expect(formatAcceleratorForDisplay('Control+Shift+P')).toBe('Ctrl+Shift+P');
    expect(formatAcceleratorForDisplay('Super+Left')).toBe('Win+Left');
    expect(formatAcceleratorForDisplay('')).toBe('');
  });
});
