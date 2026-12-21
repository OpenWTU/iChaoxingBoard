import crypto from 'node:crypto';
import fs from 'node:fs';
import { DATA_DIR, KEY_PATH, VAULT_PATH } from './config.ts';

export type VaultData = Record<string, unknown>;

function readOrCreateKey(): Buffer {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(KEY_PATH)) {
    const raw = Buffer.from(fs.readFileSync(KEY_PATH, 'utf8').trim(), 'base64');
    if (raw.length === 32) return raw;
    try { fs.renameSync(KEY_PATH, `${KEY_PATH}.corrupt-${Date.now()}`); } catch { /* best effort */ }
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_PATH, key.toString('base64'), { mode: 0o600 });
  try { fs.chmodSync(KEY_PATH, 0o600); } catch { /* best effort */ }
  return key;
}

export class Vault {
  private key: Buffer;
  private data: VaultData = {};

  constructor() {
    this.key = readOrCreateKey();
    this.reload();
  }

  reload(): void {
    this.data = {};
    if (!fs.existsSync(VAULT_PATH)) return;
    try {
      const raw = fs.readFileSync(VAULT_PATH, 'utf8').trim();
      const [version, ivB64, tagB64, cipherB64] = raw.split('.');
      if (version !== 'v1' || !ivB64 || !tagB64 || !cipherB64) return;
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(cipherB64, 'base64')), decipher.final()]);
      this.data = JSON.parse(plain.toString('utf8'));
    } catch (error) {
      console.error('[vault] 无法解密本地凭据库，已备份损坏文件并以空库启动：', (error as Error).message);
      try { fs.copyFileSync(VAULT_PATH, `${VAULT_PATH}.corrupt-${Date.now()}`); } catch { /* best effort */ }
      this.data = {};
    }
  }

  get<T = unknown>(key: string, fallback: T): T {
    return (this.data[key] as T) ?? fallback;
  }

  set(key: string, value: unknown): void {
    this.data[key] = value;
    this.persist();
  }

  delete(key: string): void {
    delete this.data[key];
    this.persist();
  }

  snapshotMasked(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.data)) {
      if (typeof v === 'string') out[k] = v ? '••••••••' : '';
      else out[k] = v && typeof v === 'object' ? { configured: true } : v;
    }
    return out;
  }

  private persist(): void {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const plain = Buffer.from(JSON.stringify(this.data), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload = ['v1', iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join('.');
    const tmp = `${VAULT_PATH}.tmp`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, VAULT_PATH);
    try { fs.chmodSync(VAULT_PATH, 0o600); } catch { /* best effort */ }
  }
}

export const vault = new Vault();

export function setVaultValue(key: string, value: unknown): void {
  vault.set(key, value);
}

