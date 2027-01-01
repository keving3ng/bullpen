import { getJson, HttpError, isLoginRequired } from './api-client.js';
import { el, replaceContent } from './escape.js';
import { EventLog } from './event-log.js';
import { toWebEvents } from './events.js';
import type { WebEvent } from './events.js';
import { OfficeView } from './office/office-view.js';
import { booleanField, isRecord, numberField } from './read.js';
import { ChatPanel } from './panels/chat.js';
import { renderCoordinatorDetail, DETAIL_EVENT_COUNT } from './panels/coordinator-detail.js';
import { renderCoordinators } from './panels/coordinators.js';
import type { CoordinatorRun } from './panels/coordinators.js';
import { renderDirectives } from './panels/directives.js';
import { renderHolds } from './panels/holds.js';
import { renderJobs } from './panels/jobs.js';
import { renderOverview } from './panels/overview.js';
import { renderQueue } from './panels/queue.js';
import { RECENT_EVENTS_SHOWN, renderRecentEvents } from './panels/recent-events.js';
import { renderScoreboard } from './panels/scoreboard.js';
import { renderTraces } from './panels/traces.js';
import { renderServices } from './panels/services.js';
import { emptyNote } from './panels/table.js';
import { TabView } from './panels/tabs.js';
import type { TabSpec } from './panels/tabs.js';
import { renderUsage } from './panels/usage.js';
import { StreamClient } from './stream-client.js';
import type { StreamStatus } from './stream-client.js';

const INITIAL_EVENTS_PATH = '/api/events?limit=500';
const CHAT_PATH = '/api/chat';
const OVERVIEW_PATH = '/api/overview';
const OVERVIEW_REFRESH_MS = 10_000;
const SCOREBOARD_PATH = '/api/history';
const SCOREBOARD_REFRESH_MS = 10 * 60_000;
const TRACES_PATH = '/api/traces';
const SIGNED_OUT_TRACES = 'Open the page from your Telegram /web link to see where release time goes.';
const HTTP_UNAVAILABLE = 503;
const DETAILS_CLASS = 'details-on';
const LOADING_CLASS = 'page-loading';
const SIGNED_OUT_SCOREBOARD = 'Open the page from your Telegram /web link to see the scoreboard.';
const SIGNED_OUT = Symbol('signed out');

type EventsRead = { read: true; value: unknown } | { read: false; error: unknown };

function readFirstEvents(): Promise<EventsRead> {
  return getJson(INITIAL_EVENTS_PATH).then(
    (value): EventsRead => ({ read: true, value }),
    (error: unknown): EventsRead => ({ read: false, error }),
  );
}

function signedOutChat(error: unknown): typeof SIGNED_OUT {
  if (isLoginRequired(error)) return SIGNED_OUT;
  throw error;
}
const EVENTS_AFTER_PATH = '/api/events?limit=500&after=';
const MAX_CATCH_UP_PAGES = 5;
const HISTORY_RETRY_INITIAL_MS = 2_000;
const HISTORY_RETRY_MAX_MS = 60_000;
const HISTORY_RETRY_FACTOR = 2;
const STATUS_TEXT = new Map<StreamStatus, string>([
  ['connecting', 'connecting…'],
  ['live', 'live'],
  ['reconnecting', 'reconnecting…'],
]);

type ProblemSource = 'history' | 'catchUp';
const PROBLEM_CONTEXT: Record<ProblemSource, string> = { history: 'Could not load history', catchUp: 'Could not catch up' };

interface PageElements {
  banner: HTMLElement;
  status: HTMLElement;
  chat: HTMLElement;
  recent: HTMLElement;
  tabs: HTMLElement;
  tabPanel: HTMLElement;
  detail: HTMLElement;
  detailContent: HTMLElement;
  detailClose: HTMLElement;
  office: HTMLElement;
  chatSection: HTMLElement;
  overview: HTMLElement;
  scoreboard: HTMLElement;
  traces: HTMLElement;
  detailsSwitch: HTMLElement;
}

function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`index.html is missing #${id}`);
  return node;
}

function findElements(): PageElements {
  return {
    banner: byId('banner'),
    status: byId('stream-status'),
    chat: byId('chat'),
    recent: byId('recent'),
    tabs: byId('tabs'),
    tabPanel: byId('tab-panel'),
    detail: byId('detail'),
    detailContent: byId('detail-content'),
    detailClose: byId('detail-close'),
    office: byId('office'),
    chatSection: byId('chat-section'),
    overview: byId('overview'),
    scoreboard: byId('scoreboard'),
    traces: byId('traces'),
    detailsSwitch: byId('details-switch'),
  };
}

