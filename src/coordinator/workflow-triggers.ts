const MAIN_BRANCH = 'main';
const INERT_EVENTS: readonly string[] = ['workflow_dispatch', 'schedule'];
const PUSH_KEYS: readonly string[] = ['branches', 'paths', 'paths-ignore'];
const ON_KEY = /^(?:on|"on"|'on'):(.*)$/;
const TOP_KEY = /^(?:[A-Za-z_][\w-]*|"[A-Za-z_][\w-]*"|'[A-Za-z_][\w-]*'):(?:\s.*)?$/;
const EVENT_LINE = /^([a-z_]+):(.*)$/;
const PUSH_KEY_LINE = /^([a-z-]+):(.*)$/;
const LIST_ITEM = /^-\s+(.*)$/;
const FLOW_LIST = /^\[([^[\]]*)\]$/;
const TRAILING_COMMENT = /\s+#[^'"]*$/;
const QUOTED = /^(?:"([^"\\]*)"|'([^']*)')$/;

interface Line {
  indent: number;
  text: string;
}

interface Block {
  head: string;
  inline: string;
  body: Line[];
}

function linesOf(source: string): Line[] {
  return source.split(/\r?\n/).flatMap((raw) => {
    const text = raw.replace(TRAILING_COMMENT, '').trimEnd();
    const trimmed = text.trimStart();
    return trimmed === '' || trimmed.startsWith('#') ? [] : [{ indent: text.length - trimmed.length, text: trimmed }];
  });
}

function unquoted(value: string): string {
  const quoted = QUOTED.exec(value);
  return quoted === null ? value : (quoted[1] ?? quoted[2] ?? '');
}

function scalarsOf(inline: string): string[] {
  const list = FLOW_LIST.exec(inline);
  const parts = list === null ? [inline] : (list[1] ?? '').split(',');
  return parts.map((part) => unquoted(part.trim())).filter((part) => part !== '');
}

function blocksOf(body: readonly Line[], pattern: RegExp): Block[] | undefined {
  const indent = body[0]?.indent;
  const blocks: Block[] = [];
  for (const line of body) {
    const current = blocks.at(-1);
    const nested = line.indent > (indent ?? 0) || (line.indent === indent && LIST_ITEM.test(line.text));
    if (nested && current !== undefined) {
      current.body.push(line);
      continue;
    }
    const match = line.indent === indent ? pattern.exec(line.text) : null;
    if (match === null) return undefined;
    blocks.push({ head: match[1] ?? '', inline: (match[2] ?? '').trim(), body: [] });
  }
  return blocks;
}

function isOnlyMain(block: Block): boolean {
  if (block.inline !== '') return block.body.length === 0 && FLOW_LIST.test(block.inline) && scalarsOf(block.inline).join() === MAIN_BRANCH;
  return block.body.length > 0 && block.body.every((line) => unquoted(LIST_ITEM.exec(line.text)?.[1]?.trim() ?? '') === MAIN_BRANCH);
}

function isPushToMainOnly(event: Block): boolean {
  const keys = event.inline === '' ? blocksOf(event.body, PUSH_KEY_LINE) : undefined;
  if (keys === undefined || keys.some((key) => !PUSH_KEYS.includes(key.head))) return false;
  const branches = keys.filter((key) => key.head === 'branches');
  const [only] = branches;
  return branches.length === 1 && only !== undefined && isOnlyMain(only);
}

function isInertEvent(event: Block): boolean {
  if (event.head === 'push') return isPushToMainOnly(event);
  return INERT_EVENTS.includes(event.head);
}

function isInertInline(inline: string): boolean {
  const events = scalarsOf(inline);
  return events.length > 0 && events.every((event) => INERT_EVENTS.includes(event));
}

export function mayRunOnSideBranch(source: string): boolean {
  const lines = linesOf(source);
  if (lines.some((line) => line.indent === 0 && !TOP_KEY.test(line.text))) return true;
  const starts = lines.flatMap((line, index) => (line.indent === 0 && ON_KEY.test(line.text) ? [index] : []));
  const [start] = starts;
  if (starts.length !== 1 || start === undefined) return true;
  const inline = (ON_KEY.exec(lines[start]?.text ?? '')?.[1] ?? '').trim();
  const after = lines.slice(start + 1);
  const end = after.findIndex((line) => line.indent === 0);
  const body = end === -1 ? after : after.slice(0, end);
  if (inline !== '') return body.length > 0 || !isInertInline(inline);
  const events = blocksOf(body, EVENT_LINE);
  return events === undefined || events.length === 0 || !events.every(isInertEvent);
}
