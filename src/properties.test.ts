// BULLPEN-114: property-based tests for the parsers and filters that guard what Kevin sees and what a coordinator may
// do. Seeded and bounded (PROPERTY_RUNS each), so the suite stays deterministic; a failure prints the seed and the
// smallest counterexample fast-check found.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { WorkbenchTaskDetail } from './clients/workbench.js';
import { parseProcEntry } from './coordinator/proc-ops.js';
import { factoryVerdict } from './factory/allowlist.js';
import { plainRefs } from './messaging/plain-refs.js';
import { checkSecretShape, GITHUB_CLASSIC_PREFIX, OAUTH_TOKEN_PREFIX } from './secret-shape.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';
import { validateDecision } from './triage/decision.js';
import { fenceUntrusted } from './untrusted.js';

const SEED = 114;
const PROPERTY_RUNS = 300;
const RUN_OPTIONS = { seed: SEED, numRuns: PROPERTY_RUNS };

const word = fc.stringMatching(/^[a-z]{1,8}$/);
const hexHash = fc.stringMatching(/^[0-9a-f]{7,40}$/).filter((hash) => /\d/.test(hash) && /[a-f]/.test(hash));
const filePath = fc
  .tuple(fc.array(word, { minLength: 1, maxLength: 3 }), word, fc.constantFrom('ts', 'md', 'json'))
  .map(([folders, name, extension]) => `${folders.join('/')}/${name}.${extension}`);
const sentence = fc
  .array(fc.oneof(word, word, filePath, hexHash), {
    minLength: 1,
    maxLength: 12,
  })
  .map((words) => words.join(' '));

test('plainRefs never leaves a path or a commit hash in a sentence, and running it twice changes nothing', () => {
  fc.assert(
    fc.property(sentence, filePath, hexHash, (text, path, hash) => {
      const plain = plainRefs(`${text} ${path} ${hash} done`);
      assert.ok(!plain.includes(path), plain);
      assert.ok(!plain.includes(hash), plain);
      assert.equal(plainRefs(plain), plain);
    }),
    RUN_OPTIONS,
  );
});

test('parseProcEntry reads any comm back whole, spaces and parens included', () => {
  const comm = fc.string({ maxLength: 16 }).filter((text) => !text.includes('\n'));
  const statFields = ['S', '200', ...Array.from({ length: 17 }, () => '0'), '12345', '0', '0'];
  fc.assert(
    fc.property(comm, (name) => {
      const entry = parseProcEntry(
        201,
        'PPid:\t200\nUid:\t1001\t1001\t1001\t1001\nVmRSS:\t4 kB\n',
        `201 (${name}) ${statFields.join(' ')}`,
        200,
      );
      assert.equal(entry?.comm, name);
      assert.equal(entry?.startTicks, 12345);
    }),
    RUN_OPTIONS,
  );
});

function openTicket(id: string): WorkbenchTaskDetail {
  return {
    id,
    projectId: 'pour',
    title: 't',
    description: 'd',
    acceptance: '',
    status: 'needs_spec',
    version: 1,
    labels: [],
    priority: 2,
    createdAt: 1,
    claimActive: false,
    workType: 'planned',
    dependsOn: [],
    createdBy: 'human',
    externalSource: false,
  };
}

test('validateDecision never throws on arbitrary model output; it returns a verdict', () => {
  const ticket = openTicket('POUR-5');
  const context = {
    ticket,
    openTickets: new Map([
      [ticket.id, ticket],
      ['POUR-1', openTicket('POUR-1')],
    ]),
    cutover: {},
  };
  const decisionLike = fc.record(
    {
      action: fc.oneof(fc.constantFrom('ready', 'duplicate', 'blocked'), fc.jsonValue()),
      duplicate_of: fc.oneof(fc.constantFrom('POUR-1', 'POUR-5', 'pour-1'), fc.jsonValue()),
      question: fc.jsonValue(),
      options: fc.jsonValue(),
      depends_on: fc.jsonValue(),
    },
    { requiredKeys: [] },
  );
  fc.assert(
    fc.property(fc.oneof(fc.jsonValue(), decisionLike), (raw) => {
      const validation = validateDecision(raw, context);
      if (!validation.ok) return;
      // Whatever the model sent, an accepted decision never points the ticket at itself or at a ticket not open here.
      const targets =
        validation.decision.action === 'duplicate'
          ? [validation.decision.duplicateOf]
          : validation.decision.fields.addDependsOn;
      for (const target of targets) assert.ok(target !== ticket.id && context.openTickets.has(target), target);
    }),
    RUN_OPTIONS,
  );
});

