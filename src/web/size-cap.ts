/** No single API response carries more than this much row JSON. */
export const MAX_RESPONSE_BYTES = 1_048_576;
/** Separator bytes counted per row (the comma between array items). */
const SEPARATOR_BYTES = 1;

export type KeepEnd = 'first' | 'last';

export interface SizeCapped<T> {
  items: T[];
  truncated: boolean;
}

/**
 * Keeps rows from one end while their serialized size fits in `maxBytes`, in their original order. At least
 * one row is kept, so a reader paging by id always moves forward.
 */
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
