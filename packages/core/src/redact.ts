const MASK = '••••••';

/**
 * Keeps secret values out of everything that leaves the engine: events, traces,
 * logs, error messages and the context sent to the model.
 *
 * The engine registers a value before it types it (every `secret: true` step and
 * every password field). `scrub` then replaces any occurrence in any string. The
 * values themselves live only in this object's memory.
 */
export class Redactor {
  private readonly values = new Set<string>();

  constructor(initial: Array<string | undefined> = []) {
    for (const value of initial) this.add(value);
  }

  add(value: string | undefined | null): void {
    if (typeof value === 'string' && value !== '') this.values.add(value);
  }

  get size(): number {
    return this.values.size;
  }

  /** The raw values, for the in-page search that finds fields to black out. Never log this. */
  secrets(): string[] {
    return Array.from(this.values);
  }

  /** What a secret looks like wherever a value would be shown. */
  mask(): string {
    return MASK;
  }

  scrub(text: string): string {
    if (this.values.size === 0 || text === '') return text;
    let out = text;
    // Longest first, so a secret that contains another is replaced whole.
    const ordered = Array.from(this.values).sort((a, b) => b.length - a.length);
    for (const value of ordered) {
      // One- and two-character secrets would shred ordinary text; they are still
      // masked in field values and screenshots by the in-page search.
      if (value.length < 3) continue;
      if (out.includes(value)) out = out.split(value).join(MASK);
    }
    return out;
  }

  /** Deep copy with every string scrubbed. */
  scrubDeep<T>(input: T): T {
    if (this.values.size === 0) return input;
    const walk = (value: unknown): unknown => {
      if (typeof value === 'string') return this.scrub(value);
      if (Array.isArray(value)) return value.map(walk);
      if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = walk(item);
        return out;
      }
      return value;
    };
    return walk(input) as T;
  }
}
