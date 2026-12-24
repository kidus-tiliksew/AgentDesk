// Removes secrets from everything the suite keeps (component-mobile-app
// §Simulator suite rule 8): each value it was told about, and anything shaped
// like an AgentDesk token, a Clerk secret key, a session token, or a Convex
// admin key.

const SHAPES = [
  /\bsk_(?:test|live)_[A-Za-z0-9]+/g,
  /\bad[a-z]_[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
  /(?<=["']?device_secret["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]{43}/g,
  /(?<=\|)[0-9a-f]{40,}/g,
];

export class Redactor {
  private readonly values = new Set<string>();

  add(...secrets: (string | null)[]): void {
    for (const secret of secrets) {
      if (secret) {
        this.values.add(secret);
      }
    }
  }

  clean(text: string): string {
    let result = text;
    for (const value of this.values) {
      result = result.replaceAll(value, "[redacted]");
    }
    for (const shape of SHAPES) {
      result = result.replace(shape, "[redacted]");
    }
    return result;
  }
}
