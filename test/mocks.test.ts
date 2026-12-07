import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, validateConfig } from '../src/server/config';
import { Hub } from '../src/server/hub';
import { startServer } from '../src/server/http';
import { loadMocks, MockServer, saveMocks, withCors } from '../src/server/mocks';
import { blankMock, compileMock, compileMocks, findMock, mockResponse, validateMocks, type MockEndpoint } from '../src/shared/mocks';
import type { HubEvent } from '../src/shared/types';

const mock = (over: Partial<MockEndpoint>): MockEndpoint => ({ ...blankMock(), ...over });

describe('mock matching', () => {
  const list = compileMocks([
    mock({ id: 'off', enabled: false, path: '/api/users/1', status: 418 }),
    mock({ id: 'one', path: '/api/users/:id', body: '{"id":"{{params.id}}","q":"{{query.x}}"}' }),
    mock({ id: 'post', method: 'POST', path: '/api/users', status: 201 }),
    mock({ id: 'files', method: 'ANY', path: '/files/*' }),
    mock({ id: 'remote', path: 'https://api.example.com/v1/:thing' }),
    mock({ id: 'query', path: '/search?type=user' }),
  ]);
  const hit = (method: string, url: string) => findMock(list, method, url)?.mock.id ?? null;

  it('matches :params and fills them into the body', () => {
    const m = findMock(list, 'GET', 'http://localhost:5173/api/users/42?x=y')!;
    expect(m.mock.id).toBe('one');
    expect(m.params).toEqual({ id: '42' });
    expect(mockResponse(m, 'GET', 'http://localhost:5173/api/users/42?x=y').body).toBe('{"id":"42","q":"y"}');
  });
  it('skips mocks that are turned off, and respects the method', () => {
    expect(hit('GET', '/api/users/1')).toBe('one');
    expect(hit('POST', '/api/users')).toBe('post');
    expect(hit('GET', '/api/users')).toBeNull();
    expect(hit('HEAD', '/api/users/7')).toBe('one');
  });
  it('treats a trailing slash as optional, and * as anything', () => {
    expect(hit('POST', '/api/users/')).toBe('post');
    expect(hit('DELETE', '/files/a/b/c.txt')).toBe('files');
    expect(findMock(list, 'GET', '/files/a/b')!.params).toEqual({ 0: 'a/b' });
  });
  it('limits full-URL patterns to their origin', () => {
    expect(hit('GET', 'https://api.example.com/v1/orders')).toBe('remote');
    expect(hit('GET', 'https://other.example.com/v1/orders')).toBeNull();
  });
  it('requires query parameters written in the pattern', () => {
    expect(hit('GET', '/search?q=a&type=user')).toBe('query');
    expect(hit('GET', '/search?q=a')).toBeNull();
  });
  it('gives Chrome a URL pattern that covers every URL the mock matches', () => {
    expect(compileMock(mock({ path: '/api/users/:id' })).urlPattern).toBe('*/api/users/**');
    expect(compileMock(mock({ path: 'https://api.example.com/v1/*' })).urlPattern).toBe('https://api.example.com/v1/**');
  });
});

describe('validateMocks', () => {
  it('fills defaults, keeps unknown keys, and accepts headers written as an object', () => {
    const { mocks, errors } = validateMocks({ mocks: [{ path: '/a', headers: { 'X-Test': '1' }, note: 'mine' }] });
    expect(errors).toEqual([]);
    expect(mocks[0]).toMatchObject({ method: 'GET', status: 200, enabled: true, body: '', delayMs: 0, note: 'mine', headers: [{ name: 'X-Test', value: '1' }] });
    expect(mocks[0].id).toBeTruthy();
  });
  it('reports problems by position and field', () => {
    const { errors } = validateMocks({ mocks: [{ path: '/ok' }, { path: 'nope', status: 700, method: 'FETCH', headers: [{ name: 'Bad Name', value: 'x' }] }] });
    expect(errors.map((e) => e.path).sort()).toEqual(['1.headers.0', '1.method', '1.path', '1.status']);
  });
  it('drops blank header rows and gives duplicate ids new ones', () => {
    const { mocks } = validateMocks({ mocks: [{ id: 'a', path: '/a', headers: [{ name: '', value: '' }] }, { id: 'a', path: '/b' }] });
    expect(mocks[0].headers).toEqual([]);
    expect(mocks[1].id).not.toBe('a');
  });
});

describe('mock settings', () => {
  it('rejects a mock server port that clashes with the hub or Chrome', () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.mocks.port = cfg.port;
    expect(validateConfig(cfg).errors.map((e) => e.path)).toEqual(['mocks.port']);
    cfg.mocks.port = cfg.chrome.port;
    expect(validateConfig(cfg).errors.map((e) => e.path)).toEqual(['mocks.port']);
    cfg.mocks.port = 0;
    expect(validateConfig(cfg).errors).toEqual([]);
  });
});

