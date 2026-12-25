const SEGMENT_STAR = '[^/]*';
const ANY_CHARS = '[\\s\\S]+';
const SEGMENT_CHAR = '[^/]';
const REGEXP_SPECIAL = /[.+^${}()|[\]\\]/g;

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

export function deniedPatternRegExp(pattern: string): RegExp {
  const problem = deniedPatternProblem(pattern);
  if (problem !== undefined) throw new Error(`denied path pattern ${JSON.stringify(pattern)} ${problem}`);
  const segments = pattern.split('/');
  let source = '';
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**' && last && index > 0 && source.endsWith('/')) {
      source = `${source.slice(0, -1)}(?:/${ANY_CHARS})?`;
      return;
    }
    if (segment === '**') {
      source += last ? ANY_CHARS : '(?:[^/]+/)*';
      return;
    }
    source += segmentSource(segment) + (last ? '' : '/');
  });
  return new RegExp(`^${source}$`, 'u');
}

export function isDeniedPath(path: string, patterns: readonly string[]): boolean {
  return deniedMatches([path], patterns).length > 0;
}

export function deniedMatches(paths: Iterable<string>, patterns: readonly string[]): string[] {
  if (patterns.length === 0) return [];
  const expressions = patterns.map((pattern) => deniedPatternRegExp(pattern));
  const matched = new Set<string>();
  for (const path of paths) {
    if (expressions.some((expression) => expression.test(path))) matched.add(path);
  }
  return [...matched];
}
