import { messageCostUsd } from '../usage/token-cost.js';

/** BULLPEN-172: Anthropic's own count of what one API key spent, from the Admin API usage report (needs an Admin API key). */
const USAGE_REPORT_URL = 'https://api.anthropic.com/v1/organizations/usage_report/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_PAGES = 20;
const BUCKETS_PER_PAGE = 31;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function resultCostUsd(result: JsonObject): number {
  const written = isObject(result['cache_creation']) ? result['cache_creation'] : {};
  return messageCostUsd(
    {
      messageId: '',
      model: typeof result['model'] === 'string' ? result['model'] : '',
      inputTokens: count(result['uncached_input_tokens']),
      outputTokens: count(result['output_tokens']),
      cacheReadTokens: count(result['cache_read_input_tokens']),
      cacheWrite5mTokens: count(written['ephemeral_5m_input_tokens']),
      cacheWrite1hTokens: count(written['ephemeral_1h_input_tokens']),
    },
    { outputTokensFloor: 0 },
  );
}

/** The cost of the token counts in one page of the report: `data[].results[]`, summed. */
export function pageCostUsd(page: unknown): number {
  if (!isObject(page) || !Array.isArray(page['data'])) throw new Error('usage report page has no data array');
  return page['data'].reduce<number>((total, bucket) => total + bucketCostUsd(bucket), 0);
}

function bucketCostUsd(bucket: unknown): number {
  if (!isObject(bucket) || !Array.isArray(bucket['results'])) return 0;
  return bucket['results'].filter(isObject).reduce<number>((total, result) => total + resultCostUsd(result), 0);
}

export interface AdminSpendQuery {
  adminKey: string;
  apiKeyId: string;
  startingAt: Date;
  endingAt: Date;
  fetch: typeof fetch;
}

/** Dollars the key spent over the completed UTC days in `[startingAt, endingAt)`, priced from Anthropic's token counts. */
export async function adminSpentUsd(query: AdminSpendQuery): Promise<number> {
  let total = 0;
  let page: string | undefined;
  for (let fetched = 0; fetched < MAX_PAGES; fetched += 1) {
    const params = new URLSearchParams({ starting_at: query.startingAt.toISOString(), ending_at: query.endingAt.toISOString(), bucket_width: '1d', limit: String(BUCKETS_PER_PAGE) });
    params.append('api_key_ids[]', query.apiKeyId);
    params.append('group_by[]', 'model');
    if (page !== undefined) params.set('page', page);
    const response = await query.fetch(`${USAGE_REPORT_URL}?${params.toString()}`, { headers: { 'x-api-key': query.adminKey, 'anthropic-version': ANTHROPIC_VERSION } });
    if (!response.ok) throw new Error(`usage report answered HTTP ${response.status}`);
    const body: unknown = await response.json();
    total += pageCostUsd(body);
    if (!isObject(body) || body['has_more'] !== true || typeof body['next_page'] !== 'string') return total;
    page = body['next_page'];
  }
  throw new Error(`usage report has more than ${MAX_PAGES} pages`);
}
