import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { createCaptureHandler, isCaptureTap } from '../capture.js';
import { createTicketAnswerHandler, openTicketAsks } from '../leon/ticket-decisions.js';
import type { TurnOrigin } from '../leon/turn-context.js';
import { createOwnerMessageRouter } from '../owner-router.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import type { OwnerButtonTap, OwnerMessage } from '../telegram.js';
import type { OpenBoardroomAsk } from '../clients/workbench.js';
import { approveTapReply, postOpenAsks, UNRECORDED_APPROVAL_TEXT } from './boardroom-asks.js';
import { askButtons, askTapped, buttonTapText, parseAskTap } from './ask-buttons.js';
import { askWithImages } from './image-ask.js';
import { BOARDROOM_TOPIC, createNotifier } from './notifier.js';
import type { Notice, NotifyResult, SendOptions } from './notifier.js';
import type { RouteDecision, RouteInput } from '../message-router.js';
import { createGroupRouter, createGroupTapHandler, createTopicRouting, ensureTopic, forgetGoneTopic, sendToTopic, topicTarget } from './topics.js';
import { SendFailure } from './send-failure.js';

const GROUP = -100777;
const THREAD = 55;
const NOW = new Date('2026-12-10T10:00:00Z');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const PROJECTS = [
  { name: 'overpour', kind: 'code', workbenchProject: 'overpour', repo: 'https://example.invalid/o.git', testCommand: ['npm', 'test'], deploy: { kind: 'none' }, healthUrl: 'https://example.invalid/' },
  { name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'https://example.invalid/b.git', testCommand: ['npm', 'test'], deploy: { kind: 'none' }, healthUrl: 'https://example.invalid/' },
] as ProjectConfig[];

const ASK: OpenBoardroomAsk = { id: 'BR-A91F515D', version: 2, what: 'Raise the trial price', why: 'Flat conversion', defaultAction: 'keep it', deadline: 0 };
const APPROVE = 'bra:BR-A91F515D:2';

function ticket(id: string, projectId: string, status: string): WorkbenchTicket {
  return { id, projectId, title: 'Header design', description: 'd', acceptance: 'Show Kevin screenshots.', status, version: 3, labels: [], priority: 2, createdBy: 'human' };
}

