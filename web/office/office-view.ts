import { replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import { initialOfficeState, reduceAll } from './state.js';
import type { OfficeState } from './state.js';
import { renderOfficeSummary } from './summary.js';

const SUMMARY_REFRESH_MS = 1_000;

export class OfficeView {
  private state: OfficeState = initialOfficeState();
  private summaryTimer: number | undefined;
  private seeded = false;

  constructor(private readonly container: HTMLElement) {
    this.renderSummary();
  }

  ingest(events: readonly WebEvent[]): void {
    if (events.length === 0) return;
    this.state = reduceAll(this.state, events);
    if (this.seeded) return this.scheduleSummary();
    this.seeded = true;
    this.renderSummary();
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
