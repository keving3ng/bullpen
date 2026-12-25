import { el, replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import type { SelectRun } from './live-office.js';
import { initialOfficeState, reduceAll } from './state.js';
import type { OfficeState } from './state.js';
import { NO_WEBGL_TEXT, renderOfficeSummary } from './summary.js';

interface LiveRoom {
  sync(state: OfficeState): void;
}

const SUMMARY_REFRESH_MS = 1_000;
const LEAD_TEXT = 'Who is in the office now:';
const OPEN_TEXT = 'Open the 3D office';
const OPENING_TEXT = 'Opening the 3D office…';
const LOAD_FAILED_TEXT = 'The 3D office could not load. Try again:';

async function startLiveOffice(container: HTMLElement, state: OfficeState, onSelect: SelectRun): Promise<LiveRoom | undefined> {
  const { createRenderer, LIVE_CLASS, LiveOffice } = await import('./live-office.js');
  const renderer = createRenderer();
  if (renderer === undefined) return undefined;
  try {
    return new LiveOffice(container, renderer, state, onSelect);
  } catch (error) {
    console.error('office: the 3D office could not start; showing the text summary', error);
    renderer.dispose();
    container.classList.remove(LIVE_CLASS);
    return undefined;
  }
}

export class OfficeView {
  private state: OfficeState = initialOfficeState();
  private live: LiveRoom | undefined;
  private summaryTimer: number | undefined;
  private seeded = false;
  private readonly lead = el('p', { text: LEAD_TEXT });
  private readonly openButton = el('button', { className: 'link-button office-open', text: OPEN_TEXT, attrs: { type: 'button' } });
  private readonly summary = el('div');

  constructor(private readonly container: HTMLElement, private readonly onSelect: SelectRun) {
    this.openButton.addEventListener('click', () => void this.openLive());
    replaceContent(container, [el('div', { className: 'office-text' }, [this.lead, this.openButton, this.summary])]);
    this.renderSummary();
  }

  ingest(events: readonly WebEvent[]): void {
    if (events.length === 0) return;
    this.state = reduceAll(this.state, events);
    if (this.live !== undefined) return this.live.sync(this.state);
    if (this.seeded) return this.scheduleSummary();
    this.seeded = true;
    this.renderSummary();
  }

  private async openLive(): Promise<void> {
    this.openButton.disabled = true;
    this.openButton.textContent = OPENING_TEXT;
    try {
      this.live = await startLiveOffice(this.container, this.state, this.onSelect);
    } catch (error) {
      console.error('office: the 3D office did not load', error);
      this.lead.textContent = LOAD_FAILED_TEXT;
      this.openButton.disabled = false;
      this.openButton.textContent = OPEN_TEXT;
      return;
    }
    if (this.live !== undefined) return;
    this.lead.textContent = NO_WEBGL_TEXT;
    this.openButton.hidden = true;
    this.renderSummary();
  }

  private scheduleSummary(): void {
    if (this.summaryTimer !== undefined) return;
    this.summaryTimer = window.setTimeout(() => {
      this.summaryTimer = undefined;
      if (this.live === undefined) this.renderSummary();
    }, SUMMARY_REFRESH_MS);
  }

  private renderSummary(): void {
    replaceContent(this.summary, [renderOfficeSummary(this.state, Date.now())]);
  }
}
