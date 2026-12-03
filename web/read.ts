/** Narrowing helpers for JSON from the read API: everything arrives as `unknown` and is checked before use. */

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value as an array of records; anything else (and any non-record item) is dropped. */
export function asRecords(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord);
}

/** A string field, or '' when missing or not a string. */
export function stringField(record: JsonRecord, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value : '';
}

/** A finite number field, or undefined. */
export function numberField(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function booleanField(record: JsonRecord, key: string): boolean {
  return record[key] === true;
}

/** A nested record field, or an empty record. */
export function recordField(record: JsonRecord, key: string): JsonRecord {
  const value = record[key];
  return isRecord(value) ? value : {};
}

/** An array-of-records field, or []. */
export function recordsField(record: JsonRecord, key: string): JsonRecord[] {
  return asRecords(record[key]);
}

/** An array-of-strings field (non-strings dropped), or []. */
export function stringsField(record: JsonRecord, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}
