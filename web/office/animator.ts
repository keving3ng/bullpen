/**
 * Plays the reducer's motions on the figures, locally in the browser: walking between spots, then a pose per
 * motion (spec §5.9). Each figure keeps a little state here (where it is, Leon's trip to a pod); the office
 * state itself stays pure. With reduced motion, figures jump to their spot and hold a still pose.
 */
import type { FigureRig } from './figures.js';
import { SLEEP_MARK_BASE_Y } from './figures.js';
import type { FloorPoint } from './layout.js';
import type { Motion } from './state.js';

/** Where a figure can go. `pod` is Leon's walk-to-pod destination, when he has one. */
export interface Places {
  home: FloorPoint;
  pod: FloorPoint | undefined;
  phone: FloorPoint;
  coffee: FloorPoint;
}

export interface FigureCue {
  motion: Motion;
  /** Changes whenever a new event sets the motion: a new key starts a new trip. */
  key: string;
  /** Spreads idle bobbing so figures do not move in lockstep. */
  seed: number;
}

type TripPhase = 'out' | 'wait' | 'back' | 'done';

interface FigureState {
  x: number;
  z: number;
  tripKey: string;
  tripPhase: TripPhase;
  waitLeft: number;
}

/** World units per second. */
const WALK_SPEED = 2.6;
const ARRIVED_DISTANCE = 0.05;
/** Leon lingers at the pod this long, handing over the ticket. */
const TRIP_WAIT_SECONDS = 1.8;
/** Facing the camera (+x +z). */
const FACING_ROOM = Math.PI / 4;
/** Facing the coffee machine on the right back wall (-z). */
const FACING_MACHINE = Math.PI;
/** A pose at this time shows every motion at its most legible (arms up mid-stretch, a "z" rising). */
const STILL_TIME = 4.5;

const WALK_CYCLE = 10;
const WALK_LEG_SWING = 0.6;
const WALK_ARM_SWING = 0.45;
const WALK_BOUNCE = 0.05;
const IDLE_BOB_RATE = 2.4;
const IDLE_BOB = 0.025;
const LOOK_RATE = 0.6;
const LOOK_ANGLE = 0.6;
const TYPE_RATE = 16;
const TYPE_REACH = -1.0;
const TYPE_TAP = 0.18;
const JUMP_PERIOD = 2.4;
const JUMP_TIME = 0.6;
const JUMP_HEIGHT = 0.55;
const ARMS_UP = 2.7;
const STRETCH_PERIOD = 6;
const STRETCH_UP_FROM = 0.55;
const STRETCH_UP_AT = 0.65;
const STRETCH_DOWN_FROM = 0.9;
const STRETCH_DOWN_AT = 1.0;
const ARMS_OVERHEAD = 2.9;
const SLEEP_LEAN = 0.45;
const SLEEP_HEAD = 0.3;
const SLEEP_RISE_RATE = 0.5;
const SLEEP_RISE = 0.6;
const SLEEP_DRIFT = 0.3;
const SCRATCH_ARM = -2.8;
const SCRATCH_RATE = 9;
const SCRATCH_SWAY = 0.15;
const SCRATCH_OUT = 0.5;
const QUESTION_BOB_RATE = 3;
const QUESTION_BOB = 0.06;
const PALM_ARM = -2.3;
const PALM_OUT = 0.35;
const PALM_HEAD = 0.45;
const PALM_SHAKE_RATE = 1.5;
const PALM_SHAKE = 0.15;
const PHONE_ARM = -2.6;
const PHONE_OUT = 0.45;
const HAND_OVER_ARM = -0.9;
const CUP_ARM = -1.3;
const SIP_ARM = -0.6;
const SIP_RATE = 0.8;
const SIP_THRESHOLD = 0.85;
const HEAD_TILT = 0.2;

function smoothstep(from: number, to: number, value: number): number {
  const u = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return u * u * (3 - 2 * u);
}

function resetPose(rig: FigureRig): void {
  rig.body.position.y = 0;
  rig.body.rotation.set(0, 0, 0);
  rig.head.rotation.set(0, 0, 0);
  rig.armLeft.rotation.set(0, 0, 0);
  rig.armRight.rotation.set(0, 0, 0);
  rig.legLeft.rotation.set(0, 0, 0);
  rig.legRight.rotation.set(0, 0, 0);
  rig.prop.visible = false;
  rig.question.visible = false;
  rig.sleepMark.visible = false;
}

