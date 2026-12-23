import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CredentialStore,
  MAX_CREDENTIAL_ACCOUNT_LENGTH,
  MAX_CREDENTIAL_PASSWORD_LENGTH,
  normalizeCredentialInput,
  sanitizeSavedCredentials,
  type SafeStorageLike,
} from '../src/main/credential-store';

let tempDir = '';
let credentialPath = '';

function createSafeStorage(options: { available?: boolean; failEncrypt?: boolean } = {}) {
  const available = options.available ?? true;
  const encryptString = vi.fn((plainText: string) => {
    if (options.failEncrypt) throw new Error('encryption failed');
    return Buffer.from(`enc:${Buffer.from(plainText, 'utf8').toString('base64')}`, 'utf8');
  });
  const decryptString = vi.fn((encrypted: Buffer) => {
    const text = encrypted.toString('utf8');
    if (!text.startsWith('enc:')) throw new Error('corrupt ciphertext');
    return Buffer.from(text.slice(4), 'base64').toString('utf8');
  });
  const isEncryptionAvailable = vi.fn(() => available);
  return {
    safeStorage: {
      isEncryptionAvailable,
      encryptString,
      decryptString,
    } satisfies SafeStorageLike,
    isEncryptionAvailable,
    encryptString,
    decryptString,
  };
}

function listTmpFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migu-desktop-credentials-'));
  credentialPath = path.join(tempDir, 'auth-credentials.bin');
});

