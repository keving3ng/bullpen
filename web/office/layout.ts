/**
 * Where things stand on the office floor, in world units (x to the right-back, z to the left-front; the camera
 * looks from +x +y +z). Leon's office is the centre cell of a grid; Tess sits in the back cell under the
 * whiteboard; project pods fill the other cells ring by ring, in the order projects were first seen.
 */

export interface FloorPoint {
  x: number;
  z: number;
}

/** One grid cell is this wide. */
export const CELL_SIZE = 5;
export const WALL_HEIGHT = 3.2;
/** Floor margin beyond the outermost ring of cells. */
const FLOOR_MARGIN = 1.2;
/** The back cell, nearest both walls: Tess's desk. */
const TESS_CELL: FloorPoint = { x: -1, z: -1 };
/**
 * First-ring cells in pod order: screen left, screen right, front, then the cells between them. With the camera
 * at +x +z, screen left is (-1, +1) and the front is (+1, +1).
 */
const FIRST_RING: readonly FloorPoint[] = [
  { x: -1, z: 1 }, { x: 1, z: -1 }, { x: 1, z: 1 }, { x: 0, z: 1 }, { x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: -1 },
];

/** The cells at Chebyshev distance `ring` from the centre, front-most first. */
function ringCells(ring: number): FloorPoint[] {
  const span = Array.from({ length: ring * 2 + 1 }, (_, index) => index - ring);
  const square = span.flatMap((x) => span.map((z) => ({ x, z })));
  const onRing = square.filter((cell) => Math.max(Math.abs(cell.x), Math.abs(cell.z)) === ring);
  return onRing.sort((a, b) => b.x + b.z - (a.x + a.z) || a.x - b.x);
}

/** The grid cell of the pod at `index` (0-based, in first-seen order). */
function podCell(index: number): FloorPoint {
  const first = FIRST_RING[index];
  if (first !== undefined) return first;
  let remaining = index - FIRST_RING.length;
  for (let ring = 2; ; ring += 1) {
    const cells = ringCells(ring);
    const cell = cells[remaining];
    if (cell !== undefined) return cell;
    remaining -= cells.length;
  }
}

function cellCentre(cell: FloorPoint): FloorPoint {
  return { x: cell.x * CELL_SIZE, z: cell.z * CELL_SIZE };
}

export function podCentre(index: number): FloorPoint {
  return cellCentre(podCell(index));
}

/** How many rings of cells the floor needs for `podCount` pods (at least one). */
export function ringsFor(podCount: number): number {
  if (podCount <= FIRST_RING.length) return 1;
  const last = podCell(podCount - 1);
  return Math.max(Math.abs(last.x), Math.abs(last.z));
}

/** Half the floor's width for `rings` rings of cells. */
export function floorHalfSize(rings: number): number {
  return (rings + 0.5) * CELL_SIZE + FLOOR_MARGIN;
}

export const LEON_DESK: FloorPoint = { x: 0, z: 0 };
export const TESS_DESK: FloorPoint = cellCentre(TESS_CELL);
/** Leon's phone sits on a side table at the corner of his office. */
export const PHONE_SPOT: FloorPoint = { x: 1.7, z: -1.7 };

/** The coffee machine stands against the right back wall, near the corner. */
export function coffeeSpot(rings: number): FloorPoint {
  const half = floorHalfSize(rings);
  return { x: -half + CELL_SIZE * 0.5, z: -half + 0.8 };
}

/** Where the whiteboard hangs: on the left back wall (x = -half), centred along it. */
export function whiteboardSpot(rings: number): FloorPoint {
  return { x: -floorHalfSize(rings), z: 0 };
}

/** A figure stands this far behind its desk (away from the camera), facing the room. */
export const DESK_STAND_OFFSET = 1.0;
/** Subagents gather around the desk at these offsets from the pod centre. */
export const SUBAGENT_OFFSETS: readonly FloorPoint[] = [
  { x: -1.3, z: 1.4 }, { x: 1.4, z: 1.2 }, { x: -1.6, z: 0.2 }, { x: 1.6, z: 0.1 }, { x: 0, z: 1.9 }, { x: -0.8, z: -1.5 },
];
/** A second (third...) coordinator running in the same pod stands at these offsets from the pod centre. */
export const CO_WORKER_OFFSETS: readonly FloorPoint[] = [{ x: -1.5, z: -0.6 }, { x: 0.6, z: -1.5 }, { x: -1.7, z: 1.0 }];

/** The spot behind a desk where its owner stands, facing the camera. */
export function standSpot(desk: FloorPoint): FloorPoint {
  return { x: desk.x - DESK_STAND_OFFSET, z: desk.z - DESK_STAND_OFFSET };
}
