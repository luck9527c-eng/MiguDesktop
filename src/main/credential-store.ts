import fs from 'node:fs';
import { isRecord } from '../shared/defaults';
import { writeFileAtomic } from './config-store';

export const AUTH_CREDENTIALS_FILE_NAME = 'auth-credentials.bin';
export const MAX_CREDENTIAL_ACCOUNT_LENGTH = 256;
export const MAX_CREDENTIAL_PASSWORD_LENGTH = 512;
const MAX_PLAINTEXT_CHARS = 4096;
const MAX_ENCRYPTED_FILE_BYTES = 64 * 1024;

export interface SavedCredentials {
  account: string;
  password: string;
  updatedAt: number;
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface CredentialStoreOptions {
  filePath: string;
  safeStorage: SafeStorageLike;
  now?: () => number;
}

/**
 * Validate and normalize an account/password pair captured from a login form.
 * Account whitespace is trimmed; passwords are kept byte-for-byte. Empty,
 * oversized, or control-character account values are rejected.
 */
export function normalizeCredentialInput(
  account: unknown,
  password: unknown,
): { account: string; password: string } | null {
  if (typeof account !== 'string' || typeof password !== 'string') return null;
  const normalizedAccount = account.trim();
  if (
    !normalizedAccount ||
    normalizedAccount.length > MAX_CREDENTIAL_ACCOUNT_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(normalizedAccount)
  ) {
    return null;
  }
  if (!password || password.length > MAX_CREDENTIAL_PASSWORD_LENGTH) {
    return null;
  }
  return { account: normalizedAccount, password };
}

export function sanitizeSavedCredentials(raw: unknown): SavedCredentials | null {
  if (!isRecord(raw)) return null;
  const normalized = normalizeCredentialInput(raw.account, raw.password);
  if (!normalized) return null;
  const updatedAt = raw.updatedAt;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return null;
  }
  return {
    account: normalized.account,
    password: normalized.password,
    updatedAt,
  };
}

/**
 * Encrypted at-rest store for optional "Remember Me" credentials. Encryption is
 * delegated to Electron's safeStorage (Windows DPAPI); plaintext credentials
 * are never written to disk, and every failure mode degrades to "no saved
 * credentials" instead of crashing the app.
 */
export class CredentialStore {
  constructor(private readonly options: CredentialStoreOptions) {}

  getFilePath(): string {
    return this.options.filePath;
  }

  private isEncryptionAvailable(): boolean {
    try {
      return this.options.safeStorage.isEncryptionAvailable() === true;
    } catch {
      return false;
    }
  }

  private now(): number {
    try {
      const value = this.options.now ? this.options.now() : Date.now();
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value;
      }
    } catch {
      // Fall back to the system clock below.
    }
    return Date.now();
  }

  hasSaved(): boolean {
    return this.load() !== null;
  }

  load(): SavedCredentials | null {
    if (!this.isEncryptionAvailable()) return null;
    let encrypted: Buffer;
    try {
      const stats = fs.statSync(this.options.filePath);
      if (
        !stats.isFile() ||
        stats.size <= 0 ||
        stats.size > MAX_ENCRYPTED_FILE_BYTES
      ) {
        return null;
      }
      encrypted = fs.readFileSync(this.options.filePath);
    } catch {
      return null;
    }
    if (!encrypted || encrypted.length === 0) return null;
    try {
      const plaintext = this.options.safeStorage.decryptString(encrypted);
      if (
        typeof plaintext !== 'string' ||
        !plaintext ||
        plaintext.length > MAX_PLAINTEXT_CHARS
      ) {
        return null;
      }
      return sanitizeSavedCredentials(JSON.parse(plaintext) as unknown);
    } catch {
      return null;
    }
  }

  save(account: string, password: string): boolean {
    const normalized = normalizeCredentialInput(account, password);
    if (!normalized) return false;
    if (!this.isEncryptionAvailable()) return false;

    const record: SavedCredentials = {
      account: normalized.account,
      password: normalized.password,
      updatedAt: this.now(),
    };
    let encrypted: Buffer;
    try {
      encrypted = this.options.safeStorage.encryptString(JSON.stringify(record));
    } catch {
      return false;
    }
    if (!encrypted || encrypted.length === 0) return false;

    try {
      writeFileAtomic(this.options.filePath, encrypted);
      return true;
    } catch {
      // Never log credential values; the caller treats this as "not saved".
      return false;
    }
  }

  clear(): void {
    try {
      fs.unlinkSync(this.options.filePath);
    } catch {
      // Already missing or inaccessible; no plaintext fallback is ever written.
    }
  }
}
