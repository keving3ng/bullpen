/**
 * The room: an isometric low-poly office seen through an orthographic camera. Leon's gold-edged office in the
 * middle, Tess's desk at the back, a pod with a desk per project (in first-seen order), the whiteboard with the
 * queue on the left wall, a coffee machine on the right wall and Leon's phone at the corner of his office.
 */
import {
  AmbientLight, BoxGeometry, Color, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial, OrthographicCamera, PlaneGeometry, Scene,
  Sprite,
} from 'three';
import type { Object3D } from 'three';
import { flatMaterial } from './figures.js';
import { canvasTexture, context2d, disposeSprite, newCanvas, textSprite } from './labels.js';
import type { FloorPoint } from './layout.js';
import { coffeeSpot, floorHalfSize, LEON_DESK, PHONE_SPOT, podCentre, ringsFor, standSpot, TESS_DESK, WALL_HEIGHT, whiteboardSpot } from './layout.js';
import { LEON_COLOR, projectColor, projectColors, TESS_COLOR } from './palette.js';

const BACKGROUND = 0x0f1420;
const BACKGROUND_DIMMED = 0x06080d;
const FLOOR_COLOR = 0x1d2433;
const LEFT_WALL_COLOR = 0x161c29;
const RIGHT_WALL_COLOR = 0x131824;
const DESK_COLOR = 0x3b4558;
const DESK_LEG_COLOR = 0x222936;
const MONITOR_COLOR = 0x1a1f2b;
const RUG_DARKNESS = 0.32;
const LEON_RUG_COLOR = 0x2a2718;
const MACHINE_COLOR = 0x2c3346;
const MACHINE_LIGHT_COLOR = 0xe85a5a;
const PHONE_COLOR = 0x111111;
const BOARD_FRAME_COLOR = 0x2a3142;
const LABEL_TESS = 'Tess · triage';
const LABEL_LEON = 'Leon · Chief of Staff';

const FLOOR_THICKNESS = 0.3;
const WALL_THICKNESS = 0.25;
const RUG_SIZE = 3.8;
const RUG_HEIGHT = 0.03;
const RUG_BORDER = 0.12;
const DESK_TOP_Y = 0.78;
const LABEL_Y = 0.05;
/** The camera sits along (1, 1, 1): a true isometric view. */
const CAMERA_DISTANCE = 60;
const CAMERA_TARGET_Y = 0.8;
const VIEW_MARGIN = 1.08;
/** Projected size factors of the floor diamond and the walls in an isometric view. */
const ISO_WIDTH_FACTOR = 2 * Math.SQRT2;
const ISO_FLOOR_HEIGHT_FACTOR = (2 * Math.SQRT2) / Math.sqrt(3);
const ISO_WALL_HEIGHT_FACTOR = Math.sqrt(2 / 3);
const HEMI_INTENSITY = 1.4;
const SUN_INTENSITY = 1.8;
const AMBIENT_INTENSITY = 0.25;
const DIM_FACTOR = 0.35;

const BOARD_WIDTH = 4.2;
const BOARD_HEIGHT = 2.1;
const BOARD_Y = 1.9;
/** The board's face sits just proud of its frame. */
const BOARD_STANDOFF = 0.07;
const BOARD_CANVAS_WIDTH = 512;
const BOARD_CANVAS_HEIGHT = 256;
const BOARD_PAPER = '#e8ecf2';
const BOARD_INK = '#2a3142';
const BOARD_TITLE = 'Ready queue';
const BOARD_TITLE_FONT = '600 34px system-ui, sans-serif';
const BOARD_COUNT_FONT = 'bold 84px system-ui, sans-serif';
const BOARD_PAD_PX = 24;
const BOARD_TITLE_Y = 20;
const BOARD_COUNT_Y = 70;
const NO_QUEUE_TEXT = '–';
const MAX_STICKIES = 14;
const STICKIES_PER_ROW = 7;
const STICKY_LEFT_PX = 200;
const STICKY_TOP_PX = 76;
const STICKY_SIZE_PX = 34;
const STICKY_STEP_X_PX = 42;
const STICKY_STEP_Y_PX = 58;
const STICKY_COLORS = ['#5aa9e8', '#a98ae8', '#5ae8a4', '#e8c15a'];

