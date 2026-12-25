import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../store/redact.js';
import type { Notice } from '../messaging/notifier.js';
import type { Decision } from './finalize.js';
import { createPresentation } from './presentation.js';
import type { PresentationDeps, PresentedRun } from './presentation.js';

const SECRET = 'presentation-secret-value';
const PNG = Buffer.from('\x89PNG\r\n\x1a\none', 'latin1');
const QUESTION = { ticket: 'POUR-7', question: 'Which?', options: ['A', 'B'], images: [PNG, PNG] };
const DONE: Decision = { kind: 'done', result: { status: 'done', summary: 'Built', evidence: {} } };
const BLOCKED: Decision = { kind: 'blocked', reason: 'Pick one' };

function presenting(deps: Partial<PresentationDeps>): { presentation: ReturnType<typeof createPresentation>; run: PresentedRun; recorded: unknown[] } {
  const redactor = new Redactor();
  redactor.register(SECRET);
  const recorded: unknown[] = [];
  return {
    presentation: createPresentation({ redactor, artifacts: undefined, askWithImages: undefined, notify: undefined, ...deps }),
    run: { runId: 'run-1', ticketId: 'POUR-7', workbenchProject: 'pour', worktreeDir: '/nowhere', record: (_kind, payload) => { recorded.push(payload); } },
    recorded,
  };
}

test('BULLPEN-273: secrets are gone from pictures, choices and notices before they leave the module (security)', async () => {
  const notices: Notice[] = [];
  const fail = async (): Promise<never> => { throw new Error(`refused ${SECRET}`); };
  const { presentation, run, recorded } = presenting({ artifacts: () => fail, askWithImages: async () => `asked ${SECRET}`, notify: async (notice) => { notices.push(notice); } });
  const shown = await presentation.showPictures(run, { shots: [{ caption: `Before ${SECRET}`, bytes: PNG }] }, DONE);
  const uploading = presenting({ artifacts: () => async () => ({ id: 'ART-1' }) });
  const uploaded = await uploading.presentation.showPictures(uploading.run, { shots: [{ caption: `After ${SECRET}`, bytes: PNG }] }, DONE);
  const unread = await presentation.showPictures(run, { problem: `no ${SECRET}` }, DONE);
  await presentation.askChoice(run, QUESTION, BLOCKED);
  await presenting({ askWithImages: fail }).presentation.askChoice(run, QUESTION, BLOCKED);
  await presentation.notifyRefusedReview({ runId: 'run-1', ticketId: 'POUR-7', prUrl: 'https://example.test/1', message: `403 ${SECRET}`, onError: assert.fail });
  assert.deepEqual([recorded.length, notices.length], [4, 1]);
  for (const output of [shown, uploaded, unread, ...recorded, ...notices]) {
    assert.match(JSON.stringify(output), /redacted/);
    assert.equal(JSON.stringify(output).includes(SECRET), false);
  }
});

test('BULLPEN-273: a choice is asked only for a run that ended blocked', async () => {
  const cases: [Decision, number][] = [[BLOCKED, 1], [DONE, 0], [{ kind: 'lost_claim' }, 0], [{ kind: 'requeued', reason: 'rate limited' }, 0]];
  for (const [decision, asks] of cases) {
    let asked = 0;
    const { presentation, run } = presenting({ askWithImages: async () => { asked += 1; return 'asked'; } });
    await presentation.askChoice(run, QUESTION, decision);
    assert.equal(asked, asks, decision.kind);
  }
});
