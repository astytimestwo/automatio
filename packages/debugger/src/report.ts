import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND, CacheFile, type EngineEvent, REPORT_DATA_ELEMENT, REPORT_DATA_VERSION, type ReportData } from '@selfheal/protocol';
import { readTraceEvents } from './traces.ts';

/**
 * A standalone report: one HTML file that holds a run's trace and the debugger UI
 * that replays it. It opens from disk, needs no server and loads nothing from the
 * network, so it can be attached to a CI job or sent to a colleague.
 *
 * It contains what the trace contains, screenshots of the visited pages included.
 * Nothing is added: the trace was already scrubbed of secrets when it was written.
 */
export interface ReportOptions {
  traceDir: string;
  /** Where to write the file. Default: `report.html` inside the trace directory. */
  out?: string;
  /** Upper limit on embedded screencast frames. The frames around each step and heal are kept first. */
  maxFrames?: number;
  /** Directory of the built UI (`app.js`, `app.css`). Default: the one shipped with this package. */
  uiDir?: string;
}

export interface ReportResult {
  file: string;
  bytes: number;
  frames: { kept: number; total: number };
  heals: number;
  status: string;
}

const HEAL_TEXT_FILES = ['context.json', 'tree.txt', 'response.json'];
/** Events a frame should survive next to: the picture just before each of them is worth keeping. */
const LANDMARKS = new Set(['step.started', 'step.failure', 'step.finished', 'heal.started', 'heal.finished', 'gate', 'run.finished']);

/** Chooses which frames to embed: the last one before every landmark event, then an even spread of the rest. */
export function chooseFrames(events: EngineEvent[], limit: number): Set<string> {
  const frames: string[] = [];
  const important = new Set<string>();
  let latest: string | null = null;
  for (const event of events) {
    if (event.type === 'frame') {
      if (event.file) {
        frames.push(event.file);
        latest = event.file;
      }
    } else if (latest && LANDMARKS.has(event.type)) important.add(latest);
  }
  if (latest) important.add(latest);
  if (frames.length <= limit) return new Set(frames);
  const thin = (items: string[], count: number): string[] => {
    if (count <= 0) return [];
    if (items.length <= count) return items;
    if (count === 1) return [items[items.length - 1]!];
    return Array.from({ length: count }, (_, index) => items[Math.round((index * (items.length - 1)) / (count - 1))]!);
  };
  const ordered = frames.filter((file) => important.has(file));
  if (ordered.length >= limit) return new Set(thin(ordered, limit));
  const rest = frames.filter((file) => !important.has(file));
  return new Set([...ordered, ...thin(rest, limit - ordered.length)]);
}

