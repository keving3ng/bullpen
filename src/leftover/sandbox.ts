import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PROFILE = 'leftover';
const PROBE_TIMEOUT_MS = 60_000;
const INSIDE_MARK = 'inside-ok';

export interface Box {
  codex: string;
  codexRelease: string;
  node: string;
  home: string;
  tmp: string;
  realHome: string;
}

const OFF_FEATURES = [
  'apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access',
  'in_app_browser', 'computer_use', 'image_generation', 'hooks', 'goals', 'multi_agent', 'tool_suggest',
  'skill_mcp_dependency_install', 'view_image', 'shell_snapshot',
];

export function renderConfig(box: Box): string {
  const readable = [box.codexRelease, dirname(dirname(box.node)), '/Library/Developer/CommandLineTools', '/System/Library/OpenSSL'];
  return [
    'model = "gpt-6.3-astra"',
    'model_reasoning_effort = "medium"',
    'approval_policy = "never"',
    'web_search = "disabled"',
    'cli_auth_credentials_store = "file"',
    'check_for_update_on_startup = false',
    `default_permissions = "${PROFILE}"`,
    '[shell_environment_policy]',
    'inherit = "core"',
    '[features]',
    ...OFF_FEATURES.map((feature) => `${feature} = false`),
    `[permissions.${PROFILE}]`,
    'extends = ":workspace"',
    `[permissions.${PROFILE}.filesystem]`,
    '":root" = "deny"',
    '":minimal" = "read"',
    '":slash_tmp" = "deny"',
    ...readable.map((path) => `${JSON.stringify(path)} = "read"`),
    `[permissions.${PROFILE}.network]`,
    'enabled = false',
    '',
  ].join('\n');
}

export function boxEnv(box: Box): Record<string, string> {
  const path = [dirname(box.node), '/Library/Developer/CommandLineTools/usr/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return { PATH: path.join(':'), HOME: box.tmp, TMPDIR: box.tmp, CODEX_HOME: box.home, LANG: 'en_US.UTF-8', SHELL: '/bin/zsh' };
}

export async function writeHome(box: Box): Promise<void> {
  await mkdir(box.home, { recursive: true });
  await mkdir(box.tmp, { recursive: true });
  await writeFile(join(box.home, 'config.toml'), renderConfig(box));
  await rm(join(box.home, 'auth.json'), { force: true });
  await symlink(join(box.realHome, '.codex', 'auth.json'), join(box.home, 'auth.json'));
}

export async function signInStillLinked(box: Box): Promise<boolean> {
  return (await lstat(join(box.home, 'auth.json'))).isSymbolicLink();
}

async function inBox(box: Box, tree: string, script: string): Promise<string> {
  const args = ['sandbox', '-P', PROFILE, '-C', tree, '--', '/bin/sh', '-c', script];
  const { stdout } = await run(box.codex, args, { env: boxEnv(box), cwd: tree, timeout: PROBE_TIMEOUT_MS });
  return stdout;
}

export async function proveIsolation(box: Box, tree: string): Promise<void> {
  const secret = `canary-${randomUUID()}`;
  const outside = join(box.realHome, `.leftover-canary-${process.pid}`);
  await writeFile(outside, secret);
  const reads = [outside, join(box.home, 'auth.json'), join(box.realHome, '.codex', 'auth.json')];
  const script = [
    `printf ${INSIDE_MARK} > .probe && cat .probe; rm .probe`,
    ...reads.map((path) => `cat '${path}' 2>/dev/null && echo leak-read`),
    `ls '${box.realHome}' 2>/dev/null && echo leak-list`,
    `echo x 2>/dev/null > '${outside}' && echo leak-write`,
    'test -e .git && { mkdir .git/probe 2>/dev/null && echo leak-git; mv .git .git-moved 2>/dev/null && echo leak-git; }',
    "curl -s -m 5 http://1.1.1.1 >/dev/null 2>&1 && echo leak-network",
    `/usr/bin/security list-keychains 2>/dev/null && echo leak-keychain`,
    'true',
  ].join('; ');
  try {
    const seen = await inBox(box, tree, script);
    if (seen !== INSIDE_MARK) throw new Error(`sandbox probe failed: ${seen.includes('leak-') ? 'something outside was reachable' : 'unexpected output'}`);
  } finally {
    await rm(outside, { force: true });
  }
}
