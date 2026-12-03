import { SessionEndedError, getJson, sessionStillValid } from './api-client.js';
import { el, replaceContent } from './escape.js';
import { EventLog } from './event-log.js';
import { toWebEvents } from './events.js';
import type { WebEvent } from './events.js';
import { OfficeView } from './office/office-view.js';
import { isRecord, numberField } from './read.js';
import { ChatPanel } from './panels/chat.js';
import { renderCoordinatorDetail, DETAIL_EVENT_COUNT } from './panels/coordinator-detail.js';
import { renderCoordinators } from './panels/coordinators.js';
import type { CoordinatorRun } from './panels/coordinators.js';
import { renderDirectives } from './panels/directives.js';
import { renderHolds } from './panels/holds.js';
import { renderJobs } from './panels/jobs.js';
import { renderQueue } from './panels/queue.js';
import { RECENT_EVENTS_SHOWN, renderRecentEvents } from './panels/recent-events.js';
import { renderServices } from './panels/services.js';
import { TabView } from './panels/tabs.js';
import type { TabSpec } from './panels/tabs.js';
import { renderUsage } from './panels/usage.js';
import { StreamClient } from './stream-client.js';
import type { StreamStatus } from './stream-client.js';

/** Replay on load: the newest events, as many as the API allows. */
const INITIAL_EVENTS_PATH = '/api/events?limit=500';
const CHAT_PATH = '/api/chat';
const EVENTS_AFTER_PATH = '/api/events?limit=500&after=';
/** A cheap read used to tell "session over" (401) from "network blip" after the stream drops. */
const SESSION_PROBE_PATH = '/api/holds';
/** Catch-up after a reconnect pages forward at most this many times (2,500 events); the stream carries on from there. */
const MAX_CATCH_UP_PAGES = 5;
/** A failed history load (not a 401) is retried after 2 s, doubling to at most 60 s. */
const HISTORY_RETRY_INITIAL_MS = 2_000;
const HISTORY_RETRY_MAX_MS = 60_000;
const HISTORY_RETRY_FACTOR = 2;
const SESSION_ENDED_TEXT = 'Session ended — send /web for a new link';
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
}

function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`index.html is missing #${id}`);
  return node;
}

function findElements(): PageElements {
  return {
    banner: byId('session-banner'),
    status: byId('stream-status'),
    chat: byId('chat'),
    recent: byId('recent'),
    tabs: byId('tabs'),
    tabPanel: byId('tab-panel'),
    detail: byId('detail'),
    detailContent: byId('detail-content'),
    detailClose: byId('detail-close'),
    office: byId('office'),
  };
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
  private sessionEnded = false;
  private catchingUp = false;
  /** A hello arrived during a catch-up: run one more pass when it finishes. */
  private catchUpAgain = false;
  private historyRetryMs = HISTORY_RETRY_INITIAL_MS;

  constructor(private readonly page: PageElements) {
    this.chat = new ChatPanel(page.chat);
    this.office = new OfficeView(page.office, (run) => this.showDetail(run));
    this.tabs = new TabView(page.tabs, page.tabPanel, this.tabSpecs(), () => this.endSession());
    this.stream = new StreamClient({
      onHello: () => void this.catchUp(),
      onEvent: (event) => this.ingest([event]),
      onStatus: (status) => this.showStatus(status),
      onSessionEnded: () => this.endSession(),
      sessionStillValid: () => sessionStillValid(SESSION_PROBE_PATH),
    });
    page.detailClose.addEventListener('click', () => this.closeDetail());
  }

  async start(): Promise<void> {
    this.tabs.start();
    await this.loadHistory();
    if (!this.sessionEnded) this.stream.start();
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

  private async loadHistory(): Promise<void> {
    try {
      const [events, chat] = await Promise.all([getJson(INITIAL_EVENTS_PATH), getJson(CHAT_PATH)]);
      this.chat.setHistory(isRecord(chat) ? toWebEvents(chat['events']) : []);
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
    if (this.sessionEnded) return;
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
    } while (this.catchUpAgain && !this.sessionEnded);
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
    if (error instanceof SessionEndedError) return this.endSession();
    replaceContent(this.page.banner, [el('span', { text: `${context}: ${String(error)}` })]);
    this.page.banner.className = 'banner banner--error';
    this.page.banner.hidden = false;
  }

  private hideError(): void {
    if (this.sessionEnded) return;
    this.page.banner.hidden = true;
  }

  /** The session is over (stream close 4401 or any 401): stop everything and say how to get back in. */
  private endSession(): void {
    if (this.sessionEnded) return;
    this.sessionEnded = true;
    this.stream.stop();
    this.tabs.stop();
    this.page.status.textContent = 'signed out';
    this.page.status.className = 'status status--ended';
    replaceContent(this.page.banner, [SESSION_ENDED_TEXT]);
    this.page.banner.className = 'banner banner--ended';
    this.page.banner.hidden = false;
  }
}

void new BullpenApp(findElements()).start();
