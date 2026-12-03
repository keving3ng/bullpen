/**
 * Faceted low-poly people: box legs, a five-sided tapered torso, box arms on shoulder pivots and a hexagonal
 * head with a hair cap. Body colour is the project's (Leon gold, Tess silver). Subagents are the same figure
 * at a smaller scale. Geometry is shared by every figure; materials are cached per colour.
 */
import { BoxGeometry, CylinderGeometry, Group, Mesh, MeshLambertMaterial } from 'three';
import type { Object3D, Sprite } from 'three';
import { glyphSprite } from './labels.js';

export interface FigureRig {
  agentId: string;
  /** Placed on the floor and turned to face its way. */
  root: Group;
  /** Everything above the feet: bobs, jumps and leans. */
  body: Group;
  head: Group;
  armLeft: Group;
  armRight: Group;
  legLeft: Group;
  legRight: Group;
  /** A ticket card while walking to a pod, a cup at the coffee machine, a handset at the phone. */
  prop: Mesh;
  question: Sprite;
  sleepMark: Sprite;
}

export const SUBAGENT_SCALE = 0.72;
const SKIN_COLOR = 0xe9c9a8;
const HAIR_COLOR = 0x3a2e28;
const TROUSER_COLOR = 0x2a3140;
const PROP_COLOR = 0xcfd8e6;
const QUESTION_COLOR = 0xff4d4d;
const SLEEP_COLOR = 0x8892a6;
const GLYPH_SIZE = 0.55;

const LEG_HEIGHT = 0.8;
const HIP_X = 0.12;
const TORSO_HEIGHT = 0.75;
const SHOULDER_Y = LEG_HEIGHT + TORSO_HEIGHT - 0.06;
const SHOULDER_X = 0.38;
const ARM_LENGTH = 0.62;
const NECK_Y = LEG_HEIGHT + TORSO_HEIGHT + 0.04;
const HEAD_HEIGHT = 0.36;
/** The head is a hexagonal prism: six sides. */
const HEAD_SIDES = 6;
/** The torso is faceted: five sides. */
const TORSO_SIDES = 5;
const MARK_HEIGHT = NECK_Y + HEAD_HEIGHT + 0.45;

const GEOMETRY = {
  leg: new BoxGeometry(0.18, LEG_HEIGHT, 0.22).translate(0, -LEG_HEIGHT / 2, 0),
  torso: new CylinderGeometry(0.3, 0.24, TORSO_HEIGHT, TORSO_SIDES).translate(0, LEG_HEIGHT + TORSO_HEIGHT / 2, 0),
  arm: new BoxGeometry(0.13, ARM_LENGTH, 0.15).translate(0, -ARM_LENGTH / 2, 0),
  head: new CylinderGeometry(0.22, 0.22, HEAD_HEIGHT, HEAD_SIDES).translate(0, HEAD_HEIGHT / 2, 0),
  hair: new CylinderGeometry(0.235, 0.235, 0.09, HEAD_SIDES).translate(0, HEAD_HEIGHT + 0.02, 0),
  prop: new BoxGeometry(0.22, 0.16, 0.04),
};

const materials = new Map<number, MeshLambertMaterial>();

/** One flat-shaded material per colour, shared. */
export function flatMaterial(color: number): MeshLambertMaterial {
  const cached = materials.get(color);
  if (cached !== undefined) return cached;
  const material = new MeshLambertMaterial({ color, flatShading: true });
  materials.set(color, material);
  return material;
}

function pivot(x: number, y: number, mesh: Mesh): Group {
  const group = new Group();
  group.position.set(x, y, 0);
  group.add(mesh);
  return group;
}

function buildHead(): Group {
  const head = new Group();
  head.position.y = NECK_Y;
  head.add(new Mesh(GEOMETRY.head, flatMaterial(SKIN_COLOR)), new Mesh(GEOMETRY.hair, flatMaterial(HAIR_COLOR)));
  return head;
}

function placeMark(sprite: Sprite): Sprite {
  sprite.position.y = MARK_HEIGHT;
  sprite.visible = false;
  return sprite;
}

/** A figure for one agent, feet at the origin, facing +z. */
export function buildFigure(agentId: string, color: number, small: boolean): FigureRig {
  const bodyMaterial = flatMaterial(color);
  const legLeft = pivot(-HIP_X, LEG_HEIGHT, new Mesh(GEOMETRY.leg, flatMaterial(TROUSER_COLOR)));
  const legRight = pivot(HIP_X, LEG_HEIGHT, new Mesh(GEOMETRY.leg, flatMaterial(TROUSER_COLOR)));
  const armLeft = pivot(-SHOULDER_X, SHOULDER_Y, new Mesh(GEOMETRY.arm, bodyMaterial));
  const armRight = pivot(SHOULDER_X, SHOULDER_Y, new Mesh(GEOMETRY.arm, bodyMaterial));
  const prop = new Mesh(GEOMETRY.prop, flatMaterial(PROP_COLOR));
  prop.position.set(0, -ARM_LENGTH, 0.08);
  prop.visible = false;
  armRight.add(prop);
  const head = buildHead();
  const body = new Group();
  body.add(legLeft, legRight, new Mesh(GEOMETRY.torso, bodyMaterial), armLeft, armRight, head);
  const question = placeMark(glyphSprite('?', QUESTION_COLOR, GLYPH_SIZE));
  const sleepMark = placeMark(glyphSprite('z', SLEEP_COLOR, GLYPH_SIZE));
  const root = new Group();
  root.add(body, question, sleepMark);
  if (small) root.scale.setScalar(SUBAGENT_SCALE);
  root.userData['agentId'] = agentId;
  return { agentId, root, body, head, armLeft, armRight, legLeft, legRight, prop, question, sleepMark };
}

/** The agent a raycast hit belongs to: the nearest ancestor tagged with an agent id. */
export function agentIdOf(object: Object3D): string | undefined {
  let current: Object3D | null = object;
  while (current !== null) {
    const id = current.userData['agentId'];
    if (typeof id === 'string') return id;
    current = current.parent;
  }
  return undefined;
}

export const SLEEP_MARK_BASE_Y = MARK_HEIGHT;
