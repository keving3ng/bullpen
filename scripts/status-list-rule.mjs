import { readFileSync } from 'node:fs';

const CONTRACT = new URL('../test/contracts/workbench.json', import.meta.url);
const STATUSES = new Set(JSON.parse(readFileSync(CONTRACT, 'utf8')).statuses.all);
const TYPE_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion']);

function unwrapped(node) {
  return node !== null && TYPE_WRAPPERS.has(node.type) ? unwrapped(node.expression) : node;
}

function literalText(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  return node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;
}

function constantValue(name, scope) {
  for (let current = scope; current !== null; current = current.upper) {
    const definition = current.set.get(name)?.defs[0];
    if (definition !== undefined) return definition.type === 'Variable' && definition.parent.kind === 'const' ? unwrapped(definition.node.init) : null;
  }
  return null;
}

function textOf(element, scope) {
  const node = unwrapped(element);
  return literalText(node?.type === 'Identifier' ? constantValue(node.name, scope) : node);
}

export const statusList = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      statusList:
        'A list of ticket status names written here drifts from Workbench. Import it from src/workbench-contract.ts, or add the list there.',
    },
  },
  create(context) {
    return {
      ArrayExpression(node) {
        const scope = context.sourceCode.getScope(node);
        const texts = node.elements.map((element) => textOf(element, scope)).filter((text) => text !== undefined);
        if (new Set(texts).size > 1 && texts.every((text) => STATUSES.has(text))) context.report({ node, messageId: 'statusList' });
      },
    };
  },
};
