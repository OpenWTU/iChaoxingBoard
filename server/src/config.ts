import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(MODULE_DIR, '..', '..');
export const SERVER_DIR = path.join(ROOT_DIR, 'server');
export const WEB_DIST = process.env.STUDY_WEB_DIST
  ? path.resolve(process.env.STUDY_WEB_DIST)
  : path.join(ROOT_DIR, 'web', 'dist');
export const DATA_DIR = process.env.STUDY_DATA_DIR
  ? path.resolve(process.env.STUDY_DATA_DIR)
  : path.join(ROOT_DIR, 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const PORT = Number(process.env.PORT || 8787);
export const HOST = process.env.HOST || '127.0.0.1';
export const DB_PATH = path.join(DATA_DIR, 'study.db');
export const VAULT_PATH = path.join(DATA_DIR, 'vault.enc');
export const KEY_PATH = path.join(DATA_DIR, '.master.key');
export const TIMEZONE = 'Asia/Shanghai';
export const TZ_OFFSET = '+08:00';
export const APP_VERSION = '0.1.0';
export const APP_NAME = '课序';

export const DEFAULT_RUNTIME_VERSION = '1.0.0';
export const DEFAULT_RUNTIME_BUILD = 'seed';
export const DEFAULT_RUNTIME_API_LEVEL = 1;

export interface RuntimeInfo {
  runtimeVersion: string;
  runtimeBuild: string;
  apiLevel: number;
}

/** 读取当前运行时元信息（Android 壳通过环境变量注入，桌面端使用默认值）。 */
export function getRuntimeInfo(): RuntimeInfo {
  const runtimeVersion = String(process.env.STUDY_RUNTIME_VERSION || '').trim() || DEFAULT_RUNTIME_VERSION;
  const runtimeBuild = String(process.env.STUDY_RUNTIME_BUILD || '').trim() || DEFAULT_RUNTIME_BUILD;
  const parsedLevel = Number(process.env.STUDY_RUNTIME_API_LEVEL);
  const apiLevel = Number.isInteger(parsedLevel) && parsedLevel > 0 ? parsedLevel : DEFAULT_RUNTIME_API_LEVEL;
  return { runtimeVersion, runtimeBuild, apiLevel };
}
