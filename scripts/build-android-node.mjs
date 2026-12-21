#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'android', 'app', 'src', 'main', 'assets', 'nodejs-project');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(root, 'server', 'src', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  mainFields: ['module', 'main'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __pathDirname } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __pathDirname(__filename);",
  },
  outfile: path.join(outDir, 'main.js'),
  logLevel: 'info',
});

const fontDataDir = path.join(outDir, 'data');
fs.mkdirSync(fontDataDir, { recursive: true });
fs.copyFileSync(
  path.join(root, 'server', 'src', 'chaoxing', 'data', 'font_map_table.json'),
  path.join(fontDataDir, 'font_map_table.json'),
);

fs.cpSync(path.join(root, 'web', 'dist'), path.join(outDir, 'web'), { recursive: true });

fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({
  name: 'ichaoxingboard-mobile-node',
  private: true,
  type: 'module',
  main: 'main.js',
}, null, 2));


const runtimeVersion = String(process.env.STUDY_RUNTIME_VERSION || '1.0.0').trim();
const runtimeBuild = String(process.env.STUDY_RUNTIME_BUILD || 'seed').trim();
const runtimeApiLevel = Number(process.env.STUDY_RUNTIME_API_LEVEL || 1) || 1;
const vMatch = runtimeVersion.match(/^(\d+)\.(\d+)\.(\d+)$/);
const runtimeVersionCode = vMatch ? Number(vMatch[1]) * 1000000 + Number(vMatch[2]) * 1000 + Number(vMatch[3]) : 1000000;
fs.writeFileSync(path.join(outDir, 'runtime-meta.json'), JSON.stringify({
  version: runtimeVersion,
  versionCode: runtimeVersionCode,
  build: runtimeBuild,
  apiLevel: runtimeApiLevel,
}, null, 2) + '\n');

const size = fs.readdirSync(outDir).reduce((sum, name) => {
  const p = path.join(outDir, name);
  const s = fs.statSync(p);
  return sum + (s.isDirectory() ? 0 : s.size);
}, 0);
console.log(`Android Node bundle written to ${path.relative(root, outDir)} (${(size / 1024 / 1024).toFixed(2)} MB top-level files)`);
