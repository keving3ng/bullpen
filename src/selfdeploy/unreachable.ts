import { z } from 'zod';

const PREFIX = 'reviewer unreachable: ';
const TICKET_ID = /^[A-Z][A-Z0-9_]*-\d+$/;
const MAX_ITEM_CHARS = 500;
const MAX_WHY_CHARS = 300;

export const UNREACHABLE_NEEDS = ['kevin_data', 'kevin_device', 'keys', 'other_repo'] as const;

const shortText = (limit: number): z.ZodType<string> => z.string().trim().min(1).transform((text) => text.replace(/\s+/g, ' ').slice(0, limit));

export const UnreachableItemSchema = z.object({
  item: shortText(MAX_ITEM_CHARS),
  needs: z.enum(UNREACHABLE_NEEDS),
  why: shortText(MAX_WHY_CHARS),
  ticket: z.unknown().optional().transform((raw) => (typeof raw === 'string' && TICKET_ID.test(raw.trim().toUpperCase()) ? raw.trim().toUpperCase() : undefined)),
});

export type UnreachableItem = z.infer<typeof UnreachableItemSchema>;

export function unreachableKey(item: Pick<UnreachableItem, 'item'>, ticket: string | undefined): string {
  return `${ticket ?? ''}\n${item.item.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

export function distinctUnreachable(items: readonly UnreachableItem[]): UnreachableItem[] {
  return [...new Map(items.map((item) => [unreachableKey(item, item.ticket), item])).values()];
}

export function unreachableLine(item: UnreachableItem): string {
  return `${PREFIX}${JSON.stringify(item)}`;
}

function itemOf(json: string): UnreachableItem | undefined {
  try {
    return UnreachableItemSchema.safeParse(JSON.parse(json)).data;
  } catch {
    return undefined;
  }
}

export interface UnreachableLines {
  items: UnreachableItem[];
  unreadable: number;
}

export function unreachableItems(output: string): UnreachableLines {
  const read = output.split('\n').filter((line) => line.startsWith(PREFIX)).map((line) => itemOf(line.slice(PREFIX.length)));
  const items = read.filter((item) => item !== undefined);
  return { items, unreadable: read.length - items.length };
}

export function withoutUnreachableItems(output: string): string {
  return output.split('\n').filter((line) => !line.startsWith(PREFIX)).join('\n');
}
