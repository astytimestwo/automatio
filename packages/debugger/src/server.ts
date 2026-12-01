import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRAND,
  CacheFile,
  type EngineEvent,
  PROTOCOL_VERSION,
  ROLE_PARAM,
  type Scoreboard,
  type ServerMessage,
  type SessionInfo,
  TOKEN_PARAM,
  type TraceSummary,
  WS_PATH,
  WireMessage,
  envName,
  isInputControl,
  stableStringify,
} from '@selfheal/protocol';
import { type WebSocket, WebSocketServer } from 'ws';

/** Lets whoever starts the debugger plug the chaos suite in, without this package depending on it. */
export interface ChaosHook {
  run(options: { scenarios?: number[]; seeds?: number[] }, onUpdate: (scoreboard: Scoreboard) => void, isStopped: () => boolean): Promise<Scoreboard>;
  latest(): Scoreboard | null;
}

export interface DebuggerOptions {
  /** Working directory of the script. The cache and traces are looked up under it. */
  cwd?: string;
  /** Script the Run button starts. */
  script?: string | null;
  port?: number;
  /** Command that runs the script. Default: the current Node binary. */
  exec?: string[];
  /** Extra arguments for the script. */
  scriptArgs?: string[];
  /** Extra environment for the script. */
  env?: Record<string, string>;
  /** Directories that hold trace directories. Default: `<cwd>/.selfheal/traces`. */
  traceRoots?: string[];
  /** Directories that hold cache files. Default: `<cwd>/.selfheal`. */
  cacheDirs?: string[];
  chaos?: ChaosHook;
  /** Called before every run started from the UI, e.g. to reset a demo portal. */
  beforeRun?: () => Promise<void> | void;
}

export interface DebuggerHandle {
  /** URL to open in a browser. Carries the session token. */
  url: string;
  wsUrl: string;
  token: string;
  port: number;
  /** Starts the script, as the Run button does. */
  run(): Promise<boolean>;
  stop(): void;
  close(): Promise<void>;
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json' };
const MAX_BUFFERED_EVENTS = 20000;
/**
 * The only files a trace directory serves. A directory reported by a connected
 * engine is therefore never a way to read anything else on the machine.
 */
const TRACE_FILE = /^(events\.jsonl|output\.json|frames\/\d+\.jpg|heals\/[\w-]+\/(context\.json|tree\.txt|screenshot\.jpg|response\.json))$/;

function sameToken(given: string | null | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when `child` is inside `parent`. Guards every file the server reads on request. */
function inside(parent: string, child: string): boolean {
  const base = resolve(parent) + sep;
  return resolve(child).startsWith(base);
}

function readTraceSummary(dir: string): TraceSummary | null {
  const file = join(dir, 'events.jsonl');
  if (!existsSync(file)) return null;
  let workflow = '';
  let startedAt = 0;
  let status = 'unfinished';
  let steps = 0;
  let heals = 0;
  let costUsd = 0;
  let durationMs = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"run.started"') && !line.includes('"run.finished"')) continue;
    try {
      const event = JSON.parse(line) as EngineEvent;
      if (event.type === 'run.started') {
        workflow = event.workflow;
        startedAt = event.ts;
      } else if (event.type === 'run.finished') {
        status = event.status;
        steps = event.steps.total;
        heals = event.heals;
        costUsd = event.costUsd;
        durationMs = event.durationMs;
      }
    } catch {
      // A half-written last line is ignored.
    }
  }
  if (!workflow) return null;
  return { id: basename(dir), workflow, startedAt, status, steps, heals, costUsd, durationMs };
}

/**
 * The debugger: a local process that serves the UI and relays messages between the
 * UI and the engine. It never touches the automated page itself.
 *
 * It is a remote control for a browser that may be logged in to something, so it
 * binds to 127.0.0.1 only and every WebSocket and API call needs the random
 * per-session token.
 */
export async function startDebugger(options: DebuggerOptions = {}): Promise<DebuggerHandle> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const token = randomBytes(24).toString('hex');
  const uiDir = join(dirname(fileURLToPath(import.meta.url)), 'ui');
  const traceRoots = (options.traceRoots ?? [join(cwd, BRAND.dir, 'traces')]).map((dir) => resolve(dir));
  const cacheDirs = (options.cacheDirs ?? [join(cwd, BRAND.dir)]).map((dir) => resolve(dir));
  /** Trace directories by id. Filled from the configured roots and from runs seen live. */
  const traceDirs = new Map<string, string>();
  const cacheFiles = new Set<string>();

