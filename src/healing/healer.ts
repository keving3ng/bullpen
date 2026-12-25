import type { NewEvent } from '../store/events.js';
import { withTimeout } from '../async.js';

export type ConditionId = 'memory' | 'stalled_run' | 'leftovers' | 'disk' | 'unreachable' | 'loop_stalled' | 'repeat_failure' | 'cap_release';

export const CONDITION_IDS: readonly ConditionId[] = ['memory', 'stalled_run', 'leftovers', 'disk', 'unreachable', 'loop_stalled', 'repeat_failure', 'cap_release'];

export const HEALING_KIND = 'healing';
const HEALING_ACTOR = 'bullpen';
export const DEFAULT_CHECK_MS = 60_000;
export const STEP_TIMEOUT_MS = 30_000;

export interface Finding {
  key: string;
  summary: string;
  project?: string;
  ticket?: string;
}

export interface FixResult {
  ok: boolean;
  detail: string;
  stoppedRun?: { project: string; ticket: string };
  hold?: boolean;
  retried?: boolean;
}

export interface Fix {
  name: string;
  apply(finding: Finding): Promise<FixResult>;
}

export interface Condition {
  id: ConditionId;
  detect(): Promise<Finding[]>;
  sustain?: number;
  fixes: Fix[];
  cooldownMs: number;
  holdOnGiveUp?: boolean;
  alertOnRecovery?: boolean;
  sharedAlertMs?: number;
  giveUpAdvice: string;
  forget?(key: string): void;
}

export interface HealerDeps {
  conditions: Condition[];
  record: (event: NewEvent) => void;
  notify: (text: string, ref: string) => Promise<void>;
  now: () => number;
  checkMs?: number;
  stepTimeoutMs?: number;
}

interface EpisodeState {
  conditionId: ConditionId;
  key: string;
  summary: string;
  startedAt: number;
  seen: number;
  attempts: number;
  nextAt: number;
  gaveUp: boolean;
  holding: boolean;
  alertedWith: EpisodeState[];
}

export function giveUpRef(conditionId: string, key: string): string {
  return `healing:gave_up:${conditionId}:${key}`;
}

function episodeGiveUpRef(episode: EpisodeState): string {
  return `${giveUpRef(episode.conditionId, episode.key)}:${episode.startedAt}`;
}

