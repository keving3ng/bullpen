export const MAX_RESPONSE_BYTES = 1_048_576;
const SEPARATOR_BYTES = 1;

export type KeepEnd = 'first' | 'last';

export interface SizeCapped<T> {
  items: T[];
  truncated: boolean;
}

export function capBySize<T>(items: readonly T[], keep: KeepEnd, maxBytes: number = MAX_RESPONSE_BYTES): SizeCapped<T> {
  const ordered = keep === 'first' ? [...items] : [...items].reverse();
  const kept: T[] = [];
  let bytes = 0;
  for (const item of ordered) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + SEPARATOR_BYTES;
    if (bytes > maxBytes && kept.length > 0) break;
    kept.push(item);
  }
  const truncated = kept.length < items.length;
  return { items: keep === 'first' ? kept : kept.reverse(), truncated };
}
