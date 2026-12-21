import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-runtime-update-test-'));
process.env.STUDY_WEB_DIST = path.join(process.env.STUDY_DATA_DIR, 'no-web-dist');
process.env.STUDY_RUNTIME_VERSION = '1.2.3';
process.env.STUDY_RUNTIME_BUILD = 'testbuild99';
process.env.STUDY_RUNTIME_API_LEVEL = '1';

const { createApp } = await import('../app.ts');
const { run } = await import('../db.ts');

const scriptsDir = path.resolve(import.meta.dirname, '../../../scripts');
const importScript = async (name: string): Promise<any> =>
  import(pathToFileURL(path.join(scriptsDir, name)).href);

const keygenMod = await importScript('generate-update-keypair.mjs');
const signMod = await importScript('sign-update.mjs');
const buildMod = await importScript('build-runtime-release.mjs');

test('运行时元数据接口：/api/health 与 /api/runtime/status 空闲与忙碌判定', async () => {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/api`;
  try {
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json() as any;
    assert.equal(health.ok, true);
    assert.equal(health.name, '课序');
    assert.equal(health.runtimeVersion, '1.2.3');
    assert.equal(health.runtimeBuild, 'testbuild99');
    assert.equal(health.apiLevel, 1);

    const idleRes = await fetch(`${base}/runtime/status`);
    assert.equal(idleRes.status, 200);
    const idle = await idleRes.json() as any;
    assert.equal(idle.runtimeVersion, '1.2.3');
    assert.equal(idle.runtimeBuild, 'testbuild99');
    assert.equal(idle.apiLevel, 1);
    assert.equal(idle.busy, false);
    assert.equal(idle.activeAutomationJobs, 0);
    assert.equal(idle.pendingVideos, 0);
    assert.equal(idle.pendingVerification, 0);

    // 模拟一个正在执行的自动化任务，验证 busy 自动变为 true
    run(
      `INSERT INTO automation_jobs (task_id, kind, title, status, progress, message, log, attempts, created_at)
       VALUES (NULL, 'video', '测试任务', 'running', 10, '', '', 0, datetime('now'))`,
    );

    const busyRes = await fetch(`${base}/runtime/status`);
    assert.equal(busyRes.status, 200);
    const busy = await busyRes.json() as any;
    assert.equal(busy.busy, true);
    assert.equal(busy.activeAutomationJobs, 1);

    run(`UPDATE automation_jobs SET status = 'done' WHERE title = '测试任务'`);
    const idleAgain = await (await fetch(`${base}/runtime/status`)).json() as any;
    assert.equal(idleAgain.busy, false);

    // awaiting_submit 只是待人工提交的草稿，不占用后台执行，不应阻塞重启更新
    run(
      `INSERT INTO automation_jobs (task_id, kind, title, status, progress, message, log, attempts, created_at)
       VALUES (NULL, 'homework_submit', '待提交草稿', 'awaiting_submit', 100, '', '', 1, datetime('now'))`,
    );
    const awaiting = await (await fetch(`${base}/runtime/status`)).json() as any;
    assert.equal(awaiting.busy, false);
    assert.equal(awaiting.activeAutomationJobs, 0);
    run(`UPDATE automation_jobs SET status = 'done' WHERE title = '待提交草稿'`);
  } finally {
    server.close();
  }
});

test('Ed25519 detached 签名与验签测试向量（Node <-> Tink 32字节原始公钥兼容）', () => {
  const kp1 = keygenMod.generateEd25519Keypair('test-key-1');
  const kp2 = keygenMod.generateEd25519Keypair('test-key-2');

  const rawPub1 = Buffer.from(kp1.publicKeyRawBase64, 'base64');
  assert.equal(rawPub1.length, 32);

  const manifestBytes = Buffer.from(
    JSON.stringify({ schema: 1, channel: 'stable', keyId: 'test-key-1', runtime: { version: '1.0.1' } }, null, 2) + '\n',
    'utf8',
  );

  const sigB64 = signMod.signBytes(manifestBytes, kp1.privateKeyPkcs8Base64);
  assert.equal(Buffer.from(sigB64.trim(), 'base64').length, 64);

  assert.equal(signMod.verifyDetachedSignature(manifestBytes, `${sigB64}\n`, kp1.publicKeyRawBase64), true);
  assert.equal(signMod.verifyDetachedSignature(manifestBytes, sigB64, kp2.publicKeyRawBase64), false);

  // 篡改原始字节后验签必须失败
  const tampered = Buffer.from(manifestBytes);
  tampered[tampered.length - 2] = tampered[tampered.length - 2] === 0x20 ? 0x0a : 0x20;
  assert.equal(signMod.verifyDetachedSignature(tampered, sigB64, kp1.publicKeyRawBase64), false);

  // 非法签名长度必须失败
  assert.equal(signMod.verifyDetachedSignature(manifestBytes, 'AAAA', kp1.publicKeyRawBase64), false);
});

test('SemVer versionCode、路径穿越校验与确定性 ZIP 打包校验', () => {
  assert.equal(signMod.computeSemverVersionCode('1.0.0'), 1_000_000);
  assert.equal(signMod.computeSemverVersionCode('1.2.3'), 1_002_003);
  assert.equal(signMod.computeSemverVersionCode('1.0.0-beta.1'), null);
  assert.equal(signMod.computeSemverVersionCode('v1.0.0'), null);

  assert.equal(signMod.isSafeZipEntryPath('main.js'), true);
  assert.equal(signMod.isSafeZipEntryPath('data/font_map_table.json'), true);
  assert.equal(signMod.isSafeZipEntryPath('../evil.js'), false);
  assert.equal(signMod.isSafeZipEntryPath('/etc/passwd'), false);
  assert.equal(signMod.isSafeZipEntryPath('C:/evil.js'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-zip-test-'));
  const srcDir = path.join(tmpDir, 'src');
  fs.mkdirSync(path.join(srcDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(srcDir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'main.js'), 'console.log("ok");\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'data', 'font_map_table.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'web', 'index.html'), '<!doctype html>', 'utf8');

  const zipPath = path.join(tmpDir, 'runtime-1.0.1.zip');
  const entryCount = buildMod.createDeterministicZip(srcDir, zipPath);
  assert.equal(entryCount, 3);
  assert.ok(fs.statSync(zipPath).size > 0);
  assert.match(buildMod.sha256File(zipPath), /^[0-9a-f]{64}$/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
