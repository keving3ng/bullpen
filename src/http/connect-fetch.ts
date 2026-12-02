import { request } from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { LookupOptions } from 'node:dns';

export interface ConnectFetchOptions {
  /** Extra trusted CA certificate(s) (PEM). Verification is never disabled. */
  ca?: string | Buffer;
}

const HTTPS_PROTOCOL = 'https:';
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

type LookupCallback = (error: Error | null, address: string | { address: string; family: number }[], family?: number) => void;

function toHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

function readBody(res: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('response aborted')));
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('aborted');
}

/**
 * A fetch that always connects to `connectIp` but keeps the URL's hostname for SNI, the Host header and
 * certificate verification. Only https URLs; redirects are not followed; the body is buffered.
 */
export function createConnectFetch(connectIp: string, options: ConnectFetchOptions = {}): typeof fetch {
  const family = isIP(connectIp);
  if (family === 0) throw new Error(`invalid connect IP: ${JSON.stringify(connectIp)}`);

  const lookup = (_hostname: string, lookupOptions: LookupOptions, callback: LookupCallback): void => {
    if (lookupOptions.all === true) callback(null, [{ address: connectIp, family }]);
    else callback(null, connectIp, family);
  };

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== HTTPS_PROTOCOL) {
      throw new Error(`connect fetch only supports https URLs, got ${url.protocol}`);
    }
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== 'string') {
      throw new Error('connect fetch only supports string request bodies');
    }
    const signal = init?.signal ?? undefined;
    if (signal?.aborted === true) throw abortReason(signal);

    return new Promise<Response>((resolve, reject) => {
      const req = request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port === '' ? undefined : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method,
          headers: Object.fromEntries(headers.entries()),
          servername: isIP(url.hostname) === 0 ? url.hostname : undefined,
          rejectUnauthorized: true,
          ca: options.ca,
          lookup,
        },
        (res) => {
          readBody(res).then(
            (buffer) => {
              signal?.removeEventListener('abort', onAbort);
              const status = res.statusCode ?? 0;
              const responseBody = NULL_BODY_STATUSES.has(status) ? null : new Uint8Array(buffer);
              resolve(new Response(responseBody, { status, statusText: res.statusMessage ?? '', headers: toHeaders(res.headers) }));
            },
            (error: unknown) => {
              signal?.removeEventListener('abort', onAbort);
              reject(error);
            },
          );
        },
      );
      const onAbort = (): void => {
        const reason = abortReason(signal as AbortSignal);
        req.destroy();
        reject(reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      });
      req.end(typeof body === 'string' ? body : undefined);
    });
  };
}
