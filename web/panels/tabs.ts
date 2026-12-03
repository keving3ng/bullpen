import { SessionEndedError, getJson } from '../api-client.js';
import { el, replaceContent } from '../escape.js';
import { emptyNote } from './table.js';

/** The open tab is re-read from its API this often (the server caches /api/runs for 5 s). */
export const TAB_REFRESH_MS = 15_000;

export interface TabSpec {
  id: string;
  label: string;
  /** The read-API path the tab shows. */
  path: string;
  render(data: unknown): HTMLElement;
}

/** The bottom tab bar: one tab open at a time, loaded from its API on open and refreshed while open. */
export class TabView {
  private activeId: string;
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private timer: number | undefined;
  /** Bumped on each load, so a slow response for a tab no longer open is dropped. */
  private loadSeq = 0;

  constructor(
    private readonly nav: HTMLElement,
    private readonly panel: HTMLElement,
    private readonly tabs: readonly TabSpec[],
    private readonly onSessionEnded: () => void,
  ) {
    this.activeId = tabs[0]?.id ?? '';
  }

  start(): void {
    replaceContent(this.nav, this.tabs.map((tab) => this.tabButton(tab)));
    this.select(this.activeId);
    this.timer = window.setInterval(() => void this.refresh(), TAB_REFRESH_MS);
  }

  stop(): void {
    window.clearInterval(this.timer);
    this.loadSeq += 1;
  }

  select(id: string): void {
    this.activeId = id;
    for (const [tabId, button] of this.buttons) {
      button.setAttribute('aria-selected', tabId === id ? 'true' : 'false');
      button.className = tabId === id ? 'tab tab--active' : 'tab';
    }
    replaceContent(this.panel, [emptyNote('Loading…')]);
    void this.refresh();
  }

  /** Re-reads the open tab; used by the timer and after live events. */
  async refresh(): Promise<void> {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    if (tab === undefined) return;
    this.loadSeq += 1;
    const seq = this.loadSeq;
    try {
      const data = await getJson(tab.path);
      if (seq === this.loadSeq) replaceContent(this.panel, [tab.render(data)]);
    } catch (error) {
      if (error instanceof SessionEndedError) return this.onSessionEnded();
      if (seq === this.loadSeq) replaceContent(this.panel, [el('p', { className: 'error-text', text: `Could not load ${tab.label}: ${String(error)}` })]);
    }
  }

  private tabButton(tab: TabSpec): HTMLButtonElement {
    const button = el('button', { className: 'tab', text: tab.label, attrs: { type: 'button', role: 'tab', 'aria-selected': 'false' } });
    button.addEventListener('click', () => this.select(tab.id));
    this.buttons.set(tab.id, button);
    return button;
  }
}
