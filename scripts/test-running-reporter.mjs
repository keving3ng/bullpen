import { relative } from 'node:path';

export default async function* runningFiles(source) {
  const running = new Set();
  for await (const { type, data } of source) {
    if (type !== 'test:dequeue' && type !== 'test:complete') continue;
    if (data.nesting !== 0 || data.file === undefined || !data.file.endsWith(data.name)) continue;
    if (type === 'test:dequeue') running.add(relative(process.cwd(), data.file));
    else running.delete(relative(process.cwd(), data.file));
    yield `${JSON.stringify([...running])}\n`;
  }
}
