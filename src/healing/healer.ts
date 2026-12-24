import type { NewEvent } from '../store/events.js';
import { withTimeout } from '../async.js';

/**
 * BULLPEN-73: Bullpen's self-check. Kevin asked (2026-12-06) for Bullpen to notice trouble between its hard limits
 * (2 h per run, 45 min per command, BULLPEN-70's memory cap) and recover on its own, after one test process held the
 * container at 99% memory for nearly an hour until a person killed it.
 *
 * Every minute, in code (no model calls), each condition's detector runs. A condition has an ordered list of safe
 * fixes; each fix is one attempt, so the list length is the attempt limit:
 * - a finding must be seen on `sustain` consecutive checks before the first fix (a short spike is not trouble);
 * - after a fix, the next one waits `cooldownMs` (a fix that did nothing, `ok: false`, does not wait);
 * - when the condition is still there after the last fix and its cooldown, healing gives up: one `gave_up` event and
 *   one alert to Kevin, and nothing more is tried until the condition clears (then a `recovered` event);
 * - a fix may hold every dispatch (memory, disk, unreachable services); the hold lasts until the condition clears.
 * Every detection and fix is a `healing` event. Kevin gets one short Telegram line for a fix that stopped or restarted
 * a run, and an alert only when healing gave up (or, for conditions that ask for it, once on recovery after an alert).
 * Detectors and fixes never throw out of the loop: a failure is an `error` event (once per distinct message).
 */

export type ConditionId = 'memory' | 'stalled_run' | 'leftovers' | 'disk' | 'unreachable' | 'loop_stalled' | 'repeat_failure' | 'cap_release';

export const CONDITION_IDS: readonly ConditionId[] = ['memory', 'stalled_run', 'leftovers', 'disk', 'unreachable', 'loop_stalled', 'repeat_failure', 'cap_release'];

export const HEALING_KIND = 'healing';
const HEALING_ACTOR = 'bullpen';
export const DEFAULT_CHECK_MS = 60_000;
/** A detector or fix that takes longer than this is abandoned for this check (it may still finish later). */
export const STEP_TIMEOUT_MS = 30_000;

/** One instance of a condition, e.g. one stalled run. `key` is stable while the trouble lasts. */
export interface Finding {
  key: string;
  summary: string;
  project?: string;
  ticket?: string;
}

export interface FixResult {
  /** False: the fix found nothing to act on; the next fix may run at the next check, without the cooldown. */
  ok: boolean;
  detail: string;
  /** A run the fix stopped, restarted or ended: Kevin gets one short line. */
  stoppedRun?: { project: string; ticket: string };
  /** Hold every dispatch until the condition clears. */
  hold?: boolean;
  /** The ticket was given its one retry (returned to Ready, or its run restarted): the next time it is blocked instead. */
  retried?: boolean;
}

export interface Fix {
  name: string;
  apply(finding: Finding): Promise<FixResult>;
}

export interface Condition {
  id: ConditionId;
  /** Current findings; an empty list means the condition is clear. */
  detect(): Promise<Finding[]>;
  /** Consecutive checks a finding must be seen on before the first fix (default 1). */
  sustain?: number;
  /** In order; each is one attempt. */
  fixes: Fix[];
  /** Wait after a fix before the next one (or giving up). */
  cooldownMs: number;
  /** Hold dispatch once healing gave up, until the condition clears (disk). */
  holdOnGiveUp?: boolean;
  /** After a give-up alert, tell Kevin once when the condition clears (unreachable services). */
  alertOnRecovery?: boolean;
  /** What Kevin should do when healing gives up (appended to the alert). */
  giveUpAdvice: string;
  /** Called when a finding's episode ends (the condition cleared), so a condition can drop its own per-key state. */
  forget?(key: string): void;
}

export interface HealerDeps {
  conditions: Condition[];
  record: (event: NewEvent) => void;
  /** One Telegram line; `ref` dedupes. Must not hang forever; failures are logged. */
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
  /** When the next fix (or the give-up) may happen. */
  nextAt: number;
  gaveUp: boolean;
  holding: boolean;
  alerted: boolean;
}

/** The give-up ref of a condition and key, without an outage: the emergency list names these. */
export function giveUpRef(conditionId: string, key: string): string {
  return `healing:gave_up:${conditionId}:${key}`;
}

/** BULLPEN-420: each outage (episode) has its own give-up ref, so a second outage after a recovery rings again. */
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

  /** Why dispatch is held, or undefined. Read by the supervisor at every dispatch. */
  holdReason(): string | undefined {
    for (const episode of this.episodes.values()) {
      if (episode.holding) return `${episode.conditionId}: ${episode.summary}`;
    }
    return undefined;
  }

  /** One pass over every condition, in order. Never rejects. */
  async check(): Promise<void> {
    for (const condition of this.deps.conditions) {
      if (this.stopped) return;
      await this.checkCondition(condition);
    }
  }

  /** Resolves when every notice sent so far has settled (tests). */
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
      episode = { conditionId: condition.id, key: finding.key, summary: finding.summary, startedAt: now, seen: 0, attempts: 0, nextAt: now, gaveUp: false, holding: false, alerted: false };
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
    // A fix that did nothing does not wait out the cooldown: the next fix runs at the next check.
    episode.nextAt = result.ok ? this.deps.now() + condition.cooldownMs : this.deps.now();
    if (result.hold === true) episode.holding = true;
    // The run a fix acted on names the event's project and ticket (the memory finding itself names none), so the
    // "retry once" limit (conditions.ts healedRecently) can find it.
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
    episode.gaveUp = true;
    if (condition.holdOnGiveUp === true) episode.holding = true;
    episode.alerted = true;
    this.event(condition, finding, { action: 'gave_up', attempts: episode.attempts, hold: episode.holding });
    const tried = condition.fixes.map((fix) => fix.name).join(', ');
    const triedText = tried === '' ? '' : ` after ${tried}`;
    this.sendNotice(`Self-check gave up on ${condition.id}${triedText}: ${finding.summary}. ${condition.giveUpAdvice}`, episodeGiveUpRef(episode));
  }

  private recovered(condition: Condition, episode: EpisodeState): void {
    // A finding never seen long enough to be detected ends silently.
    if (episode.seen < (condition.sustain ?? 1)) return;
    this.safeRecord({
      actor: HEALING_ACTOR,
      kind: HEALING_KIND,
      payload: { condition: condition.id, key: episode.key, action: 'recovered', attempts: episode.attempts, gaveUp: episode.gaveUp, minutes: Math.round((this.deps.now() - episode.startedAt) / 60_000) },
    });
    if (condition.alertOnRecovery === true && episode.alerted) {
      this.sendNotice(`Self-check: ${condition.id} recovered (${episode.key}).`, `healing:recovered:${condition.id}:${episode.key}:${episode.startedAt}`);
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

  /** The DB may already be closed at shutdown. */
  private safeRecord(event: NewEvent): void {
    try {
      this.deps.record(event);
    } catch {
      // Nothing else to do.
    }
  }
}
