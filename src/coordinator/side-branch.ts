import { isDeniedPath } from './denied-paths.js';
import type { RawChange } from './docs-guard.js';
import { isInstructionPath } from './instruction-paths.js';
import { mayRunOnSideBranch } from './workflow-triggers.js';

const SIDE_BRANCH_REF = /^refs\/heads\/bullpen\/[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const PLAIN_FILE_MODES: readonly string[] = ['100644', '100755'];
const CHANGE_MODES: readonly string[] = [...PLAIN_FILE_MODES, '000000'];
const AGENT_FOLDERS: readonly string[] = ['.github', '.git', '.claude', '.cursor'];
const AGENT_FILES: readonly string[] = ['claude.md', 'claude.local.md', 'agents.md', 'gemini.md', '.mcp.json'];
const WORKFLOWS_DIR = '.github/workflows';
const WORKFLOW_FILE = /\.ya?ml$/i;
const TREE_ENTRY = /^([0-7]{6}) [a-z]+ ([0-9a-f]{40})\t([\s\S]+)$/;

export type ReadGit = (args: string[], what: string) => Promise<string>;

export function isSideBranchRef(ref: string): boolean {
  return SIDE_BRANCH_REF.test(ref);
}

function runsOrInstructs(path: string): boolean {
  const segments = path.split('/');
  return isInstructionPath(path) || segments.some((segment) => AGENT_FOLDERS.includes(segment))
    || AGENT_FILES.includes(segments.at(-1) ?? '');
}

function isRefusedChange(change: RawChange, patterns: readonly string[]): boolean {
  const path = change.path.toLowerCase();
  return runsOrInstructs(path) || isDeniedPath(path, patterns)
    || !CHANGE_MODES.includes(change.oldMode) || !CHANGE_MODES.includes(change.newMode);
}

export function sideBranchRefusals(changes: readonly RawChange[], deniedPatterns: readonly string[]): string[] {
  const patterns = deniedPatterns.map((pattern) => pattern.toLowerCase());
  const refused = changes
    .filter((change) => isRefusedChange(change, patterns))
    .map((change) => change.path);
  return [...new Set(refused)];
}

async function runsOnPush(git: ReadGit, entry: string): Promise<string | undefined> {
  const [, mode = '', blob = '', path = ''] = TREE_ENTRY.exec(entry) ?? [];
  if (path === '') return entry;
  if (!WORKFLOW_FILE.test(path)) return undefined;
  if (!PLAIN_FILE_MODES.includes(mode)) return path;
  return mayRunOnSideBranch(await git(['cat-file', 'blob', blob], 'git cat-file of a workflow')) ? path : undefined;
}

async function workflowEntries(git: ReadGit, revision: string): Promise<string[]> {
  const listed = await git(['ls-tree', '-r', '-z', '--full-tree', revision, '--', WORKFLOWS_DIR], 'git ls-tree of the workflows');
  return listed.split('\0').filter((field) => field !== '');
}

export async function workflowsRunningOnSideBranch(git: ReadGit, revisions: readonly string[]): Promise<string[]> {
  const listed = await Promise.all(revisions.map((revision) => workflowEntries(git, revision)));
  const running = await Promise.all([...new Set(listed.flat())].map((entry) => runsOnPush(git, entry)));
  return [...new Set(running.filter((path) => path !== undefined))];
}
