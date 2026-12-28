const PROOF_HEADER = '## Proof';
export const PROOF_NAMES = ['change', 'slop', 'tests', 'red/green', 'ui', 'live', 'not verified'] as const;
export type ProofName = typeof PROOF_NAMES[number];
export type ProofLines = Record<ProofName, string>;

const EMPTY_VALUES: readonly string[] = ['', 'n/a', 'n/a:'];
const LIST_MARK = /^- /;
const INCOMPLETE_LINE = 'tests: not verified, the run wrote only part of the Proof';

function nameOf(line: string): ProofName | undefined {
  const bare = line.trim().replace(LIST_MARK, '');
  return PROOF_NAMES.find((name) => bare.startsWith(`${name}:`));
}

function isEmpty(line: string, name: ProofName): boolean {
  return EMPTY_VALUES.includes(line.trim().replace(LIST_MARK, '').slice(name.length + 1).trim());
}

export function withProofBlock(text: string, fallback: ProofLines): string {
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((line) => line.trimEnd() === PROOF_HEADER);
  const before = header < 0 ? [...lines, ''] : lines.slice(0, header);
  const given = header < 0 ? [] : lines.slice(header + 1);
  const filled = given.map((line) => {
    const name = nameOf(line);
    return name === undefined || !isEmpty(line, name) ? line : `${name}: ${fallback[name]}`;
  });
  const present = new Set(given.map(nameOf));
  const added = PROOF_NAMES.filter((name) => !present.has(name)).map((name) => `${name}: ${fallback[name]}`);
  const gaps = added.length > 0 || filled.some((line, index) => line !== given[index]);
  const flag = gaps && PROOF_NAMES.some((name) => present.has(name)) ? [INCOMPLETE_LINE] : [];
  return [...before, PROOF_HEADER, ...filled, ...added, ...flag].join('\n');
}
