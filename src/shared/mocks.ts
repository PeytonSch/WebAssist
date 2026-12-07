/**
 * Mock endpoints: canned responses that Debug Hub serves instead of the real backend, either by
 * answering the browser's request inside Chrome or from its own mock server. Shared by the hub
 * and the UI, so the Mocks screen checks and tests definitions exactly as the hub will.
 */

export const MOCK_METHODS = ['ANY', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type MockMethod = (typeof MOCK_METHODS)[number];

export interface MockHeader {
  name: string;
  value: string;
}

export interface MockEndpoint {
  /** Stable across edits; used to link timeline events to the mock that answered them. */
  id: string;
  enabled: boolean;
  /** Optional label shown in the timeline. */
  name: string;
  method: MockMethod;
  /**
   * `/api/users/:id`, `/api/files/*`, or a full URL (`https://api.example.com/v1/*`) to match one
   * origin only. Query strings are ignored unless the pattern has one, which must then be present.
   */
  path: string;
  status: number;
  headers: MockHeader[];
  /** Text sent as-is, after `{{params.x}}`, `{{query.x}}`, `{{method}}`, `{{path}}` are filled in. */
  body: string;
  /** Wait this long before answering, to try out loading states. */
  delayMs: number;
}

export interface MockFile {
  mocks: MockEndpoint[];
}

export interface MockError {
  /** e.g. "2.path"; the index is the mock's position in the list as sent. */
  path: string;
  message: string;
}

export const STATUS_TEXT: Record<number, string> = {
  200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found',
  304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 409: 'Conflict', 422: 'Unprocessable Entity', 429: 'Too Many Requests',
  500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
};

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

export function newMockId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function blankMock(): MockEndpoint {
  return {
    id: newMockId(),
    enabled: true,
    name: '',
    method: 'GET',
    path: '',
    status: 200,
    headers: [{ name: 'Content-Type', value: 'application/json' }],
    body: '',
    delayMs: 0,
  };
}

/**
 * Checks mocks sent from the Mocks screen (or read from the file) and returns complete ones.
 * Unknown keys are kept, so fields added by hand or a newer version survive a save.
 */
export function validateMocks(input: unknown): { mocks: MockEndpoint[]; errors: MockError[] } {
  const errors: MockError[] = [];
  const list = isObj(input) && Array.isArray(input.mocks) ? input.mocks : Array.isArray(input) ? input : null;
  if (!list) return { mocks: [], errors: [{ path: '', message: 'Expected a list of mocks' }] };
  const seen = new Set<string>();
  const mocks = list.map((raw: unknown, i: number): MockEndpoint => {
    const m = isObj(raw) ? raw : {};
    const err = (key: string, message: string) => errors.push({ path: `${i}.${key}`, message });
    let id = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : newMockId();
    if (seen.has(id)) id = newMockId();
    seen.add(id);

    const method = String(m.method ?? 'GET').trim().toUpperCase() as MockMethod;
    if (!MOCK_METHODS.includes(method)) err('method', `Method must be one of ${MOCK_METHODS.join(', ')}`);

    const path = typeof m.path === 'string' ? m.path.trim() : '';
    const pathProblem = checkPattern(path);
    if (pathProblem) err('path', pathProblem);

    const status = typeof m.status === 'string' && m.status.trim() ? Number(m.status) : m.status ?? 200;
    if (!Number.isInteger(status) || status < 100 || status > 599) err('status', 'Status must be a whole number from 100 to 599');

    const delayMs = typeof m.delayMs === 'string' ? (m.delayMs.trim() ? Number(m.delayMs) : 0) : m.delayMs ?? 0;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 120_000) err('delayMs', 'Delay must be a whole number from 0 to 120,000 ms');

    const headers: MockHeader[] = [];
    if (m.headers !== undefined && !Array.isArray(m.headers) && !isObj(m.headers)) err('headers', 'Headers must be a list');
    // A plain { "Name": "value" } object is accepted too, as it is the natural thing to write by hand.
    const rawHeaders = Array.isArray(m.headers) ? m.headers : isObj(m.headers) ? Object.entries(m.headers).map(([name, value]) => ({ name, value })) : [];
    rawHeaders.forEach((h: any, j: number) => {
      const name = String(h?.name ?? '').trim();
      const value = String(h?.value ?? '');
      if (!name && !value.trim()) return;
      if (!HEADER_NAME.test(name)) err(`headers.${j}`, `“${name}” is not a valid header name`);
      else if (/[\r\n]/.test(value)) err(`headers.${j}`, 'Header values cannot contain line breaks');
      headers.push({ name, value });
    });

    if (m.body !== undefined && typeof m.body !== 'string') err('body', 'Body must be text');

    return {
      ...m,
      id,
      enabled: m.enabled !== false,
      name: typeof m.name === 'string' ? m.name.trim() : '',
      method,
      path,
      status: Number.isInteger(status) ? status : 200,
      headers,
      body: typeof m.body === 'string' ? m.body : '',
      delayMs: Number.isInteger(delayMs) ? delayMs : 0,
    };
  });
  return { mocks, errors };
}