async function setup(captureOn = true, failures: { createTopic?: boolean; topicGoneOnce?: boolean; nextSendFails?: boolean; telegramDown?: boolean; noGroup?: boolean; write?: Error | undefined; leon?: Error | undefined; approve?: Error; blocker?: string } = {}) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  let clock = NOW;
  const now = (): Date => clock;
  const sent: { text: string; opts: SendOptions }[] = [];
  const topicsCreated: [number, string][] = [];
  const comments: [string, string][] = [];
  const updates: [string, Record<string, unknown>][] = [];
  const filed: Record<string, unknown>[] = [];
  const workbench = {
    async getTicketState(id: string): Promise<TicketState> {
      return { ticket: ticket(id, 'overpour', 'blocked'), blocker: { cause: 'user_input', reason: failures.blocker ?? 'Kevin picks a header design', resolutionOwner: 'user' } };
    },
    async updateTicket(id: string, _version: number, patch: Record<string, unknown>) { if (failures.write !== undefined) throw failures.write; updates.push([id, patch]); return ticket(id, 'overpour', 'ready'); },
    async comment(id: string, text: string) { if (failures.write !== undefined) throw failures.write; comments.push([id, text]); },
    async createTicket(input: Record<string, unknown>) {
      filed.push(input);
      return { ...ticket('OVERPOUR-9', String(input['projectId']), 'needs_spec'), externalSource: true, labels: ['capture'] };
    },
    async getTicket(id: string) { return ticket(id, 'overpour', 'needs_spec'); },
  };
  const topicDeps = { db, redactor, now, projects: () => PROJECTS, createTopic: async (chatId: number, name: string) => {
    if (failures.createTopic === true) throw new Error('createForumTopic failed: HTTP 400');
    topicsCreated.push([chatId, name]);
    return THREAD + topicsCreated.length - 1;
  } };
  let messageId = 900;
  const notifier = createNotifier({
    db, redactor, tz: 'UTC', now,
    send: async (text, opts) => {
      if (failures.telegramDown === true) throw new SendFailure('sendMessage failed: HTTP 502', true, 0);
      if (opts.topic !== undefined && opts.topic !== '#general' && failures.topicGoneOnce === true) {
        failures.topicGoneOnce = false;
        throw new SendFailure('sendMessage failed: HTTP 400 (topic gone)', false, 0);
      }
      if (failures.nextSendFails === true) {
        failures.nextSendFails = false;
        throw new SendFailure('sendMessage failed: HTTP 400', false, 0);
      }
      sent.push({ text, opts }); messageId += 1; return [messageId];
    },
    topicReady: (topic) => ensureTopic(topicDeps, topic),
    topicGone: (topic, error) => forgetGoneTopic(topicDeps, topic, error),
  });
  const ticketAnswers = createTicketAnswerHandler({ db, redactor, projects: PROJECTS, workbench: workbench as never, now });
  const capture = createCaptureHandler({
    isProtected: (project) => project.name === 'bullpen', db, redactor, projects: PROJECTS, workbench: workbench as never,
    attach: async () => ({ id: 'ART-1' }), download: async () => new Uint8Array(), notify: (notice) => notifier.notify(notice),
  });
  const route: OwnerMessage[] = [];
  const decisions: RouteDecision[] = [];
  const routed: RouteInput[] = [];
  const pictures: [string, string][] = [];
  const camera: { outcome: boolean | 'throw' } = { outcome: true };
  const topicRouting = createTopicRouting({
    sendScreenshot: async (project, caption) => {
      if (camera.outcome === 'throw') throw new Error('sendMediaGroup failed: HTTP 500');
      if (camera.outcome) pictures.push([project, caption]);
      return camera.outcome;
    },
    db, redactor, now, capture, notify: (notice) => notifier.notify(notice), facts: async () => ['Link: https://overpour.example.invalid'],
    route: async (input) => {
      routed.push(input);
      const next = decisions.shift();
      if (next?.reply === 'THROW') throw new Error('router down');
      return next ?? { action: 'file', reply: 'The timer is fixed.', title: input.text };
    },
  });
  const routeGroup = createGroupRouter({
    db, redactor, now, projects: () => PROJECTS, notify: (notice) => notifier.notify(notice), ticketAnswers,
    ...(captureOn ? { fileInProject: topicRouting } : {}), route: async (message) => { route.push(message); },
  });
  const approvals: [string, number, string][] = [];
  const asks = {
    listOpenAsks: async () => [ASK],
    answerQuestion: async () => 'approved' as const,
    reportQuestionShown: async () => {}, recordDecision: async () => {},
    approveAsk: async (id: string, version: number, telegramId: string) => { if (failures.approve !== undefined) throw failures.approve; approvals.push([id, version, telegramId]); return 'approved' as const; },
  };
  const postAsks = (hoursLater = 0): Promise<void> => {
    clock = new Date(NOW.getTime() + hoursLater * 60 * 60 * 1000);
    return postOpenAsks({ db, redactor, ownerTelegramId: 42, asks, notifier, now });
  };
  const leonTurns: TurnOrigin[] = [];
  const direct = createOwnerMessageRouter({
    db, redactor, ticketAnswers, notifier, holds: { tz: 'UTC', now, lookupTicket: async () => 'exists' },
    leon: { handle: async (_text, origin) => { if (failures.leon !== undefined) throw failures.leon; leonTurns.push(origin); return 'Started.'; } },
  });
  const passOn = async (tap: OwnerButtonTap, text: string): Promise<void> => direct({ text, messageId: tap.messageId, askTap: parseAskTap(tap.data) ?? assert.fail(tap.data) });
  const tapInGroup = createGroupTapHandler({
    now, passOn, db, redactor, notify: (notice) => notifier.notify(notice), ticketAnswers,
    captureTap: async (data) => (isCaptureTap(data) ? (await capture.tap(data), true) : false),
    approveTap: (data) => approveTapReply({ db, redactor, asks, ownerTelegramId: 42 }, data),
  });
  if (failures.noGroup !== true) await routeGroup({ text: '/usegroup', messageId: 1, group: { chatId: GROUP } });
  const albums: { photos: number; target: unknown }[] = [];
  const ask = (notify = (notice: Notice): Promise<NotifyResult> => notifier.notify(notice), options = ['Design 1', 'Design 2'], images = [PNG, PNG]): Promise<string> => askWithImages({
    db, redactor, projects: PROJECTS, workbench, now, notify,
    sendPhotos: (_caption, photos, topic) => sendToTopic(topicDeps, topic, async (target) => { albums.push({ photos: photos.length, target }); }),
  }, { ticket: 'OVERPOUR-3', question: 'Which header do you like?', options, images });
  return { db, sent, topicsCreated, comments, updates, filed, route, routeGroup, tapInGroup, albums, ask, decisions, routed, pictures, camera, approvals, postAsks, notifier, leonTurns, passOn };
}