function poseWalking(rig: FigureRig, t: number, carrying: boolean): void {
  const swing = Math.sin(t * WALK_CYCLE);
  rig.legLeft.rotation.x = swing * WALK_LEG_SWING;
  rig.legRight.rotation.x = -swing * WALK_LEG_SWING;
  rig.armLeft.rotation.x = -swing * WALK_ARM_SWING;
  rig.armRight.rotation.x = carrying ? HAND_OVER_ARM : swing * WALK_ARM_SWING;
  rig.body.position.y = Math.abs(swing) * WALK_BOUNCE;
  rig.prop.visible = carrying;
}

function poseIdle(rig: FigureRig, t: number, seed: number): void {
  rig.body.position.y = Math.sin(t * IDLE_BOB_RATE + seed) * IDLE_BOB;
  rig.head.rotation.y = Math.sin(t * LOOK_RATE + seed) * LOOK_ANGLE;
}

function poseTyping(rig: FigureRig, t: number, seed: number): void {
  rig.armLeft.rotation.x = TYPE_REACH + Math.sin(t * TYPE_RATE + seed) * TYPE_TAP;
  rig.armRight.rotation.x = TYPE_REACH + Math.sin(t * TYPE_RATE + seed + Math.PI) * TYPE_TAP;
  rig.head.rotation.x = HEAD_TILT;
}

function poseCelebrate(rig: FigureRig, t: number, seed: number): void {
  const cycle = (t + seed) % JUMP_PERIOD;
  if (cycle < JUMP_TIME) rig.body.position.y = Math.sin((Math.PI * cycle) / JUMP_TIME) * JUMP_HEIGHT;
  rig.armLeft.rotation.z = -ARMS_UP;
  rig.armRight.rotation.z = ARMS_UP;
}

function poseStretch(rig: FigureRig, t: number, seed: number): void {
  const u = ((t + seed) % STRETCH_PERIOD) / STRETCH_PERIOD;
  const raised = smoothstep(STRETCH_UP_FROM, STRETCH_UP_AT, u) * (1 - smoothstep(STRETCH_DOWN_FROM, STRETCH_DOWN_AT, u));
  rig.armLeft.rotation.z = -raised * ARMS_OVERHEAD;
  rig.armRight.rotation.z = raised * ARMS_OVERHEAD;
  rig.head.rotation.x = -raised * HEAD_TILT;
}

function poseSleep(rig: FigureRig, t: number): void {
  rig.body.rotation.x = SLEEP_LEAN;
  rig.head.rotation.x = SLEEP_HEAD;
  const rise = (t * SLEEP_RISE_RATE) % 1;
  rig.sleepMark.visible = true;
  rig.sleepMark.position.set(rise * SLEEP_DRIFT, SLEEP_MARK_BASE_Y + rise * SLEEP_RISE, 0);
  rig.sleepMark.material.opacity = 1 - rise;
}

function poseHeadScratch(rig: FigureRig, t: number): void {
  rig.armRight.rotation.x = SCRATCH_ARM;
  rig.armRight.rotation.z = SCRATCH_OUT + Math.sin(t * SCRATCH_RATE) * SCRATCH_SWAY;
  rig.head.rotation.z = HEAD_TILT;
  rig.question.visible = true;
  rig.question.position.y = SLEEP_MARK_BASE_Y + Math.sin(t * QUESTION_BOB_RATE) * QUESTION_BOB;
}

function poseFacepalm(rig: FigureRig, t: number): void {
  rig.armRight.rotation.x = PALM_ARM;
  rig.armRight.rotation.z = PALM_OUT;
  rig.head.rotation.x = PALM_HEAD;
  rig.head.rotation.y = Math.sin(t * PALM_SHAKE_RATE) * PALM_SHAKE;
}

function posePhone(rig: FigureRig): void {
  rig.armRight.rotation.x = PHONE_ARM;
  rig.armRight.rotation.z = PHONE_OUT;
  rig.head.rotation.z = HEAD_TILT;
  rig.prop.visible = true;
}

function poseCoffee(rig: FigureRig, t: number, seed: number): void {
  poseIdle(rig, t, seed);
  const sipping = Math.sin(t * SIP_RATE + seed) > SIP_THRESHOLD;
  rig.armRight.rotation.x = CUP_ARM + (sipping ? SIP_ARM : 0);
  rig.prop.visible = true;
}

function poseHandOver(rig: FigureRig): void {
  rig.armRight.rotation.x = HAND_OVER_ARM;
  rig.prop.visible = true;
}

