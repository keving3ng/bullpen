import { errorMessage } from '../../errors.js';

const REFRESH_MS = 60_000;

export interface ReleasedCommitDeps {
  read: () => Promise<string | undefined>;
  now: () => number;
  warn: (message: string) => void;
}

export function createReleasedCommit({ read, now, warn }: ReleasedCommitDeps): () => Promise<string | undefined> {
  let commit: string | undefined;
  let readAt = Number.NEGATIVE_INFINITY;
  const refresh = async (): Promise<void> => {
    try {
      commit = await read();
    } catch (error) {
      warn(`could not read the running commit: ${errorMessage(error)}`);
    }
  };
  return async () => {
    if (now() - readAt < REFRESH_MS) return commit;
    readAt = now();
    await refresh();
    return commit;
  };
}
