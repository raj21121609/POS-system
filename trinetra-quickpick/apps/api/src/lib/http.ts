// Minimal HTTP toolkit: router, raw-body capture (needed for webhook signatures),
// JSON errors, rate limiting, security headers and structured logs.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { HttpError } from './util.ts';

export type Req = {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  raw: Buffer;
  body: any;
  ip: string;
  requestId: string;
};
export type Handler = (r: Req, res: ServerResponse) => Promise<unknown> | unknown;
type Route = { method: string; re: RegExp; keys: string[]; handler: Handler };

export class Router {
  routes: Route[] = [];
  add(method: string, pattern: string, handler: Handler) {
    const keys: string[] = [];
    const re = new RegExp('^' + pattern.replace(/\/:(\w+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; }) + '/?$');
    this.routes.push({ method, re, keys, handler });
  }
  get = (p: string, h: Handler) => this.add('GET', p, h);
  post = (p: string, h: Handler) => this.add('POST', p, h);
  patch = (p: string, h: Handler) => this.add('PATCH', p, h);
  match(method: string, path: string) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return { handler: r.handler, params };
    }
    return pathMatched ? 'method' : null;
  }
}

const MAX_BODY = 256 * 1024;
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'too_large', 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' https://checkout.razorpay.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self' ws: wss: https://lumberjack.razorpay.com",
    "frame-src https://api.razorpay.com https://checkout.razorpay.com",
    "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '),
};

export function sendJson(res: ServerResponse, status: number, body: unknown, requestId?: string) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(requestId ? { 'X-Request-Id': requestId } : {}), ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

export function newRequestId(h: IncomingMessage['headers']) {
  const given = String(h['x-request-id'] ?? '');
  return /^[\w-]{8,64}$/.test(given) ? given : randomUUID();
}

export function clientIp(req: IncomingMessage) {
  // Trust X-Forwarded-For only when explicitly behind a proxy.
  if (process.env.TRUST_PROXY === 'true') {
    const f = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    if (f) return f;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Fixed-window in-memory rate limiter (per process; use Redis for multi-instance). */
export class RateLimiter {
  hits = new Map<string, { n: number; reset: number }>();
  scale: number;
  constructor(scale = 1) { this.scale = scale; }
  check(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.reset < now) { this.hits.set(key, { n: 1, reset: now + windowMs }); return; }
    if (++h.n > limit * this.scale) throw new HttpError(429, 'rate_limited', 'Too many requests. Please wait a moment.');
  }
  sweep() { const now = Date.now(); for (const [k, v] of this.hits) if (v.reset < now) this.hits.delete(k); }
}

export function log(level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown> = {}) {
  if (process.env.LOG_LEVEL === 'silent') return;
  if (level === 'info' && process.env.LOG_LEVEL === 'warn') return;
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...data }) + '\n');
}
