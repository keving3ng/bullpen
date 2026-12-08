/** The four-field brief Kevin approves in keg-stamper (jonas-config docs/PROTOTYPES-CONTRACT.md §1 and §4). */
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const PROTOTYPE_STACK = 'node-sqlite';
const BRIEF_FIELD_CHARS = 300;

export const prototypeNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,29}$/, 'lowercase letters, digits and hyphens, 2 to 30, starting with a letter')
  .refine((name) => !name.includes('--') && !name.endsWith('-') && name !== 'template' && !name.startsWith('proto-'), 'no double or trailing hyphen, not "template" or "proto-..."');

const briefField = z
  .string()
  .min(1)
  .max(BRIEF_FIELD_CHARS)
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'one line, no control characters');

export const BRIEF_SHAPE = {
  does: briefField,
  leaves_out: briefField,
  stack: z.literal(PROTOTYPE_STACK),
  effort: briefField,
};
export const briefSchema = z.strictObject(BRIEF_SHAPE);
export type PrototypeBrief = z.infer<typeof briefSchema>;

/** The same method Keg uses, so Bullpen can tell the brief it holds is the one Kevin approved. */
export function briefHash(brief: PrototypeBrief): string {
  return createHash('sha256').update(JSON.stringify([brief.does, brief.leaves_out, brief.stack, brief.effort])).digest('hex');
}
