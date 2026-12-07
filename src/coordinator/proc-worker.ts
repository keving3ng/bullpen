import { parentPort } from 'node:worker_threads';
import { listProcesses, readCmdline, writeOomScoreAdj } from './proc-ops.js';

/**
 * BULLPEN-70: the resource guard's /proc worker (createWorkerProcSource in resource-guard.ts). It reads synchronously on
 * its own thread, so a blocked read stalls only this worker, which the main thread then abandons.
 */
type Request = { id: number; op: 'list' } | { id: number; op: 'cmdline'; pid: number } | { id: number; op: 'oom'; pid: number; startTicks: number; value: number };

function handle(request: Request): unknown {
  if (request.op === 'list') return listProcesses();
  if (request.op === 'cmdline') return readCmdline(request.pid);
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
