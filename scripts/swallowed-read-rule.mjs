const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const TIMEOUT_FALLBACK = 'withTimeoutFallback';
const FALLBACK_ARGUMENT = 2;
const NOT_FOUND_STATUS = 404;
const NOT_FOUND_NAME = /^isNotFound/u;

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

function someInSameFunction(node, visitorKeys, matches) {
  if (FUNCTIONS.has(node.type)) return false;
  if (matches(node)) return true;
  return childrenOf(node, visitorKeys).some((child) => someInSameFunction(child, visitorKeys, matches));
}

function isDefaultReturn(node) {
  return node.type === 'ReturnStatement' && isDefaultValue(node.argument);
}

function isBareReturn(node) {
  return node.type === 'ReturnStatement' && node.argument === null;
}

function returnsDefault(node, visitorKeys) {
  return someInSameFunction(node, visitorKeys, isDefaultReturn);
}

function swallows(body, visitorKeys) {
  if (body.type !== 'BlockStatement') return isDefaultValue(body);
  const [first] = body.body;
  if (body.body.at(-1)?.type === 'ThrowStatement') return false;
  const doesNothing = first === undefined || isBareReturn(first);
  return doesNothing || returnsDefault(body, visitorKeys);
}

function isNotFoundTest(test, visitorKeys) {
  return someInSameFunction(test, visitorKeys, (node) => {
    if (node.type === 'CallExpression') return node.callee.type === 'Identifier' && NOT_FOUND_NAME.test(node.callee.name);
    if (node.type !== 'BinaryExpression' || node.operator !== '===') return false;
    const sides = [node.left, node.right];
    const readsStatus = sides.some((side) => side.type === 'MemberExpression' && side.property.name === 'status');
    return readsStatus && sides.some((side) => side.type === 'Literal' && side.value === NOT_FOUND_STATUS);
  });
}

function returnsDefaultBeyondNotFound(node, visitorKeys) {
  if (FUNCTIONS.has(node.type)) return false;
  if (isDefaultReturn(node)) return true;
  const notFoundBranch = node.type === 'IfStatement' && isNotFoundTest(node.test, visitorKeys);
  const children = notFoundBranch ? [node.alternate].filter((child) => child !== null) : childrenOf(node, visitorKeys);
  return children.some((child) => returnsDefaultBeyondNotFound(child, visitorKeys));
}

function enclosingFunction(node) {
  let current = node.parent;
  while (current && !FUNCTIONS.has(current.type)) current = current.parent;
  return current ?? undefined;
}

function isVoidType(annotation) {
  if (annotation.type === 'TSVoidKeyword') return true;
  if (annotation.type !== 'TSTypeReference' || annotation.typeName.name !== 'Promise') return false;
  return annotation.typeArguments?.params[0]?.type === 'TSVoidKeyword';
}

function answersNothing(fn, visitorKeys) {
  if (fn === undefined) return true;
  if (fn.returnType) return isVoidType(fn.returnType.typeAnnotation);
  if (fn.body.type !== 'BlockStatement') return false;
  const returnsValue = (node) => node.type === 'ReturnStatement' && node.argument !== null;
  return !fn.body.body.some((statement) => someInSameFunction(statement, visitorKeys, returnsValue));
}

function hidesFailure(body, answeringFunction, visitorKeys) {
  if (body.type !== 'BlockStatement' || swallows(body, visitorKeys)) return false;
  if (returnsDefaultBeyondNotFound(body, visitorKeys)) return true;
  const bareReturn = body.body.some((statement) => someInSameFunction(statement, visitorKeys, isBareReturn));
  return bareReturn && !answersNothing(answeringFunction, visitorKeys);
}

function readFlagPolarity(test) {
  const isReadFlag = (node) => node.type === 'MemberExpression' && !node.computed && node.property.name === 'read';
  if (isReadFlag(test)) return 'read';
  if (test.type === 'UnaryExpression' && test.operator === '!' && isReadFlag(test.argument)) return 'unread';
  return undefined;
}

function unreadArm(node) {
  const polarity = readFlagPolarity(node.test);
  if (polarity === undefined) return undefined;
  return polarity === 'read' ? node.alternate : node.consequent;
}

function endsWithReturn(statement) {
  const last = statement.type === 'BlockStatement' ? statement.body.at(-1) : statement;
  return last?.type === 'ReturnStatement';
}

function nextStatement(node) {
  const siblings = node.parent.type === 'BlockStatement' ? node.parent.body : [];
  return siblings[siblings.indexOf(node) + 1];
}

function unreadIfAnswersDefault(node, visitorKeys) {
  const arm = unreadArm(node);
  if (arm) return returnsDefault(arm, visitorKeys);
  if (readFlagPolarity(node.test) !== 'read' || !endsWithReturn(node.consequent)) return false;
  const next = nextStatement(node);
  return next !== undefined && isDefaultReturn(next);
}

function rejectionArgument(call) {
  if (call.callee.type !== 'MemberExpression') return undefined;
  const method = call.callee.property.name;
  return method === 'catch' ? call.arguments[0] : method === 'then' ? call.arguments[1] : undefined;
}

function rejectionHandler(call) {
  const handler = rejectionArgument(call);
  return handler !== undefined && FUNCTIONS.has(handler.type) ? handler : undefined;
}

function callHidesFailure(call) {
  if (call.callee.type === 'Identifier' && call.callee.name === TIMEOUT_FALLBACK)
    return isDefaultValue(call.arguments[FALLBACK_ARGUMENT] ?? null);
  if (call.callee.type !== 'MemberExpression' || call.callee.property.name !== 'catch') return false;
  return isDefaultValue(call.arguments[0] ?? null);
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

export const hiddenSwallowedRead = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      hidden:
        'A failed or unread answer leaves here as a default value. Pass "could not read" on (ReadResult in src/read-result.ts) to where the answer is used, or let the error through.',
    },
  },
  create(context) {
    const { visitorKeys } = context.sourceCode;
    const report = (node) => context.report({ node, messageId: 'hidden' });
    return {
      CatchClause(node) {
        if (hidesFailure(node.body, enclosingFunction(node), visitorKeys)) report(node);
      },
      IfStatement(node) {
        if (unreadIfAnswersDefault(node, visitorKeys)) report(node);
      },
      ConditionalExpression(node) {
        const arm = unreadArm(node);
        if (arm && isDefaultValue(arm)) report(node);
      },
      CallExpression(node) {
        if (callHidesFailure(node)) report(node);
        const handler = rejectionHandler(node);
        if (handler !== undefined && hidesFailure(handler.body, handler, visitorKeys)) report(handler);
      },
    };
  },
};
