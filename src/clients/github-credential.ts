/**
 * BULLPEN-153: one cheap authenticated GitHub read (GET /user) to learn whether a credential is still accepted.
 * The token goes only into the request header; nothing here logs it or puts it in an error.
 */

const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_TIMEOUT_MS = 15_000;
const HTTP_UNAUTHORIZED = 401;

/** accepted: 2xx. rejected: 401. inconclusive: anything else (rate limit, outage, network), which says nothing about the token. */
export type CredentialOutcome = 'accepted' | 'rejected' | 'inconclusive';

export async function probeGithubToken(fetchFn: typeof fetch, token: string): Promise<CredentialOutcome> {
  try {
    const response = await fetchFn(GITHUB_USER_URL, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'bullpen-credential-probe' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (response.status === HTTP_UNAUTHORIZED) return 'rejected';
    return response.ok ? 'accepted' : 'inconclusive';
  } catch {
    return 'inconclusive';
  }
}
