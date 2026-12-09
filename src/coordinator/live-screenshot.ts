import { chownSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../config.js';
import { KILL_ALL_COORD_PROCESSES } from './coord-exec.js';
import type { CoordExec } from './coord-exec.js';
import type { LiveCheckDeps } from './live-check.js';

/**
 * BULLPEN-90: a PNG of a live page from headless Chromium (the image's `chromium` package), in a fresh profile: no
 * cookies, no sign-in, no Bullpen credential in its env (CoordExec passes PATH only, plus HOME here).
 *
 * Directive #27, the browser's sandbox: Chromium's own sandbox needs user namespaces (or CAP_SYS_ADMIN for its setuid
 * helper), which the container's seccomp profile and capabilities refuse, so it runs with `--no-sandbox`. That is
 * only ever done as the dedicated screenshot user (BULLPEN_SCREENSHOT_UID/GID): it shares no uid or gid with a
 * coordinator, so a page that took over the browser cannot read, signal or ptrace a coordinator, its token-bearing
 * environment or its files. Without that user no browser runs at all; never as coord, never as Bullpen.
 * Every process of that user is killed before and after each shot, and shots run one at a time.
 *
 * The page was already read anonymously and checked by screenshotRefusal (live-check.ts) before this is called. The
 * rendered DOM and the PNG come from ONE page load, so the DOM that is checked is the page that was photographed.
 */

type ScreenshotDeps = Pick<LiveCheckDeps, 'screenshot' | 'sendScreenshots'>;

/** The live check's screenshot hooks, or none while BULLPEN_SCREENSHOTS is off: then no browser is ever started. */
export function screenshotDepsWhen(enabled: boolean, deps: ScreenshotDeps): ScreenshotDeps {
  return enabled ? deps : {};
}

const MAX_SHOT_BYTES = 8 * 1024 * 1024;
const WINDOW_SIZE = '1280,900';
const SHOT_FILE = 'shot.png';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NO_SUCH_PROCESS = 'No such process';
/** A page that never finishes loading fails here (then every process is killed), so it never holds a run or the queue. */
export const SHOT_TIMEOUT_MS = 45_000;

export const NO_SCREENSHOT_USER = 'no dedicated screenshot user is configured (BULLPEN_SCREENSHOT_UID/GID): the browser never runs as a coordinator or as Bullpen';

/** One load: `--dump-dom` (the rendered DOM on stdout) and `--screenshot` of the same page, in a fresh profile. */
export function chromiumArgs(dir: string, url: string): string[] {
  return [
    'env', `HOME=${dir}`, 'chromium', '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--disable-extensions', '--incognito', `--user-data-dir=${join(dir, 'profile')}`, `--window-size=${WINDOW_SIZE}`,
    '--dump-dom', `--screenshot=${join(dir, SHOT_FILE)}`, url,
  ];
}

/** Reads the shot without following a link the browser's user could have planted; regular PNG files only. */
function readShot(path: string): Uint8Array {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SHOT_BYTES) throw new Error('the screenshot is not a regular file under 8 MiB');
    const bytes = readFileSync(fd);
    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw new Error('the screenshot is not a PNG');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function failure(result: { code: number; spawnError?: string }): Error {
  return new Error(`chromium exited ${result.code}${result.spawnError === undefined ? '' : ` (${result.spawnError})`}`);
}

/** Kills every process of the screenshot user (the exec runs as that user). Nothing left to kill is fine. */
async function killAll(exec: CoordExec, dir: string): Promise<void> {
  const result = await exec([...KILL_ALL_COORD_PROCESSES], dir);
  if (result.spawnError !== undefined) throw new Error(`could not stop the screenshot user's processes: ${result.spawnError}`);
  const unexpected = result.stderr.split('\n').filter((line) => line.trim() !== '' && !line.includes(NO_SUCH_PROCESS));
  if (unexpected.length > 0) throw new Error(`could not stop the screenshot user's processes: ${unexpected.join('; ')}`);
}

/**
 * The rendered DOM and the PNG of one load. `exec` must run as `user`, the dedicated screenshot user; with no user
 * every call fails and nothing runs. Over 1 MiB of DOM fails (the exec's buffer): no screenshot.
 */
export function createChromiumScreenshot(opts: { dataDir: string; user: CoordUser | undefined; exec: CoordExec; timeoutMs?: number }): (url: string) => Promise<{ png: Uint8Array; dom: string }> {
  let queue: Promise<unknown> = Promise.resolve();
  const shoot = async (url: string, user: CoordUser): Promise<{ png: Uint8Array; dom: string }> => {
    const dir = mkdtempSync(join(opts.dataDir, 'live-shot-'));
    try {
      chownSync(dir, user.uid, user.gid);
      await killAll(opts.exec, dir);
      let dom: string;
      try {
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`chromium took longer than ${SHOT_TIMEOUT_MS / 1000} s`)), opts.timeoutMs ?? SHOT_TIMEOUT_MS);
        });
        const run = await Promise.race([opts.exec(chromiumArgs(dir, url), dir), deadline]).finally(() => clearTimeout(timer));
        if (run.code !== 0) throw failure(run);
        dom = run.stdout;
      } finally {
        // Nothing of the browser outlives the shot, and nothing of it runs while the directory is read and removed.
        await killAll(opts.exec, dir);
      }
      return { png: readShot(join(dir, SHOT_FILE)), dom };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return (url) => {
    const user = opts.user;
    if (user === undefined) return Promise.reject(new Error(NO_SCREENSHOT_USER));
    const next = queue.then(() => shoot(url, user));
    queue = next.catch(() => undefined);
    return next;
  };
}
