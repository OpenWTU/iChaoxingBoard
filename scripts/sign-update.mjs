#!/usr/bin/env node
/**
 * 对更新 manifest 文件的原始 UTF-8 字节生成 detached Ed25519 签名（.sig）：
 * - 不对 JSON 做重新序列化，严格按磁盘原始字节签名与验签；
 * - .sig 内容为 64 字节签名的标准 Base64 文本（末尾换行，验签前 trim）。
 *
 * 用法：
 *   UPDATE_SIGNING_PRIVATE_KEY=<pkcs8-base64> node scripts/sign-update.mjs --in runtime-manifest.json
 *   node scripts/sign-update.mjs --in runtime-manifest.json --out runtime-manifest.json.sig --key-file key.b64
 *   node scripts/sign-update.mjs --verify --in runtime-manifest.json --sig runtime-manifest.json.sig --pub <raw-32b-base64>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** 由 32 字节 raw 公钥构造 Node crypto 可用的 SPKI KeyObject。 */
export function rawPublicKeyToKeyObject(rawPublicKeyBase64) {
  const raw = Buffer.from(String(rawPublicKeyBase64 || '').trim(), 'base64');
  if (raw.length !== 32) {
    throw new Error(`Invalid Ed25519 raw public key length: ${raw.length} (expected 32)`);
  }
  const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  return crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
}

/** 由 PKCS#8 DER Base64 私钥构造 Node crypto PrivateKey Object。 */
export function pkcs8PrivateKeyToKeyObject(privateKeyPkcs8Base64) {
  const der = Buffer.from(String(privateKeyPkcs8Base64 || '').trim(), 'base64');
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

/** 对原始字节签名，返回 64 字节签名的标准 Base64 字符串。 */
export function signBytes(rawBytes, privateKeyPkcs8Base64) {
  const data = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const keyObj = pkcs8PrivateKeyToKeyObject(privateKeyPkcs8Base64);
  const sig = crypto.sign(null, data, keyObj);
  if (sig.length !== 64) throw new Error(`Unexpected Ed25519 signature length: ${sig.length}`);
  return sig.toString('base64');
}

/** 校验原始字节与 detached Base64 签名。 */
export function verifyDetachedSignature(rawBytes, signatureBase64, rawPublicKeyBase64) {
  try {
    const data = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
    const sig = Buffer.from(String(signatureBase64 || '').trim(), 'base64');
    if (sig.length !== 64) return false;
    const pubKey = rawPublicKeyToKeyObject(rawPublicKeyBase64);
    return crypto.verify(null, data, pubKey, sig);
  } catch {
    return false;
  }
}

/** 计算稳定版 semver 对应的整数 versionCode（major*1000000 + minor*1000 + patch），拒绝非稳定版。 */
export function computeSemverVersionCode(version) {
  const m = String(version || '').trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (major > 2000 || minor >= 1000 || patch >= 1000) return null;
  return major * 1_000_000 + minor * 1_000 + patch;
}

/** 校验 ZIP 条目路径是否安全（拒绝绝对路径、路径穿越 ..、空路径）。 */
export function isSafeZipEntryPath(entryName) {
  const name = String(entryName || '').replace(/\\/g, '/');
  if (!name || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false;
  const segments = name.split('/');
  if (segments.some((seg) => seg === '..')) return false;
  return true;
}

function parseArgs(argv) {
  const args = { inFile: '', outFile: '', sigFile: '', keyBase64: '', keyFile: '', pubBase64: '', verify: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--in' && argv[i + 1]) args.inFile = argv[++i];
    else if (a === '--out' && argv[i + 1]) args.outFile = argv[++i];
    else if (a === '--sig' && argv[i + 1]) args.sigFile = argv[++i];
    else if (a === '--key-base64' && argv[i + 1]) args.keyBase64 = argv[++i];
    else if (a === '--key-file' && argv[i + 1]) args.keyFile = argv[++i];
    else if (a === '--pub' && argv[i + 1]) args.pubBase64 = argv[++i];
    else if (a === '--verify') args.verify = true;
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.inFile) {
    console.error('Usage: node scripts/sign-update.mjs --in <manifest.json> [--out <manifest.json.sig>] [--verify --sig <sig> --pub <raw-b64>]');
    process.exit(1);
  }
  const rawBytes = fs.readFileSync(args.inFile);
  if (args.verify) {
    const sigPath = args.sigFile || `${args.inFile}.sig`;
    const sigText = fs.readFileSync(sigPath, 'utf8');
    const ok = verifyDetachedSignature(rawBytes, sigText, args.pubBase64);
    if (!ok) {
      console.error('Signature verification FAILED');
      process.exit(2);
    }
    console.log('Signature verification OK');
    process.exit(0);
  }

  const keyB64 = args.keyBase64
    || (args.keyFile ? fs.readFileSync(args.keyFile, 'utf8').trim() : '')
    || String(process.env.UPDATE_SIGNING_PRIVATE_KEY || '').trim();
  if (!keyB64) {
    console.error('Missing private key: provide --key-base64, --key-file, or env UPDATE_SIGNING_PRIVATE_KEY');
    process.exit(1);
  }
  const sigB64 = signBytes(rawBytes, keyB64);
  const outPath = args.outFile || `${args.inFile}.sig`;
  fs.writeFileSync(outPath, `${sigB64}\n`, 'utf8');
  console.log(`Signed ${args.inFile} -> ${outPath}`);
}
