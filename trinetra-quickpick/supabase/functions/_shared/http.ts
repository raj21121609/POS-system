// Web-Standard HTTP router, CORS, security headers, and structured logging for Supabase Edge Functions.

import { HttpError, bad } from './util.ts';

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  const allowedRaw = Deno.env.get('ALLOWED_ORIGINS') ?? '*';
  const allowed = allowedRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const allowOrigin = allowed.includes('*') ? (origin || '*') : (allowed.includes(origin) ? origin : allowed[0] ?? '');
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-tenant-id, x-order-key, idempotency-key, x-request-id, apikey',
    'Vary': 'Origin',
  };
}

export type RouteCtx = {
  req: Request;
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  raw: Uint8Array;
  body: any;
  requestId: string;
};

type Handler = (ctx: RouteCtx) => Promise<Response | unknown>;

export class EdgeRouter {
  private routes: { method: string; parts: string[]; handler: Handler }[] = [];

  private add(method: string, pattern: string, handler: Handler) {
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler });
  }
  get(p: string, h: Handler) { this.add('GET', p, h); }
  post(p: string, h: Handler) { this.add('POST', p, h); }
  patch(p: string, h: Handler) { this.add('PATCH', p, h); }
  delete(p: string, h: Handler) { this.add('DELETE', p, h); }

  async handle(req: Request, fnPrefix: string): Promise<Response> {
    const requestId = req.headers.get('x-request-id') ?? crypto.randomUUID();
    const cors = corsHeaders(req);

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, ...SECURITY_HEADERS } });
    }

    const url = new URL(req.url);
    // Strip /functions/v1/<fnPrefix> or /<fnPrefix>
    let path = url.pathname;
    const prefixRe = new RegExp(`^(/functions/v1)?/${fnPrefix}`);
    path = path.replace(prefixRe, '') || '/';

    const reqParts = path.split('/').filter(Boolean);
    let matchedHandler: Handler | null = null;
    let params: Record<string, string> = {};
    let pathMatched = false;

    for (const r of this.routes) {
      if (r.parts.length !== reqParts.length) continue;
      const p: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < r.parts.length; i++) {
        if (r.parts[i].startsWith(':')) p[r.parts[i].slice(1)] = decodeURIComponent(reqParts[i]);
        else if (r.parts[i] !== reqParts[i]) { ok = false; break; }
      }
      if (!ok) continue;
      pathMatched = true;
      if (r.method === req.method) {
        matchedHandler = r.handler;
        params = p;
        break;
      }
    }

    try {
      if (!pathMatched) throw new HttpError(404, 'not_found', 'Endpoint not found');
      if (!matchedHandler) throw new HttpError(405, 'method_not_allowed', 'Method not allowed');

      const raw = req.method === 'GET' || req.method === 'HEAD'
        ? new Uint8Array(0)
        : new Uint8Array(await req.arrayBuffer());

      let body: any = {};
      if (raw.length > 0) {
        const text = new TextDecoder().decode(raw);
        if (text.trim()) {
          try { body = JSON.parse(text); } catch { throw bad('bad_json', 'Request body must be JSON'); }
        }
      }

      const out = await matchedHandler({
        req, method: req.method, path, params, query: url.searchParams, raw, body, requestId,
      });

      if (out instanceof Response) {
        const headers = new Headers(out.headers);
        for (const [k, v] of Object.entries({ ...cors, ...SECURITY_HEADERS, 'X-Request-Id': requestId })) {
          if (!headers.has(k)) headers.set(k, v);
        }
        return new Response(out.body, { status: out.status, headers });
      }

      const status = req.method === 'POST' ? 201 : 200;
      return new Response(JSON.stringify(out), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Request-Id': requestId, ...cors, ...SECURITY_HEADERS },
      });
    } catch (err: any) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) {
        console.error(JSON.stringify({ level: 'error', requestId, path, err: String(err?.stack ?? err) }));
      }
      return new Response(
        JSON.stringify({
          error: {
            code: err?.code ?? 'internal',
            message: status >= 500 ? 'Something went wrong. Please try again.' : err.message,
            details: err?.details,
            requestId,
          },
        }),
        {
          status,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Request-Id': requestId, ...cors, ...SECURITY_HEADERS },
        },
      );
    }
  }
}
