import { readEnv } from '@selfheal/protocol';

/**
 * Launch settings for the examples, the tests and the chaos runner.
 *
 * `<PREFIX>_CHROMIUM_PATH` points at a system Chromium, for machines where
 * Playwright's own browser build does not run. `<PREFIX>_CHROMIUM_ARGS` adds flags
 * (for example `--no-sandbox` inside a root container). Both belong to the dev and
 * test harness only; the library never sets either.
 */
export function chromiumLaunchOptions(): { executablePath?: string; args?: string[] } {
  const executablePath = readEnv('CHROMIUM_PATH') ?? process.env.CHROMIUM_PATH;
  const args = (readEnv('CHROMIUM_ARGS') ?? '').split(/\s+/).filter(Boolean);
  const options: { executablePath?: string; args?: string[] } = {};
  if (executablePath) options.executablePath = executablePath;
  if (args.length > 0) options.args = args;
  return options;
}