function box(width: number, height: number, depth: number, color: number): Mesh {
  return new Mesh(new BoxGeometry(width, height, depth), flatMaterial(color));
}

function at(object: Object3D, x: number, y: number, z: number): Object3D {
  object.position.set(x, y, z);
  return object;
}

/** A desk turned to face the room, its monitor's back to the camera. Placed at `point`. */
function buildDesk(point: FloorPoint): Group {
  const desk = new Group();
  desk.add(
    at(box(1.7, 0.08, 0.85, DESK_COLOR), 0, DESK_TOP_Y, 0),
    at(box(0.08, DESK_TOP_Y, 0.8, DESK_LEG_COLOR), -0.78, DESK_TOP_Y / 2, 0),
    at(box(0.08, DESK_TOP_Y, 0.8, DESK_LEG_COLOR), 0.78, DESK_TOP_Y / 2, 0),
    at(box(0.7, 0.45, 0.06, MONITOR_COLOR), 0, DESK_TOP_Y + 0.3, -0.2),
    at(box(0.5, 0.03, 0.18, DESK_LEG_COLOR), 0, DESK_TOP_Y + 0.05, 0.15),
  );
  desk.position.set(point.x, 0, point.z);
  desk.rotation.y = Math.PI / 4;
  return desk;
}

function rug(point: FloorPoint, color: number, border: number): Group {
  const group = new Group();
  group.add(
    at(box(RUG_SIZE + RUG_BORDER * 2, RUG_HEIGHT, RUG_SIZE + RUG_BORDER * 2, border), 0, RUG_HEIGHT / 2, 0),
    at(box(RUG_SIZE, RUG_HEIGHT, RUG_SIZE, color), 0, RUG_HEIGHT, 0),
  );
  group.position.set(point.x, 0, point.z);
  return group;
}

function darken(color: number, amount: number): number {
  return new Color(color).lerp(new Color(FLOOR_COLOR), 1 - amount).getHex();
}

/** A label at the front corner of a cell. */
function frontLabel(text: string, color: number, point: FloorPoint): Sprite {
  const sprite = textSprite(text, color);
  sprite.position.set(point.x + RUG_SIZE / 2, LABEL_Y, point.z + RUG_SIZE / 2);
  return sprite;
}

function buildCoffeeMachine(point: FloorPoint): Group {
  const group = new Group();
  group.add(
    at(box(1.4, 0.9, 0.7, DESK_LEG_COLOR), 0, 0.45, 0),
    at(box(0.55, 0.7, 0.45, MACHINE_COLOR), -0.25, 1.25, -0.05),
    at(box(0.08, 0.08, 0.02, MACHINE_LIGHT_COLOR), -0.25, 1.45, 0.18),
  );
  group.position.set(point.x, 0, point.z);
  return group;
}

function buildPhoneTable(point: FloorPoint): Group {
  const group = new Group();
  group.add(at(box(0.6, 0.7, 0.6, DESK_COLOR), 0, 0.35, 0), at(box(0.3, 0.1, 0.2, PHONE_COLOR), 0, 0.75, 0));
  group.position.set(point.x, 0, point.z);
  return group;
}

function drawStickies(context: CanvasRenderingContext2D, count: number): void {
  for (let index = 0; index < count; index += 1) {
    context.fillStyle = STICKY_COLORS[index % STICKY_COLORS.length] ?? BOARD_INK;
    const column = index % STICKIES_PER_ROW;
    const row = Math.floor(index / STICKIES_PER_ROW);
    context.fillRect(STICKY_LEFT_PX + column * STICKY_STEP_X_PX, STICKY_TOP_PX + row * STICKY_STEP_Y_PX, STICKY_SIZE_PX, STICKY_SIZE_PX);
  }
}

