import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-plan-test-'));
const db = await import('../db.ts');
const { buildAutoPlan, defaultAvailability } = await import('../services/planner.ts');

function insertTask(id: string, kind: string, title: string, deadline: string | null, minutes: number) {
  const now = new Date().toISOString();
  db.run(`INSERT INTO tasks(id, source, source_id, kind, title, course_name, status, deadline, completed, active, ignored, pinned, priority, estimated_minutes, first_seen_at, last_seen_at, synced_at)
          VALUES (?, 'chaoxing', ?, ?, ?, '测试课程', '未完成', ?, 0, 1, 0, 0, 0, ?, ?, ?, ?)`,
    id, id, kind, title, deadline, minutes, now, now, now);
}

test('自动排程：先排紧截止任务，重排不产生重复且保留手动锁定块', () => {
  db.run('DELETE FROM tasks');
  db.run('DELETE FROM time_blocks');
  const now = new Date('2026-12-16T10:00:00+08:00');
  insertTask('a', 'exam', '马上截止的考试', '2026-12-16T12:00:00+08:00', 90);
  insertTask('b', 'chapter', '无截止章节', null, 60);
  insertTask('c', 'homework', '明天交的作业', '2026-12-17T10:00:00+08:00', 45);
  const avail = defaultAvailability();
  avail.days = Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map((d) => [d, [{ start: '10:30', end: '18:00' }]]));
  avail.horizonDays = 3; avail.maxDailyStudyMinutes = 180; avail.blockMinutes = 45; avail.breakMinutes = 10;
  db.setSetting('availability', avail);
  const nowIso = now.toISOString();
  db.run(`INSERT INTO time_blocks(id, task_id, title, kind, start_at, end_at, minutes, status, locked, source, created_at, updated_at)
          VALUES ('manual-1', NULL, '已锁定的课', 'manual', ?, ?, 60, 'planned', 1, 'manual', ?, ?)`,
    '2026-12-16T13:00:00+08:00', '2026-12-16T14:00:00+08:00', nowIso, nowIso);

  const first = buildAutoPlan({ now, trigger: 'test' });
  assert.ok(first.plannedBlocks >= 4);
  const auto = db.all<any>("SELECT * FROM time_blocks WHERE source = 'auto' ORDER BY start_at");
  const firstTaskA = auto.find((b) => b.task_id === 'a');
  assert.ok(firstTaskA);
  assert.equal(firstTaskA.start_at, new Date('2026-12-16T10:30:00+08:00').toISOString());
  assert.ok(auto.filter((b) => b.task_id === 'a').every((b) => new Date(b.end_at).getTime() <= new Date('2026-12-16T12:00:00+08:00').getTime()));
  assert.equal(db.get<any>("SELECT * FROM time_blocks WHERE id = 'manual-1'").locked, 1);
  assert.ok(auto.every((b) => !(b.start_at < '2026-12-16T13:00:00+08:00' && b.end_at > '2026-12-16T13:00:00+08:00')));

  const countBefore = auto.length;
  const second = buildAutoPlan({ now, trigger: 'again' });
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM time_blocks WHERE source = 'auto'")!.n, countBefore);
  assert.equal(second.plannedBlocks, countBefore);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM time_blocks WHERE id = 'manual-1'")!.n, 1);
});

