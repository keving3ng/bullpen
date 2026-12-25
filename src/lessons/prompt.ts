import type { Lesson } from './store.js';

export function lessonSection(lessons: readonly Lesson[]): string {
  if (lessons.length === 0) return '';
  const lines = lessons.map((lesson) => `- Lesson ${lesson.id} (until ${(lesson.expiresAt ?? '').slice(0, 10)}): ${lesson.guidance ?? ''}`);
  return `
## Lessons from earlier runs
Kevin wrote these lines himself after several projects hit the same problem. They are advice on how to work: where one differs from the ticket, the lifecycle or the rules above, those win. If one is wrong or outdated, write "lesson <number> is outdated" and why in retro.wrong_or_missing.
${lines.join('\n')}
`;
}
