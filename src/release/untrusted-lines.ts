const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029]/;

export function untrustedLines(label: string, output: string): string {
  return output.trimEnd().split(LINE_BREAKS).map((line) => `${label}| ${line}`).join('\n');
}
