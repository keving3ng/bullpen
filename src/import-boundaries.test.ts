// BULLPEN-106: import-boundary check, run by `npm test`. Kevin approved these allowlists in chat ("106 yes").
// Extending any list below needs Kevin: these modules hold secrets, approvals and dispatch authority.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

interface SourceFile {
  /** Path from the repo root with forward slashes, e.g. `src/app.ts`. */
  path: string;
  text: string;
}

interface ProtectedModule {
  path: string;
  api: string;
  /** Production files (no tests) allowed to import the module. Frozen from origin/main on 2026-12-09. */
  importers: readonly string[];
}

const PROTECTED_MODULES: readonly ProtectedModule[] = [
  {
    path: 'src/secrets.ts',
    api: 'a SecretReader passed in from src/app.ts (createSecretReader)',
    importers: ['src/app.ts', 'src/blog/publish-check-cli.ts', 'src/coordinator/supervisor.ts', 'src/keg-token-presence.ts', 'src/rotation/policy.ts', 'src/rotation/rotate.ts', 'src/usage/probe-check.ts', 'src/workbench-token.ts'],
  },
  {
    path: 'src/dispatch-authority.ts',
    api: 'the dispatch checks in src/scheduler/auto-dispatch.ts or src/leon/ticket-decisions.ts',
    importers: ['src/app.ts', 'src/coordinator/prompt.ts', 'src/coordinator/supervisor.ts', 'src/leon/dependency-unblock.ts', 'src/leon/ticket-decisions.ts', 'src/leon/tools-runs.ts', 'src/leon/tools-tickets.ts', 'src/prototypes/budget.ts', 'src/prototypes/project.ts', 'src/scheduler/auto-dispatch.ts', 'src/scheduler/heartbeat.ts', 'src/triage/runner.ts'],
  },
  {
    path: 'src/creator-auth.ts',
    api: 'the AuthCutover source from createAuthCutoverSource, wired in src/app.ts',
    importers: ['src/app.ts', 'src/dispatch-authority.ts', 'src/leon/tool-kit.ts', 'src/scheduler/auto-dispatch.ts', 'src/triage/approval.ts', 'src/triage/decision.ts', 'src/triage/prompt.ts', 'src/triage/provenance.ts', 'src/triage/runner.ts'],
  },
  {
    path: 'src/ticket-starts.ts',
    api: 'the TicketStartGate from createTicketStartGate, injected from src/app.ts',
    importers: ['src/app.ts', 'src/coordinator/supervisor.ts', 'src/leon/tool-kit.ts', 'src/leon/tools-runs.ts', 'src/scheduler/auto-dispatch.ts', 'src/scheduler/heartbeat.ts'],
  },
  {
    path: 'src/job-approval.ts',
    api: 'isJobApproved through src/leon/tools-jobs.ts or src/web/api.ts',
    importers: ['src/leon/tools-jobs.ts', 'src/web/api.ts'],
  },
  {
    path: 'src/triage/approval.ts',
    api: 'ticketFingerprint or refuseUnapprovedExternalTicket through src/ticket-starts.ts or src/triage/tap.ts',
    importers: ['src/coordinator/supervisor.ts', 'src/leon/tools-runs.ts', 'src/prototypes/approval.ts', 'src/prototypes/sync.ts', 'src/scheduler/auto-dispatch.ts', 'src/scheduler/heartbeat.ts', 'src/ticket-starts.ts', 'src/triage/tap.ts'],
  },
  {
    // BULLPEN-211: new, guarded from the start (it writes Kevin's queue approvals): no importer was widened.
    path: 'src/triage/queue-approval.ts',
    api: 'add_to_queue and offer_queue in src/leon/tools-runs.ts, or the tap handler wired in src/app.ts',
    importers: ['src/app.ts', 'src/leon/tools-runs.ts', 'src/triage/approval.ts'],
  },
];

/** src/prototypes/* may take only these names from approval and dispatch modules; any other guarded module: none. */
const PROTOTYPE_DIR = 'src/prototypes/';
const PROTOTYPE_ALLOWED_NAMES: Readonly<Record<string, readonly string[]>> = {
  'src/dispatch-authority.ts': ['UNSTARTED_RUN_OUTCOMES', 'isProtectedProject'],
  'src/triage/approval.ts': ['ticketFingerprint'],
};
const PROTOTYPE_GUARDED_MODULES: readonly string[] = ['src/dispatch-authority.ts', 'src/creator-auth.ts', 'src/ticket-starts.ts', 'src/job-approval.ts', 'src/triage/approval.ts', 'src/triage/queue-approval.ts'];

/** Production files that may call fetch directly, besides src/clients/. */
const CLIENTS_DIR = 'src/clients/';
const RAW_FETCH_FILES: readonly string[] = ['src/blog/publish-check.ts', 'src/blog/publish.ts', 'src/office/snapshot-push.ts', 'src/secrets.ts', 'src/telegram.ts', 'src/voice.ts'];

const BOUNDARY_MESSAGE = 'This module is a protected boundary (secrets/approvals/dispatch).';
const ASK_KEVIN = 'or ask Kevin to extend the allowlist in src/import-boundaries.test.ts.';

