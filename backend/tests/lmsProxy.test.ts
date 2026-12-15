import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const mocks = vi.hoisted(() => {
  const httpRequest = vi.fn();
  const httpGet = vi.fn();
  const httpsRequest = vi.fn();
  const spawn = vi.fn();
  const config = {
    lms: { upstreamUrl: 'http://127.0.0.1:5007', internalPort: 5007, autostart: true, python: 'python3' },
  };
  return { httpRequest, httpGet, httpsRequest, spawn, config };
});

vi.mock('node:http', () => ({ default: { request: mocks.httpRequest, get: mocks.httpGet } }));
vi.mock('node:https', () => ({ default: { request: mocks.httpsRequest } }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../src/config.js', () => ({ config: mocks.config }));

/**
 * Loads a fresh copy of lmsProxy.ts (its module-level `child` reference resets too) under the given lms
 * config. Call this AFTER configuring mocks.httpRequest/httpGet/httpsRequest/spawn for the test (the
 * beforeEach below resets them beforehand, so setting them up, then loading, is the correct order).
 */
async function loadLmsProxy(overrides: Partial<typeof mocks.config.lms> = {}) {
  Object.assign(mocks.config.lms, { upstreamUrl: 'http://127.0.0.1:5007', internalPort: 5007, autostart: true, python: 'python3' }, overrides);
  vi.resetModules();
  return import('../src/lmsProxy.js');
}

function fakeReq(overrides: Record<string, unknown> = {}) {
  return {
    originalUrl: '/lms/dashboard',
    headers: {},
    method: 'GET',
    protocol: 'http',
    socket: { remoteAddress: '203.0.113.7' },
    on: vi.fn(),
    pipe: vi.fn(),
    ...overrides,
  };
}

function fakeRes() {
  const res: Record<string, unknown> = { headersSent: false, redirect: vi.fn(), writeHead: vi.fn(), destroy: vi.fn() };
  res.status = vi.fn(() => res);
  res.type = vi.fn(() => res);
  res.send = vi.fn(() => res);
  return res;
}

function fakeUpstreamRequest() {
  return { on: vi.fn(), destroy: vi.fn() };
}

/** Makes the next http.get(...) probe behave as if nothing answers on the internal port. */
function mockLmsNotResponding() {
  mocks.httpGet.mockImplementation(() => ({
    on: vi.fn((event: string, handler: (err?: Error) => void) => {
      if (event === 'error') handler(new Error('ECONNREFUSED'));
    }),
  }));
}

/** Makes the next http.get(...) probe behave as if an LMS is already listening on the internal port. */
function mockLmsResponding() {
  mocks.httpGet.mockImplementation((_options: unknown, callback: (res: { resume: () => void }) => void) => {
    callback({ resume: vi.fn() });
    return { on: vi.fn() };
  });
}

function fakeChild() {
  return { stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, on: vi.fn(), kill: vi.fn() };
}

beforeEach(() => {
  mocks.httpRequest.mockReset();
  mocks.httpGet.mockReset();
  mocks.httpsRequest.mockReset();
  mocks.spawn.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('lmsProxy() routing', () => {
  it('calls next() and never touches the upstream for a request outside /lms', async () => {
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({ originalUrl: '/api/health' });
    const res = fakeRes();
    const next = vi.fn();
    lmsProxy(req as unknown as Request, res as unknown as Response, next as NextFunction);
    expect(next).toHaveBeenCalledTimes(1);
    expect(mocks.httpRequest).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('calls next() for a path that merely starts with "/lms" as a substring, like "/lmsx"', async () => {
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({ originalUrl: '/lmsx/whatever' });
    const res = fakeRes();
    const next = vi.fn();
    lmsProxy(req as unknown as Request, res as unknown as Response, next as NextFunction);
    expect(next).toHaveBeenCalledTimes(1);
    expect(mocks.httpRequest).not.toHaveBeenCalled();
  });

  it('redirects a bare "/lms" (no trailing slash) to "/lms/"', async () => {
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({ originalUrl: '/lms' });
    const res = fakeRes();
    const next = vi.fn();
    lmsProxy(req as unknown as Request, res as unknown as Response, next as NextFunction);
    expect(res.redirect).toHaveBeenCalledWith(301, '/lms/');
    expect(next).not.toHaveBeenCalled();
    expect(mocks.httpRequest).not.toHaveBeenCalled();
  });

  it('redirects "/lms?foo=bar" to "/lms/?foo=bar", preserving the query string', async () => {
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({ originalUrl: '/lms?foo=bar' });
    const res = fakeRes();
    lmsProxy(req as unknown as Request, res as unknown as Response, vi.fn() as unknown as NextFunction);
    expect(res.redirect).toHaveBeenCalledWith(301, '/lms/?foo=bar');
  });

  it('proxies a request under "/lms/..." instead of redirecting', async () => {
    mocks.httpRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({ originalUrl: '/lms/dashboard' });
    const res = fakeRes();
    const next = vi.fn();
    lmsProxy(req as unknown as Request, res as unknown as Response, next as NextFunction);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1);
  });
});

describe('lmsProxy() request forwarding', () => {
  it('strips the /lms prefix from the forwarded path and targets the configured upstream host/port', async () => {
    mocks.httpRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy({ upstreamUrl: 'http://127.0.0.1:5007' });
    const req = fakeReq({ originalUrl: '/lms/api/courses?page=2' });
    lmsProxy(req as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const [options] = mocks.httpRequest.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(options).toMatchObject({ host: '127.0.0.1', port: 5007, method: 'GET', path: '/api/courses?page=2' });
  });

  it('strips hop-by-hop request headers before forwarding', async () => {
    mocks.httpRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({
      headers: {
        connection: 'keep-alive',
        'keep-alive': 'timeout=5',
        'proxy-connection': 'keep-alive',
        'transfer-encoding': 'chunked',
        upgrade: 'websocket',
        te: 'trailers',
        trailer: 'X-Checksum',
        cookie: 'session=abc',
        'content-type': 'application/json',
      },
    });
    lmsProxy(req as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const [options] = mocks.httpRequest.mock.calls[0] as [{ headers: Record<string, unknown> }, unknown];
    expect(options.headers).toMatchObject({ cookie: 'session=abc', 'content-type': 'application/json' });
    for (const hopByHop of ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']) {
      expect(options.headers).not.toHaveProperty(hopByHop);
    }
  });

  it('drops a request header whose value is undefined', async () => {
    mocks.httpRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({ headers: { accept: undefined, 'content-type': 'application/json' } });
    lmsProxy(req as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const [options] = mocks.httpRequest.mock.calls[0] as [{ headers: Record<string, unknown> }, unknown];
    expect(options.headers).not.toHaveProperty('accept');
    expect(options.headers).toMatchObject({ 'content-type': 'application/json' });
  });

  it('overrides x-forwarded-for with the real socket address, never trusting a client-supplied one', async () => {
    mocks.httpRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({
      headers: { 'x-forwarded-for': '1.2.3.4 (spoofed)' },
      protocol: 'https',
      socket: { remoteAddress: '198.51.100.9' },
    });
    lmsProxy(req as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const [options] = mocks.httpRequest.mock.calls[0] as [{ headers: Record<string, unknown> }, unknown];
    expect(options.headers).toMatchObject({
      'x-forwarded-for': '198.51.100.9',
      'x-forwarded-proto': 'https',
      'x-forwarded-prefix': '/lms',
    });
  });

  it('uses an empty x-forwarded-for when the socket has no remote address', async () => {
    mocks.httpRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq({ socket: { remoteAddress: undefined } });
    lmsProxy(req as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const [options] = mocks.httpRequest.mock.calls[0] as [{ headers: Record<string, unknown> }, unknown];
    expect(options.headers).toMatchObject({ 'x-forwarded-for': '' });
  });

  it('pipes the incoming request body into the upstream request', async () => {
    const upstream = fakeUpstreamRequest();
    mocks.httpRequest.mockReturnValue(upstream);
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq();
    lmsProxy(req as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    expect(req.pipe).toHaveBeenCalledWith(upstream);
  });

  it('destroys the upstream request when the client aborts the incoming request', async () => {
    const upstream = fakeUpstreamRequest();
    mocks.httpRequest.mockReturnValue(upstream);
    const { lmsProxy } = await loadLmsProxy();
    const req = fakeReq();
    lmsProxy(req as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const abortedHandler = req.on.mock.calls.find(([event]: [string]) => event === 'aborted')?.[1] as () => void;
    abortedHandler();
    expect(upstream.destroy).toHaveBeenCalledTimes(1);
  });

  it('uses https when the configured upstream URL is https, with the default port 443', async () => {
    mocks.httpsRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy({ upstreamUrl: 'https://lms.internal.example' });
    lmsProxy(fakeReq() as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(1);
    expect(mocks.httpRequest).not.toHaveBeenCalled();
    const [options] = mocks.httpsRequest.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(options).toMatchObject({ host: 'lms.internal.example', port: 443 });
  });

  it('defaults to port 80 for a plain http upstream URL with no explicit port', async () => {
    mocks.httpRequest.mockReturnValue(fakeUpstreamRequest());
    const { lmsProxy } = await loadLmsProxy({ upstreamUrl: 'http://lms.internal.example' });
    lmsProxy(fakeReq() as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const [options] = mocks.httpRequest.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(options).toMatchObject({ host: 'lms.internal.example', port: 80 });
  });
});

describe('lmsProxy() upstream response handling', () => {
  it('filters hop-by-hop response headers, forwards the status, and pipes the body to the client', async () => {
    let onResponse: ((res: unknown) => void) | undefined;
    mocks.httpRequest.mockImplementation((_options: unknown, callback: (res: unknown) => void) => {
      onResponse = callback;
      return fakeUpstreamRequest();
    });
    const { lmsProxy } = await loadLmsProxy();
    const res = fakeRes();
    lmsProxy(fakeReq() as unknown as Request, res as unknown as Response, vi.fn() as unknown as NextFunction);

    const upstreamRes = {
      statusCode: 200,
      statusMessage: 'OK',
      headers: { connection: 'keep-alive', 'content-type': 'text/html' },
      pipe: vi.fn(),
    };
    onResponse!(upstreamRes);

    expect(res.writeHead).toHaveBeenCalledWith(200, 'OK', { 'content-type': 'text/html' });
    expect(upstreamRes.pipe).toHaveBeenCalledWith(res);
  });

  it('falls back to a 502 status when the upstream response has none', async () => {
    let onResponse: ((res: unknown) => void) | undefined;
    mocks.httpRequest.mockImplementation((_options: unknown, callback: (res: unknown) => void) => {
      onResponse = callback;
      return fakeUpstreamRequest();
    });
    const { lmsProxy } = await loadLmsProxy();
    const res = fakeRes();
    lmsProxy(fakeReq() as unknown as Request, res as unknown as Response, vi.fn() as unknown as NextFunction);
    onResponse!({ statusCode: undefined, statusMessage: undefined, headers: {}, pipe: vi.fn() });
    expect(res.writeHead).toHaveBeenCalledWith(502, undefined, {});
  });
});

describe('lmsProxy() upstream error handling', () => {
  it('replies with a 502 page when the upstream is unreachable and nothing has been sent yet', async () => {
    const upstream = fakeUpstreamRequest();
    mocks.httpRequest.mockReturnValue(upstream);
    const { lmsProxy } = await loadLmsProxy();
    const res = fakeRes();
    lmsProxy(fakeReq() as unknown as Request, res as unknown as Response, vi.fn() as unknown as NextFunction);

    const errorHandler = upstream.on.mock.calls.find(([event]) => event === 'error')?.[1] as (err: NodeJS.ErrnoException) => void;
    const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    errorHandler(err);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.type).toHaveBeenCalledWith('html');
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('LMS is not running'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('falls back to the error message when the error has no code', async () => {
    const upstream = fakeUpstreamRequest();
    mocks.httpRequest.mockReturnValue(upstream);
    const { lmsProxy } = await loadLmsProxy();
    lmsProxy(fakeReq() as unknown as Request, fakeRes() as unknown as Response, vi.fn() as unknown as NextFunction);
    const errorHandler = upstream.on.mock.calls.find(([event]) => event === 'error')?.[1] as (err: NodeJS.ErrnoException) => void;
    errorHandler(new Error('socket hang up'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('socket hang up'));
  });

  it('just destroys the response, without sending a second one, once headers are already sent', async () => {
    const upstream = fakeUpstreamRequest();
    mocks.httpRequest.mockReturnValue(upstream);
    const { lmsProxy } = await loadLmsProxy();
    const res = fakeRes();
    res.headersSent = true;
    lmsProxy(fakeReq() as unknown as Request, res as unknown as Response, vi.fn() as unknown as NextFunction);
    const errorHandler = upstream.on.mock.calls.find(([event]) => event === 'error')?.[1] as (err: NodeJS.ErrnoException) => void;
    errorHandler(new Error('mid-stream failure'));
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });
});

describe('startLms()', () => {
  it('does not probe or spawn anything when LMS_AUTOSTART=0', async () => {
    const { startLms } = await loadLmsProxy({ autostart: false });
    await startLms();
    expect(mocks.httpGet).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('LMS_AUTOSTART=0'));
  });

  it('does not spawn a new LMS when one is already responding on the internal port', async () => {
    mockLmsResponding();
    const { startLms } = await loadLmsProxy({ autostart: true, internalPort: 5007 });
    await startLms();
    const [options] = mocks.httpGet.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(options).toMatchObject({ host: '127.0.0.1', port: 5007, path: '/api/session' });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Using the LMS already running'));
  });

  it('spawns the Python LMS with the configured interpreter, port, and base path when nothing responds yet', async () => {
    mockLmsNotResponding();
    mocks.spawn.mockReturnValue(fakeChild());
    const { startLms } = await loadLmsProxy({ autostart: true, internalPort: 5009, python: 'python3.11' });
    await startLms();

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = mocks.spawn.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(cmd).toBe('python3.11');
    expect(args).toEqual(['backend/server.py', '--host', '127.0.0.1', '--port', '5009']);
    expect(opts).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    expect(opts.env).toMatchObject({ PORT: '5009', LMS_BASE_PATH: '/lms', LMS_TRUST_PROXY: '1', PYTHONUNBUFFERED: '1' });
  });

  it('prefixes each non-empty stdout/stderr line with "[lms]" and logs it', async () => {
    mockLmsNotResponding();
    const child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    const { startLms } = await loadLmsProxy({ autostart: true });
    await startLms();

    const stdoutHandler = child.stdout.on.mock.calls.find(([event]) => event === 'data')?.[1] as (chunk: Buffer) => void;
    stdoutHandler(Buffer.from('line one\nline two\n\n'));
    expect(console.log).toHaveBeenCalledWith('[lms] line one\n[lms] line two');

    const stderrHandler = child.stderr.on.mock.calls.find(([event]) => event === 'data')?.[1] as (chunk: Buffer) => void;
    stderrHandler(Buffer.from('oops'));
    expect(console.error).toHaveBeenCalledWith('[lms] oops');
  });

  it('logs a clear message naming the configured interpreter and forgets the child when it fails to start', async () => {
    mockLmsNotResponding();
    const child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    const { startLms, stopLms } = await loadLmsProxy({ autostart: true, python: 'python9' });
    await startLms();
    const errorHandler = child.on.mock.calls.find(([event]) => event === 'error')?.[1] as (err: Error) => void;
    errorHandler(new Error('ENOENT'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('python9'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ENOENT'));
    stopLms();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('logs the exit code and forgets the child when the process exits unexpectedly', async () => {
    mockLmsNotResponding();
    const child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    const { startLms, stopLms } = await loadLmsProxy({ autostart: true });
    await startLms();
    const exitHandler = child.on.mock.calls.find(([event]) => event === 'exit')?.[1] as (code: number | null, signal: string | null) => void;
    exitHandler(1, null);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('exit code 1'));
    stopLms();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('reports the signal instead of an exit code when the process was killed by a signal', async () => {
    mockLmsNotResponding();
    const child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    const { startLms } = await loadLmsProxy({ autostart: true });
    await startLms();
    const exitHandler = child.on.mock.calls.find(([event]) => event === 'exit')?.[1] as (code: number | null, signal: string | null) => void;
    exitHandler(null, 'SIGKILL');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('SIGKILL'));
  });
});

describe('stopLms()', () => {
  it('kills the running child exactly once, even when called twice', async () => {
    mockLmsNotResponding();
    const child = fakeChild();
    mocks.spawn.mockReturnValue(child);
    const { startLms, stopLms } = await loadLmsProxy({ autostart: true });
    await startLms();
    stopLms();
    stopLms();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('does nothing when no child was ever started', async () => {
    const { stopLms } = await loadLmsProxy({ autostart: false });
    expect(() => stopLms()).not.toThrow();
  });
});
