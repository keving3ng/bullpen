const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const LOOPS = new Set(['WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForOfStatement', 'ForInStatement']);
const SLEEPS = new Set(['sleep', 'sleepUnlessAborted']);

function calledName(callee) {
  if (callee.type === 'Identifier') return callee.name;
  return callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : undefined;
}

function isInLoopOfSameFunction(node) {
  let current = node.parent;
  while (current && !FUNCTIONS.has(current.type)) {
    if (LOOPS.has(current.type)) return true;
    current = current.parent;
  }
  return false;
}

export const sleepInLoop = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      sleepLoop:
        'A sleep inside a loop is a hand-written retry or poll with no limit anyone is told about. Use tryWithLimit (src/retry-limit.ts), which counts the tries, stops at a limit and says what was lost, or a Scheduler job.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = calledName(node.callee);
        if (name !== undefined && SLEEPS.has(name) && isInLoopOfSameFunction(node)) context.report({ node, messageId: 'sleepLoop' });
      },
    };
  },
};