test('a secret with the wrong shape is reported without any part of its value', () => {
  const value = fc.stringMatching(/^[A-Z0-9]{12,40}$/);
  fc.assert(
    fc.property(value, (secret) => {
      const db = openDatabase(':memory:');
      assert.equal(
        checkSecretShape(db, new Redactor(), 'CLAUDE_TOKEN', secret, [OAUTH_TOKEN_PREFIX, GITHUB_CLASSIC_PREFIX]),
        false,
      );
      const stored = JSON.stringify(listEvents(db, 0, 10));
      db.close();
      assert.ok(stored.includes('CLAUDE_TOKEN'));
      assert.ok(!stored.includes(secret.slice(0, 8)), stored);
    }),
    RUN_OPTIONS,
  );
});

test('redaction never shows a registered secret, raw or JSON-escaped, wherever it sits in the text', () => {
  const secret = fc.string({ minLength: 8, maxLength: 24 });
  fc.assert(
    fc.property(secret, fc.string(), fc.string(), fc.boolean(), (value, before, after, escaped) => {
      const redactor = new Redactor();
      redactor.register(value);
      const form = escaped ? JSON.stringify(value).slice(1, -1) : value;
      assert.ok(!redactor.redact(`${before}${form}${after}`).includes(form));
    }),
    RUN_OPTIONS,
  );
});

test('fenced text cannot open or close its fence: the only fence tags are the outer pair', () => {
  const tagPiece = fc.constantFrom('<', '</', '< /', '<\t', 'untrusted', 'UnTrUsTeD', ' source="x"', '>', ' ', 'a');
  const text = fc
    .array(fc.oneof(tagPiece, fc.string({ maxLength: 4 })), { maxLength: 20 })
    .map((pieces) => pieces.join(''));
  const fenceTag = /<\s*\/?\s*untrusted\b/gi;
  fc.assert(
    fc.property(text, (inner) => {
      const fenced = fenceUntrusted('workbench', inner);
      assert.deepEqual(
        [...fenced.matchAll(fenceTag)].map((match) => match.index),
        [0, fenced.length - '</untrusted>'.length],
      );
    }),
    RUN_OPTIONS,
  );
});

test('the tap-free check catches skip, only and todo however they are spelled and wrapped', () => {
  const path = 'src/office/activity.test.ts';
  const keyword = fc
    .tuple(fc.constantFrom('skip', 'only', 'todo'), fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }))
    .map(([name, upper]) =>
      [...name].map((char, index) => (upper[index] === true ? char.toUpperCase() : char)).join(''),
    );
  const before = fc.constantFrom('', 'test.', 'it .', "describe['", '{ ', '// ', '(');
  const after = fc.constantFrom('', '(', ': true', "']", ' }', ' this one');
  fc.assert(
    fc.property(before, keyword, after, (head, name, tail) => {
      const line = `+${head}${name}${tail}`;
      const entry = { path, oldMode: '100644', newMode: '100644' };
      const verdict = factoryVerdict('bullpen', {
        walked: [entry],
        net: [entry],
        numstat: [{ path, added: 1, removed: 0 }],
        addedLines: new Map([[path, [line]]]),
      });
      assert.deepEqual(verdict.ok ? [] : verdict.reasons, ['it skips or narrows tests'], line);
    }),
    RUN_OPTIONS,
  );
});
