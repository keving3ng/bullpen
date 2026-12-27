import { codexEnv, runAs, type Box } from './users.js';

const PROOF = `ls "$1" >/dev/null 2>&1 || echo blocked:own-home
shift
links=/proc/sys/fs/protected_hardlinks
if [ -e "$links" ] && [ "$(cat "$links")" != 1 ]; then echo hardlinks-unprotected; fi
for path in "$@"; do
  if [ -d "$path" ]; then ls "$path" >/dev/null 2>&1 && echo "reachable:$path"; else head -c 1 "$path" >/dev/null 2>&1 && echo "reachable:$path"; fi
done
echo done`;

export async function proveIsolation(box: Box, forbidden: readonly string[]): Promise<void> {
  const output = await runAs(box.codexUser, ['/bin/sh', '-c', PROOF, 'proof', box.home, ...forbidden], '/', codexEnv(box));
  const problems = output.split('\n').filter((line) => line !== '' && line !== 'done');
  if (problems.length > 0 || !output.includes('done')) throw new Error(`isolation not proven: ${problems.join(', ') || 'no answer'}`);
}
