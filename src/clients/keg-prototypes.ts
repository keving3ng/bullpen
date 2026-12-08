/** Keg's prototype API (jonas-config docs/PROTOTYPES-CONTRACT.md §3 to §5). */
import { z } from 'zod';
import { briefSchema, prototypeNameSchema } from '../prototypes/brief.js';
import type { PrototypeBrief } from '../prototypes/brief.js';
import { createKegRequester, KegError } from './keg.js';

const PATH = '/api/prototypes';
const STATUS_BAD_RESPONSE = 502;

const recordSchema = z.object({
  name: prototypeNameSchema,
  state: z.enum(['pending_approval', 'declined', 'expired', 'creating', 'failed', 'active', 'stopped', 'archived']),
  brief: briefSchema,
  brief_hash: z.string().regex(/^[a-f0-9]{64}$/),
  repo_url: z.string(),
  url: z.string(),
  workbench_project_id: z.string(),
  health: z.object({ ok: z.boolean(), release_id: z.string().nullish() }).nullish(),
  kept: z.boolean().default(false),
  created: z.number().default(0),
  error: z.object({ step: z.string(), message: z.string() }).nullish(),
});
export type PrototypeRecord = z.infer<typeof recordSchema>;

const repoTokenSchema = z.object({ token: z.string().min(1), expires_at: z.number() });

export interface KegPrototypesClient {
  /** Every prototype in every state. A record that does not fit the contract is skipped and counted in `invalid`. */
  list(): Promise<{ items: PrototypeRecord[]; invalid: number }>;
  request(name: string, brief: PrototypeBrief): Promise<PrototypeRecord>;
  drop(name: string): Promise<void>;
  /** A one-hour token for that prototype's repo only, asked with the credential Keg minted for its service. */
  repoToken(name: string, mintedToken: string): Promise<string>;
}

export interface KegPrototypesOptions {
  baseUrl: string;
  agent: string;
  /** The minter token. */
  getToken: () => Promise<string>;
  fetch: typeof fetch;
}

function parseRecord(payload: unknown): PrototypeRecord {
  const parsed = recordSchema.safeParse(payload);
  if (!parsed.success) throw new KegError('keg returned a malformed prototype record', STATUS_BAD_RESPONSE);
  return parsed.data;
}

export function createKegPrototypesClient(opts: KegPrototypesOptions): KegPrototypesClient {
  const send = createKegRequester(opts.baseUrl, opts.agent, opts.fetch);
  const pathOf = (name: string): string => `${PATH}/${encodeURIComponent(name)}`;
  return {
    async list() {
      const payload = await send({ method: 'GET', path: PATH, token: await opts.getToken() });
      const items = z.object({ items: z.array(z.unknown()) }).safeParse(payload);
      if (!items.success) throw new KegError('keg prototype list has no items', STATUS_BAD_RESPONSE);
      const parsed = items.data.items.map((item) => recordSchema.safeParse(item));
      const valid = parsed.flatMap((result) => (result.success ? [result.data] : []));
      return { items: valid, invalid: parsed.length - valid.length };
    },
    async request(name, brief) {
      return parseRecord(await send({ method: 'POST', path: PATH, token: await opts.getToken(), body: { name, brief } }));
    },
    async drop(name) {
      await send({ method: 'POST', path: `${pathOf(name)}/drop`, token: await opts.getToken() });
    },
    async repoToken(name, mintedToken) {
      const parsed = repoTokenSchema.safeParse(await send({ method: 'POST', path: `${pathOf(name)}/repo-token`, token: mintedToken }));
      if (!parsed.success) throw new KegError('keg returned a malformed repo token', STATUS_BAD_RESPONSE);
      return parsed.data.token;
    },
  };
}