/** The queue as the whiteboard shows it: the count, and one sticky note per Ready ticket (up to 14). */
function drawBoard(canvas: HTMLCanvasElement, queue: number | undefined): void {
  const context = context2d(canvas);
  context.fillStyle = BOARD_PAPER;
  context.fillRect(0, 0, BOARD_CANVAS_WIDTH, BOARD_CANVAS_HEIGHT);
  context.fillStyle = BOARD_INK;
  context.textBaseline = 'top';
  context.font = BOARD_TITLE_FONT;
  context.fillText(BOARD_TITLE, BOARD_PAD_PX, BOARD_TITLE_Y);
  context.font = BOARD_COUNT_FONT;
  context.fillText(queue === undefined ? NO_QUEUE_TEXT : String(queue), BOARD_PAD_PX, BOARD_COUNT_Y);
  drawStickies(context, Math.min(queue ?? 0, MAX_STICKIES));
}

/** Room and pod meshes own their geometry (only figures share theirs); labels own their texture. */
function disposeObject(object: Object3D): void {
  if (object instanceof Sprite) disposeSprite(object);
  if (object instanceof Mesh && object.geometry instanceof BoxGeometry) object.geometry.dispose();
}

export class OfficeScene {
  readonly scene = new Scene();
  readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, CAMERA_DISTANCE * 4);
  private readonly hemi = new HemisphereLight(0xbfd0ff, 0x1a1f2b, HEMI_INTENSITY);
  private readonly sun = new DirectionalLight(0xffffff, SUN_INTENSITY);
  private readonly ambient = new AmbientLight(0xffffff, AMBIENT_INTENSITY);
  private readonly boardCanvas = newCanvas(BOARD_CANVAS_WIDTH, BOARD_CANVAS_HEIGHT);
  private readonly boardTexture = canvasTexture(this.boardCanvas);
  /** Kept across room rebuilds (its plane is not a box, so replaceGroup does not free it). */
  private readonly board = new Mesh(new PlaneGeometry(BOARD_WIDTH, BOARD_HEIGHT), new MeshBasicMaterial({ map: this.boardTexture }));
  private room = new Group();
  private pods = new Group();
  private projects: readonly string[] = [];
  private colors = new Map<string, number>();
  private rings = 0;
  private dimmed = false;
  private aspect = 1;

  constructor() {
    this.scene.background = new Color(BACKGROUND);
    this.sun.position.set(8, 14, 5);
    this.scene.add(this.hemi, this.sun, this.ambient, this.room, this.pods);
    this.camera.position.set(CAMERA_DISTANCE, CAMERA_DISTANCE + CAMERA_TARGET_Y, CAMERA_DISTANCE);
    this.camera.lookAt(0, CAMERA_TARGET_Y, 0);
    drawBoard(this.boardCanvas, undefined);
    this.buildRoom(1);
  }

  get ringCount(): number {
    return this.rings;
  }

  /** Lays out a pod per project; rebuilds only when the list changed. Grows the floor when pods need a new ring. */
  setProjects(projects: readonly string[]): void {
    if (projects.length === this.projects.length && projects.every((project, index) => this.projects[index] === project)) return;
    this.projects = [...projects];
    this.colors = projectColors(projects);
    const rings = ringsFor(projects.length);
    if (rings !== this.rings) this.buildRoom(rings);
    this.replaceGroup(this.pods, projects.map((project, index) => this.buildPod(project, index)));
  }

  setQueue(queue: number | undefined): void {
    drawBoard(this.boardCanvas, queue);
    this.boardTexture.needsUpdate = true;
  }

  /** A usage pause dims the whole office. */
  setDimmed(dimmed: boolean): void {
    if (dimmed === this.dimmed) return;
    this.dimmed = dimmed;
    const factor = dimmed ? DIM_FACTOR : 1;
    this.hemi.intensity = HEMI_INTENSITY * factor;
    this.sun.intensity = SUN_INTENSITY * factor;
    this.scene.background = new Color(dimmed ? BACKGROUND_DIMMED : BACKGROUND);
  }

  /** The project's pod colour (distinct from the other pods' while the palette lasts). */
  colorOf(project: string): number {
    return this.colors.get(project) ?? projectColor(project);
  }

  /** Where a project's coordinator stands, behind its pod desk. */
  podStand(project: string): FloorPoint {
    const index = this.projects.indexOf(project);
    return standSpot(podCentre(Math.max(index, 0)));
  }

  podCentreOf(project: string): FloorPoint {
    return podCentre(Math.max(this.projects.indexOf(project), 0));
  }

  coffeeSpot(): FloorPoint {
    return coffeeSpot(this.rings);
  }

  resize(width: number, height: number): void {
    this.aspect = height > 0 ? width / height : 1;
    this.fitCamera();
  }

  private fitCamera(): void {
    const half = floorHalfSize(this.rings);
    const byWidth = (ISO_WIDTH_FACTOR * half) / this.aspect;
    const byHeight = ISO_FLOOR_HEIGHT_FACTOR * half + ISO_WALL_HEIGHT_FACTOR * WALL_HEIGHT;
    const view = Math.max(byWidth, byHeight) * VIEW_MARGIN;
    this.camera.left = (-view * this.aspect) / 2;
    this.camera.right = (view * this.aspect) / 2;
    this.camera.top = view / 2;
    this.camera.bottom = -view / 2;
    this.camera.updateProjectionMatrix();
  }

  private buildRoom(rings: number): void {
    this.rings = rings;
    const half = floorHalfSize(rings);
    const size = half * 2;
    const board = this.board;
    const boardSpot = whiteboardSpot(rings);
    board.position.set(boardSpot.x + WALL_THICKNESS / 2 + BOARD_STANDOFF, BOARD_Y, boardSpot.z);
    board.rotation.y = Math.PI / 2;
    this.replaceGroup(this.room, [
      at(box(size, FLOOR_THICKNESS, size, FLOOR_COLOR), 0, -FLOOR_THICKNESS / 2, 0),
      at(box(WALL_THICKNESS, WALL_HEIGHT, size, LEFT_WALL_COLOR), -half, WALL_HEIGHT / 2, 0),
      at(box(size, WALL_HEIGHT, WALL_THICKNESS, RIGHT_WALL_COLOR), 0, WALL_HEIGHT / 2, -half),
      at(box(0.12, BOARD_HEIGHT + 0.2, BOARD_WIDTH + 0.2, BOARD_FRAME_COLOR), boardSpot.x + WALL_THICKNESS / 2, BOARD_Y, boardSpot.z),
      board,
      rug(LEON_DESK, LEON_RUG_COLOR, LEON_COLOR),
      buildDesk(LEON_DESK),
      frontLabel(LABEL_LEON, LEON_COLOR, LEON_DESK),
      buildPhoneTable(PHONE_SPOT),
      rug(TESS_DESK, darken(TESS_COLOR, RUG_DARKNESS), darken(TESS_COLOR, RUG_DARKNESS)),
      buildDesk(TESS_DESK),
      frontLabel(LABEL_TESS, TESS_COLOR, TESS_DESK),
      buildCoffeeMachine(coffeeSpot(rings)),
    ]);
    this.fitCamera();
  }

  private buildPod(project: string, index: number): Group {
    const centre = podCentre(index);
    const color = this.colorOf(project);
    const pod = new Group();
    pod.add(rug(centre, darken(color, RUG_DARKNESS), darken(color, RUG_DARKNESS * 1.6)), buildDesk(centre), frontLabel(project, color, centre));
    return pod;
  }

  /** Swaps a group's children, freeing the old ones' geometry and label textures. Shared materials stay. */
  private replaceGroup(group: Group, children: readonly Object3D[]): void {
    for (const child of [...group.children]) {
      child.traverse(disposeObject);
      group.remove(child);
    }
    if (children.length > 0) group.add(...children);
  }
}
