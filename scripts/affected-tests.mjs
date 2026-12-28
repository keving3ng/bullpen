import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SOURCE_DIRS = ['src', 'web'];
const SOURCE_FILE = /^(?:src|web)\/.+\.ts$/u;
const UNREAD_MARKDOWN = /^(?!(?:src|web|test|config)\/).*\.md$/u;
const TEST_SUFFIX = '.test.ts';
const LINUX_TEST_SUFFIX = '.linux.test.ts';
const READS_AT_RUN_TIME = /import\.meta|process\.cwd\(\)|__dirname/u;
const MAPPABLE_STATUSES = new Set(['A', 'M']);

function typescriptFilesUnder(root, dir) {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return typescriptFilesUnder(root, path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

function isImportMetaUrl(node) {
  return node !== undefined && ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.name.text === 'url';
}

function loadedExpression(node) {
  if (ts.isImportDeclaration(node)) return node.importClause?.isTypeOnly ? undefined : node.moduleSpecifier;
  if (ts.isExportDeclaration(node)) return node.isTypeOnly ? undefined : node.moduleSpecifier;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
    return callee.kind === ts.SyntaxKind.ImportKeyword || isRequire ? node.arguments[0] : undefined;
  }
  if (ts.isNewExpression(node) && isImportMetaUrl(node.arguments?.[1])) return node.arguments[0];
  return undefined;
}

function referencesIn(path, text) {
  const specifiers = [];
  let computed = false;
  const visit = (node) => {
    const loaded = loadedExpression(node);
    if (loaded !== undefined) {
      if (ts.isStringLiteralLike(loaded)) specifiers.push(loaded.text);
      else computed = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, false));
  return { specifiers, computed };
}

function filesNamedBy(root, from, specifier) {
  if (!specifier.startsWith('.')) return [];
  const target = resolve(root, dirname(from), specifier);
  const source = target.replace(/\.js$/u, '.ts');
  if (existsSync(source) && statSync(source).isFile()) return [relative(root, source)];
  if (!existsSync(target) || !statSync(target).isDirectory()) return [];
  const dir = relative(root, target);
  if (!SOURCE_DIRS.some((top) => dir === top || dir.startsWith(`${top}/`))) return [];
  return typescriptFilesUnder(root, dir).filter((file) => !file.endsWith(TEST_SUFFIX));
}

function readGraph(root) {
  const graph = new Map();
  for (const path of SOURCE_DIRS.flatMap((dir) => typescriptFilesUnder(root, dir))) {
    const text = readFileSync(join(root, path), 'utf8');
    const { specifiers, computed } = referencesIn(path, text);
    const imports = specifiers.flatMap((specifier) => filesNamedBy(root, path, specifier));
    graph.set(path, { imports, computed, readsAtRunTime: READS_AT_RUN_TIME.test(text) });
  }
  return graph;
}

function reachableFrom(graph, start) {
  const seen = new Set([start]);
  for (const path of seen) for (const next of graph.get(path)?.imports ?? []) seen.add(next);
  return [...seen];
}

function whyUnmappable({ status, path }, graph) {
  if (!MAPPABLE_STATUSES.has(status)) return `${path} was deleted, renamed or changed type`;
  if (!SOURCE_FILE.test(path)) return `${path} is not a TypeScript file under src/ or web/`;
  if (!path.endsWith(TEST_SUFFIX) && graph.get(path)?.computed) return `${path} has a computed import`;
  return undefined;
}

function whySelected(graph, test, changed) {
  const reached = reachableFrom(graph, test);
  const hit = reached.find((path) => changed.has(path));
  if (hit === test) return 'it changed';
  if (hit !== undefined) return `it imports ${hit}`;
  if (graph.get(test).readsAtRunTime) return 'it reads or starts repo files at run time';
  if (reached.some((path) => graph.get(path)?.computed)) return 'it reaches a computed import';
  if (test.endsWith(LINUX_TEST_SUFFIX)) return 'the test runner needs the Linux tests';
  return undefined;
}

export function selectTests(root, changes) {
  const relevant = changes.filter((change) => !UNREAD_MARKDOWN.test(change.path));
  if (relevant.length === 0) return { tests: [] };
  const graph = readGraph(root);
  const fullReason = relevant.map((change) => whyUnmappable(change, graph)).find((reason) => reason !== undefined);
  if (fullReason !== undefined) return { fullReason };
  const changed = new Set(relevant.map((change) => change.path));
  const tests = [...graph.keys()]
    .filter((path) => path.endsWith(TEST_SUFFIX))
    .sort()
    .map((path) => ({ path, reason: whySelected(graph, path, changed) }))
    .filter((test) => test.reason !== undefined);
  return { tests };
}
