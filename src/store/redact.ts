const MIN_SECRET_LENGTH = 8;
const REDACTED_MARKER = '[redacted]';

export class Redactor {
  private readonly values = new Set<string>();

  register(value: string): void {
    if (value.length < MIN_SECRET_LENGTH) return;
    this.values.add(value);
  }

  redact(text: string): string {
    let result = text;
    for (const value of this.values) {
      result = result.split(value).join(REDACTED_MARKER);
    }
    return result;
  }
}
