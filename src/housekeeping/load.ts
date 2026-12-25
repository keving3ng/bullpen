import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord } from '../errors.js';
import { parseSchedule } from '../scheduler/schedule.js';
import type { HousekeepingTask } from './task.js';

const TASKS_DIR = fileURLToPath(new URL('./tasks/', import.meta.url));
const TASK_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function isTask(value: unknown): value is HousekeepingTask {
  return isRecord(value) && typeof value['name'] === 'string' && TASK_NAME.test(value['name'])
    && typeof value['title'] === 'string' && typeof value['schedule'] === 'string' && typeof value['plan'] === 'function';
}

/** Every task module in `dir` (each exports `task`), by file name. Throws on a module that is not a valid task or a name used twice. */
export async function loadTasks(dir: string = TASKS_DIR): Promise<HousekeepingTask[]> {
  const files = readdirSync(dir).filter((file) => /\.m?js$/.test(file) && !file.includes('.test.')).sort();
  const tasks: HousekeepingTask[] = [];
  for (const file of files) {
    const module: unknown = await import(pathToFileURL(join(dir, file)).href);
    const task = isRecord(module) ? module['task'] : undefined;
    if (!isTask(task)) throw new Error(`housekeeping task ${file} does not export a valid \`task\``);
    if (tasks.some((other) => other.name === task.name)) throw new Error(`two housekeeping tasks are named ${task.name}`);
    parseSchedule(task.schedule);
    tasks.push(task);
  }
  return tasks;
}
