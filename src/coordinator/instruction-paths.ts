const INSTRUCTION_FILE = /(?:^|\/)(?:CLAUDE|AGENTS|GEMINI)\.md$/i;
const INSTRUCTION_FOLDER = /^(?:\.claude|\.github|\.cursor)\//;

export function isInstructionPath(path: string): boolean {
  return INSTRUCTION_FILE.test(path) || INSTRUCTION_FOLDER.test(path);
}

export function touchesInstructionPath(paths: readonly string[]): boolean {
  return paths.some(isInstructionPath);
}
