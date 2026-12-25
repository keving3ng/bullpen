const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_TIMEOUT_MS = 15_000;
const HTTP_UNAUTHORIZED = 401;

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
