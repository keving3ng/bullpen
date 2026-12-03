/**
 * The running 3D office: a three.js renderer on a canvas in #office, one figure per agent, animated with
 * requestAnimationFrame. The loop stops while the tab is hidden; with prefers-reduced-motion it does not run at
 * all and the office is redrawn in still poses when something changes. Clicking a coordinator or subagent opens
 * the coordinator detail for its ticket. Nothing here fetches: it draws the state it is given.
 */
import { Raycaster, Vector2, WebGLRenderer } from 'three';
import { replaceContent } from '../escape.js';
import type { CoordinatorRun } from '../panels/coordinators.js';
import { Animator } from './animator.js';
import type { Places } from './animator.js';
import { toCoordinatorRun } from './detail-run.js';
import { agentIdOf, buildFigure } from './figures.js';
import type { FigureRig } from './figures.js';
import { disposeSprite } from './labels.js';
import type { FloorPoint } from './layout.js';
import { CO_WORKER_OFFSETS, LEON_DESK, PHONE_SPOT, podCentre, standSpot, SUBAGENT_OFFSETS, TESS_DESK } from './layout.js';
import { LEON_COLOR, TESS_COLOR } from './palette.js';
import { OfficeScene } from './scene.js';
import { coordinatorId, coordinatorsOf, findAgent, isPaused, subagentsOf, visibleMotion } from './state.js';
import type { OfficeAgent, OfficeState } from './state.js';
import { describeAgent } from './summary.js';

export type SelectRun = (run: CoordinatorRun) => void;

const MAX_PIXEL_RATIO = 2;
/** A frame after a long gap (a background tab, a debugger) moves figures at most this far in time. */
const MAX_FRAME_SECONDS = 0.1;
const MS_PER_SECOND = 1_000;
/** With reduced motion, the still office is redrawn this often so faded motions fade. */
const STILL_REFRESH_MS = 15_000;
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const CANVAS_CLASS = 'office-canvas';
const POINTER_CLASS = 'office-canvas--pointer';
export const LIVE_CLASS = 'office--live';
const SEED_STEP = 1.7;
/** Leon stands across the pod desk from its coordinator while handing a ticket over. */
const HAND_OVER_OFFSET = 1.2;
/** People at the phone and the coffee machine stand beside them, in a row. */
const PHONE_STAND: FloorPoint = { x: PHONE_SPOT.x - 0.7, z: PHONE_SPOT.z + 0.2 };
const COFFEE_ROW = 6;
const COFFEE_SPACING = 0.8;
const COFFEE_DEPTH = 1.3;

function webgl2Available(): boolean {
  try {
    return document.createElement('canvas').getContext('webgl2') !== null;
  } catch {
    return false;
  }
}

/** Builds the renderer, or undefined when this browser cannot (no WebGL 2, or context creation failed). */
export function createRenderer(): WebGLRenderer | undefined {
  if (!webgl2Available()) return undefined;
  try {
    return new WebGLRenderer({ antialias: true });
  } catch {
    return undefined;
  }
}


function offsetBy(point: FloorPoint, dx: number, dz: number): FloorPoint {
  return { x: point.x + dx, z: point.z + dz };
}

export class LiveOffice {
  private readonly scene = new OfficeScene();
  private readonly animator = new Animator();
  private readonly figures = new Map<string, FigureRig>();
  private readonly raycaster = new Raycaster();
  private readonly reducedMotion = window.matchMedia(REDUCED_MOTION_QUERY);
  private state: OfficeState;
  private frame: number | undefined;
  private lastFrameMs: number | undefined;
  private stillTimer: number | undefined;

  constructor(
    private readonly container: HTMLElement,
    private readonly renderer: WebGLRenderer,
    initial: OfficeState,
    private readonly onSelect: SelectRun,
  ) {
    this.state = initial;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
    renderer.domElement.className = CANVAS_CLASS;
    container.classList.add(LIVE_CLASS);
    replaceContent(container, [renderer.domElement]);
    new ResizeObserver(() => this.resize()).observe(container);
    document.addEventListener('visibilitychange', () => this.updateLoop());
    this.reducedMotion.addEventListener('change', () => this.updateLoop());
    renderer.domElement.addEventListener('click', (event) => this.select(event));
    renderer.domElement.addEventListener('pointermove', (event) => this.hover(event));
    this.sync(initial);
    this.resize();
    this.updateLoop();
  }

  /** Takes a new office state: pods, whiteboard, dimming and who is in the room. */
  sync(state: OfficeState): void {
    this.state = state;
    this.scene.setProjects(state.projects);
    this.scene.setQueue(state.queue);
    this.syncFigures();
    if (this.isStill()) this.drawStill();
  }

  private syncFigures(): void {
    const present = new Set(this.state.agents.map((agent) => agent.id));
    for (const [id, rig] of this.figures) {
      if (present.has(id)) continue;
      this.scene.scene.remove(rig.root);
      disposeSprite(rig.question);
      disposeSprite(rig.sleepMark);
      this.figures.delete(id);
    }
    for (const agent of this.state.agents) {
      if (this.figures.has(agent.id)) continue;
      const rig = buildFigure(agent.id, this.figureColor(agent), agent.role === 'subagent');
      this.figures.set(agent.id, rig);
      this.scene.scene.add(rig.root);
    }
    this.animator.retain(present);
  }

  private figureColor(agent: OfficeAgent): number {
    if (agent.role === 'leon') return LEON_COLOR;
    if (agent.role === 'tess') return TESS_COLOR;
    return this.scene.colorOf(agent.project);
  }

  private isStill(): boolean {
    return this.reducedMotion.matches;
  }

