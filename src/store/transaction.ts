import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';

export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rollbackAndRethrow(db, error);
  }
}

function rollbackAndRethrow(db: DatabaseSync, cause: unknown): never {
  try {
    db.exec('ROLLBACK');
  } catch (rollbackError) {
    throw new AggregateError([cause, rollbackError], `${errorMessage(cause)}; its rollback failed`, { cause });
  }
  throw cause;
}