function scoreboardProblem(error: unknown): string {
  if (isLoginRequired(error)) return SIGNED_OUT_SCOREBOARD;
  if (error instanceof HttpError && error.status === HTTP_UNAVAILABLE) return 'Still counting; check back in a minute.';
  return `Could not load the scoreboard: ${String(error)}`;
}

function unseenEvents(log: EventLog, events: readonly WebEvent[]): WebEvent[] {
  const taken = new Set<number>();
  return events.filter((event) => {
    if (log.has(event.id) || taken.has(event.id)) return false;
    taken.add(event.id);
    return true;
  });
}

class BullpenApp {
  private readonly log = new EventLog();
  private readonly chat: ChatPanel;
  private readonly tabs: TabView;
  private readonly stream: StreamClient;
  private readonly office: OfficeView;
  private selectedRun: CoordinatorRun | undefined;
  private catchingUp = false;
  private catchUpAgain = false;
  private missedFrom: number | undefined;
  private historyRetryMs = HISTORY_RETRY_INITIAL_MS;
  private signedIn: boolean | undefined;
  private tabsStarted = false;
  private readonly problems = new Map<ProblemSource, string>();

  constructor(private readonly page: PageElements) {
    this.chat = new ChatPanel(page.chat);
    this.office = new OfficeView(page.office);
    this.tabs = new TabView(page.tabs, page.tabPanel, this.tabSpecs());
    this.stream = new StreamClient({
      onHello: () => void this.catchUp(),
      onEvent: (event) => this.ingest([event]),
      onStatus: (status) => this.showStatus(status),
    });
    page.chatSection.addEventListener('toggle', () => this.chat.scrollToLatest());
    page.detailClose.addEventListener('click', () => this.closeDetail());
    page.detailsSwitch.addEventListener('click', () => this.toggleDetails());
  }

  private toggleDetails(): void {
    const on = !document.body.classList.contains(DETAILS_CLASS);
    document.body.classList.toggle(DETAILS_CLASS, on);
    if (on && !this.tabsStarted) {
      this.tabsStarted = true;
      this.tabs.start();
    }
    this.page.detailsSwitch.setAttribute('aria-pressed', String(on));
    this.page.detailsSwitch.textContent = on ? 'Details: on' : 'Details: off';
  }

  private async refreshOverview(): Promise<void> {
    try {
      const overview = await getJson(OVERVIEW_PATH);
      this.signedIn = isRecord(overview) ? booleanField(overview, 'signed_in') : undefined;
      replaceContent(this.page.overview, [renderOverview(overview)]);
    } catch (error) {
      replaceContent(this.page.overview, [el('p', { className: 'error-text', text: `Could not load today's summary: ${String(error)}` })]);
    }
  }

  private async refreshScoreboard(): Promise<void> {
    let content: HTMLElement;
    if (this.signedIn === false) {
      replaceContent(this.page.scoreboard, [el('p', { className: 'empty', text: SIGNED_OUT_SCOREBOARD })]);
      return;
    }
    try {
      content = renderScoreboard(await getJson(SCOREBOARD_PATH));
    } catch (error) {
      content = el('p', { className: 'empty', text: scoreboardProblem(error) });
    }
    replaceContent(this.page.scoreboard, [content]);
  }

  private async refreshTraces(): Promise<void> {
    if (this.signedIn === false) {
      replaceContent(this.page.traces, [emptyNote(SIGNED_OUT_TRACES)]);
      return;
    }
    try {
      replaceContent(this.page.traces, [renderTraces(await getJson(TRACES_PATH))]);
    } catch (error) {
      replaceContent(this.page.traces, [emptyNote(isLoginRequired(error) ? SIGNED_OUT_TRACES : `Could not load where release time goes: ${String(error)}`)]);
    }
  }

  async start(): Promise<void> {
    const overview = this.refreshOverview();
    const scoreboard = overview.then(() => this.refreshScoreboard());
    const traces = overview.then(() => this.refreshTraces());
    const events = readFirstEvents();
    await Promise.all([scoreboard, traces, this.loadHistory(events, overview)]);
    document.body.classList.remove(LOADING_CLASS);
    window.setInterval(() => void this.refreshOverview(), OVERVIEW_REFRESH_MS);
    window.setInterval(() => void this.refreshScoreboard(), SCOREBOARD_REFRESH_MS);
    window.setInterval(() => void this.refreshTraces(), SCOREBOARD_REFRESH_MS);
    this.stream.start();
  }

  private async loadChat(): Promise<unknown> {
    if (this.signedIn === false) return SIGNED_OUT;
    return getJson(CHAT_PATH).catch(signedOutChat);
  }

