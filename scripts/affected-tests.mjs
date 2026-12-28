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
  const urls = [];
  let computed = false;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, false);
  const visit = (node) => {
    const loaded = loadedExpression(node);
    if (loaded !== undefined) {
      if (ts.isStringLiteralLike(loaded)) specifiers.push(loaded.text);
      else computed = true;
    }
    if (ts.isNewExpression(node) && loaded !== undefined && ts.isStringLiteralLike(loaded)) {
      urls.push({ specifier: loaded.text, start: node.getStart(source), end: node.end });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers, urls, computed };
}

function sourceFileNamedBy(root, from, specifier) {
  if (!specifier.startsWith('.')) return undefined;
  const source = resolve(root, dirname(from), specifier).replace(/\.js$/u, '.ts');
  if (!source.endsWith('.ts') || !existsSync(source) || !statSync(source).isFile()) return undefined;
  return relative(root, source);
}

function filesNamedBy(root, from, specifier) {
  if (!specifier.startsWith('.')) return [];
  const file = sourceFileNamedBy(root, from, specifier);
  if (file !== undefined) return [file];
  const target = resolve(root, dirname(from), specifier);
  if (!existsSync(target) || !statSync(target).isDirectory()) return [];
  const dir = relative(root, target);
  if (!SOURCE_DIRS.some((top) => dir === top || dir.startsWith(`${top}/`))) return [];
  return typescriptFilesUnder(root, dir).filter((file) => !file.endsWith(TEST_SUFFIX));
}

function readsUntraced(root, from, text, urls) {
  const traced = urls.filter((url) => sourceFileNamedBy(root, from, url.specifier) !== undefined);
  const rest = traced.reduceRight((left, url) => left.slice(0, url.start) + left.slice(url.end), text);
  return READS_AT_RUN_TIME.test(rest);
}

function readGraph(root) {
  const graph = new Map();
  for (const path of SOURCE_DIRS.flatMap((dir) => typescriptFilesUnder(root, dir))) {
    const text = readFileSync(join(root, path), 'utf8');
    const { specifiers, urls, computed } = referencesIn(path, text);
    const imports = specifiers.flatMap((specifier) => filesNamedBy(root, path, specifier));
    graph.set(path, { imports, computed, readsAtRunTime: readsUntraced(root, path, text, urls) });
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
  if (reached.some((path) => graph.get(path)?.readsAtRunTime)) return 'it reaches a run-time read of repo files';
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
