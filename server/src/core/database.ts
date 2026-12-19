import { createRequire } from 'node:module';
import { DB_PATH } from '../config.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => any };

export const db: any = new DatabaseSync(DB_PATH);

// 并发章节/视频上报与页面查询同时写库时，SQLite 默认 rollback journal 会立即抛
// “database is locked”（真机多章节并发实测踩到，直接协议被迫切兜底）。
// 开启 WAL 并设置 busy_timeout：写锁冲突时等待释放而不是直接失败。
try {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 15000');
} catch (error) {
  console.error('[db] PRAGMA 初始化失败', error);
}
