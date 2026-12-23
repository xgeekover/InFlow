import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const STATE_KEY = 'state-key';

/**
 * Hides what workflows remember. Their data is not masked, because a step needs the real values
 * after a restart, so it must not lie readable in the database.
 */
export class StateCipher {
  private readonly key: Buffer;
  constructor(key: Buffer) {
    this.key = key;
  }
  seal(name: string, value: unknown): Uint8Array {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    // Bound to its place: a value moved to another run or step does not open there.
    cipher.setAAD(Buffer.from(name));
    const body = Buffer.concat([cipher.update(JSON.stringify(value) ?? 'null', 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }
  open(name: string, sealed: Uint8Array): unknown {
    const bytes = Buffer.from(sealed);
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
  }
}

export interface KeyVault {
  /** Null when this PC has no key store, or the stored key cannot be opened any more. */
  load(): Promise<string | null>;
  /** False when nothing could be protected. */
  store(value: string): Promise<boolean>;
}

/**
 * The key belongs into the key store of the OS. A PC without one gets a file that only this user
 * can read: weaker, but without it no workflow could go on after a restart.
 */
export async function openStateCipher(dataDir: string, vault: KeyVault): Promise<StateCipher> {
  const usable = (text: string | null) => {
    const key = text === null ? null : Buffer.from(text, 'base64');
    return key?.length === 32 ? new StateCipher(key) : null;
  };
  const kept = usable(await vault.load().catch(() => null));
  if (kept) return kept;
  const file = join(dataDir, 'state.key');
  const filed = usable(await readFile(file, 'utf8').catch(() => null));
  if (filed) return filed;
  const made = randomBytes(32).toString('base64');
  if (!(await vault.store(made).catch(() => false))) {
    await writeFile(file, made, { mode: 0o600 });
    await chmod(file, 0o600);
  }
  return usable(made)!;
}