test('BULLPEN-122: a question with images goes to the project topic as an album, then the question with one button per option', async () => {
  const t = await setup();
  assert.match(await t.ask(), /asked/);
  assert.deepEqual(t.topicsCreated, [[GROUP, 'overpour']], 'the topic is created on first use, once');
  assert.deepEqual(t.albums, [{ photos: 2, target: { chatId: GROUP, threadId: THREAD } }]);
  const question = t.sent.at(-1);
  assert.equal(question?.opts.topic, 'overpour');
  assert.match(question?.text ?? '', /Which header do you like\?/);
  assert.deepEqual(question?.opts.buttons?.map((button) => button.label), ['Design 1', 'Design 2', 'None of these', 'Hand off to my laptop agent']);
  assert.deepEqual(topicTarget(t.db, 'overpour'), { chatId: GROUP, threadId: THREAD });
});

test('BULLPEN-122: Kevin\'s button press records his choice on the ticket; a tap in another group does nothing', async () => {
  const t = await setup();
  await t.ask();
  const data = t.sent.at(-1)?.opts.buttons?.[1]?.data ?? '';
  await t.tapInGroup({ data, messageId: 902 }, { chatId: -100999, threadId: THREAD });
  assert.deepEqual(t.comments, []);
  await t.tapInGroup({ data, messageId: 902 }, { chatId: GROUP, threadId: THREAD });
  assert.equal(t.comments.length, 1);
  assert.match(t.comments[0]?.[1] ?? '', /answer "Design 2"/);
  assert.equal(t.updates[0]?.[1]['status'], 'ready');
  assert.equal(t.sent.at(-1)?.opts.topic, 'overpour');
  const [sent, albums] = [t.sent.length, t.albums.length];
  assert.match(await t.ask(undefined, ['Design 2', 'Design 3']), /^not sent: Kevin already answered this decision on OVERPOUR-3 .*"Design 2"/);
  assert.deepEqual([t.sent.length, t.albums.length], [sent, albums]);
  const newPicture = Uint8Array.from([...PNG, 0]);
  assert.match(await t.ask(undefined, ['Design 1', 'Design 2'], [PNG, newPicture]), /asked/);
});

