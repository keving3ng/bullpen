import { parentPort } from 'node:worker_threads';
import { listProcesses, readCmdline, treeCpuMs, writeOomScoreAdj } from './proc-ops.js';

type Request = { id: number; op: 'list' } | { id: number; op: 'cmdline'; pid: number } | { id: number; op: 'treeCpu'; pid: number } | { id: number; op: 'oom'; pid: number; startTicks: number; value: number };

function handle(request: Request): unknown {
  if (request.op === 'list') return listProcesses();
  if (request.op === 'cmdline') return readCmdline(request.pid);
  if (request.op === 'treeCpu') return treeCpuMs(request.pid);
  writeOomScoreAdj(request.pid, request.startTicks, request.value);
  return null;
}

parentPort?.on('message', (request: Request) => {
  try {
    parentPort?.postMessage({ id: request.id, ok: true, result: handle(request) });
  } catch (error) {
    parentPort?.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