/** Shortens absolute paths under the project and the home directory, in every string of the events. */
function shortenPaths(events: EngineEvent[], roots: Array<{ prefix: string; label: string }>): EngineEvent[] {
  const usable = roots.filter((root) => root.prefix.length > 1).sort((a, b) => b.prefix.length - a.prefix.length);
  if (usable.length === 0) return events;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      let out = value;
      for (const root of usable) out = out.split(root.prefix).join(root.label);
      return out;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    return value;
  };
  // The fields that are paths by definition never keep a full absolute path, wherever it points.
  const tail = (path: string): string => (/^(\/|[A-Za-z]:[\\/])/.test(path) ? path.split(/[\\/]/).filter(Boolean).slice(-2).join('/') : path);
  return events.map((event) => {
    const out = walk(event) as EngineEvent;
    if (out.type === 'run.started') {
      if (out.script) out.script = tail(out.script);
      if (out.traceDir) out.traceDir = tail(out.traceDir);
      if (out.cacheFile) out.cacheFile = tail(out.cacheFile);
    } else if (out.type === 'cache') out.file = tail(out.file);
    return out;
  });
}

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Builds the report for a trace directory and returns it as a string, with what went into it. */
export function buildReport(options: ReportOptions): { html: string; data: ReportData } {
  const dir = resolve(options.traceDir);
  if (!existsSync(join(dir, 'events.jsonl'))) throw new Error(`${dir} is not a trace directory (it has no events.jsonl).`);
  const uiDir = options.uiDir ?? join(dirname(fileURLToPath(import.meta.url)), 'ui');
  if (!existsSync(join(uiDir, 'app.js')) || !existsSync(join(uiDir, 'app.css'))) throw new Error(`The debugger UI is not built (no app.js in ${uiDir}). Run the build first.`);
  const raw = readTraceEvents(dir);
  if (raw.length === 0) throw new Error(`${dir} has an empty event log.`);

  const started = raw.find((event) => event.type === 'run.started');
  const cacheFile = started?.type === 'run.started' ? started.cacheFile : null;
  // The project is where the cache directory sits; its path says nothing a reader needs.
  const project = cacheFile ? dirname(dirname(cacheFile)) : null;
  const roots = [...(project ? [{ prefix: project + sep, label: '' }] : []), { prefix: process.cwd() + sep, label: '' }, { prefix: homedir() + sep, label: `~${sep}` }];

  const total = raw.filter((event) => event.type === 'frame' && event.file).length;
  const keep = chooseFrames(raw, Math.max(1, options.maxFrames ?? 200));
  const images: Record<string, string> = {};
  const texts: Record<string, string> = {};
  const events: EngineEvent[] = [];
  for (const event of raw) {
    if (event.type === 'frame') {
      // Frames that are left out go entirely: an event without its picture has nothing to show.
      if (!event.file || !keep.has(event.file) || !/^frames\/\d+\.jpg$/.test(event.file)) continue;
      const file = join(dir, event.file);
      if (!existsSync(file)) continue;
      images[event.file] = readFileSync(file).toString('base64');
    }
    events.push(event);
  }
  const healsDir = join(dir, 'heals');
  if (existsSync(healsDir)) {
    for (const name of readdirSync(healsDir)) {
      if (!/^[\w-]+$/.test(name) || !statSync(join(healsDir, name)).isDirectory()) continue;
      for (const file of HEAL_TEXT_FILES) {
        const path = join(healsDir, name, file);
        if (existsSync(path)) texts[`heals/${name}/${file}`] = readFileSync(path, 'utf8');
      }
      const shot = join(healsDir, name, 'screenshot.jpg');
      if (existsSync(shot)) images[`heals/${name}/screenshot.jpg`] = readFileSync(shot).toString('base64');
    }
  }

  let cache: ReportData['cache'] = null;
  if (cacheFile && existsSync(cacheFile)) {
    try {
      const parsed = CacheFile.safeParse(JSON.parse(readFileSync(cacheFile, 'utf8')));
      if (parsed.success) cache = { file: cacheFile, data: parsed.data };
    } catch {
      // The report goes out without the cache.
    }
  }

  const shortened = shortenPaths(events, roots);
  // The cache is listed under the same name the events use for it.
  const shownStart = shortened.find((event) => event.type === 'run.started');
  if (cache && shownStart?.type === 'run.started' && shownStart.cacheFile) cache.file = shownStart.cacheFile;
  const data: ReportData = { version: REPORT_DATA_VERSION, id: basename(dir), generatedAt: new Date().toISOString(), events: shortened, images, texts, frames: { kept: Object.keys(images).filter((path) => path.startsWith('frames/')).length, total }, cache };
  const finished = raw.find((event) => event.type === 'run.finished');
  const workflow = started?.type === 'run.started' ? started.workflow : basename(dir);
  const status = finished?.type === 'run.finished' ? finished.status : 'unfinished';

  // An inline script ends at the first closing tag in its text, wherever that is, and "<!--" followed
  // by "<script" changes how the rest is read. "\x3c" is "<" in strings, templates and regular expressions.
  const script = readFileSync(join(uiDir, 'app.js'), 'utf8').replace(/<(?=\/script|script|!--)/gi, '\\x3c');
  const style = readFileSync(join(uiDir, 'app.css'), 'utf8').replace(/<(?=\/style)/gi, '\\3c ');
  // The data sits in a non-executed script element and is read with JSON.parse; only "<" could end the element early.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
    <title>${escapeHtml(`${workflow} · ${status} · ${BRAND.title} report`)}</title>
    <style>${style}</style>
  </head>
  <body>
    <div id="app"></div>
    <noscript>This report needs JavaScript. It loads nothing from the network.</noscript>
    <script type="application/json" id="${REPORT_DATA_ELEMENT}">${json}</script>
    <script type="module">${script}</script>
  </body>
</html>
`;
  return { html, data };
}

/** Writes the report next to the trace, or to `out`. */
export function writeReport(options: ReportOptions): ReportResult {
  const { html, data } = buildReport(options);
  const file = resolve(options.out ?? join(options.traceDir, 'report.html'));
  mkdirSync(dirname(file), { recursive: true });
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
  writeFileSync(temp, html);
  renameSync(temp, file);
  const finished = data.events.find((event) => event.type === 'run.finished');
  const heals = new Set(data.events.flatMap((event) => (event.type === 'heal.started' ? [event.healId] : []))).size;
  return { file, bytes: Buffer.byteLength(html), frames: data.frames, heals, status: finished?.type === 'run.finished' ? finished.status : 'unfinished' };
}