afterEach(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('CredentialStore', () => {
  it('saves, loads, checks and clears encrypted credentials atomically', () => {
    const mock = createSafeStorage();
    const store = new CredentialStore({
      filePath: credentialPath,
      safeStorage: mock.safeStorage,
      now: () => 1_700_000_000_000,
    });

    expect(store.hasSaved()).toBe(false);
    expect(store.load()).toBeNull();

    expect(store.save(' 13800138000 ', 's3cret-password')).toBe(true);
    expect(fs.existsSync(credentialPath)).toBe(true);
    expect(store.hasSaved()).toBe(true);
    expect(store.load()).toEqual({
      account: '13800138000',
      password: 's3cret-password',
      updatedAt: 1_700_000_000_000,
    });

    const rawOnDisk = fs.readFileSync(credentialPath);
    expect(rawOnDisk.toString('utf8')).not.toContain('s3cret-password');
    expect(rawOnDisk.toString('utf8')).not.toContain('13800138000');
    expect(mock.encryptString).toHaveBeenCalledTimes(1);
    expect(mock.encryptString.mock.calls[0]![0]).toContain('s3cret-password');
    expect(listTmpFiles(tempDir)).toEqual([]);

    const reloaded = new CredentialStore({
      filePath: credentialPath,
      safeStorage: mock.safeStorage,
    });
    expect(reloaded.load()).toEqual({
      account: '13800138000',
      password: 's3cret-password',
      updatedAt: 1_700_000_000_000,
    });

    store.clear();
    expect(fs.existsSync(credentialPath)).toBe(false);
    expect(store.hasSaved()).toBe(false);
    expect(store.load()).toBeNull();
    expect(listTmpFiles(tempDir)).toEqual([]);
  });

  it('refuses to write plaintext when encryption is unavailable', () => {
    const mock = createSafeStorage({ available: false });
    const store = new CredentialStore({
      filePath: credentialPath,
      safeStorage: mock.safeStorage,
    });

    expect(store.save('13800138000', 's3cret-password')).toBe(false);
    expect(fs.existsSync(credentialPath)).toBe(false);
    expect(store.hasSaved()).toBe(false);
    expect(store.load()).toBeNull();
    expect(mock.encryptString).not.toHaveBeenCalled();
  });

  it('fails safely when encryption throws or is unavailable at load time', () => {
    const failing = createSafeStorage({ failEncrypt: true });
    const failingStore = new CredentialStore({
      filePath: credentialPath,
      safeStorage: failing.safeStorage,
    });
    expect(failingStore.save('13800138000', 's3cret-password')).toBe(false);
    expect(fs.existsSync(credentialPath)).toBe(false);

    const working = createSafeStorage();
    const store = new CredentialStore({
      filePath: credentialPath,
      safeStorage: working.safeStorage,
    });
    expect(store.save('13800138000', 's3cret-password')).toBe(true);

    const unavailable = createSafeStorage({ available: false });
    const later = new CredentialStore({
      filePath: credentialPath,
      safeStorage: unavailable.safeStorage,
    });
    expect(later.load()).toBeNull();
    expect(later.hasSaved()).toBe(false);
  });

  it('rejects invalid or empty account and password values', () => {
    const mock = createSafeStorage();
    const store = new CredentialStore({
      filePath: credentialPath,
      safeStorage: mock.safeStorage,
    });

    expect(store.save('', 'password')).toBe(false);
    expect(store.save('   ', 'password')).toBe(false);
    expect(store.save('account', '')).toBe(false);
    expect(store.save('account\0name', 'password')).toBe(false);
    expect(store.save('a'.repeat(MAX_CREDENTIAL_ACCOUNT_LENGTH + 1), 'password')).toBe(false);
    expect(store.save('account', 'p'.repeat(MAX_CREDENTIAL_PASSWORD_LENGTH + 1))).toBe(false);
    expect(store.save(123 as unknown as string, 'password')).toBe(false);
    expect(store.save('account', null as unknown as string)).toBe(false);
    expect(fs.existsSync(credentialPath)).toBe(false);
    expect(mock.encryptString).not.toHaveBeenCalled();

    expect(normalizeCredentialInput('  user  ', 'pass')).toEqual({
      account: 'user',
      password: 'pass',
    });
    expect(normalizeCredentialInput('   ', 'pass')).toBeNull();
    expect(normalizeCredentialInput('user', '')).toBeNull();
  });

  it('handles corrupt, truncated, or structurally invalid files safely', () => {
    const mock = createSafeStorage();
    const store = new CredentialStore({
      filePath: credentialPath,
      safeStorage: mock.safeStorage,
    });

    fs.writeFileSync(credentialPath, 'not an encrypted payload', 'utf8');
    expect(() => store.load()).not.toThrow();
    expect(store.load()).toBeNull();
    expect(store.hasSaved()).toBe(false);

    fs.writeFileSync(credentialPath, Buffer.alloc(0));
    expect(store.load()).toBeNull();

    fs.writeFileSync(credentialPath, Buffer.from('{"account":"user"', 'utf8'));
    expect(store.load()).toBeNull();

    const invalidRecords: unknown[] = [
      null,
      [],
      { account: '', password: 'pass', updatedAt: 1 },
      { account: 'user', password: '', updatedAt: 1 },
      { account: 'user', password: 'pass', updatedAt: 'yesterday' },
      { account: 'user', password: 'pass', updatedAt: Number.NaN },
      { account: 'a'.repeat(MAX_CREDENTIAL_ACCOUNT_LENGTH + 1), password: 'pass', updatedAt: 1 },
    ];
    for (const record of invalidRecords) {
      fs.writeFileSync(
        credentialPath,
        mock.safeStorage.encryptString(JSON.stringify(record)),
      );
      expect(store.load()).toBeNull();
    }

    expect(sanitizeSavedCredentials({ account: ' user ', password: 'pw', updatedAt: 5 })).toEqual({
      account: 'user',
      password: 'pw',
      updatedAt: 5,
    });
    expect(sanitizeSavedCredentials({ account: 'user', password: 'pw', updatedAt: 0 })).toBeNull();

    const huge = Buffer.alloc(70 * 1024, 1);
    fs.writeFileSync(credentialPath, huge);
    expect(store.load()).toBeNull();
  });
});
