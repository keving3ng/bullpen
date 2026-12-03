/**
 * Whether a piece of work is running right now (Tess's triage pass), for the office snapshot. The work
 * itself does not change: whileActive only marks it, and clears the mark however it ends.
 */
export class ActivityFlag {
  private depth = 0;

  begin(): void {
    this.depth += 1;
  }

  end(): void {
    this.depth = Math.max(0, this.depth - 1);
  }

  isActive(): boolean {
    return this.depth > 0;
  }
}

export async function whileActive<T>(flag: ActivityFlag, work: () => Promise<T>): Promise<T> {
  flag.begin();
  try {
    return await work();
  } finally {
    flag.end();
  }
}