test('BULLPEN-122: "None of these" asks for Kevin\'s words; his reply to the question lands on the ticket', async () => {
  const t = await setup();
  await t.ask();
  const question = t.sent.at(-1);
  const none = question?.opts.buttons?.[2]?.data ?? '';
  await t.tapInGroup({ data: none, messageId: 902 }, { chatId: GROUP, threadId: THREAD });
  assert.deepEqual(t.comments, [], 'the tap alone records nothing');
  assert.match(t.sent.at(-1)?.text ?? '', /Reply to the question/);
  await t.routeGroup({ text: 'A darker header with the logo left', messageId: 77, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.match(t.comments[0]?.[1] ?? '', /answer "A darker header with the logo left"/);
  assert.deepEqual(t.filed, [], 'a reply to the question is no new ticket');
});

const PLACE = { chatId: GROUP, threadId: THREAD };
const WRITE_FAILURES: [string, Error][] = [['409', new WorkbenchError('changed', 409)], ['503', new WorkbenchError('down', 503)], ['an unexpected error', new Error('broken')]];

test('BULLPEN-770: a tap in a topic whose write fails says it was not saved, and the button it offers works once the write does', async () => {
  const cases = WRITE_FAILURES.flatMap(([name, error]) => [1, 2].map((index) => ({ name, error, index })));
  for (const { name, error, index } of cases) {
    const failures: { write?: Error | undefined } = {};
    const t = await setup(true, failures);
    await t.ask(undefined, index === 1 ? undefined : ['Design 1', 'Design 2', 'Keep blocked']);
    let data = t.sent.at(-1)?.opts.buttons?.[index]?.data ?? '';
    failures.write = error;
    for (const attempt of ['first', 'second']) {
      const before = t.sent.length;
      await t.tapInGroup({ data, messageId: 902 }, PLACE);
      const said = t.sent.slice(before);
      assert.deepEqual(said.map((each) => [each.text, each.opts.topic]), [['Not saved: I could not put your choice on the ticket. Tap again.', 'overpour']], `${name}, ${attempt} tap`);
      data = said[0]?.opts.buttons?.[index]?.data ?? '';
    }
    failures.write = undefined;
    await t.tapInGroup({ data, messageId: 904 }, PLACE);
    assert.match(t.comments.at(-1)?.[1] ?? '', index === 1 ? /answer "Design 2"/ : /answer "Keep blocked"/, name);
    assert.equal(t.sent.at(-1)?.text, 'Got it: your choice is on the ticket.', name);
    const [comments, sent] = [t.comments.length, t.sent.length];
    await t.tapInGroup({ data, messageId: 904 }, PLACE);
    assert.deepEqual([t.comments.length, t.sent.length], [comments, sent], `${name}: a tap after the saved one does nothing`);
  }
});

test('BULLPEN-770: a reply in a topic whose write fails says it was not saved, and replying to that message saves it', async () => {
  for (const [name, error] of WRITE_FAILURES) {
    for (const text of ['Design 2', 'no', 'A darker header']) {
      const failures: { write?: Error | undefined } = { write: error };
      const t = await setup(true, failures);
      await t.ask();
      await t.routeGroup({ text, messageId: 80, group: { ...PLACE, replyTo: 902 } });
      assert.match(t.sent.at(-1)?.text ?? '', /^Not saved: .*Reply to this message/, `${name}: ${text}`);
      failures.write = undefined;
      await t.routeGroup({ text, messageId: 81, group: { ...PLACE, replyTo: 903 } });
      assert.match(t.comments.at(-1)?.[1] ?? '', new RegExp(`answer "${text}"`), `${name}: ${text}`);
    }
  }
});

test('BULLPEN-770: an answer Bullpen refuses to carry out in a topic is never confirmed with "Got it"', async () => {
  const failures: { blocker?: string } = {};
  const t = await setup(true, failures);
  await t.ask();
  failures.blocker = 'The build host is down';
  await t.tapInGroup({ data: t.sent.at(-1)?.opts.buttons?.[1]?.data ?? '', messageId: 902 }, PLACE);
  assert.deepEqual(t.updates, []);
  assert.equal(t.sent.at(-1)?.text, 'Your answer was not carried out: its blocker changed since the question was asked.');
});

function startAsk(t: Awaited<ReturnType<typeof setup>>, option: string): string {
  const options = [option, 'Not now'];
  const askId = appendEvent(t.db, new Redactor(), { actor: 'leon', kind: 'ask', payload: { question: 'OVERPOUR-4: Start it now?', options, tickets: ['OVERPOUR-4'], startTicket: 'OVERPOUR-4', startFingerprint: 'f1' } });
  return askButtons(askId, options)[0]?.data ?? '';
}

test('BULLPEN-770: a start or queue tap in a topic gives Leon the same order as one in the private chat, once', async () => {
  for (const option of ['Start now', 'Add to the queue']) {
    const t = await setup();
    await t.ask();
    const data = startAsk(t, option);
    await t.passOn({ data, messageId: 905 }, buttonTapText(t.db, data) ?? '');
    const before = t.sent.length;
    await t.tapInGroup({ data, messageId: 905 }, PLACE);
    await t.tapInGroup({ data, messageId: 905 }, PLACE);
    const [inChat, inTopic, extra] = t.leonTurns;
    assert.equal(extra, undefined, option);
    assert.deepEqual(inTopic, inChat, option);
    assert.ok(inTopic?.kind === 'kevin_telegram' && inTopic.tapped === true);
    assert.deepEqual([inTopic.outsideAnswer, inTopic.answered?.offer], [option, { ticket: 'OVERPOUR-4', fingerprint: 'f1' }]);
    assert.deepEqual(t.sent.slice(before).map((each) => each.text), ['Started.'], option);
  }
});

test('BULLPEN-770: a start tap in a topic that never reached Leon can be tapped again; one that did stays used', async () => {
  const failures: { leon?: Error | undefined } = { leon: new Error('database is locked') };
  const t = await setup(true, failures);
  await t.ask();
  await t.tapInGroup({ data: startAsk(t, 'Start now'), messageId: 905 }, PLACE);
  const again = t.sent.at(-1);
  assert.match(again?.text ?? '', /^Not saved: .*Tap again\.$/);
  assert.equal(again?.opts.topic, 'overpour');
  failures.leon = undefined;
  await t.tapInGroup({ data: again?.opts.buttons?.[0]?.data ?? '', messageId: 906 }, PLACE);
  assert.equal(t.leonTurns.length, 1);

  const heard = startAsk(t, 'Start now');
  const handler = createGroupTapHandler({
    db: t.db, redactor: new Redactor(), now: () => NOW, notify: (notice) => t.notifier.notify(notice), ticketAnswers: async () => undefined, captureTap: async () => false,
    passOn: async () => {
      appendEvent(t.db, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'tap', messageId: 907 } });
      throw new Error('the reply was not sent');
    },
  });
  await assert.rejects(handler({ data: heard, messageId: 907 }, PLACE), /the reply was not sent/);
  assert.equal(askTapped(t.db, parseAskTap(heard)?.eventId ?? 0), true, 'a retry could start the work twice');
});

