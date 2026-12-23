import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { createCaptureHandler, isCaptureTap } from '../capture.js';
import { createTicketAnswerHandler, openTicketAsks } from '../leon/ticket-decisions.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import type { OwnerMessage } from '../telegram.js';
import { askWithImages } from './image-ask.js';
import { createNotifier } from './notifier.js';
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

function ticket(id: string, projectId: string, status: string): WorkbenchTicket {
  return { id, projectId, title: 'Header design', description: 'd', acceptance: 'Show Kevin screenshots.', status, version: 3, labels: [], priority: 2, createdBy: 'human' };
}

/** One project group, adopted by Kevin's /usegroup, with Bullpen's notifier, ticket answers and capture wired as in app.ts. */
async function setup(captureOn = true, failures: { createTopic?: boolean; topicGoneOnce?: boolean; nextSendFails?: boolean } = {}) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const now = (): Date => NOW;
  const sent: { text: string; opts: SendOptions }[] = [];
  const topicsCreated: [number, string][] = [];
  const comments: [string, string][] = [];
  const updates: [string, Record<string, unknown>][] = [];
  const filed: Record<string, unknown>[] = [];
  const workbench = {
    async getTicketState(id: string): Promise<TicketState> {
      return { ticket: ticket(id, 'overpour', 'blocked'), blocker: { cause: 'user_input', reason: 'Kevin picks a header design', resolutionOwner: 'user' } };
    },
    async updateTicket(id: string, _version: number, patch: Record<string, unknown>) { updates.push([id, patch]); return ticket(id, 'overpour', 'ready'); },
    async comment(id: string, text: string) { comments.push([id, text]); },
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
      if (opts.topic === 'overpour' && failures.topicGoneOnce === true) {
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
  // BULLPEN-179: the message router, scripted: each call takes the next decision (default: file the words as they are).
  const decisions: RouteDecision[] = [];
  const routed: RouteInput[] = [];
  const topicRouting = createTopicRouting({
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
  const tapInGroup = createGroupTapHandler({
    db, redactor, notify: (notice) => notifier.notify(notice), ticketAnswers,
    captureTap: async (data) => (isCaptureTap(data) ? (await capture.tap(data), true) : false),
  });
  await routeGroup({ text: '/usegroup', messageId: 1, group: { chatId: GROUP } });
  const albums: { photos: number; target: unknown }[] = [];
  const ask = (notify = (notice: Notice): Promise<NotifyResult> => notifier.notify(notice), options = ['Design 1', 'Design 2'], images = [PNG, PNG]): Promise<string> => askWithImages({
    db, redactor, projects: PROJECTS, workbench, now, notify,
    sendPhotos: (_caption, photos, topic) => sendToTopic(topicDeps, topic, async (target) => { albums.push({ photos: photos.length, target }); }),
  }, { ticket: 'OVERPOUR-3', question: 'Which header do you like?', options, images });
  return { db, sent, topicsCreated, comments, updates, filed, route, routeGroup, tapInGroup, albums, ask, decisions, routed };
}

test('BULLPEN-122: a question with images goes to the project topic as an album, then the question with one button per option', async () => {
  const t = await setup();
  assert.match(await t.ask(), /asked/);
  assert.deepEqual(t.topicsCreated, [[GROUP, 'overpour']], 'the topic is created on first use, once');
  assert.deepEqual(t.albums, [{ photos: 2, target: { chatId: GROUP, threadId: THREAD } }]);
  const question = t.sent.at(-1);
  assert.equal(question?.opts.topic, 'overpour');
  assert.match(question?.text ?? '', /Which header do you like\?/);
  assert.deepEqual(question?.opts.buttons?.map((button) => button.label), ['Design 1', 'Design 2', 'None of these']);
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
  // BULLPEN-200: a later run offering the same pictures with the design he picked is not asked again (no album, no
  // question); new pictures are, even under the same labels.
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

test('BULLPEN-359: a forwarded reply to a ticket question in a topic never answers it', async () => {
  const t = await setup();
  await t.ask();
  await t.routeGroup({ text: 'Design 1', messageId: 78, forwarded: true, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.deepEqual(t.updates, []);
  assert.equal(t.comments.some(([, text]) => /answer "Design 1"/.test(text)), false);
});

test('BULLPEN-361: in a topic, only a clear yes in reply to a ticket question moves the ticket to Ready', async () => {
  for (const [text, expected] of [['why?', undefined], ['Can it be darker?', undefined], ['yes?', undefined], ['ok?', undefined], ['yes?!', undefined], ['ok? OVERPOUR-3', undefined], ['yes', 'ready'], ['Design 2', 'ready']] as const) {
    const t = await setup();
    await t.ask();
    await t.routeGroup({ text, messageId: 79, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
    assert.equal(t.updates[0]?.[1]['status'], expected, text);
  }
});

test('BULLPEN-361: a topic reply saved only as a comment says so in one line, with buttons whose tap approves', async () => {
  const t = await setup();
  await t.ask();
  await t.routeGroup({ text: 'yes, ship it', messageId: 80, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } });
  assert.deepEqual(t.updates, []);
  const notice = t.sent.at(-1);
  assert.equal(notice?.opts.topic, 'overpour');
  assert.match(notice?.text ?? '', /saved as a comment, not approved/i);
  assert.doesNotMatch(notice?.text ?? '', /\n/);
  assert.deepEqual(notice?.opts.buttons?.map((button) => button.label), ['Design 1', 'Design 2']);
  await t.tapInGroup({ data: notice?.opts.buttons?.[1]?.data ?? '', messageId: 903 }, { chatId: GROUP, threadId: THREAD });
  assert.equal(t.updates[0]?.[1]['status'], 'ready');
});

test('BULLPEN-361: when the saved-as-comment notice does not reach Kevin, its question is closed again', async () => {
  const failures = { nextSendFails: false };
  const t = await setup(true, failures);
  await t.ask();
  failures.nextSendFails = true;
  await assert.rejects(t.routeGroup({ text: 'yes, ship it', messageId: 80, group: { chatId: GROUP, threadId: THREAD, replyTo: 902 } }), /HTTP 400/);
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
  // A question is answered in the topic, with no ticket.
  t.decisions.push({ action: 'answer', reply: 'It is live at https://overpour.example.invalid', title: '' });
  await t.routeGroup({ text: 'is it live?', messageId: 82, group: { chatId: GROUP, threadId: THREAD } });
  assert.equal(t.filed.length, 1);
  assert.deepEqual([t.sent.at(-1)?.text, t.sent.at(-1)?.opts.topic], ['It is live at https://overpour.example.invalid', 'overpour']);
  // Unclear intent asks the router's question first, in the topic, and files nothing until the tap.
  t.decisions.push({ action: 'confirm', reply: 'Make the timer survive a locked screen?', title: 'Timer survives a locked screen' });
  await t.routeGroup({ text: 'the timer thing', messageId: 83, group: { chatId: GROUP, threadId: THREAD } });
  assert.equal(t.filed.length, 1);
  assert.match(t.sent.at(-1)?.text ?? '', /Make the timer survive a locked screen\?/);
  await t.tapInGroup({ data: t.sent.at(-1)?.opts.buttons?.[0]?.data ?? '', messageId: 903 }, { chatId: GROUP, threadId: THREAD });
  assert.equal(t.filed[1]?.['title'], 'Captured note: the timer thing', 'the title is Kevin\'s words, never the model\'s');
  // Reviewer: when routing fails, the message still takes the capture path and Kevin gets a reply.
  t.decisions.push({ action: 'answer', reply: 'THROW', title: '' });
  await t.routeGroup({ text: 'The pour button sticks on Android phones', messageId: 85, group: { chatId: GROUP, threadId: THREAD } });
  assert.equal(t.filed.length, 3);
  // General is the normal conversation.
  await t.routeGroup({ text: 'how is it going', messageId: 84, group: { chatId: GROUP } });
  assert.equal(t.route.length, 1);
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
  // Kevin deleted the topic: the question goes to his chat, and the topic is forgotten (the next use creates a new one).
  const gone = await setup(true, { topicGoneOnce: true });
  await gone.ask();
  assert.equal(gone.sent.at(-1)?.opts.topic, undefined);
  assert.equal(topicTarget(gone.db, 'overpour'), undefined);
});
