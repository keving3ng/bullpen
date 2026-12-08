import { chownSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../config.js';
import type { CoordExec } from './coord-exec.js';

/**
 * BULLPEN-90: a PNG of a live page from headless Chromium (the image's `chromium` package), run as the coord user in a
 * fresh profile: no cookies, no sign-in, no Bullpen credential in its env (CoordExec passes PATH only, plus HOME here).
 * The page was already read anonymously and checked by screenshotRefusal (live-check.ts) before this is called.
 */

const MAX_SHOT_BYTES = 8 * 1024 * 1024;
const WINDOW_SIZE = '1280,900';
const SHOT_FILE = 'shot.png';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function chromiumScreenshotArgs(dir: string, url: string): string[] {
  return [
    'env', `HOME=${dir}`, 'chromium', '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--disable-extensions', '--incognito', `--user-data-dir=${join(dir, 'profile')}`, `--window-size=${WINDOW_SIZE}`, `--screenshot=${join(dir, SHOT_FILE)}`, url,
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

export function createChromiumScreenshot(opts: { dataDir: string; user: CoordUser | undefined; exec: CoordExec }): (url: string) => Promise<Uint8Array> {
  return async (url) => {
    const dir = mkdtempSync(join(opts.dataDir, 'live-shot-'));
    try {
      if (opts.user !== undefined) chownSync(dir, opts.user.uid, opts.user.gid);
      const result = await opts.exec(chromiumScreenshotArgs(dir, url), dir);
      if (result.code !== 0) throw new Error(`chromium exited ${result.code}${result.spawnError === undefined ? '' : ` (${result.spawnError})`}`);
      return readShot(join(dir, SHOT_FILE));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