  /** Runs the animation loop only while the tab is visible and motion is welcome; otherwise draws still. */
  private updateLoop(): void {
    const hidden = document.visibilityState === 'hidden';
    if (hidden || this.isStill()) this.stopLoop();
    if (!hidden && this.isStill()) this.drawStill();
    if (!hidden && !this.isStill() && this.frame === undefined) this.frame = window.requestAnimationFrame((ms) => this.tick(ms));
    this.updateStillTimer(!hidden && this.isStill());
  }

  private stopLoop(): void {
    if (this.frame !== undefined) window.cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.lastFrameMs = undefined;
  }

  private updateStillTimer(wanted: boolean): void {
    if (wanted && this.stillTimer === undefined) this.stillTimer = window.setInterval(() => this.drawStill(), STILL_REFRESH_MS);
    if (!wanted && this.stillTimer !== undefined) {
      window.clearInterval(this.stillTimer);
      this.stillTimer = undefined;
    }
  }

  private tick(frameMs: number): void {
    const dt = this.lastFrameMs === undefined ? 0 : Math.min((frameMs - this.lastFrameMs) / MS_PER_SECOND, MAX_FRAME_SECONDS);
    this.lastFrameMs = frameMs;
    this.draw(dt, frameMs / MS_PER_SECOND, false);
    this.frame = window.requestAnimationFrame((ms) => this.tick(ms));
  }

  private drawStill(): void {
    this.draw(0, 0, true);
  }

  private draw(dt: number, t: number, still: boolean): void {
    const now = Date.now();
    this.scene.setDimmed(isPaused(this.state, now));
    this.state.agents.forEach((agent, index) => {
      const rig = this.figures.get(agent.id);
      if (rig === undefined) return;
      const cue = { motion: visibleMotion(agent, this.state, now), key: `${agent.motion}@${agent.since}`, seed: index * SEED_STEP };
      this.animator.step(rig, cue, this.placesFor(agent, index), dt, t, still);
    });
    this.renderer.render(this.scene.scene, this.scene.camera);
  }

  private placesFor(agent: OfficeAgent, index: number): Places {
    const coffee = this.scene.coffeeSpot();
    const coffeeSpot = offsetBy(coffee, ((index % COFFEE_ROW) - COFFEE_ROW / 2) * COFFEE_SPACING, COFFEE_DEPTH + Math.floor(index / COFFEE_ROW) * COFFEE_SPACING);
    return { home: this.homeOf(agent), pod: this.podFor(agent), phone: PHONE_STAND, coffee: coffeeSpot };
  }

  private homeOf(agent: OfficeAgent): FloorPoint {
    if (agent.role === 'leon') return standSpot(LEON_DESK);
    if (agent.role === 'tess') return standSpot(TESS_DESK);
    if (agent.role === 'coordinator') return this.coordinatorHome(agent);
    const siblings = subagentsOf(this.state, agent.project);
    const offset = SUBAGENT_OFFSETS[siblings.indexOf(agent) % SUBAGENT_OFFSETS.length] ?? { x: 0, z: 0 };
    return offsetBy(this.scene.podCentreOf(agent.project), offset.x, offset.z);
  }

  /** The pod's first coordinator stands at the desk; any others running at once stand beside it. */
  private coordinatorHome(agent: OfficeAgent): FloorPoint {
    const place = coordinatorsOf(this.state, agent.project).indexOf(agent);
    if (place <= 0) return this.scene.podStand(agent.project);
    const offset = CO_WORKER_OFFSETS[(place - 1) % CO_WORKER_OFFSETS.length] ?? { x: 0, z: 0 };
    return offsetBy(this.scene.podCentreOf(agent.project), offset.x, offset.z);
  }

  private podFor(agent: OfficeAgent): FloorPoint | undefined {
    if (agent.role !== 'leon' || agent.target === '') return undefined;
    const index = this.state.projects.indexOf(agent.target);
    if (index < 0) return undefined;
    return offsetBy(podCentre(index), HAND_OVER_OFFSET, HAND_OVER_OFFSET);
  }

  private resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    this.scene.resize(width, height);
    if (this.isStill()) this.drawStill();
  }

  /** The agent under the pointer, if any. */
  private agentAt(event: MouseEvent): OfficeAgent | undefined {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return undefined;
    const pointer = new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(pointer, this.scene.camera);
    const roots = [...this.figures.values()].map((rig) => rig.root);
    for (const hit of this.raycaster.intersectObjects(roots, true)) {
      const id = agentIdOf(hit.object);
      const agent = id === undefined ? undefined : findAgent(this.state, id);
      if (agent !== undefined) return agent;
    }
    return undefined;
  }

  /** The run a click on `agent` opens: its own (a subagent's is its coordinator's), when it has a ticket. */
  private runFor(agent: OfficeAgent): CoordinatorRun | undefined {
    if (agent.role !== 'coordinator' && agent.role !== 'subagent') return undefined;
    const coordinator = findAgent(this.state, coordinatorId(agent.project, agent.ticket)) ?? agent;
    if (coordinator.ticket === '') return undefined;
    return toCoordinatorRun(coordinator);
  }

  private select(event: MouseEvent): void {
    const agent = this.agentAt(event);
    const run = agent === undefined ? undefined : this.runFor(agent);
    if (run !== undefined) this.onSelect(run);
  }

  /** The tooltip (the canvas title, as text) names the figure under the pointer; a clickable one gets a hand. */
  private hover(event: MouseEvent): void {
    const agent = this.agentAt(event);
    const canvas = this.renderer.domElement;
    canvas.title = agent === undefined ? '' : describeAgent(agent, this.state, Date.now());
    canvas.classList.toggle(POINTER_CLASS, agent !== undefined && this.runFor(agent) !== undefined);
  }
}