  private tabSpecs(): TabSpec[] {
    return [
      { id: 'coordinators', label: 'Coordinators', path: '/api/runs', render: (data) => renderCoordinators(data, (run) => this.showDetail(run)) },
      { id: 'queue', label: 'Queue', path: '/api/queue', render: renderQueue },
      { id: 'directives', label: 'Directives', path: '/api/directives', render: renderDirectives },
      { id: 'jobs', label: 'Jobs', path: '/api/jobs', render: renderJobs },
      { id: 'usage', label: 'Usage', path: '/api/usage', render: renderUsage },
      { id: 'services', label: 'Services', path: '/api/services', render: renderServices },
      { id: 'holds', label: 'Holds', path: '/api/holds', render: renderHolds },
    ];
  }

  private async loadHistory(firstEvents?: Promise<EventsRead>, overviewRead?: Promise<void>): Promise<void> {
    try {
      const [eventsRead, chat] = await Promise.all([firstEvents ?? readFirstEvents(), (overviewRead ?? Promise.resolve()).then(() => this.loadChat())]);
      if (!eventsRead.read) throw eventsRead.error;
      const events = eventsRead.value;
      if (chat === SIGNED_OUT) this.chat.showSignedOut();
      else this.chat.setHistory(isRecord(chat) ? toWebEvents(chat['events']) : []);
      this.ingest(isRecord(events) ? toWebEvents(events['events']) : []);
      this.renderRecent();
      this.problems.clear();
      this.missedFrom = undefined;
      this.showProblems();
    } catch (error) {
      this.addProblem('history', error);
      this.scheduleHistoryRetry();
    }
  }

  private scheduleHistoryRetry(): void {
    const delay = this.historyRetryMs;
    this.historyRetryMs = Math.min(HISTORY_RETRY_MAX_MS, this.historyRetryMs * HISTORY_RETRY_FACTOR);
    window.setTimeout(() => void this.loadHistory(), delay);
  }

  private async catchUp(): Promise<void> {
    if (this.catchingUp) {
      this.catchUpAgain = true;
      return;
    }
    this.catchingUp = true;
    do {
      this.catchUpAgain = false;
      await this.catchUpOnce();
    } while (this.catchUpAgain);
    this.catchingUp = false;
  }

  private async catchUpOnce(): Promise<void> {
    const from = this.missedFrom ?? this.log.maxId();
    try {
      await this.pageForward(from);
      this.missedFrom = undefined;
      this.problems.delete('catchUp');
      this.showProblems();
    } catch (error) {
      this.missedFrom = from;
      this.addProblem('catchUp', error);
    }
  }

  private async pageForward(fromId: number): Promise<void> {
    if (fromId === 0) return;
    let after = fromId;
    for (let page = 0; page < MAX_CATCH_UP_PAGES; page += 1) {
      const body = await getJson(`${EVENTS_AFTER_PATH}${after}`);
      if (!isRecord(body)) return;
      this.ingest(toWebEvents(body['events']));
      const lastId = numberField(body, 'lastId') ?? after;
      if (lastId <= after) return;
      after = lastId;
    }
  }

  private ingest(events: readonly WebEvent[]): void {
    for (const event of events) this.chat.addLive(event);
    const fresh = unseenEvents(this.log, events);
    if (this.log.add(events) === 0) return;
    this.office.ingest(fresh);
    this.renderRecent();
    this.renderDetail();
  }

  private renderRecent(): void {
    renderRecentEvents(this.page.recent, this.log.newest(RECENT_EVENTS_SHOWN));
  }

  private showDetail(run: CoordinatorRun): void {
    this.selectedRun = run;
    this.page.detail.hidden = false;
    this.renderDetail();
  }

  private renderDetail(): void {
    const run = this.selectedRun;
    if (run === undefined) return;
    replaceContent(this.page.detailContent, [renderCoordinatorDetail(run, this.log.newestForTicket(run.ticket, DETAIL_EVENT_COUNT))]);
  }

  private closeDetail(): void {
    this.selectedRun = undefined;
    this.page.detail.hidden = true;
  }

  private showStatus(status: StreamStatus): void {
    this.page.status.textContent = STATUS_TEXT.get(status) ?? status;
    this.page.status.className = `status status--${status}`;
  }

  private addProblem(source: ProblemSource, error: unknown): void {
    this.problems.set(source, `${PROBLEM_CONTEXT[source]}: ${String(error)}`);
    this.showProblems();
  }

  private showProblems(): void {
    const problem = this.problems.get('history') ?? this.problems.get('catchUp');
    this.page.banner.hidden = problem === undefined;
    if (problem === undefined) return;
    replaceContent(this.page.banner, [el('span', { text: problem })]);
    this.page.banner.className = 'banner banner--error';
  }
}

void new BullpenApp(findElements()).start();