/** The still pose for a motion, at time `t`. */
function poseFor(rig: FigureRig, motion: Motion, t: number, seed: number): void {
  if (motion === 'typing') return poseTyping(rig, t, seed);
  if (motion === 'celebrate') return poseCelebrate(rig, t, seed);
  if (motion === 'stretch') return poseStretch(rig, t, seed);
  if (motion === 'sleep') return poseSleep(rig, t);
  if (motion === 'head-scratch') return poseHeadScratch(rig, t);
  if (motion === 'facepalm') return poseFacepalm(rig, t);
  if (motion === 'walk-to-phone') return posePhone(rig);
  if (motion === 'coffee') return poseCoffee(rig, t, seed);
  if (motion === 'walk-to-pod') return poseHandOver(rig);
  return poseIdle(rig, t, seed);
}

export class Animator {
  private readonly figures = new Map<string, FigureState>();

  /** Forgets figures that left the room. */
  retain(agentIds: ReadonlySet<string>): void {
    for (const id of this.figures.keys()) {
      if (!agentIds.has(id)) this.figures.delete(id);
    }
  }

  /**
   * Moves and poses one figure for this frame. `still` (reduced motion) places it at once and holds a
   * representative pose instead of animating.
   */
  step(rig: FigureRig, cue: FigureCue, places: Places, dt: number, t: number, still: boolean): void {
    const state = this.stateOf(rig.agentId, places.home);
    const destination = this.destination(state, cue, places, still);
    const moving = still ? this.jump(state, destination) : this.walk(state, destination, dt);
    if (!still && cue.motion === 'walk-to-pod') this.advanceTrip(state, moving, dt);
    rig.root.position.set(state.x, 0, state.z);
    resetPose(rig);
    if (moving.distance > ARRIVED_DISTANCE) {
      rig.root.rotation.y = Math.atan2(moving.dx, moving.dz);
      poseWalking(rig, t, cue.motion === 'walk-to-pod' && state.tripPhase === 'out');
      return;
    }
    rig.root.rotation.y = cue.motion === 'coffee' ? FACING_MACHINE : FACING_ROOM;
    const poseTime = still ? STILL_TIME : t;
    const motion = cue.motion === 'walk-to-pod' && state.tripPhase !== 'wait' && !still ? 'idle' : cue.motion;
    poseFor(rig, motion, poseTime, still ? 0 : cue.seed);
  }

  private stateOf(agentId: string, home: FloorPoint): FigureState {
    const existing = this.figures.get(agentId);
    if (existing !== undefined) return existing;
    const created: FigureState = { x: home.x, z: home.z, tripKey: '', tripPhase: 'done', waitLeft: 0 };
    this.figures.set(agentId, created);
    return created;
  }

  private destination(state: FigureState, cue: FigureCue, places: Places, still: boolean): FloorPoint {
    if (cue.motion === 'coffee') return places.coffee;
    if (cue.motion === 'walk-to-phone') return places.phone;
    if (cue.motion !== 'walk-to-pod' || places.pod === undefined) return places.home;
    if (still) return places.pod;
    if (state.tripKey !== cue.key) {
      state.tripKey = cue.key;
      state.tripPhase = 'out';
    }
    return state.tripPhase === 'out' || state.tripPhase === 'wait' ? places.pod : places.home;
  }

  /** Leon's trip: out to the pod, a pause to hand the ticket over, then back to his desk. */
  private advanceTrip(state: FigureState, moving: { distance: number }, dt: number): void {
    const arrived = moving.distance <= ARRIVED_DISTANCE;
    if (state.tripPhase === 'out' && arrived) {
      state.tripPhase = 'wait';
      state.waitLeft = TRIP_WAIT_SECONDS;
      return;
    }
    if (state.tripPhase === 'wait') {
      state.waitLeft -= dt;
      if (state.waitLeft <= 0) state.tripPhase = 'back';
      return;
    }
    if (state.tripPhase === 'back' && arrived) state.tripPhase = 'done';
  }

  private jump(state: FigureState, destination: FloorPoint): { distance: number; dx: number; dz: number } {
    state.x = destination.x;
    state.z = destination.z;
    return { distance: 0, dx: 0, dz: 0 };
  }

  private walk(state: FigureState, destination: FloorPoint, dt: number): { distance: number; dx: number; dz: number } {
    const dx = destination.x - state.x;
    const dz = destination.z - state.z;
    const distance = Math.hypot(dx, dz);
    if (distance <= ARRIVED_DISTANCE) return { distance: 0, dx, dz };
    const stride = Math.min(distance, WALK_SPEED * dt);
    state.x += (dx / distance) * stride;
    state.z += (dz / distance) * stride;
    return { distance, dx, dz };
  }
}
