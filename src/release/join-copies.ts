export const JOIN_SUBJECT = 'Bullpen release: join the live release candidate into main (no file changes)';

export async function joinedCopies(read: (args: string[]) => Promise<string>, head: string): Promise<Set<string>> {
  const merges = await read(['log', '--merges', '--fixed-strings', `--grep=${JOIN_SUBJECT}`, '--format=%T%x00%P%x00%s', head]);
  const copies = new Set<string>();
  for (const line of merges.split('\n')) {
    const [tree, parents = '', subject] = line.split('\x00');
    const [first, second] = parents.split(' ');
    if (subject !== JOIN_SUBJECT || first === undefined || second === undefined) continue;
    if ((await read(['rev-parse', '--verify', `${first}^{tree}`])).trim() !== tree) continue;
    for (const sha of (await read(['rev-list', `${first}..${second}`])).split('\n')) copies.add(sha.trim());
  }
  return copies;
}
