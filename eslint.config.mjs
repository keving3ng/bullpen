// Bullpen lint (BULLPEN-104). Kevin's conventions (no any, no `!`, no ts-ignore, explicit export types, no dropped
// promises, flat code) as errors whose messages say what to do instead. Everything lives in this one file so it can
// be swapped for the shared slop-proofing kit later. `npm run lint` (scripts/lint.mjs) runs it against the ratchet
// baseline in scripts/lint-baseline.json.
import { builtinRules } from 'eslint/use-at-your-own-risk';
import tseslint from 'typescript-eslint';
import eslintComments from '@eslint-community/eslint-plugin-eslint-comments';

const ROOT = import.meta.dirname;
const TS_PROJECTS = ['./tsconfig.json', './web/tsconfig.test.json'];
const MAX_DEPTH = 2;

/**
 * Appends fix guidance to every message of a rule, so the agent reading the error learns what to do instead.
 * `replaced` swaps an upstream message that would point the wrong way (e.g. "use @ts-expect-error", which is banned too).
 */
function withGuidance(rule, guidance, replaced = {}) {
  const messages = Object.entries(rule.meta.messages).map(([id, text]) => [id, `${replaced[id] ?? text} ${guidance}`]);
  return {
    ...rule,
    meta: { ...rule.meta, messages: Object.fromEntries(messages) },
  };
}

const tsRule = (name) => tseslint.plugin.rules[name];
const commentRule = (name) => eslintComments.rules[name];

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
  'require-description': withGuidance(
    commentRule('require-description'),
    'Say why after `--` and name the Workbench ticket that will remove the disable.',
  ),
  'no-unlimited-disable': withGuidance(
    commentRule('no-unlimited-disable'),
    'Disable only the rule that fires, with a reason and a ticket id.',
  ),
};

// BULLPEN-105: a shortcut marker in a comment must name the ticket that removes it.
// Capitals only: "todo" in lower case is a node:test term ("skipped and todo tests").
const CAPITAL_MARKER = /\b(?:TODO|HACK|FIXME|XXX)\b/;
const PHRASE_MARKER =
  /\b(?:for now|good enough|workaround|temporarily|temporary (?:fix|hack|patch|solution|measure|workaround))\b/i;
/** An eslint-disable directive is a shortcut too: its `--` reason must name the ticket that removes it. */
const DISABLE_DIRECTIVE = /^\s*eslint-disable/;
/** Best effort: any PROJECT-123 shape counts (so does SHA-256); the reviewer checks it is a real ticket. */
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/;

/** The ticket id must be on the same line as the marker. */
function isUnticketedShortcutLine(line) {
  const hasMarker = CAPITAL_MARKER.test(line) || PHRASE_MARKER.test(line) || DISABLE_DIRECTIVE.test(line);
  return hasMarker && !TICKET_ID.test(line);
}

const ticketedShortcutComment = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      unticketed:
        'Shortcut comment or eslint-disable without a ticket id. Fix it now, or file a Workbench ticket and name it on this line (e.g. BULLPEN-123); do not justify a shortcut in a comment.',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (!comment.value.split('\n').some(isUnticketedShortcutLine)) continue;
          context.report({ loc: comment.loc, messageId: 'unticketed' });
        }
      },
    };
  },
};

// BULLPEN-105: no bare timers in production code outside the scheduler. Existing ones are baselined under BULLPEN-112.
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

const bullpen = {
  meta: { name: 'bullpen' },
  rules: {
    ...guidedRules,
    'ticketed-shortcut-comment': ticketedShortcutComment,
  },
};

const commentRules = {
  'bullpen/require-description': ['error', { ignore: [] }],
  'bullpen/no-unlimited-disable': 'error',
  'bullpen/max-depth': ['error', MAX_DEPTH],
  'bullpen/ticketed-shortcut-comment': 'error',
};

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    files: ['src/**/*.ts', 'web/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: TS_PROJECTS, tsconfigRootDir: ROOT },
    },
    plugins: { bullpen },
    rules: {
      ...commentRules,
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
          // node:test's test()/describe() return promises the runner itself awaits.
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
    files: ['scripts/**/*.mjs', 'eslint.config.mjs'],
    plugins: { bullpen },
    rules: commentRules,
  },
];
