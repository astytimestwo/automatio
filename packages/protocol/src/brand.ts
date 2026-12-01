/**
 * The one place the product's working name lives in code.
 *
 * Everything that shows or derives a name (cache directory, environment variable
 * prefix, CLI name, UI title) reads it from here. Package names and import
 * specifiers are the only other occurrences; `npm run rename -- <newname>` rewrites
 * those together with this file.
 */
export const BRAND = {
  /** Lowercase identifier: package name, CLI command, cache directory stem. */
  name: 'selfheal',
  /** Name as shown in the UI and in messages. */
  title: 'selfheal',
  /** Sidecar directory that holds the selector cache (committed) and traces (ignored). */
  dir: '.selfheal',
  /** Prefix of every environment variable the product reads. */
  envPrefix: 'SELFHEAL',
} as const;

/** `envName('DEBUGGER_URL')` → `SELFHEAL_DEBUGGER_URL`. */
export function envName(suffix: string): string {
  return `${BRAND.envPrefix}_${suffix}`;
}

/** Reads a product environment variable. Safe to call in a browser bundle. */
export function readEnv(suffix: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const value = proc?.env?.[envName(suffix)];
  return value === undefined || value === '' ? undefined : value;
}
