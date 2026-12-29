import { readFileSync } from 'node:fs';
import tseslint from 'typescript-eslint';

export const TOP_LEVEL = '(top level)';
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const CLASSES = new Set(['ClassDeclaration', 'ClassExpression']);
const NAMING_PARENTS = new Set(['MethodDefinition', 'Property', 'PropertyDefinition']);

function contains(node, line, column) {
  const { start, end } = node.loc;
  const afterStart = line > start.line || (line === start.line && column >= start.column);
  const beforeEnd = line < end.line || (line === end.line && column < end.column);
  return afterStart && beforeEnd;
}

function childrenOf(node, visitorKeys) {
  return (visitorKeys[node.type] ?? []).flatMap((key) => node[key] ?? []).filter((child) => child !== null);
}

function pathTo(ast, visitorKeys, line, column) {
  const path = [ast];
  let next = ast;
  while (next !== undefined) {
    next = childrenOf(next, visitorKeys).find((child) => contains(child, line, column));
    if (next !== undefined) path.push(next);
  }
  return path;
}

function keyName(key) {
  if (key.type === 'Identifier' || key.type === 'PrivateIdentifier') return key.name;
  return key.type === 'Literal' ? String(key.value) : undefined;
}

function functionName(node, parent) {
  if (!FUNCTIONS.has(node.type)) return undefined;
  if (node.id) return node.id.name;
  if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
  return NAMING_PARENTS.has(parent.type) ? keyName(parent.key) : undefined;
}

function siteOnPath(path) {
  let className;
  let site = TOP_LEVEL;
  for (const [index, node] of path.entries()) {
    if (CLASSES.has(node.type)) className = node.id?.name;
    const name = index === 0 ? undefined : functionName(node, path[index - 1]);
    const isMethod = name !== undefined && path[index - 1].type !== 'VariableDeclarator' && !node.id;
    if (name !== undefined) site = isMethod && className !== undefined ? `${className}.${name}` : name;
  }
  return site;
}

export function siteFinder(filePath) {
  const { ast, visitorKeys } = tseslint.parser.parseForESLint(readFileSync(filePath, 'utf8'), {
    filePath,
    loc: true,
    range: true,
  });
  return (line, column) => siteOnPath(pathTo(ast, visitorKeys, line, column - 1));
}
