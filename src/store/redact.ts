const MIN_SECRET_LENGTH = 8;
const REDACTED_MARKER = '[redacted]';

function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

export class Redactor {
  private readonly forms = new Set<string>();

  register(value: string): void {
    if (value.length < MIN_SECRET_LENGTH) return;
    this.forms.add(value);
    this.forms.add(jsonEscaped(value));
  }

  redact(text: string): string {
    const longestFirst = [...this.forms].sort((a, b) => b.length - a.length);
    let result = text;
    for (const form of longestFirst) {
      result = result.split(form).join(REDACTED_MARKER);
    }
    return result;
  }
}
