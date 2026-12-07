import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { findMock, mockLabel, mockResponse, validateMocks, type CompiledMock, type MockEndpoint, type MockHeader } from '../shared/mocks';
import type { HubEvent } from '../shared/types';
import { forgiveBackslashes } from './config';
import { BIND_HOST } from './http';
import { makeEvent, redactHeaders, truncateText } from './normalize';

export const MOCKS_FILE_NAME = 'debug-hub.mocks.json';

/** Mocks are kept beside the settings file, so a project can commit both together. */
export function mocksFileFor(configFile: string): string {
  return join(dirname(configFile), MOCKS_FILE_NAME);
}

export interface LoadedMocks {
  mocks: MockEndpoint[];
  /** Set when the file exists but could not be read; saving replaces it. */
  error: string | null;
}

export function loadMocks(file: string): LoadedMocks {
  if (!existsSync(file)) return { mocks: [], error: null };
  try {
    const raw = JSON.parse(forgiveBackslashes(readFileSync(file, 'utf8')));
    const { mocks, errors } = validateMocks(raw);
    // Bad entries are loaded as they are, so the Mocks screen can show what to fix; they cannot
    // match anything until a path is valid.
    return { mocks, error: errors.length ? `${errors.length} problem${errors.length === 1 ? '' : 's'} in ${file}: ${errors[0].message}` : null };
  } catch (err) {
    return { mocks: [], error: `Could not read ${file}: ${(err as Error).message}` };
  }
}

export function saveMocks(file: string, mocks: MockEndpoint[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ mocks }, null, 2) + '\n');
  renameSync(tmp, file);
}

/** Header names in any case; the first match wins. */
export function getHeader(headers: MockHeader[] | Record<string, unknown> | undefined, name: string): string | undefined {
  const want = name.toLowerCase();
  if (Array.isArray(headers)) return headers.find((h) => h.name.toLowerCase() === want)?.value;
  for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() === want) return String(v);
  return undefined;
}

/**
 * Mocks are for development, so a page on another origin may always read them: the request's
 * Origin is echoed back unless the mock sets its own CORS headers.
 */
export function withCors(headers: MockHeader[], requestHeaders: Record<string, unknown>): MockHeader[] {
  const origin = getHeader(requestHeaders, 'origin');
  if (!origin || getHeader(headers, 'access-control-allow-origin') !== undefined) return headers;
  return [
    ...headers,
    { name: 'Access-Control-Allow-Origin', value: origin },
    { name: 'Access-Control-Allow-Credentials', value: 'true' },
    { name: 'Access-Control-Expose-Headers', value: '*' },
    { name: 'Vary', value: 'Origin' },
  ];
}

/** The answer to a CORS preflight for a request a mock will answer. */
export function preflightHeaders(requestHeaders: Record<string, unknown>): MockHeader[] {
  return [
    { name: 'Access-Control-Allow-Origin', value: getHeader(requestHeaders, 'origin') ?? '*' },
    { name: 'Access-Control-Allow-Credentials', value: 'true' },
    { name: 'Access-Control-Allow-Methods', value: getHeader(requestHeaders, 'access-control-request-method') ?? '*' },
    { name: 'Access-Control-Allow-Headers', value: getHeader(requestHeaders, 'access-control-request-headers') ?? '*' },
    { name: 'Access-Control-Max-Age', value: '600' },
    { name: 'Vary', value: 'Origin' },
  ];
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface MockServerOptions {
  port: number;
  mocks: () => CompiledMock[];
  emit: (ev: HubEvent) => void;
  redact: string[];
  maxBodyBytes: number;
  onState: () => void;
}

/**
 * A small HTTP server on its own port that answers from the mocks, for clients that are not the
 * debugged Chrome: a dev proxy target, a backend calling a service that is not ready, curl.
 * Bound to 127.0.0.1 only. Requests that no mock answers get a 404 that says so.
 */
export class MockServer {
  state: 'starting' | 'listening' | 'failed' | 'stopped' = 'starting';
  error: string | null = null;
  private server: Server | null = null;

  constructor(private opts: MockServerOptions) {}

  start(): void {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    server.once('error', (err: NodeJS.ErrnoException) => {
      this.state = 'failed';
      this.error = err.code === 'EADDRINUSE' ? `Port ${this.opts.port} is already in use` : err.message;
      this.opts.onState();
    });
    server.listen(this.opts.port, BIND_HOST, () => {
      this.state = 'listening';
      this.opts.onState();
    });
  }

  stop(): Promise<void> {
    this.state = 'stopped';
    const server = this.server;
    this.server = null;
    if (!server?.listening) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = (req.method ?? 'GET').toUpperCase();
    const url = `http://${req.headers.host ?? `127.0.0.1:${this.opts.port}`}${req.url ?? '/'}`;
    const reqBody = await readAll(req);
    const reqHeaders = req.headers as Record<string, unknown>;

    if (method === 'OPTIONS' && req.headers['access-control-request-method']) {
      const wanted = String(req.headers['access-control-request-method']);
      if (findMock(this.opts.mocks(), wanted, url)) {
        res.writeHead(204, toNodeHeaders(preflightHeaders(reqHeaders)));
        res.end();
        return;
      }
    }

    const match = findMock(this.opts.mocks(), method, url);
    let status: number;
    let body: string;
    let headers: MockHeader[];
    if (match) {
      const r = mockResponse(match, method, url);
      if (match.mock.delayMs) await sleep(match.mock.delayMs);
      status = r.status;
      body = r.body;
      headers = withCors(r.headers, reqHeaders);
    } else {
      status = 404;
      body = JSON.stringify({ error: `No mock matches ${method} ${req.url ?? '/'}` });
      headers = withCors([{ name: 'Content-Type', value: 'application/json' }], reqHeaders);
    }
    try {
      res.writeHead(status, toNodeHeaders(headers));
      res.end(method === 'HEAD' || status === 204 || status === 304 ? undefined : body);
    } catch (err) {
      res.destroy(err as Error);
    }

    const path = req.url ?? '/';
    const reqText = reqBody.length ? truncateText(reqBody.toString('utf8'), this.opts.maxBodyBytes) : null;
    const resText = truncateText(body, this.opts.maxBodyBytes);
    this.opts.emit(
      makeEvent({
        tsMs: started,
        source: 'hub',
        kind: 'request',
        level: match ? (status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info') : 'warn',
        summary: `${method} ${path} → ${status}${match ? ` · mock “${mockLabel(match.mock)}”` : ' · no mock matched'}`,
        data: {
          method,
          url,
          path,
          status,
          durationMs: Date.now() - started,
          mock: match ? { id: match.mock.id, name: mockLabel(match.mock), via: 'server' } : null,
          headers: redactHeaders(reqHeaders, this.opts.redact),
          ...(reqText && { requestBody: reqText.text }),
          responseHeaders: Object.fromEntries(headers.map((h) => [h.name, h.value])),
          body: resText.text,
          bodyBytes: resText.bytes,
          bodyTruncated: resText.truncated,
        },
      }),
    );
  }
}

function toNodeHeaders(headers: MockHeader[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const { name, value } of headers) {
    const key = Object.keys(out).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name;
    const prev = out[key];
    out[key] = prev === undefined ? value : [...(Array.isArray(prev) ? prev : [prev]), value];
  }
  return out;
}

function readAll(req: IncomingMessage, limit = 8 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.concat(chunks)));
  });
}
