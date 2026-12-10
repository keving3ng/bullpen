import type { IncomingMessage } from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { isDockerGateway } from './connection-guard.js';
import { plainAddress } from './client-gate.js';
import type { NewEvent } from '../store/events.js';

const WATCH_ACTOR = 'bullpen';
const WATCH_STAGE = 'untrusted_proxy';
const DAY_LENGTH = 10;

export interface ProxyWatchDeps {
  trustedProxies: readonly string[];
  interfaces(): NodeJS.Dict<NetworkInterfaceInfo[]>;
  now(): Date;
  record(event: NewEvent): void;
}

export interface ProxyWatch {
  /** Called for a request the client gate refused. Never changes the verdict and never throws. */
  observe(req: IncomingMessage): void;
  /** Warnings seen today (UTC), for the health payload. */
  warnings(): string[];
}

export function untrustedProxyMessage(address: string): string {
  return `proxy at ${address} is not trusted; add it to BULLPEN_TRUSTED_PROXY in Keg if it is Keg's proxy`;
}

/**
 * BULLPEN-113: a signal, not a bypass. When the peer is a Docker network gateway that sends X-Forwarded-For but is not
 * in BULLPEN_TRUSTED_PROXY (Docker moved the published port to another network), the request stays refused and one
 * error event per address per UTC day names the fix.
 */
export function createProxyWatch(deps: ProxyWatchDeps): ProxyWatch {
  const trusted = new Set(deps.trustedProxies.map(plainAddress));
  const reportedOn = new Map<string, string>();
  return {
    observe(req) {
      try {
        if (req.headers['x-forwarded-for'] === undefined) return;
        const peer = plainAddress(req.socket.remoteAddress ?? '');
        if (trusted.has(peer) || !isDockerGateway(peer, deps.interfaces)) return;
        const day = deps.now().toISOString().slice(0, DAY_LENGTH);
        if (reportedOn.get(peer) === day) return;
        reportedOn.set(peer, day);
        deps.record({ actor: WATCH_ACTOR, kind: 'error', payload: { stage: WATCH_STAGE, message: untrustedProxyMessage(peer) } });
      } catch (error) {
        console.error(`bullpen: proxy watch failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    warnings() {
      const today = deps.now().toISOString().slice(0, DAY_LENGTH);
      return [...reportedOn].filter(([, day]) => day === today).map(([address]) => untrustedProxyMessage(address));
    },
  };
}