function checkPattern(path: string): string | null {
  if (!path) return 'Path is required';
  if (/^https?:\/\//i.test(path)) {
    try {
      new URL(path.replace(/\*/g, 'x').replace(/:[A-Za-z_]\w*/g, 'x'));
      return null;
    } catch {
      return 'Not a valid URL';
    }
  }
  if (!path.startsWith('/')) return 'Path must start with / (or be a full http:// URL)';
  if (/\s/.test(path)) return 'Path cannot contain spaces';
  return null;
}

// ── Matching ────────────────────────────────────────────

export interface CompiledMock {
  mock: MockEndpoint;
  /** Matches the origin when the pattern is a full URL; null matches any origin. */
  origin: string | null;
  regex: RegExp;
  /** For each capture group in order: a `:name` parameter, or null for a `*`. */
  groups: (string | null)[];
  query: [string, string][];
  /** A Chrome DevTools Fetch.RequestPattern urlPattern that covers every URL this mock can match. */
  urlPattern: string;
}

export interface MockMatch {
  mock: MockEndpoint;
  params: Record<string, string>;
  query: Record<string, string>;
}

const escapeRe = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

export function compileMock(mock: MockEndpoint): CompiledMock {
  let pattern = mock.path;
  let origin: string | null = null;
  const full = /^(https?:\/\/[^/?#]+)(.*)$/i.exec(pattern);
  if (full) {
    origin = full[1].toLowerCase();
    pattern = full[2] || '/';
  }
  const q = pattern.indexOf('?');
  const query: [string, string][] = q === -1 ? [] : [...new URLSearchParams(pattern.slice(q + 1))];
  if (q !== -1) pattern = pattern.slice(0, q);

  const groups: (string | null)[] = [];
  // `*` matches anything, slashes included; `:name` matches one path segment.
  const source = pattern
    .split(/(\*|:[A-Za-z_]\w*)/)
    .map((part) => {
      if (part === '*') {
        groups.push(null);
        return '(.*)';
      }
      if (/^:[A-Za-z_]\w*$/.test(part)) {
        groups.push(part.slice(1));
        return '([^/]+)';
      }
      return escapeRe(part);
    })
    .join('');
  // A trailing slash is optional, as most servers treat /users and /users/ the same.
  const regex = new RegExp(`^${source.replace(/\/$/, '')}/?$`);
  const wild = pattern.replace(/:[A-Za-z_]\w*/g, '*').replace(/[?\\]/g, (c) => `\\${c}`);
  const urlPattern = (origin ? origin : '*') + wild + '*';
  return { mock, origin, regex, groups, query, urlPattern };
}

export function compileMocks(mocks: MockEndpoint[]): CompiledMock[] {
  return mocks.filter((m) => m.enabled && m.path).map(compileMock);
}

/** The first enabled mock that answers this request, in list order. */
export function findMock(compiled: CompiledMock[], method: string, url: string): MockMatch | null {
  let u: URL;
  try {
    u = new URL(url, 'http://localhost');
  } catch {
    return null;
  }
  const m = method.toUpperCase();
  let pathname = u.pathname;
  try {
    pathname = decodeURI(pathname);
  } catch {
    /* keep it encoded */
  }
  for (const c of compiled) {
    if (c.mock.method !== 'ANY' && c.mock.method !== m && !(c.mock.method === 'GET' && m === 'HEAD')) continue;
    if (c.origin && c.origin !== u.origin.toLowerCase()) continue;
    const hit = c.regex.exec(pathname);
    if (!hit) continue;
    if (!c.query.every(([k, v]) => u.searchParams.get(k) === v)) continue;
    const params: Record<string, string> = {};
    let wildcard = 0;
    c.groups.forEach((name, i) => {
      params[name ?? String(wildcard++)] = hit[i + 1] ?? '';
    });
    return { mock: c.mock, params, query: Object.fromEntries(u.searchParams) };
  }
  return null;
}

// ── Responses ───────────────────────────────────────────

export interface MockResponse {
  status: number;
  statusText: string;
  headers: MockHeader[];
  body: string;
}

/** Fills `{{params.id}}`, `{{query.page}}`, `{{method}}` and `{{path}}` in the body. */
export function renderBody(body: string, match: MockMatch, method: string, url: string): string {
  let path = url;
  try {
    path = new URL(url, 'http://localhost').pathname;
  } catch {
    /* keep the raw URL */
  }
  return body.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key: string) => {
    if (key === 'method') return method.toUpperCase();
    if (key === 'path') return path;
    const [scope, name] = key.split('.', 2);
    if (scope === 'params' && name in match.params) return match.params[name];
    if (scope === 'query' && name in match.query) return match.query[name];
    return whole;
  });
}

export function mockResponse(match: MockMatch, method: string, url: string): MockResponse {
  const m = match.mock;
  const headers = m.headers.filter((h) => h.name);
  return {
    status: m.status,
    statusText: STATUS_TEXT[m.status] ?? '',
    headers,
    body: renderBody(m.body, match, method, url),
  };
}

export function mockLabel(m: MockEndpoint): string {
  return m.name || `${m.method === 'ANY' ? '' : m.method + ' '}${m.path}`;
}
