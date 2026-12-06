/**
 * Per-project denied paths (projects.json `denied_paths`, BULLPEN-62): glob patterns naming repository paths no
 * agent may change. Bullpen checks every path a coordinator's commits change before it pushes them
 * (src/coordinator/guarded-push.ts); a match is never pushed and the ticket is blocked for Kevin.
 *
 * Patterns match the whole repository-relative path (no leading `/`), case-sensitively, and are anchored at the
 * root: `CLAUDE.md` is only the root file, `** /CLAUDE.md` (no space) is any. In a pattern:
 * - `**` as a whole segment matches zero or more segments (`.github/**`, `** /*setup*.sh`); a trailing `dir/**`
 *   also matches the bare path `dir` (a file or symlink put where the directory was);
 * - `*` matches any run of characters within one segment (never `/`), dot files included;
 * - `?` matches one character other than `/`;
 * - every other character matches itself.
 */

const SEGMENT_STAR = '[^/]*';
/** Any characters at all, newlines and line separators included (a path may contain them; `.` would not match). */
const ANY_CHARS = '[\\s\\S]+';
const SEGMENT_CHAR = '[^/]';
const REGEXP_SPECIAL = /[.+^${}()|[\]\\]/g;

/** Why a pattern is refused, or undefined when it is a usable denied-path glob. */
export function deniedPatternProblem(pattern: string): string | undefined {
  if (pattern.trim() !== pattern || pattern === '') return 'must be a non-empty pattern without surrounding spaces';
  if (pattern.startsWith('/')) return 'must be relative to the repository root (no leading "/")';
  if (pattern.endsWith('/')) return 'must not end with "/" (use "dir/**")';
  if (pattern.includes('\\')) return 'must not contain "\\"';
  const segments = pattern.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return 'must not contain empty, "." or ".." segments';
  if (segments.some((segment) => segment.includes('**') && segment !== '**')) return '"**" must be a whole path segment';
  if (segments.some((segment, index) => segment === '**' && segments[index + 1] === '**')) return 'must not repeat "**" in consecutive segments (one "**" already spans any depth)';
  return undefined;
}

function segmentSource(segment: string): string {
  let source = '';
  for (const char of segment) {
    if (char === '*') source += SEGMENT_STAR;
    else if (char === '?') source += SEGMENT_CHAR;
    else source += char.replace(REGEXP_SPECIAL, '\\$&');
  }
  return source;
}

/** The anchored regular expression of one denied-path glob; throws for a pattern deniedPatternProblem refuses. */
export function deniedPatternRegExp(pattern: string): RegExp {
  const problem = deniedPatternProblem(pattern);
  if (problem !== undefined) throw new Error(`denied path pattern ${JSON.stringify(pattern)} ${problem}`);
  const segments = pattern.split('/');
  let source = '';
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**' && last && index > 0 && source.endsWith('/')) {
      // A trailing `**` after a directory matches anything below it and the bare path itself: `.github/**` also denies
      // a file or symlink added at exactly `.github`.
      source = `${source.slice(0, -1)}(?:/${ANY_CHARS})?`;
      return;
    }
    if (segment === '**') {
      // Zero or more whole segments: `a/**/b` matches a/b; `**` alone matches any path.
      source += last ? ANY_CHARS : '(?:[^/]+/)*';
      return;
    }
    source += segmentSource(segment) + (last ? '' : '/');
  });
  return new RegExp(`^${source}$`, 'u');
}

/** Whether `path` (repository-relative, `/`-separated) matches any of the patterns. */
export function isDeniedPath(path: string, patterns: readonly string[]): boolean {
  return deniedMatches([path], patterns).length > 0;
}

/** The distinct paths, in order, that match a denied pattern. */
export function deniedMatches(paths: Iterable<string>, patterns: readonly string[]): string[] {
  if (patterns.length === 0) return [];
  const expressions = patterns.map((pattern) => deniedPatternRegExp(pattern));
  const matched = new Set<string>();
  for (const path of paths) {
    if (expressions.some((expression) => expression.test(path))) matched.add(path);
  }
  return [...matched];
}
