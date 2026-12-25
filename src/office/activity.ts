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
