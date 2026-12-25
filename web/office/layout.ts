export interface FloorPoint {
  x: number;
  z: number;
}

export const CELL_SIZE = 5;
export const WALL_HEIGHT = 3.2;
const FLOOR_MARGIN = 1.2;
const TESS_CELL: FloorPoint = { x: -1, z: -1 };
const FIRST_RING: readonly FloorPoint[] = [
  { x: -1, z: 1 }, { x: 1, z: -1 }, { x: 1, z: 1 }, { x: 0, z: 1 }, { x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: -1 },
];

function ringCells(ring: number): FloorPoint[] {
  const span = Array.from({ length: ring * 2 + 1 }, (_, index) => index - ring);
  const square = span.flatMap((x) => span.map((z) => ({ x, z })));
  const onRing = square.filter((cell) => Math.max(Math.abs(cell.x), Math.abs(cell.z)) === ring);
  return onRing.sort((a, b) => b.x + b.z - (a.x + a.z) || a.x - b.x);
}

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

export function ringsFor(podCount: number): number {
  if (podCount <= FIRST_RING.length) return 1;
  const last = podCell(podCount - 1);
  return Math.max(Math.abs(last.x), Math.abs(last.z));
}

export function floorHalfSize(rings: number): number {
  return (rings + 0.5) * CELL_SIZE + FLOOR_MARGIN;
}

export const LEON_DESK: FloorPoint = { x: 0, z: 0 };
export const TESS_DESK: FloorPoint = cellCentre(TESS_CELL);
export const PHONE_SPOT: FloorPoint = { x: 1.7, z: -1.7 };

export function coffeeSpot(rings: number): FloorPoint {
  const half = floorHalfSize(rings);
  return { x: -half + CELL_SIZE * 0.5, z: -half + 0.8 };
}

export function whiteboardSpot(rings: number): FloorPoint {
  return { x: -floorHalfSize(rings), z: 0 };
}

export const DESK_STAND_OFFSET = 1.0;
export const SUBAGENT_OFFSETS: readonly FloorPoint[] = [
  { x: -1.3, z: 1.4 }, { x: 1.4, z: 1.2 }, { x: -1.6, z: 0.2 }, { x: 1.6, z: 0.1 }, { x: 0, z: 1.9 }, { x: -0.8, z: -1.5 },
];
export const CO_WORKER_OFFSETS: readonly FloorPoint[] = [{ x: -1.5, z: -0.6 }, { x: 0.6, z: -1.5 }, { x: -1.7, z: 1.0 }];

export function standSpot(desk: FloorPoint): FloorPoint {
  return { x: desk.x - DESK_STAND_OFFSET, z: desk.z - DESK_STAND_OFFSET };
}
