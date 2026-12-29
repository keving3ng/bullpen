const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);

function isDefaultValue(node) {
  if (node === null) return false;
  if (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression') return isDefaultValue(node.expression);
  if (node.type === 'Identifier') return node.name === 'undefined';
  if (node.type === 'Literal') return typeof node.value !== 'string' || node.value === '';
  if (node.type === 'UnaryExpression') return node.operator === 'void' || isDefaultValue(node.argument);
  if (node.type === 'ArrayExpression') return node.elements.length === 0;
  if (node.type === 'ObjectExpression') return node.properties.length === 0;
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0 && node.quasis[0].value.raw === '';
  if (node.type === 'NewExpression') return node.arguments.length === 0 && ['Map', 'Set'].includes(node.callee.name);
  if (node.type === 'ConditionalExpression') return isDefaultValue(node.consequent) || isDefaultValue(node.alternate);
  return false;
}

function childrenOf(node, visitorKeys) {
  return (visitorKeys[node.type] ?? []).flatMap((key) => node[key] ?? []).filter((child) => child !== null);
}

function returnsDefault(node, visitorKeys) {
  if (FUNCTIONS.has(node.type)) return false;
  if (node.type === 'ReturnStatement') return isDefaultValue(node.argument);
  return childrenOf(node, visitorKeys).some((child) => returnsDefault(child, visitorKeys));
}

function swallows(body, visitorKeys) {
  if (body.type !== 'BlockStatement') return isDefaultValue(body);
  const [first] = body.body;
  if (body.body.at(-1)?.type === 'ThrowStatement') return false;
  const doesNothing = first === undefined || (first.type === 'ReturnStatement' && first.argument === null);
  return doesNothing || returnsDefault(body, visitorKeys);
}

function rejectionHandler(call) {
  if (call.callee.type !== 'MemberExpression') return undefined;
  const method = call.callee.property.name;
  const handler = method === 'catch' ? call.arguments[0] : method === 'then' ? call.arguments[1] : undefined;
  return handler !== undefined && FUNCTIONS.has(handler.type) ? handler : undefined;
}

export const swallowedRead = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      swallowed:
        'A failure here looks like an empty answer. Return a ReadResult (readResult in src/read-result.ts) and handle "could not read" where the answer is used, or let the error through.',
    },
  },
  create(context) {
    const { visitorKeys } = context.sourceCode;
    const check = (node, body) => {
      if (swallows(body, visitorKeys)) context.report({ node, messageId: 'swallowed' });
    };
    return {
      CatchClause: (node) => check(node, node.body),
      CallExpression(node) {
        const handler = rejectionHandler(node);
        if (handler !== undefined) check(handler, handler.body);
      },
    };
  },
};
