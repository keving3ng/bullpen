/** Office colours. A project's colour comes from a hash of its name, so it is the same in every session. */

/** Body colours for project figures and pods (the mockup's blue, violet and green first). */
export const PROJECT_PALETTE: readonly number[] = [0x5aa9e8, 0xa98ae8, 0x5ae8a4, 0xe8875a, 0xe85a8f, 0x5ae0e8, 0xc7e85a, 0x8a9be8];
/** Leon, the chief of staff, wears gold. */
export const LEON_COLOR = 0xe8c15a;
/** Tess, the triage agent, wears silver. */
export const TESS_COLOR = 0xb8c2d4;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** FNV-1a over the UTF-16 code units: a small, stable string hash. */
function hashName(name: string): number {
  let hash = FNV_OFFSET;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash;
}

/** A project's own colour: its name's hash into the palette. */
export function projectColor(project: string): number {
  return PROJECT_PALETTE[hashName(project) % PROJECT_PALETTE.length] ?? LEON_COLOR;
}

/**
 * Colours for the projects in the office, in first-seen order. Each takes its own colour, or the next free one
 * when an earlier project took it, so pods differ while there are no more projects than palette colours.
 */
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
