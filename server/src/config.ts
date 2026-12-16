import fs from 'node:fs';
import path from 'node:path';

export const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');
export const SERVER_DIR = path.join(ROOT_DIR, 'server');
export const WEB_DIST = path.join(ROOT_DIR, 'web', 'dist');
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

