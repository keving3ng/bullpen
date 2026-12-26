export function abortableFetch(send: typeof fetch, signal: AbortSignal): typeof fetch {
  return (url, init) => send(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
}
