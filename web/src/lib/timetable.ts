import type { TimetableLesson } from '../types';

/**
 * 把同一天、同一门课、同一教师/教室且节次连续的课程合并成一段。
 * 例：第 3 节 + 第 4 节 + 第 5 节 → 第 3–5 节，时间线只占一行。
 */
export function mergeAdjacentLessons(lessons: TimetableLesson[]): TimetableLesson[] {
  const sorted = [...lessons].sort((a, b) => a.start_period - b.start_period || a.start_time.localeCompare(b.start_time));
  const merged: TimetableLesson[] = [];
  for (const lesson of sorted) {
    const last = merged[merged.length - 1];
    const sameBlock = last
      && last.day_of_week === lesson.day_of_week
      && last.course_name === lesson.course_name
      && last.teacher === lesson.teacher
      && last.room === lesson.room
      && lesson.start_period === last.end_period + 1;
    if (sameBlock) {
      last.end_period = Math.max(last.end_period, lesson.end_period);
      last.end_time = lesson.end_time > last.end_time ? lesson.end_time : last.end_time;
      last.weeks = [...new Set([...(last.weeks || []), ...(lesson.weeks || [])])].sort((a, b) => a - b);
    } else {
      merged.push({ ...lesson, weeks: [...(lesson.weeks || [])] });
    }
  }
  return merged;
}

export function periodLabel(start: number, end: number): string {
  return start === end ? `第 ${start} 节` : `第 ${start}–${end} 节`;
}

