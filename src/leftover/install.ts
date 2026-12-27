import { execFile } from 'node:child_process';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const LABEL = 'dev.kgeng.chatgpt-leftover';
const HOURLY_SECONDS = 3600;

export interface InstallPaths {
  checkout: string;
  root: string;
  userHome: string;
  node: string;
  workbenchUrl: string;
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function renderPlist(paths: InstallPaths): string {
  const app = join(paths.root, 'app');
  const log = xml(join(paths.userHome, 'Library', 'Logs', 'chatgpt-leftover.log'));
  const path = [dirname(paths.node), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  const args = [paths.node, join(app, 'dist', 'leftover', 'cli.js'), 'tick'].map((arg) => `<string>${xml(arg)}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array>${args.join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string><key>WORKBENCH_URL</key><string>${xml(paths.workbenchUrl)}</string></dict>
<key>StartInterval</key><integer>${HOURLY_SECONDS}</integer>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${log}</string>
<key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`;
}

function plistPath(paths: InstallPaths): string {
  return join(paths.userHome, 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

async function unload(uid: number): Promise<void> {
  const loaded = await run('launchctl', ['list']);
  if (loaded.stdout.includes(LABEL)) await run('launchctl', ['bootout', `gui/${uid}/${LABEL}`]);
}

export async function install(paths: InstallPaths, uid: number): Promise<void> {
  await unload(uid);
  const app = join(paths.root, 'app');
  await rm(app, { recursive: true, force: true });
  await mkdir(app, { recursive: true });
  for (const part of ['dist', 'node_modules', 'package.json']) await cp(join(paths.checkout, part), join(app, part), { recursive: true });
  await writeFile(plistPath(paths), renderPlist(paths));
  await run('launchctl', ['bootstrap', `gui/${uid}`, plistPath(paths)]);
}

export async function remove(paths: InstallPaths, uid: number): Promise<void> {
  await unload(uid);
  await rm(plistPath(paths), { force: true });
}
