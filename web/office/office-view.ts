/**
 * The office in #office: the live 3D room when the browser has WebGL 2, otherwise a text summary of the same
 * state. It reads only the events the page already has (handed over by app.ts), never the network.
 */
import { replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import { createRenderer, LIVE_CLASS, LiveOffice } from './live-office.js';
import type { SelectRun } from './live-office.js';
import { initialOfficeState, reduceAll } from './state.js';
import type { OfficeState } from './state.js';
import { renderOfficeSummary } from './summary.js';

/** The text fallback is rebuilt at most this often while events stream in. */
const SUMMARY_REFRESH_MS = 1_000;

/** The 3D office, or undefined when it cannot run here (no WebGL 2, or setting it up failed). */
function startLiveOffice(container: HTMLElement, state: OfficeState, onSelect: SelectRun): LiveOffice | undefined {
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
  private readonly live: LiveOffice | undefined;
  private summaryTimer: number | undefined;

  constructor(private readonly container: HTMLElement, onSelect: SelectRun) {
    this.live = startLiveOffice(container, this.state, onSelect);
    if (this.live === undefined) this.renderSummary();
  }

  /** New events (each id once, as app.ts's event log decides), applied in id order. */
  ingest(events: readonly WebEvent[]): void {
    if (events.length === 0) return;
    this.state = reduceAll(this.state, events);
    if (this.live !== undefined) return this.live.sync(this.state);
    this.scheduleSummary();
  }

  private scheduleSummary(): void {
    if (this.summaryTimer !== undefined) return;
    this.summaryTimer = window.setTimeout(() => {
      this.summaryTimer = undefined;
      this.renderSummary();
    }, SUMMARY_REFRESH_MS);
  }

  private renderSummary(): void {
    replaceContent(this.container, [renderOfficeSummary(this.state, Date.now())]);
  }
}
