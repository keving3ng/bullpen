/**
 * BULLPEN-123: paths an agent loads as instructions. A push touching one is never muted, whatever Kevin muted for the
 * project: a changed instruction file changes what agents do.
 */

const INSTRUCTION_FILE = /(?:^|\/)(?:CLAUDE|AGENTS|GEMINI)\.md$/i;
const INSTRUCTION_FOLDER = /^(?:\.claude|\.github|\.cursor)\//;

export function isInstructionPath(path: string): boolean {
  return INSTRUCTION_FILE.test(path) || INSTRUCTION_FOLDER.test(path);
}

export function touchesInstructionPath(paths: readonly string[]): boolean {
  return paths.some(isInstructionPath);
}
