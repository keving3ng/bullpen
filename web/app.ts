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
import { renderServices } from './panels/services.js';
import { TabView } from './panels/tabs.js';
import type { TabSpec } from './panels/tabs.js';
import { renderUsage } from './panels/usage.js';
import { StreamClient } from './stream-client.js';
import type { StreamStatus } from './stream-client.js';

/** Replay on load: the newest events, as many as the API allows. */
const INITIAL_EVENTS_PATH = '/api/events?limit=500';
const CHAT_PATH = '/api/chat';
const OVERVIEW_PATH = '/api/overview';
/** The front page is re-read this often. */
const OVERVIEW_REFRESH_MS = 10_000;
/** BULLPEN-96: the weekly numbers; the server rebuilds them hourly, so a 10-minute re-read is plenty. */
const SCOREBOARD_PATH = '/api/history';
const SCOREBOARD_REFRESH_MS = 10 * 60_000;
const HTTP_UNAVAILABLE = 503;
const DETAILS_CLASS = 'details-on';
/**
 * BULLPEN-158: index.html starts the body with this class, which keeps the sections under the overview invisible
 * until the overview, scoreboard and history have first loaded. They then appear in their final place instead of
 * being pushed down as the overview above them fills in (the layout shift the audit measured).
 */
const LOADING_CLASS = 'page-loading';
const SIGNED_OUT_SCOREBOARD = 'Open the page from your Telegram /web link to see the scoreboard.';
/** /api/chat refused for want of a session: the rest of the page is open, the chat is not (BULLPEN-89). */
const SIGNED_OUT = Symbol('signed out');

function signedOutChat(error: unknown): typeof SIGNED_OUT {
  if (isLoginRequired(error)) return SIGNED_OUT;
  throw error;
}
const EVENTS_AFTER_PATH = '/api/events?limit=500&after=';
/** Catch-up after a reconnect pages forward at most this many times (2,500 events); the stream carries on from there. */
const MAX_CATCH_UP_PAGES = 5;
/** A failed history load is retried after 2 s, doubling to at most 60 s. */
const HISTORY_RETRY_INITIAL_MS = 2_000;
const HISTORY_RETRY_MAX_MS = 60_000;
const HISTORY_RETRY_FACTOR = 2;
const STATUS_TEXT = new Map<StreamStatus, string>([
  ['connecting', 'connecting…'],
  ['live', 'live'],
  ['reconnecting', 'reconnecting…'],
]);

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
  overview: HTMLElement;
  scoreboard: HTMLElement;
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
    overview: byId('overview'),
    scoreboard: byId('scoreboard'),
    detailsSwitch: byId('details-switch'),
  };
}

/** Why the scoreboard is not shown, in plain words. */
function scoreboardProblem(error: unknown): string {
  if (isLoginRequired(error)) return SIGNED_OUT_SCOREBOARD;
  if (error instanceof HttpError && error.status === HTTP_UNAVAILABLE) return 'Still counting; check back in a minute.';
  return `Could not load the scoreboard: ${String(error)}`;
}

/** The events in a batch the log has not seen yet, each id once: the office reduces every event exactly once. */
function unseenEvents(log: EventLog, events: readonly WebEvent[]): WebEvent[] {
  const taken = new Set<number>();
  return events.filter((event) => {
    if (log.has(event.id) || taken.has(event.id)) return false;
    taken.add(event.id);
    return true;
  });
}

/** The whole page: replayed history, the live stream, the chat mirror, the tabs and the coordinator detail. */
class BullpenApp {
  private readonly log = new EventLog();
  private readonly chat: ChatPanel;
  private readonly tabs: TabView;
  private readonly stream: StreamClient;
  private readonly office: OfficeView;
  private selectedRun: CoordinatorRun | undefined;
  private catchingUp = false;
  /** A hello arrived during a catch-up: run one more pass when it finishes. */
  private catchUpAgain = false;
  private historyRetryMs = HISTORY_RETRY_INITIAL_MS;
  /** From the latest overview: false means no chat session, so the chat and scoreboard are not asked for (no 401 in the console). */
  private signedIn: boolean | undefined;
  private tabsStarted = false;

