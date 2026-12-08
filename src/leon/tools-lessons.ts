import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { draftLesson, MAX_LESSON_CHARS } from '../lessons.js';
import { appendEvent } from '../store/events.js';
import { defineTool, LEON_ACTOR, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { isTypedByKevin } from './turn-context.js';

const NEEDS_TYPED_CORRECTION = 'a lesson can only be drafted while handling a message Kevin typed himself (not voice, forwarded, a button tap, a heartbeat or a job)';

export const DRAFT_LESSON_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name the lesson applies to'),
  lesson: z.string().min(1).max(MAX_LESSON_CHARS).describe('One plain line saying what to do differently next time'),
};

/** BULLPEN-92: Leon drafts; only Kevin's /lesson keep makes a lesson active. */
export function buildLessonTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const draft = defineTool(
    deps,
    'propose_lesson',
    "When Kevin's typed message corrects you or an agent, draft the one-line lesson. It does nothing until he keeps it in the weekly batch.",
    DRAFT_LESSON_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      // The evidence is Kevin's own message from the turn, never tool input.
      if (origin.kind !== 'kevin_telegram' || !isTypedByKevin(origin) || origin.tapped === true) {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'propose_lesson', reason: NEEDS_TYPED_CORRECTION } });
        return `refused: ${NEEDS_TYPED_CORRECTION}`;
      }
      const project = resolveProject(deps.projects, input.project);
      const result = draftLesson(deps.db, deps.redactor, { project, text: input.lesson, evidence: `you wrote: ${origin.text}`, source: 'correction' });
      if (!result.ok) return `refused: ${result.reason}`;
      return `drafted lesson #${result.id}. It is not in use: Kevin keeps or drops it in the weekly batch.`;
    },
  );
  return [draft];
}