describe('MockServer', () => {
  let server: MockServer | null = null;
  afterEach(async () => {
    await server?.stop();
    server = null;
  });

  const start = async (mocks: MockEndpoint[]) => {
    const events: HubEvent[] = [];
    // Port 0 picks a free one; the real port is read back from the listening socket.
    server = new MockServer({ port: 0, mocks: () => compileMocks(mocks), emit: (e) => events.push(e), redact: ['authorization'], maxBodyBytes: 1024, onState: () => undefined });
    server.start();
    for (let i = 0; i < 100 && server.state !== 'listening'; i++) await new Promise((r) => setTimeout(r, 10));
    const port = ((server as any).server.address() as AddressInfo).port;
    return { base: `http://127.0.0.1:${port}`, events };
  };

  it('answers with the mock, records the exchange, and 404s anything else', async () => {
    const { base, events } = await start([
      mock({ path: '/api/users/:id', status: 404, headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Set-Cookie', value: 'a=1' }, { name: 'Set-Cookie', value: 'b=2' }], body: '{"missing":"{{params.id}}"}' }),
    ]);
    const res = await fetch(`${base}/api/users/9`, { headers: { authorization: 'secret' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await res.json()).toEqual({ missing: '9' });

    const miss = await fetch(`${base}/nothing`);
    expect(miss.status).toBe(404);
    expect((await miss.json()).error).toMatch(/No mock matches GET \/nothing/);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ source: 'hub', kind: 'request', data: { status: 404, mock: { via: 'server' }, headers: { authorization: '[redacted]' } } });
    expect(events[1].data.mock).toBeNull();
  });

  it('lets pages on other origins call it, preflight included', async () => {
    const { base } = await start([mock({ method: 'PUT', path: '/api/x', status: 204 })]);
    const pre = await fetch(`${base}/api/x`, { method: 'OPTIONS', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'PUT' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(pre.headers.get('access-control-allow-methods')).toBe('PUT');
    const res = await fetch(`${base}/api/x`, { method: 'PUT', headers: { origin: 'http://localhost:5173' } });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
  });

  it('waits for the delay before answering', async () => {
    const { base } = await start([mock({ path: '/slow', delayMs: 150 })]);
    const t = Date.now();
    await (await fetch(`${base}/slow`)).text();
    expect(Date.now() - t).toBeGreaterThanOrEqual(140);
  });

  it('leaves CORS headers alone when the mock sets them', () => {
    const own = [{ name: 'Access-Control-Allow-Origin', value: '*' }];
    expect(withCors(own, { origin: 'http://x' })).toEqual(own);
    expect(withCors([], {})).toEqual([]);
  });
});

describe('mocks API', () => {
  let dir = '';
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('loads the mocks file, validates and saves edits, and applies them at once', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dh-mocks-'));
    const configFile = join(dir, 'debug-hub.config.json');
    const mocksFile = join(dir, 'debug-hub.mocks.json');
    writeFileSync(mocksFile, JSON.stringify({ mocks: [{ id: 'a', path: '/a' }] }));
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.port = 4300 + Math.floor(Math.random() * 500);
    cfg.chrome.enabled = false;
    cfg.sessionsDir = join(dir, 'sessions');
    const hub = new Hub(cfg);
    const server = await startServer(hub, dir, { configFile });
    close = async () => {
      server.close();
      await hub.stop();
    };
    const api = `http://127.0.0.1:${cfg.port}/api/mocks`;

    const got = await (await fetch(api)).json();
    expect(got.file).toBe(mocksFile);
    expect(got.mocks.map((m: MockEndpoint) => m.id)).toEqual(['a']);

    const bad = await fetch(api, { method: 'PUT', body: JSON.stringify({ mocks: [{ path: 'x' }] }) });
    expect(bad.status).toBe(400);
    expect((await bad.json()).errors[0].path).toBe('0.path');

    const ok = await fetch(api, { method: 'PUT', body: JSON.stringify({ mocks: [{ id: 'b', path: '/b', status: 503 }] }) });
    expect(ok.status).toBe(200);
    expect(hub.mocks.map((m) => m.id)).toEqual(['b']);
    expect(JSON.parse(readFileSync(mocksFile, 'utf8')).mocks[0]).toMatchObject({ id: 'b', status: 503 });
    expect(hub.status().collectors.find((c) => c.name === 'Mocks')?.state).toBe('off');
  });

  it('round-trips the file and reports one it cannot read', () => {
    dir = mkdtempSync(join(tmpdir(), 'dh-mocks-'));
    const file = join(dir, 'm.json');
    saveMocks(file, [mock({ id: 'z', path: '/z' })]);
    expect(loadMocks(file).mocks[0].id).toBe('z');
    writeFileSync(file, '{ nope');
    expect(loadMocks(file)).toMatchObject({ mocks: [], error: expect.stringMatching(/Could not read/) });
  });
});
