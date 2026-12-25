export const PROJECT_PALETTE: readonly number[] = [0x5aa9e8, 0xa98ae8, 0x5ae8a4, 0xe8875a, 0xe85a8f, 0x5ae0e8, 0xc7e85a, 0x8a9be8];
export const LEON_COLOR = 0xe8c15a;
export const TESS_COLOR = 0xb8c2d4;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function hashName(name: string): number {
  let hash = FNV_OFFSET;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash;
}

export function projectColor(project: string): number {
  return PROJECT_PALETTE[hashName(project) % PROJECT_PALETTE.length] ?? LEON_COLOR;
}

export function projectColors(projects: readonly string[]): Map<string, number> {
  const colors = new Map<string, number>();
  const taken = new Set<number>();
  for (const project of projects) {
    const start = hashName(project) % PROJECT_PALETTE.length;
    const free = PROJECT_PALETTE.map((_, step) => (start + step) % PROJECT_PALETTE.length).find((slot) => !taken.has(slot));
    const slot = free ?? start;
    taken.add(slot);
    colors.set(project, PROJECT_PALETTE[slot] ?? LEON_COLOR);
  }
  return colors;
}
