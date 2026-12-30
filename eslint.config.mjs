import { builtinRules } from 'eslint/use-at-your-own-risk';
import tseslint from 'typescript-eslint';
import { sleepInLoop } from './scripts/sleep-loop-rule.mjs';
import { statusList } from './scripts/status-list-rule.mjs';
import { hiddenSwallowedRead, swallowedRead } from './scripts/swallowed-read-rule.mjs';

const ROOT = import.meta.dirname;
const TS_PROJECTS = ['./tsconfig.json', './web/tsconfig.test.json'];
const MAX_DEPTH = 2;

function withGuidance(rule, guidance, replaced = {}) {
  const messages = Object.entries(rule.meta.messages).map(([id, text]) => [id, `${replaced[id] ?? text} ${guidance}`]);
  return {
    ...rule,
    meta: { ...rule.meta, messages: Object.fromEntries(messages) },
  };
}

const tsRule = (name) => tseslint.plugin.rules[name];

const guidedRules = {
  'no-explicit-any': withGuidance(tsRule('no-explicit-any'), 'Use `unknown` and narrow it, or define the real type.'),
  'no-non-null-assertion': withGuidance(
    tsRule('no-non-null-assertion'),
    'Fix the root cause: narrow with a type guard or early return instead of `!`.',
  ),
  'ban-ts-comment': withGuidance(
    tsRule('ban-ts-comment'),
    'Fix the type error instead of silencing it; if a type is wrong, correct the type.',
    { tsIgnoreInsteadOfExpectError: 'Do not use "@ts-ignore".' },
  ),
  'explicit-module-boundary-types': withGuidance(
    tsRule('explicit-module-boundary-types'),
    'Write the parameter and return types of every export so callers can read the contract without the body.',
  ),
  'no-floating-promises': withGuidance(
    tsRule('no-floating-promises'),
    'Await it, return it, or hand it to code that handles the rejection; a dropped promise hides its error.',
  ),
  'no-misused-promises': withGuidance(
    tsRule('no-misused-promises'),
    'Do not pass an async function where a sync callback is expected; wrap it so its rejection is handled.',
  ),
  'switch-exhaustiveness-check': withGuidance(
    tsRule('switch-exhaustiveness-check'),
    'Handle every member explicitly, or add a default that throws, so a new union member fails the build.',
  ),
  'max-depth': withGuidance(
    builtinRules.get('max-depth'),
    'Flatten it: return early or extract the inner block into a named function (max 2 levels).',
  ),
};

const noComment = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      comment:
        'Delete the comment. If it explains a choice, check the code is correct and fix it if not. If the code needs explaining, rewrite it so it does not. A reason or a shortcut goes on the ticket.',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type !== 'Shebang') context.report({ loc: comment.loc, messageId: 'comment' });
        }
      },
    };
  },
};

const TIMER_GUIDANCE =
  'Do not paper over ordering with a delay. Use AbortSignal.timeout (or the withTimeout helper, BULLPEN-112) for deadlines or the Scheduler for periodic work; if two things race, fix the ordering.';
const TIMER_MODULES = ['src/scheduler/scheduler.ts', 'src/async.ts'];
const timerRules = {
  'no-restricted-globals': [
    'error',
    { name: 'setTimeout', message: TIMER_GUIDANCE },
    { name: 'setInterval', message: TIMER_GUIDANCE },
  ],
  'no-restricted-properties': [
    'error',
    { object: 'globalThis', property: 'setTimeout', message: TIMER_GUIDANCE },
    { object: 'globalThis', property: 'setInterval', message: TIMER_GUIDANCE },
  ],
  'no-restricted-imports': [
    'error',
    {
      paths: ['timers', 'node:timers', 'timers/promises', 'node:timers/promises'].map((name) => ({
        name,
        message: TIMER_GUIDANCE,
      })),
    },
  ],
};

const GIT_LOG_GUIDANCE =
  'Read a bounded git log with boundedLog from src/coordinator/git.ts: it asks for one commit more than the bound, so a cut list says so (BULLPEN-775).';
const GIT_LOG_HELPER = 'src/coordinator/git.ts';
const OTHER_COMMANDS_FLAGS = ['src/coordinator/heavy-command.ts', 'src/coordinator/shell-words.ts'];
const boundedLogRules = {
  'no-restricted-syntax': [
    'error',
    ...["Literal[value='-n']", 'Literal[value=/^--max-count/]', 'TemplateElement[value.raw=/^--max-count/]'].map((selector) => ({
      selector,
      message: GIT_LOG_GUIDANCE,
    })),
  ],
};

const bullpen = {
  meta: { name: 'bullpen' },
  rules: {
    ...guidedRules,
    'no-comment': noComment,
    'no-swallowed-read': swallowedRead,
    'no-hidden-swallowed-read': hiddenSwallowedRead,
    'no-sleep-in-loop': sleepInLoop,
    'no-status-list': statusList,
  },
};

const baseRules = {
  'bullpen/no-comment': 'error',
  'bullpen/max-depth': ['error', MAX_DEPTH],
};

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  { linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' } },
  {
    files: ['src/**/*.ts', 'web/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: TS_PROJECTS, tsconfigRootDir: ROOT },
    },
    plugins: { bullpen },
    rules: {
      ...baseRules,
      'bullpen/no-explicit-any': 'error',
      'bullpen/no-non-null-assertion': 'error',
      'bullpen/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': true,
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
        },
      ],
      'bullpen/explicit-module-boundary-types': 'error',
      'bullpen/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            {
              from: 'package',
              package: 'node:test',
              name: ['test', 'it', 'describe', 'suite'],
            },
          ],
        },
      ],
      'bullpen/no-misused-promises': 'error',
      'bullpen/switch-exhaustiveness-check': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts', ...TIMER_MODULES],
    rules: timerRules,
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts', GIT_LOG_HELPER, ...OTHER_COMMANDS_FLAGS],
    rules: boundedLogRules,
  },
  {
    files: ['src/**/*.ts', 'web/**/*.ts'],
    ignores: ['src/**/*.test.ts', 'web/**/*.test.ts'],
    rules: { 'bullpen/no-swallowed-read': 'error', 'bullpen/no-hidden-swallowed-read': 'error' },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts', 'src/retry-limit.ts'],
    rules: { 'bullpen/no-sleep-in-loop': 'error' },
  },
  {
    files: ['src/**/*.ts', 'web/**/*.ts', 'scripts/**/*.mjs'],
    ignores: ['src/**/*.test.ts', 'web/**/*.test.ts', 'src/workbench-contract.ts'],
    plugins: { bullpen },
    rules: { 'bullpen/no-status-list': 'error' },
  },
  {
    files: ['scripts/**/*.mjs', 'test/**/*.mjs', 'eslint.config.mjs'],
    plugins: { bullpen },
    rules: baseRules,
  },
];