test('BULLPEN-770: a typed reply to a question in a topic that is not about a blocked ticket goes to Leon', async () => {
  const t = await setup();
  await t.ask();
  const eventId = parseAskTap(startAsk(t, 'Start now'))?.eventId;
  await t.notifier.notify({ kind: 'question', text: 'Start it now?', topic: 'overpour', ref: `ask:${eventId}` });
  const message = { text: 'Start now', messageId: 91, group: { ...PLACE, replyTo: 903 } };
  await t.routeGroup(message);
  assert.deepEqual([t.route, t.filed], [[message], []]);
});

test('BULLPEN-359: a forwarded reply to a ticket question in a topic never answers it', async () => {
  const t = await setup();
  await t.ask();
  await t.routeGroup({ text: 'Design 1', messageId: 78, forwarded: true, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.deepEqual(t.updates, []);
  assert.equal(t.comments.some(([, text]) => /answer "Design 1"/.test(text)), false);
});

test('BULLPEN-416: a question to close, when every resolving option closes, leaves the question open for the real answer', async () => {
  const t = await setup();
  await t.ask(undefined, ['Close it', 'Cancel it']);
  const reply = (text: string, messageId: number) => t.routeGroup({ text, messageId, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  await reply('Close it?', 80);
  assert.deepEqual([t.updates, t.comments], [[], []]);
  assert.match(t.sent.at(-1)?.text ?? '', /reads as a question, so nothing changed\. The question is still open/);
  await reply('Close it', 81);
  assert.equal(t.updates[0]?.[1]['status'], 'done');
});

test('BULLPEN-361: in a topic, only a clear yes in reply to a ticket question moves the ticket to Ready', async () => {
  for (const [text, expected] of [['why?', undefined], ['Can it be darker?', undefined], ['yes?', undefined], ['ok?', undefined], ['yes?!', undefined], ['ok? OVERPOUR-3', undefined], ['Design 2', 'ready']] as const) {
    const t = await setup();
    await t.ask();
    await t.routeGroup({ text, messageId: 79, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
    assert.equal(t.updates[0]?.[1]['status'], expected, text);
  }
});

test('BULLPEN-693: a bare yes to a question with several choices and no recommendation asks which one, records nothing and leaves it open', async () => {
  for (const text of ['yes', 'ok OVERPOUR-3', 'go ahead', 'sure', 'yes, go ahead', '👍', 'yup', 'yes thanks', 'looks good']) {
    const t = await setup();
    await t.ask();
    await t.routeGroup({ text, messageId: 79, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
    assert.deepEqual([t.updates, t.comments], [[], []], text);
    assert.match(t.sent.at(-1)?.text ?? '', /^Which one do you mean\?/, text);
    assert.deepEqual(t.sent.at(-1)?.opts.buttons?.map((button) => button.label), ['Design 1', 'Design 2', 'None of these', 'Hand off to my laptop agent'], text);
    await t.tapInGroup({ data: t.sent.at(-1)?.opts.buttons?.[1]?.data ?? '', messageId: 903 }, { chatId: GROUP, threadId: THREAD });
    assert.equal(t.updates[0]?.[1]['status'], 'ready', text);
  }
});

test('BULLPEN-693: a yes still answers when only one choice goes ahead', async () => {
  const t = await setup();
  await t.ask(undefined, ['Ship it', 'Keep blocked']);
  await t.routeGroup({ text: 'yes', messageId: 79, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.equal(t.updates[0]?.[1]['status'], 'ready');
});

test('BULLPEN-361: a topic reply saved only as a comment says so in one line, with buttons whose tap approves', async () => {
  const t = await setup();
  await t.ask();
  await t.routeGroup({ text: 'yes, ship the blue one', messageId: 80, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.deepEqual(t.updates, []);
  const notice = t.sent.at(-1);
  assert.equal(notice?.opts.topic, 'overpour');
  assert.match(notice?.text ?? '', /saved as a comment, not approved/i);
  assert.doesNotMatch(notice?.text ?? '', /\n/);
  assert.deepEqual(notice?.opts.buttons?.map((button) => button.label), ['Design 1', 'Design 2']);
  await t.tapInGroup({ data: notice?.opts.buttons?.[1]?.data ?? '', messageId: 903 }, { chatId: GROUP, threadId: THREAD });
  assert.equal(t.updates[0]?.[1]['status'], 'ready');
});

test('BULLPEN-793: a topic answer kept only as a comment is never confirmed as if it were his decision', async () => {
  const comment = 'Your answer is on the ticket as a comment, but it is not recorded as your decision.';
  const cases: Array<[string, string, string | undefined]> = [
    ['paint it red', comment, undefined],
    ['no, keep the guard', 'Got it: your answer is on the ticket.', undefined],
    ['no, keep the guard', comment, 'The build host is down'],
  ];
  for (const [text, expected, blocker] of cases) {
    const failures: { blocker?: string } = {};
    const t = await setup(true, failures);
    await t.ask(undefined, ['Not yet', 'Keep blocked']);
    if (blocker !== undefined) failures.blocker = blocker;
    await t.routeGroup({ text, messageId: 80, group: { ...PLACE, replyTo: 902 } });
    assert.equal(t.sent.at(-1)?.text, expected, `${text} ${blocker ?? ''}`);
  }
  const failures: { blocker?: string } = {};
  const t = await setup(true, failures);
  await t.ask(undefined, ['Not yet', 'Keep blocked']);
  failures.blocker = 'The build host is down';
  await t.tapInGroup({ data: t.sent.at(-1)?.opts.buttons?.[0]?.data ?? '', messageId: 902 }, PLACE);
  assert.equal(t.sent.at(-1)?.text, comment, 'a tap on a question whose blocker changed');
});

test('BULLPEN-361: when the saved-as-comment notice does not reach Kevin, its question is closed again', async () => {
  const failures = { nextSendFails: false };
  const t = await setup(true, failures);
  await t.ask();
  failures.nextSendFails = true;
  await assert.rejects(t.routeGroup({ text: 'yes, ship the blue one', messageId: 80, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } }), /HTTP 400/);
  assert.deepEqual(openTicketAsks(t.db, NOW), []);
});

test('BULLPEN-361: a plain no in reply to a ticket question in a topic closes the question and is not approved', async () => {
  const t = await setup();
  await t.ask();
  await t.routeGroup({ text: 'no', messageId: 80, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.deepEqual(t.updates, []);
  assert.equal(t.sent.at(-1)?.text, 'OK, not approved.');
  assert.equal(t.sent.at(-1)?.opts.buttons, undefined);
  assert.deepEqual(openTicketAsks(t.db, NOW), []);
});

test('BULLPEN-122/179: in the overpour topic the router answers, files an overpour ticket or asks first; a group not adopted is ignored', async () => {
  const t = await setup();
  await t.ask();
  await t.routeGroup({ text: 'The pour timer resets when the screen locks', messageId: 80, group: { chatId: -100999, threadId: THREAD } });
  assert.deepEqual([t.filed, t.routed], [[], []]);
  await t.routeGroup({ text: 'The pour timer resets when the screen locks', messageId: 81, group: { chatId: GROUP, threadId: THREAD } });
  assert.equal(t.filed.length, 1);
  assert.equal(t.filed[0]?.['projectId'], 'overpour');
  assert.deepEqual(t.filed[0]?.['source'], { external: true, source: 'bullpen-capture' });
  assert.match(t.sent.at(-1)?.text ?? '', /Filed OVERPOUR-9 in overpour from your note\. The timer is fixed\./);
  assert.equal(t.sent.at(-1)?.opts.topic, 'overpour');
  assert.deepEqual([t.routed[0]?.place, t.routed[0]?.project], ['topic:overpour', 'overpour'], 'the project comes from the topic');
  t.decisions.push({ action: 'answer', reply: 'It is live at https://overpour.example.invalid', title: '' });
  await t.routeGroup({ text: 'is it live?', messageId: 82, group: { chatId: GROUP, threadId: THREAD } });
  assert.equal(t.filed.length, 1);
  assert.deepEqual([t.sent.at(-1)?.text, t.sent.at(-1)?.opts.topic], ['It is live at https://overpour.example.invalid', 'overpour']);
  t.decisions.push({ action: 'confirm', reply: 'Make the timer survive a locked screen?', title: 'Timer survives a locked screen' });
  await t.routeGroup({ text: 'the timer thing', messageId: 83, group: { chatId: GROUP, threadId: THREAD } });
  assert.equal(t.filed.length, 1);
  assert.match(t.sent.at(-1)?.text ?? '', /Make the timer survive a locked screen\?/);
  await t.tapInGroup({ data: t.sent.at(-1)?.opts.buttons?.[0]?.data ?? '', messageId: 903 }, { chatId: GROUP, threadId: THREAD });
  assert.equal(t.filed[1]?.['title'], 'Captured note: the timer thing', 'the title is Kevin\'s words, never the model\'s');
  t.decisions.push({ action: 'answer', reply: 'THROW', title: '' });
  await t.routeGroup({ text: 'The pour button sticks on Android phones', messageId: 85, group: { chatId: GROUP, threadId: THREAD } });
  assert.equal(t.filed.length, 3);
  await t.routeGroup({ text: 'how is it going', messageId: 84, group: { chatId: GROUP } });
  assert.equal(t.route.length, 1);
});

test('BULLPEN-850: a bare yes or no in a topic files nothing, offers no button to file it, and asks for the change again', async () => {
  for (const text of ['yes', 'No.', 'yes please']) {
    for (const reply of ['Should I file that as a change?', 'THROW']) {
      const t = await setup();
      await t.routeGroup({ text: '/topic overpour', messageId: 2, group: PLACE });
      t.decisions.push({ action: 'confirm', reply, title: text });
      await t.routeGroup({ text, messageId: 3, group: PLACE });
      const answer = t.sent.at(-1);
      assert.match(answer?.text ?? '', /nothing was filed.*say the change again/, `${text}, ${reply}`);
      assert.deepEqual([answer?.opts.topic, answer?.opts.buttons, t.filed], ['overpour', undefined, []], `${text}, ${reply}`);
    }
  }
});

test('BULLPEN-179: asked for screenshots in a topic, Kevin gets one with no ticket, or a plain line when none can be taken', async () => {
  for (const outcome of [true, false, 'throw'] as const) {
    const t = await setup();
    await t.routeGroup({ text: '/topic overpour', messageId: 2, group: { chatId: GROUP, threadId: THREAD } });
    t.camera.outcome = outcome;
    t.decisions.push({ action: 'answer', reply: 'Here is the home page.', title: '', screenshot: true });
    const before = t.sent.length;
    await t.routeGroup({ text: 'can you show me some screenshots', messageId: 3, group: { chatId: GROUP, threadId: THREAD } });
    assert.deepEqual(t.pictures, outcome === true ? [['overpour', 'Here is the home page.']] : [], String(outcome));
    assert.deepEqual(t.sent.slice(before).map(({ text, opts }) => [text, opts.topic]), outcome === true ? [] : [['I could not take a screenshot of it just now.', 'overpour']], String(outcome));
    assert.deepEqual(t.filed, [], String(outcome));
  }
});

test('BULLPEN-122 (reviewer): a question that never reached Kevin is not left open to take his later answers', async () => {
  const t = await setup();
  await assert.rejects(t.ask(async () => { throw new Error('telegram down'); }), /telegram down/);
  assert.deepEqual(openTicketAsks(t.db, NOW), []);
});

test('BULLPEN-122 (reviewer): with captures off, a message in a project topic files nothing and is a normal conversation', async () => {
  const t = await setup(false);
  await t.ask();
  await t.routeGroup({ text: 'The pour timer resets when the screen locks', messageId: 81, group: { chatId: GROUP, threadId: THREAD } });
  assert.deepEqual(t.filed, []);
  assert.equal(t.route.length, 1);
});

test('BULLPEN-122 (reviewer): when a topic cannot be created or is gone, the question still reaches Kevin in his chat', async () => {
  const noTopic = await setup(true, { createTopic: true });
  assert.match(await noTopic.ask(), /asked/);
  assert.deepEqual(noTopic.albums, [{ photos: 2, target: undefined }]);
  assert.equal(noTopic.sent.at(-1)?.opts.topic, undefined);
  const gone = await setup(true, { topicGoneOnce: true });
  await gone.ask();
  assert.equal(gone.sent.at(-1)?.opts.topic, undefined);
  assert.equal(topicTarget(gone.db, 'overpour'), undefined);
});

test('BULLPEN-221: an Ask is posted once, in the Boardroom topic, and Kevin\'s tap there approves it', async () => {
  const t = await setup();
  await t.postAsks();
  await t.postAsks();
  assert.deepEqual(t.topicsCreated, [[GROUP, 'Boardroom']]);
  const posted = t.sent.filter((message) => message.opts.buttons?.[0]?.data === APPROVE);
  assert.deepEqual(posted.map((message) => message.opts.topic), [BOARDROOM_TOPIC]);
  assert.deepEqual(topicTarget(t.db, BOARDROOM_TOPIC), { chatId: GROUP, threadId: THREAD });
  await t.tapInGroup({ data: APPROVE, messageId: 902 }, { chatId: -100999, threadId: THREAD });
  assert.deepEqual(t.approvals, [], 'a tap in a group Kevin did not adopt approves nothing');
  await t.tapInGroup({ data: APPROVE, messageId: 902 }, { chatId: GROUP, threadId: THREAD });
  assert.deepEqual(t.approvals, [['BR-A91F515D', 2, '42']]);
  assert.deepEqual([t.sent.at(-1)?.text, t.sent.at(-1)?.opts.topic], ['Approved BR-A91F515D.', BOARDROOM_TOPIC]);
});

test('BULLPEN-733: an Approve tap in the Boardroom topic that Workbench fails on is answered there, and the Ask comes back with its button', async () => {
  const failures: { approve?: Error } = { approve: new Error('HTTP 502') };
  const t = await setup(true, failures);
  await t.postAsks();
  await t.tapInGroup({ data: APPROVE, messageId: 902 }, { chatId: GROUP, threadId: THREAD });
  assert.deepEqual([t.sent.at(-1)?.text, t.sent.at(-1)?.opts.topic], [UNRECORDED_APPROVAL_TEXT, BOARDROOM_TOPIC]);
  delete failures.approve;
  await t.postAsks();
  assert.deepEqual([t.sent.at(-1)?.opts.buttons?.[0]?.data, t.sent.at(-1)?.opts.topic], [APPROVE, BOARDROOM_TOPIC]);
  await t.tapInGroup({ data: APPROVE, messageId: 904 }, { chatId: GROUP, threadId: THREAD });
  assert.deepEqual(t.approvals, [['BR-A91F515D', 2, '42']]);
});

test('BULLPEN-221: text in the Boardroom topic approves nothing, files nothing and starts no conversation', async () => {
  const t = await setup();
  await t.postAsks();
  await t.routeGroup({ text: 'yes, approve it', messageId: 80, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.deepEqual([t.approvals, t.filed, t.routed, t.route], [[], [], [], []]);
  assert.match(t.sent.at(-1)?.text ?? '', /^Nothing was approved/);
  assert.equal(t.sent.at(-1)?.opts.topic, BOARDROOM_TOPIC);
});

test('BULLPEN-221: /boardroom binds an existing topic, only when Kevin typed it himself', async () => {
  const t = await setup();
  await t.routeGroup({ text: '/boardroom', messageId: 80, forwarded: true, group: { chatId: GROUP, threadId: 71 } });
  await t.routeGroup({ text: '/boardroom', messageId: 81, group: { chatId: GROUP } });
  assert.equal(topicTarget(t.db, BOARDROOM_TOPIC), undefined);
  await t.routeGroup({ text: '/boardroom', messageId: 82, group: { chatId: GROUP, threadId: 71 } });
  await t.postAsks();
  assert.deepEqual(t.topicsCreated, []);
  assert.deepEqual(topicTarget(t.db, BOARDROOM_TOPIC), { chatId: GROUP, threadId: 71 });
});

test('BULLPEN-221: with no Boardroom topic an Ask never goes to the private chat; Kevin is told once a day and it is posted later', async () => {
  for (const failures of [{ noGroup: true }, { createTopic: true }] as { noGroup?: boolean; createTopic?: boolean }[]) {
    const name = JSON.stringify(failures);
    const t = await setup(true, failures);
    const before = t.sent.length;
    await t.postAsks();
    await t.postAsks(1);
    const reminders = t.sent.slice(before);
    assert.equal(reminders.length, 1, name);
    assert.match(reminders[0]?.text ?? '', /\/usegroup/, name);
    assert.doesNotMatch(reminders[0]?.text ?? '', /BR-A91F515D|trial price/, name);
    assert.equal(reminders[0]?.opts.buttons, undefined, name);
    await t.postAsks(25);
    assert.equal(t.sent.length, before + 2, `${name}: told again the next day`);
    failures.createTopic = false;
    await t.routeGroup({ text: '/usegroup', messageId: 2, group: { chatId: GROUP } });
    await t.postAsks(26);
    assert.equal(t.sent.at(-1)?.opts.topic, BOARDROOM_TOPIC, name);
    assert.equal(t.sent.at(-1)?.opts.buttons?.[0]?.data, APPROVE, name);
  }
});

test('BULLPEN-221: an Ask whose send fails is neither queued nor sent to the private chat, and the next pass posts it in the topic', async () => {
  for (const failure of ['topicGoneOnce', 'telegramDown'] as const) {
    const failures: { topicGoneOnce?: boolean; telegramDown?: boolean } = {};
    const t = await setup(true, failures);
    const before = t.sent.length;
    failures[failure] = true;
    await assert.rejects(t.postAsks(), /sendMessage failed/, failure);
    assert.equal(await t.notifier.resendPending(), 0, failure);
    assert.equal(t.sent.length, before, failure);
    failures[failure] = false;
    await t.postAsks();
    assert.deepEqual(t.sent.slice(before).map((message) => message.opts.topic), [BOARDROOM_TOPIC], failure);
  }
});
