export type UntrustedSource = 'workbench' | 'keg' | 'coordinator' | 'leon' | 'directive' | 'memory' | 'events' | 'transcript' | 'repo' | 'telegram' | 'live' | 'forwarded' | 'reviewer';

const UNTRUSTED_TAG = 'untrusted';
const TAG_NAME_PATTERN = /^[a-z][a-z-]*$/;

function removedMarker(tag: string): string {
  return `[${tag}-tag removed]`;
}

export function neutraliseTag(text: string, tag: string): string {
  if (!TAG_NAME_PATTERN.test(tag)) throw new Error(`invalid tag name: ${tag}`);
  const pattern = new RegExp(`<\\s*(?:\\/\\s*)?${tag}\\b`, 'gi');
  return text.replace(pattern, removedMarker(tag));
}

export function fenceUntrusted(source: UntrustedSource, text: string): string {
  return `<${UNTRUSTED_TAG} source="${source}">${neutraliseTag(text, UNTRUSTED_TAG)}</${UNTRUSTED_TAG}>`;
}

export function withoutUntrusted(text: string): string {
  return text.replace(new RegExp(`<${UNTRUSTED_TAG}\\b[^>]*>[\\s\\S]*?(?:</${UNTRUSTED_TAG}>|$)`, 'gi'), ' ');
}