  const uis = new Set<WebSocket>();
  let engine: WebSocket | null = null;
  let child: ChildProcess | null = null;
  let events: EngineEvent[] = [];
  let lastFrame: Buffer | null = null;
  let chaosRunning = false;
  let chaosStop = false;
  let starting = false;
  let port = 0;

  const session = (): SessionInfo => ({
    title: BRAND.title,
    script: options.script ?? null,
    cwd,
    running: child !== null || starting,
    engineConnected: engine !== null,
    chaosAvailable: options.chaos !== undefined,
    chaosRunning,
    healing: { available: !!process.env.GEMINI_API_KEY || !!options.env?.GEMINI_API_KEY, reason: process.env.GEMINI_API_KEY || options.env?.GEMINI_API_KEY ? null : 'GEMINI_API_KEY is not set' },
  });
  const sendServer = (socket: WebSocket, message: ServerMessage) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ kind: 'server', message }));
  };
  const broadcast = (message: ServerMessage) => {
    for (const ui of uis) sendServer(ui, message);
  };
  const broadcastSession = () => broadcast({ type: 'session', session: session() });

  // ------------------------------------------------------------------ script process

  const stop = () => {
    if (child && !child.killed) child.kill('SIGTERM');
  };

  const run = async (): Promise<boolean> => {
    if (!options.script) {
      broadcast({ type: 'error', message: 'No script was given to the debugger.' });
      return false;
    }
    // `starting` covers the wait below: two quick clicks on Run must not start two scripts.
    if (child || starting) return false;
    starting = true;
    try {
      await options.beforeRun?.();
    } catch (error) {
      starting = false;
      broadcast({ type: 'error', message: `Preparing the run failed: ${String((error as Error).message)}` });
      return false;
    }
    events = [];
    lastFrame = null;
    broadcast({ type: 'reset' });
    const [command, ...prefix] = options.exec ?? [process.execPath];
    const scriptPath = resolve(cwd, options.script);
    const spawned = spawn(command!, [...prefix, scriptPath, ...(options.scriptArgs ?? [])], {
      cwd,
      env: { ...process.env, ...options.env, [envName('DEBUGGER_URL')]: `ws://127.0.0.1:${port}${WS_PATH}`, [envName('DEBUGGER_TOKEN')]: token, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = spawned;
    starting = false;
    const relay = (stream: 'stdout' | 'stderr') => {
      let pending = '';
      spawned[stream]?.setEncoding('utf8');
      spawned[stream]?.on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) broadcast({ type: 'stdio', stream, line: line.slice(0, 2000) });
      });
      spawned[stream]?.on('end', () => {
        if (pending) broadcast({ type: 'stdio', stream, line: pending.slice(0, 2000) });
      });
    };
    relay('stdout');
    relay('stderr');
    spawned.on('error', (error) => {
      broadcast({ type: 'error', message: `The script could not be started: ${error.message}` });
    });
    spawned.on('exit', (code, signal) => {
      if (child === spawned) child = null;
      broadcast({ type: 'exit', code, signal });
      broadcastSession();
    });
    broadcastSession();
    return true;
  };

  // ------------------------------------------------------------------ HTTP

  const json = (response: ServerResponse, value: unknown, status = 200) => {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    response.end(JSON.stringify(value));
  };

  const hostAllowed = (request: IncomingMessage): boolean => {
    // Only the loopback names are accepted, which stops DNS-rebinding pages from reaching the API.
    const host = request.headers.host ?? '';
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  };
  const originAllowed = (request: IncomingMessage): boolean => {
    const origin = request.headers.origin;
    if (!origin) return true; // The engine's own client and same-origin GETs send none.
    return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
  };

  const refreshTraces = () => {
    for (const root of traceRoots) {
      let names: string[] = [];
      try {
        names = readdirSync(root);
      } catch {
        continue;
      }
      for (const name of names) {
        const dir = join(root, name);
        try {
          if (statSync(dir).isDirectory()) traceDirs.set(name, dir);
        } catch {
          // Removed while listing.
        }
      }
    }
  };

  const listCaches = () => {
    const files = new Set(cacheFiles);
    for (const dir of cacheDirs) {
      try {
        for (const name of readdirSync(dir)) if (name.endsWith('.json')) files.add(join(dir, name));
      } catch {
        // No cache directory yet.
      }
    }
    const out: Array<{ file: string; data: unknown }> = [];
    for (const file of files) {
      try {
        const parsed = CacheFile.safeParse(JSON.parse(readFileSync(file, 'utf8')));
        if (parsed.success) out.push({ file, data: parsed.data });
      } catch {
        // Not a cache file.
      }
    }
    return out.sort((a, b) => a.file.localeCompare(b.file));
  };

  const api = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const given = request.headers[`x-${BRAND.name}-token`] ?? url.searchParams.get(TOKEN_PARAM);
    if (!sameToken(typeof given === 'string' ? given : null, token)) return json(response, { error: 'missing or wrong token' }, 401);
    if (!originAllowed(request)) return json(response, { error: 'cross-origin requests are not accepted' }, 403);
    const path = url.pathname;

    if (path === '/api/session') return json(response, session());

    if (path === '/api/traces') {
      refreshTraces();
      const list = Array.from(traceDirs.values())
        .map(readTraceSummary)
        .filter((item): item is TraceSummary => item !== null)
        .sort((a, b) => b.startedAt - a.startedAt);
      return json(response, { traces: list });
    }
    const traceMatch = /^\/api\/traces\/([^/]+)\/(events|file)$/.exec(path);
    if (traceMatch) {
      refreshTraces();
      const dir = traceDirs.get(decodeURIComponent(traceMatch[1]!));
      if (!dir) return json(response, { error: 'no such trace' }, 404);
      if (traceMatch[2] === 'events') {
        const file = join(dir, 'events.jsonl');
        if (!existsSync(file)) return json(response, { error: 'the trace has no event log' }, 404);
        const parsed: unknown[] = [];
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line) continue;
          try {
            parsed.push(JSON.parse(line));
          } catch {
            // A half-written last line is ignored.
          }
        }
        return json(response, { id: basename(dir), dir, events: parsed });
      }
      const relative = normalize(url.searchParams.get('path') ?? '').split(sep).join('/');
      const file = join(dir, relative);
      if (!TRACE_FILE.test(relative) || !inside(dir, file) || !existsSync(file) || !statSync(file).isFile()) return json(response, { error: 'no such file' }, 404);
      response.statusCode = 200;
      response.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream');
      response.setHeader('cache-control', 'private, max-age=3600');
      response.end(readFileSync(file));
      return;
    }

    if (path === '/api/cache') {
      if (request.method === 'DELETE') {
        const file = resolve(url.searchParams.get('file') ?? '');
        const key = url.searchParams.get('key') ?? '';
        const what = url.searchParams.get('what') ?? 'heal';
        const known = listCaches().some((item) => item.file === file);
        if (!known) return json(response, { error: 'not a known cache file' }, 404);
        const parsed = CacheFile.safeParse(JSON.parse(readFileSync(file, 'utf8')));
        if (!parsed.success) return json(response, { error: 'the cache file is not valid' }, 400);
        const data = parsed.data;
        let changed = false;
        if (what === 'handler') {
          const before = data.handlers.length;
          data.handlers = data.handlers.filter((handler) => handler.id !== key);
          changed = data.handlers.length !== before;
        } else if (data.steps[key]) {
          if (what === 'entry') {
            delete data.steps[key];
            changed = true;
          } else if (data.steps[key]!.heal) {
            data.steps[key]!.history.push({ at: new Date().toISOString(), event: 'deleted', from: null, to: data.steps[key]!.heal!.locator, model: null, costUsd: null });
            data.steps[key]!.heal = null;
            changed = true;
          }
        }
        if (changed) {
          const { writeFileSync, renameSync } = await import('node:fs');
          const temp = `${file}.${process.pid}.tmp`;
          writeFileSync(temp, stableStringify(data));
          renameSync(temp, file);
        }
        return json(response, { ok: changed });
      }
      return json(response, { caches: listCaches() });
    }

    if (path === '/api/chaos/latest') return json(response, { scoreboard: options.chaos?.latest() ?? null });

    return json(response, { error: 'unknown endpoint' }, 404);
  };

  const http: Server = createServer((request, response) => {
    void (async () => {
      if (!hostAllowed(request)) {
        response.statusCode = 403;
        response.end('forbidden');
        return;
      }
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
      response.setHeader('x-content-type-options', 'nosniff');
      response.setHeader('referrer-policy', 'no-referrer');
      if (url.pathname.startsWith('/api/')) return api(request, response, url);
      // Static UI. Nothing here is secret: the token is only in the URL the user opens.
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = join(uiDir, normalize(name));
      if (!inside(uiDir, file) || !existsSync(file) || !statSync(file).isFile()) {
        response.statusCode = 404;
        response.end('not found');
        return;
      }
      response.statusCode = 200;
      response.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream');
      response.setHeader('cache-control', 'no-cache');
      if (name === 'index.html') response.setHeader('content-security-policy', "default-src 'self'; img-src 'self' blob: data:; font-src data:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'");
      response.end(readFileSync(file));
    })().catch((error: unknown) => {
      response.statusCode = 500;
      response.end(String(error));
    });
  });

  // ------------------------------------------------------------------ WebSocket

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  http.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    const role = url.searchParams.get(ROLE_PARAM);
    if (url.pathname !== WS_PATH || !hostAllowed(request) || !originAllowed(request) || !sameToken(url.searchParams.get(TOKEN_PARAM), token) || (role !== 'engine' && role !== 'ui')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      if (role === 'engine') attachEngine(ws);
      else attachUi(ws);
    });
  });

  const attachEngine = (ws: WebSocket) => {
    engine?.close(1000, 'replaced by a new run');
    engine = ws;
    broadcastSession();
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        // A screencast frame: pass it on untouched and remember the latest for late joiners.
        lastFrame = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
        for (const ui of uis) if (ui.readyState === ui.OPEN && ui.bufferedAmount < 8 * 1024 * 1024) ui.send(lastFrame, { binary: true });
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      const parsed = WireMessage.safeParse(message);
      if (!parsed.success || parsed.data.kind !== 'event') return;
      const event = parsed.data.event;
      if (event.type === 'run.started') {
        events = [];
        lastFrame = null;
        broadcast({ type: 'reset' });
        // What a connected engine reports is checked before it is trusted: a trace
        // directory has an event log, and a cache file is a .json file.
        if (event.traceDir && existsSync(join(event.traceDir, 'events.jsonl'))) traceDirs.set(basename(event.traceDir), resolve(event.traceDir));
        if (event.cacheFile && extname(event.cacheFile) === '.json') cacheFiles.add(resolve(event.cacheFile));
      }
      if (events.length < MAX_BUFFERED_EVENTS) events.push(event);
      const text = JSON.stringify({ kind: 'event', event });
      for (const ui of uis) if (ui.readyState === ui.OPEN) ui.send(text);
    });
    ws.on('close', () => {
      if (engine === ws) engine = null;
      broadcastSession();
    });
    ws.on('error', () => undefined);
  };

  const attachUi = (ws: WebSocket) => {
    uis.add(ws);
    ws.send(JSON.stringify({ kind: 'hello', v: PROTOCOL_VERSION, role: 'ui' }));
    sendServer(ws, { type: 'session', session: session() });
    for (const event of events) ws.send(JSON.stringify({ kind: 'event', event }));
    if (lastFrame) ws.send(lastFrame, { binary: true });
    const latest = options.chaos?.latest();
    if (latest) sendServer(ws, { type: 'scoreboard', scoreboard: latest });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      const parsed = WireMessage.safeParse(message);
      if (!parsed.success) return;
      if (parsed.data.kind === 'control') {
        // Controls go to the engine, which alone decides whether to act on them.
        if (engine && engine.readyState === engine.OPEN) engine.send(JSON.stringify({ kind: 'control', control: parsed.data.control }));
        else if (!isInputControl(parsed.data.control)) sendServer(ws, { type: 'error', message: 'No run is connected.' });
        return;
      }
      if (parsed.data.kind !== 'command') return;
      const command = parsed.data.command;
      if (command.type === 'run') void run();
      else if (command.type === 'stop') stop();
      else if (command.type === 'chaos.stop') chaosStop = true;
      else if (command.type === 'chaos.run') {
        if (!options.chaos) return sendServer(ws, { type: 'error', message: 'The chaos suite is not available in this session.' });
        if (chaosRunning) return;
        chaosRunning = true;
        chaosStop = false;
        broadcastSession();
        options.chaos
          .run({ scenarios: command.scenarios, seeds: command.seeds }, (scoreboard) => broadcast({ type: 'scoreboard', scoreboard }), () => chaosStop)
          .catch((error: unknown) => broadcast({ type: 'error', message: `The chaos suite failed: ${String((error as Error).message ?? error)}` }))
          .finally(() => {
            chaosRunning = false;
            broadcastSession();
          });
      }
    });
    ws.on('close', () => uis.delete(ws));
    ws.on('error', () => undefined);
  };

  await new Promise<void>((resolvePromise, reject) => {
    http.once('error', reject);
    // Loopback only. This server is a remote control for a browser.
    http.listen(options.port ?? 0, '127.0.0.1', resolvePromise);
  });
  port = (http.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/?${TOKEN_PARAM}=${token}`,
    wsUrl: `ws://127.0.0.1:${port}${WS_PATH}`,
    token,
    port,
    run,
    stop,
    close: async () => {
      stop();
      for (const ws of [...uis, ...(engine ? [engine] : [])]) ws.close(1001);
      sockets.close();
      http.closeAllConnections?.();
      await new Promise<void>((done) => http.close(() => done()));
    },
  };
}
