import { randomUUID } from 'node:crypto';
import { safeStorage } from 'electron';
import type { SecretStatus } from '../shared/ipc.ts';

/**
 * Encrypts with the key store of the OS. When there is none, a secret stays in memory until the
 * app closes: writing it to disk with a key anyone can derive would only look safe.
 */
export class SecretVault {
  private readonly memory = new Map<string, string>();

  status(): SecretStatus {
    const backend =
      process.platform === 'linux'
        ? safeStorage.getSelectedStorageBackend()
        : process.platform === 'darwin'
          ? 'keychain'
          : 'dpapi';
    const usable = safeStorage.isEncryptionAvailable() && backend !== 'basic_text' && backend !== 'unknown';
    return { protection: usable ? 'os' : 'memory', backend };
  }

  /** Returns the text to store, or null when nothing may be written to disk. */
  seal(id: string | null, value: string): { id: string; ciphertext: string | null } {
    const key = id ?? randomUUID();
    if (this.status().protection === 'os') {
      this.memory.delete(key);
      return { id: key, ciphertext: safeStorage.encryptString(value).toString('base64') };
    }
    this.memory.set(key, value);
    return { id: key, ciphertext: null };
  }
  /** Null when there is no key store. */
  protect(value: string): string | null {
    return this.status().protection === 'os' ? safeStorage.encryptString(value).toString('base64') : null;
  }
  forget(id: string) {
    this.memory.delete(id);
  }

  resolve(items: { id: string; ciphertext: string | null }[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const { id, ciphertext } of items) {
      const kept = this.memory.get(id);
      if (kept !== undefined) out[id] = kept;
      else if (ciphertext) {
        try {
          out[id] = safeStorage.decryptString(Buffer.from(ciphertext, 'base64'));
        } catch {
          // Encrypted on another PC or by another user. The caller reports it as missing.
        }
      }
    }
    return out;
  }
}
