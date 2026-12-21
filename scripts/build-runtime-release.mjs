#!/usr/bin/env node
/**
 * 构建并打包 Android 运行时更新包（kexu-runtime-<version>.zip）及 runtime-manifest.json：
 * - 包根布局严格兼容 main.js 内 `new URL('./data/font_map_table.json', import.meta.url)`：
 *   main.js、data/font_map_table.json、package.json、runtime-meta.json、web/
 * - 可通过 --skip-build 复用已有 web/dist 与 android/app/src/main/assets/nodejs-project；
 * - 若环境变量存在 UPDATE_SIGNING_PRIVATE_KEY 且传入 --sign，则自动生成 runtime-manifest.json.sig；
 *   绝不向仓库写入生产私钥。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { computeSemverVersionCode, isSafeZipEntryPath, signBytes } from './sign-update.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 纯 Node 无外部依赖的最小标准 ZIP 写入器（DEFLATE 压缩，确定性排序，自动拒绝非法路径）。 */
export function createDeterministicZip(sourceDir, outZipPath) {
  const entries = [];
  function walk(dir, relBase = '') {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to pack symlink into runtime bundle: ${full}`);
      }
      const rel = relBase ? `${relBase}/${name}` : name;
      if (!isSafeZipEntryPath(rel)) {
        throw new Error(`Unsafe zip entry path: ${rel}`);
      }
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isFile()) {
        entries.push({ rel, full });
      }
    }
  }
  walk(sourceDir);

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const raw = fs.readFileSync(entry.full);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);
    const nameBuf = Buffer.from(entry.rel, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc >>> 0, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // DEFLATE
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc >>> 0, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });
  fs.writeFileSync(outZipPath, Buffer.concat([...localParts, centralBuf, eocd]));
  return entries.length;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function buildRuntimeManifestObject(opts) {
  const version = String(opts.version || '').trim().replace(/^runtime-v/i, '');
  const versionCode = computeSemverVersionCode(version);
  if (versionCode === null) {
    throw new Error(`Invalid stable runtime semver: "${opts.version}" (expected x.y.z)`);
  }
  const notes = Array.isArray(opts.notes)
    ? opts.notes.map((v) => String(v).trim()).filter(Boolean)
    : String(opts.notes || '').split(/\|\||\r?\n/).map((v) => v.trim()).filter(Boolean);
  return {
    schema: 1,
    channel: 'stable',
    keyId: String(opts.keyId || 'prod-2026-01').trim(),
    runtime: {
      version,
      versionCode,
      build: String(opts.build || `git-${Date.now()}`).trim(),
      minShellVersionCode: Number(opts.minShellVersionCode || 8),
      minShellVersionName: String(opts.minShellVersionName || '2.2.0').trim(),
      apiLevel: Number(opts.apiLevel || 1),
      url: String(opts.url || '').trim(),
      size: Number(opts.size || 0),
      sha256: String(opts.sha256 || '').trim().toLowerCase(),
      publishedAt: String(opts.publishedAt || new Date().toISOString()),
      notes: notes.length ? notes : [`运行时升级至 ${version}`],
      dbSchema: Number(opts.dbSchema || 1),
    },
  };
}

function parseArgs(argv) {
  const args = {
    version: process.env.RUNTIME_VERSION || '1.0.0',
    build: process.env.RUNTIME_BUILD || process.env.GITHUB_SHA?.slice(0, 12) || 'local',
    keyId: process.env.UPDATE_SIGNING_KEY_ID || 'prod-2026-01',
    minShellVersionCode: Number(process.env.MIN_SHELL_VERSION_CODE || 8),
    minShellVersionName: process.env.MIN_SHELL_VERSION_NAME || '2.2.0',
    apiLevel: Number(process.env.RUNTIME_API_LEVEL || 1),
    dbSchema: Number(process.env.RUNTIME_DB_SCHEMA || 1),
    repo: process.env.GITHUB_REPOSITORY || 'OpenWTU/iChaoxingBoard',
    url: process.env.RUNTIME_ARTIFACT_URL || '',
    notes: process.env.RUNTIME_NOTES || '',
    outDir: path.join(root, 'release-artifacts', 'runtime'),
    skipBuild: false,
    sign: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version' && argv[i + 1]) args.version = argv[++i];
    else if (a === '--build' && argv[i + 1]) args.build = argv[++i];
    else if (a === '--key-id' && argv[i + 1]) args.keyId = argv[++i];
    else if (a === '--min-shell-code' && argv[i + 1]) args.minShellVersionCode = Number(argv[++i]);
    else if (a === '--min-shell-name' && argv[i + 1]) args.minShellVersionName = argv[++i];
    else if (a === '--api-level' && argv[i + 1]) args.apiLevel = Number(argv[++i]);
    else if (a === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (a === '--notes' && argv[i + 1]) args.notes = argv[++i];
    else if (a === '--out-dir' && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (a === '--skip-build') args.skipBuild = true;
    else if (a === '--sign') args.sign = true;
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const cleanVersion = args.version.replace(/^runtime-v/i, '');
  const versionCode = computeSemverVersionCode(cleanVersion);
  if (versionCode === null) {
    console.error(`Invalid stable runtime version: "${args.version}". Only x.y.z semver is allowed on stable channel.`);
    process.exit(1);
  }

  if (!args.skipBuild) {
    execFileSync('npm', ['run', 'build', '-w', 'web'], { cwd: root, stdio: 'inherit' });
    execFileSync('node', [path.join(root, 'scripts', 'build-android-node.mjs')], {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        STUDY_RUNTIME_VERSION: cleanVersion,
        STUDY_RUNTIME_BUILD: args.build,
        STUDY_RUNTIME_API_LEVEL: String(args.apiLevel),
      },
    });
  }

  const bundleSource = path.join(root, 'android', 'app', 'src', 'main', 'assets', 'nodejs-project');
  for (const required of ['main.js', 'data/font_map_table.json', 'web/index.html']) {
    if (!fs.existsSync(path.join(bundleSource, required))) {
      console.error(`Missing required runtime file: ${required} in ${bundleSource}`);
      process.exit(1);
    }
  }

  fs.mkdirSync(args.outDir, { recursive: true });
  const zipName = `kexu-runtime-${cleanVersion}.zip`;
  const zipPath = path.join(args.outDir, zipName);
  const entryCount = createDeterministicZip(bundleSource, zipPath);
  const size = fs.statSync(zipPath).size;
  const sha256 = sha256File(zipPath);
  const artifactUrl = args.url || `https://github.com/${args.repo}/releases/download/runtime-v${cleanVersion}/${zipName}`;

  const manifest = buildRuntimeManifestObject({
    version: cleanVersion,
    build: args.build,
    keyId: args.keyId,
    minShellVersionCode: args.minShellVersionCode,
    minShellVersionName: args.minShellVersionName,
    apiLevel: args.apiLevel,
    dbSchema: args.dbSchema,
    url: artifactUrl,
    size,
    sha256,
    notes: args.notes,
  });

  const manifestPath = path.join(args.outDir, 'runtime-manifest.json');
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(manifestPath, manifestBytes);

  if (args.sign) {
    const privKey = String(process.env.UPDATE_SIGNING_PRIVATE_KEY || '').trim();
    if (!privKey) {
      console.error('--sign requested but UPDATE_SIGNING_PRIVATE_KEY env var is empty');
      process.exit(1);
    }
    const sig = signBytes(manifestBytes, privKey);
    fs.writeFileSync(`${manifestPath}.sig`, `${sig}\n`, 'utf8');
  }

  console.log(`Built ${zipName} (${entryCount} files, ${(size / 1024 / 1024).toFixed(2)} MB, sha256=${sha256.slice(0, 12)}…)`);
  console.log(`Manifest written to ${manifestPath}`);
}
