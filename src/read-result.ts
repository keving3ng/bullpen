export type ReadResult<T> = { read: true; value: T } | { read: false; error: unknown };

export async function readResult<T>(read: () => Promise<T>): Promise<ReadResult<T>> {
  try {
    return { read: true, value: await read() };
  } catch (error) {
    return { read: false, error };
  }
}
