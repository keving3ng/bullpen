/**
 * Fences for text Bullpen code did not write (ticket text, coordinator output, Workbench/Keg
 * errors, memory notes). A fence only helps if the fenced text cannot close it early, so every opener or
 * closer of the fence's tag inside the text is replaced before wrapping.
 */

/** Where fenced text came from. A fixed set: untrusted text never reaches the attribute. */
export type UntrustedSource = 'workbench' | 'keg' | 'coordinator' | 'leon' | 'directive' | 'memory' | 'events' | 'transcript' | 'repo' | 'telegram' | 'live' | 'forwarded';

const UNTRUSTED_TAG = 'untrusted';
const TAG_NAME_PATTERN = /^[a-z][a-z-]*$/;

/** The replacement contains no quotes, so it stays valid inside a JSON string. */
function removedMarker(tag: string): string {
  return `[${tag}-tag removed]`;
}

/**
 * Replaces the head (`<tag` or `</tag`, any case or spacing) of every opener or closer of `tag` in
 * `text` with a marker. Only the head: whatever follows it, even with no closing `>`, is kept, so
 * the text cannot form the tag and nothing after it is lost. Other tags and words are left alone.
 */
export function neutraliseTag(text: string, tag: string): string {
  if (!TAG_NAME_PATTERN.test(tag)) throw new Error(`invalid tag name: ${tag}`);
  const pattern = new RegExp(`<\\s*\\/?\\s*${tag}\\b`, 'gi');
  return text.replace(pattern, removedMarker(tag));
}

/** Wraps untrusted text as `<untrusted source="...">text</untrusted>`, neutralising any fence tags inside. */
export function fenceUntrusted(source: UntrustedSource, text: string): string {
  return `<${UNTRUSTED_TAG} source="${source}">${neutraliseTag(text, UNTRUSTED_TAG)}</${UNTRUSTED_TAG}>`;
}