export class Healer {
  private readonly episodes = new Map<string, EpisodeState>();
  private readonly lastErrors = new Map<string, string>();
  private readonly notices = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly deps: HealerDeps) {}

  start(): void {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = setInterval(() => {
      if (this.checking !== undefined) return;
      this.checking = this.check().finally(() => {
        this.checking = undefined;
      });
    }, this.deps.checkMs ?? DEFAULT_CHECK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    await this.checking;
    await Promise.all([...this.notices]);
  }

  holdReason(): string | undefined {
    for (const episode of this.episodes.values()) {
      if (episode.holding) return `${episode.conditionId}: ${episode.summary}`;
    }
    return undefined;
  }

  async check(): Promise<void> {
    for (const condition of this.deps.conditions) {
      if (this.stopped) return;
      await this.checkCondition(condition);
    }
  }

  async settled(): Promise<void> {
    await Promise.all([...this.notices]);
  }

  private async checkCondition(condition: Condition): Promise<void> {
    let findings: Finding[];
    try {
      findings = await this.bounded(condition.detect(), `${condition.id} detector`);
      this.lastErrors.delete(condition.id);
    } catch (error) {
      this.recordError(condition.id, 'detect', error);
      return;
    }
    const current = new Set(findings.map((finding) => `${condition.id}:${finding.key}`));
    for (const [id, episode] of this.episodes) {
      if (episode.conditionId !== condition.id || current.has(id)) continue;
      this.episodes.delete(id);
      condition.forget?.(episode.key);
      this.recovered(condition, episode);
    }
    for (const finding of findings) await this.handleFinding(condition, finding);
  }

  private async handleFinding(condition: Condition, finding: Finding): Promise<void> {
    const id = `${condition.id}:${finding.key}`;
    const now = this.deps.now();
    let episode = this.episodes.get(id);
    if (episode === undefined) {
      episode = { conditionId: condition.id, key: finding.key, summary: finding.summary, startedAt: now, seen: 0, attempts: 0, nextAt: now, gaveUp: false, holding: false, alertedWith: [] };
      this.episodes.set(id, episode);
    }
    episode.summary = finding.summary;
    episode.seen += 1;
    const sustain = condition.sustain ?? 1;
    if (episode.seen < sustain) return;
    if (episode.seen === sustain) this.event(condition, finding, { action: 'detected' });
    if (episode.gaveUp || now < episode.nextAt) return;
    const fix = condition.fixes[episode.attempts];
    if (fix === undefined) {
      this.giveUp(condition, finding, episode);
      return;
    }
    episode.attempts += 1;
    let result: FixResult;
    try {
      result = await this.bounded(fix.apply(finding), `${condition.id} fix ${fix.name}`);
    } catch (error) {
      result = { ok: false, detail: `fix failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    episode.nextAt = result.ok ? this.deps.now() + condition.cooldownMs : this.deps.now();
    if (result.hold === true) episode.holding = true;
    const subject = result.stoppedRun === undefined ? finding : { ...finding, ...result.stoppedRun };
    this.event(condition, subject, {
      action: 'fix', fix: fix.name, attempt: episode.attempts, maxAttempts: condition.fixes.length, ok: result.ok, detail: result.detail,
      hold: episode.holding,
      ...(result.retried === true ? { retried: true } : {}),
    });
    if (result.stoppedRun !== undefined) {
      const run = result.stoppedRun;
      this.sendNotice(`Self-check (${condition.id}): ${run.project} ${run.ticket}: ${result.detail}`, `healing:${condition.id}:${finding.key}:${fix.name}`);
    }
  }

  private giveUp(condition: Condition, finding: Finding, episode: EpisodeState): void {
    const together = [episode, ...this.sharedWith(condition, episode)];
    for (const each of together) {
      each.gaveUp = true;
      if (condition.holdOnGiveUp === true) each.holding = true;
      each.alertedWith = together;
      this.event(condition, each === episode ? finding : { key: each.key, summary: each.summary }, { action: 'gave_up', attempts: each.attempts, hold: each.holding });
    }
    const tried = condition.fixes.map((fix) => fix.name).join(', ');
    const triedText = tried === '' ? '' : ` after ${tried}`;
    const summary = together.map((each) => each.summary).join('; ');
    const shared = together.length === 1 ? '' : ' They failed together, so probably one cause.';
    this.sendNotice(`Self-check gave up on ${condition.id}${triedText}: ${summary}.${shared} ${condition.giveUpAdvice}`, episodeGiveUpRef(episode));
  }

  private sharedWith(condition: Condition, episode: EpisodeState): EpisodeState[] {
    const within = condition.sharedAlertMs;
    if (within === undefined) return [];
    return [...this.episodes.values()].filter((other) => other !== episode && other.conditionId === condition.id && !other.gaveUp
      && other.attempts === condition.fixes.length && Math.abs(other.startedAt - episode.startedAt) <= within);
  }

  private recovered(condition: Condition, episode: EpisodeState): void {
    if (episode.seen < (condition.sustain ?? 1)) return;
    this.safeRecord({
      actor: HEALING_ACTOR,
      kind: HEALING_KIND,
      payload: { condition: condition.id, key: episode.key, action: 'recovered', attempts: episode.attempts, gaveUp: episode.gaveUp, minutes: Math.round((this.deps.now() - episode.startedAt) / 60_000) },
    });
    const alerted = episode.alertedWith;
    const allBack = alerted.length > 0 && !alerted.some((each) => this.episodes.get(`${each.conditionId}:${each.key}`) === each);
    if (condition.alertOnRecovery === true && allBack) {
      this.sendNotice(`Self-check: ${condition.id} recovered (${alerted.map((each) => each.key).join(', ')}).`, `healing:recovered:${condition.id}:${episode.key}:${episode.startedAt}`);
    }
  }

  private event(condition: Condition, finding: Finding, payload: Record<string, unknown>): void {
    this.safeRecord({
      actor: HEALING_ACTOR,
      kind: HEALING_KIND,
      ...(finding.project === undefined ? {} : { project: finding.project }),
      ...(finding.ticket === undefined ? {} : { ticket: finding.ticket }),
      payload: { condition: condition.id, key: finding.key, summary: finding.summary, ...payload },
    });
  }

  private sendNotice(text: string, ref: string): void {
    const sending: Promise<void> = this.bounded(this.deps.notify(text, ref), 'notice')
      .catch((error: unknown) => this.recordError('notice', 'notify', error))
      .finally(() => this.notices.delete(sending));
    this.notices.add(sending);
  }

  private recordError(scope: string, stage: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.lastErrors.get(scope) === message) return;
    this.lastErrors.set(scope, message);
    this.safeRecord({ actor: HEALING_ACTOR, kind: 'error', payload: { stage: `${HEALING_KIND}_${stage}`, condition: scope, message } });
  }

  private bounded<T>(work: Promise<T>, what: string): Promise<T> {
    return withTimeout(work, this.deps.stepTimeoutMs ?? STEP_TIMEOUT_MS, what);
  }

  private safeRecord(event: NewEvent): void {
    try {
      this.deps.record(event);
    } catch {}
  }
}
