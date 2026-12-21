#!/usr/bin/env node
/**
 * 生成 Ed25519 更新签名密钥对（Node.js 内置 crypto）：
 * - 私钥：PKCS#8 DER Base64（填入 GitHub Actions Secret `UPDATE_SIGNING_PRIVATE_KEY`，绝不可提交到仓库）
 * - 公钥：32 字节 raw Base64（直接兼容 Android Tink `Ed25519Verify`）
 *
 * 用法：
 *   node scripts/generate-update-keypair.mjs
 *   node scripts/generate-update-keypair.mjs --key-id prod-2026-01 --out ./tmp-keys
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 从 Ed25519 SPKI DER（44 字节）提取最后 32 字节 raw 公钥。 */
export function extractRawPublicKeyFromSpki(spkiDer) {
  const buf = Buffer.isBuffer(spkiDer) ? spkiDer : Buffer.from(spkiDer);
  if (buf.length !== 44) {
    throw new Error(`Unexpected Ed25519 SPKI DER length: ${buf.length} (expected 44)`);
  }
  return buf.subarray(12, 44);
}

export function generateEd25519Keypair(keyId = `key-${new Date().toISOString().slice(0, 10)}`) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pkcs8Der = privateKey.export({ type: 'pkcs8', format: 'der' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const rawPublic = extractRawPublicKeyFromSpki(spkiDer);
  return {
    keyId,
    privateKeyPkcs8Base64: Buffer.from(pkcs8Der).toString('base64'),
    publicKeyRawBase64: rawPublic.toString('base64'),
    publicKeySpkiBase64: Buffer.from(spkiDer).toString('base64'),
  };
}

function parseArgs(argv) {
  const args = { keyId: `prod-${new Date().toISOString().slice(0, 7)}`, out: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--key-id' && argv[i + 1]) args.keyId = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const kp = generateEd25519Keypair(args.keyId);
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    fs.writeFileSync(path.join(args.out, `${kp.keyId}.private.pkcs8.b64`), `${kp.privateKeyPkcs8Base64}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(args.out, `${kp.keyId}.public.raw.b64`), `${kp.publicKeyRawBase64}\n`);
    fs.writeFileSync(path.join(args.out, `${kp.keyId}.public.json`), JSON.stringify({ keyId: kp.keyId, publicKeyRawBase64: kp.publicKeyRawBase64 }, null, 2) + '\n');
    console.log(`Generated Ed25519 keypair in ${args.out} (DO NOT commit private key to git!)`);
  }
  console.log(JSON.stringify({
    keyId: kp.keyId,
    UPDATE_SIGNING_KEY_ID: kp.keyId,
    UPDATE_SIGNING_PRIVATE_KEY: kp.privateKeyPkcs8Base64,
    ANDROID_PUBLIC_KEY_RAW_BASE64: kp.publicKeyRawBase64,
    ANDROID_BUILD_CONFIG_ENTRY: `${kp.keyId}:${kp.publicKeyRawBase64}`,
  }, null, 2));
}