  constructor(private readonly page: PageElements) {
    this.chat = new ChatPanel(page.chat);
    this.office = new OfficeView(page.office, (run) => this.showDetail(run));
    this.tabs = new TabView(page.tabs, page.tabPanel, this.tabSpecs());
    this.stream = new StreamClient({
      onHello: () => void this.catchUp(),
      onEvent: (event) => this.ingest([event]),
      onStatus: (status) => this.showStatus(status),
    });
    page.detailClose.addEventListener('click', () => this.closeDetail());
    page.detailsSwitch.addEventListener('click', () => this.toggleDetails());
  }

  /** The details switch: agent-facing panels (events, run ids, jobs, directives) show only while it is on. */
  private toggleDetails(): void {
    const on = !document.body.classList.contains(DETAILS_CLASS);
    document.body.classList.toggle(DETAILS_CLASS, on);
    if (on && !this.tabsStarted) {
      // The tabs are read only once someone looks at them, not on every load.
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

  /** The first load: the overview first says whether there is a session, then the rest; the page shows once all have answered. */
  async start(): Promise<void> {
    const overview = this.refreshOverview();
    const scoreboard = overview.then(() => this.refreshScoreboard());
    const events = getJson(INITIAL_EVENTS_PATH);
    events.catch(() => undefined); // handled in loadHistory; this only keeps an early failure from being "unhandled"
    await Promise.all([scoreboard, this.loadHistory(events, overview)]);
    document.body.classList.remove(LOADING_CLASS);
    window.setInterval(() => void this.refreshOverview(), OVERVIEW_REFRESH_MS);
    window.setInterval(() => void this.refreshScoreboard(), SCOREBOARD_REFRESH_MS);
    this.stream.start();
  }

  /** The chat history, or SIGNED_OUT without asking when the overview said there is no session. */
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

  /** `firstEvents` is the first load's request, already on its way; a retry asks again. `overviewRead` settles once the overview has answered. */
  private async loadHistory(firstEvents?: Promise<unknown>, overviewRead?: Promise<void>): Promise<void> {
    try {
      const [events, chat] = await Promise.all([firstEvents ?? getJson(INITIAL_EVENTS_PATH), (overviewRead ?? Promise.resolve()).then(() => this.loadChat())]);
      if (chat === SIGNED_OUT) this.chat.showSignedOut();
      else this.chat.setHistory(isRecord(chat) ? toWebEvents(chat['events']) : []);
      this.ingest(isRecord(events) ? toWebEvents(events['events']) : []);
      this.renderRecent();
      this.hideError();
    } catch (error) {
      this.handleError(error, 'Could not load history');
      this.scheduleHistoryRetry();
    }
  }

  /** Retries the history load with backoff, so a failed first load does not leave the page empty for good. */
  private scheduleHistoryRetry(): void {
    const delay = this.historyRetryMs;
    this.historyRetryMs = Math.min(HISTORY_RETRY_MAX_MS, this.historyRetryMs * HISTORY_RETRY_FACTOR);
    window.setTimeout(() => void this.loadHistory(), delay);
  }

  /**
   * After each hello, pages /api/events forward from the newest id held, so a reconnect leaves no gap. A hello
   * during a running catch-up is not dropped: one more pass runs when the current one ends.
   */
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
    try {
      await this.pageForward(this.log.maxId());
    } catch (error) {
      this.handleError(error, 'Could not catch up');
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

  private handleError(error: unknown, context: string): void {
    replaceContent(this.page.banner, [el('span', { text: `${context}: ${String(error)}` })]);
    this.page.banner.className = 'banner banner--error';
    this.page.banner.hidden = false;
  }

  private hideError(): void {
    this.page.banner.hidden = true;
  }
}

void new BullpenApp(findElements()).start();