interface ImportRef {
  specifier: string;
  names: readonly string[];
}

function parse(file: SourceFile): ts.SourceFile {
  return ts.createSourceFile(file.path, file.text, ts.ScriptTarget.ES2022, true);
}

function importsOf(file: SourceFile): ImportRef[] {
  const refs: ImportRef[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      const names = bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements.map((e) => (e.propertyName ?? e.name).text) : ['*'];
      refs.push({ specifier: node.moduleSpecifier.text, names });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      refs.push({ specifier: node.moduleSpecifier.text, names: ['*'] });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const first = node.arguments[0];
      if (first !== undefined && ts.isStringLiteral(first)) refs.push({ specifier: first.text, names: ['*'] });
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return refs;
}

function callsRawFetch(file: SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'fetch') found = true;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch') found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return found;
}

function resolveImport(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  return posix.normalize(posix.join(posix.dirname(from), specifier)).replace(/\.js$/, '.ts');
}

function violationsOfImport(file: SourceFile, ref: ImportRef): string[] {
  const target = resolveImport(file.path, ref.specifier);
  if (target === undefined) return [];
  const violations: string[] = [];
  if (file.path.startsWith('web/') && target.startsWith('src/')) {
    violations.push(`${file.path}: the browser bundle imports ${target}. Call the server through web/api-client.ts (HTTP) ${ASK_KEVIN}`);
  }
  const guarded = PROTECTED_MODULES.find((m) => m.path === target);
  if (guarded !== undefined && !guarded.importers.includes(file.path)) {
    violations.push(`${file.path}: imports ${target}. ${BOUNDARY_MESSAGE} Call it through ${guarded.api} ${ASK_KEVIN}`);
  }
  if (file.path.startsWith(PROTOTYPE_DIR) && PROTOTYPE_GUARDED_MODULES.includes(target)) {
    const allowed = PROTOTYPE_ALLOWED_NAMES[target] ?? [];
    const extra = ref.names.filter((n) => !allowed.includes(n));
    if (extra.length > 0) {
      const api = allowed.length > 0 ? allowed.join(', ') : 'nothing from it';
      violations.push(`${file.path}: imports ${extra.join(', ')} from ${target}. ${BOUNDARY_MESSAGE} Prototypes may call only ${api} ${ASK_KEVIN}`);
    }
  }
  return violations;
}

function findBoundaryViolations(files: readonly SourceFile[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    if (file.path.endsWith('.test.ts')) continue;
    for (const ref of importsOf(file)) violations.push(...violationsOfImport(file, ref));
    const mayFetch = file.path.startsWith(CLIENTS_DIR) || RAW_FETCH_FILES.includes(file.path);
    if (file.path.startsWith('src/') && !mayFetch && callsRawFetch(file)) {
      violations.push(`${file.path}: calls fetch directly. Send the request through a client in src/clients/ ${ASK_KEVIN}`);
    }
  }
  return violations;
}

function readTree(dir: string, root: string): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of readdirSync(`${root}/${dir}`, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...readTree(path, root));
    else if (entry.name.endsWith('.ts')) files.push({ path, text: readFileSync(`${root}/${path}`, 'utf8') });
  }
  return files;
}

test('BULLPEN-106: the current tree breaks no import boundary', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.deepEqual(findBoundaryViolations([...readTree('src', root), ...readTree('web', root)]), []);
});

test('BULLPEN-106: a new importer, a web import of src/, a stray fetch or an unlisted prototype name fails with guidance', () => {
  const leon = 'src/leon/new-tool.ts';
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    [leon, "import { createSecretReader } from '../secrets.js';", 'SecretReader'],
    [leon, "import { isProtectedProject } from '../dispatch-authority.js';", 'auto-dispatch'],
    [leon, "import { isJobApproved } from '../job-approval.js';", 'tools-jobs'],
    [leon, "const x = await import('../triage/approval.js');", 'ticketFingerprint'],
    ['web/new-panel.ts', "import { BullpenError } from '../src/errors.js';", 'web/api-client.ts'],
    [leon, "await fetch('https://example.test');", 'src/clients/'],
    [leon, 'await deps.fetch(url);', 'src/clients/'],
    ['src/prototypes/budget.ts', "import { refuseHumanOnlyTicket } from '../dispatch-authority.js';", 'UNSTARTED_RUN_OUTCOMES, isProtectedProject'],
    ['src/prototypes/sync.ts', "import { refuseUnapprovedExternalTicket } from '../triage/approval.js';", 'ticketFingerprint'],
  ];
  for (const [path, text, mentions] of cases) {
    const violations = findBoundaryViolations([{ path, text }]);
    assert.equal(violations.length, 1, text);
    assert.ok(violations[0]?.includes(mentions), `${text} -> ${violations[0]}`);
  }
  assert.deepEqual(findBoundaryViolations([{ path: 'src/app.ts', text: "import { createSecretReader } from './secrets.js';" }]), [], 'an allowlisted importer passes');
});
