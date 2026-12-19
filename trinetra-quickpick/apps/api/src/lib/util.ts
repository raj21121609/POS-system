import { createHash, createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const bad = (code: string, msg: string, details?: unknown) => new HttpError(400, code, msg, details);
export const notFound = (what = 'Resource') => new HttpError(404, 'not_found', `${what} not found`);
export const conflict = (code: string, msg: string, details?: unknown) => new HttpError(409, code, msg, details);
export const forbidden = (msg = 'Not permitted') => new HttpError(403, 'forbidden', msg);

// ── crypto ──
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const hmacHex = (secret: string, data: string | Buffer) => createHmac('sha256', secret).update(data).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const randomDigits = (n: number) => Array.from({ length: n }, () => randomInt(0, 10)).join('');

export function safeEqualHex(a: string, b: string) {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

export function hashPassword(pw: string) {
  const salt = randomBytes(16).toString('hex');
  return `scrypt$${salt}$${scryptSync(pw, salt, 32).toString('hex')}`;
}
export function verifyPassword(pw: string, stored: string) {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  return safeEqualHex(scryptSync(pw, salt, 32).toString('hex'), hash);
}

// ── validation helpers (small, explicit; no client-supplied money is ever trusted) ──
export function str(v: unknown, field: string, { min = 1, max = 200, pattern }: { min?: number; max?: number; pattern?: RegExp } = {}) {
  if (typeof v !== 'string') throw bad('validation', `${field} must be a string`);
  const s = v.trim();
  if (s.length < min || s.length > max) throw bad('validation', `${field} must be ${min}-${max} characters`);
  if (pattern && !pattern.test(s)) throw bad('validation', `${field} has an invalid format`);
  return s;
}
export function int(v: unknown, field: string, min: number, max: number) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max)
    throw bad('validation', `${field} must be an integer between ${min} and ${max}`);
  return n;
}
export function num(v: unknown, field: string, min: number, max: number) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)
    throw bad('validation', `${field} must be a number between ${min} and ${max}`);
  return n;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuid(v: unknown, field: string) {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw bad('validation', `${field} must be a UUID`);
  return v.toLowerCase();
}
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
export const PHONE_RE = /^[6-9]\d{9}$/; // Indian mobile
export function phone(v: unknown, field = 'phone') {
  const s = typeof v === 'string' ? v.replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, '') : '';
  if (!PHONE_RE.test(s)) throw bad('validation', `${field} must be a valid 10-digit Indian mobile number`);
  return s;
}

export const maskPhone = (p: string) => (p.length >= 4 ? `••••••${p.slice(-4)}` : '••••');
export const firstName = (n: string) => n.trim().split(/\s+/)[0]?.slice(0, 20) ?? '';

// ── time zone helpers (slots are generated in branch-local time; stored UTC) ──
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}
export function zonedParts(d: Date, tz: string) {
  const p = Object.fromEntries(fmt(tz).formatToParts(d).map((x) => [x.type, x.value]));
  return {
    y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, ss: +p.second,
    weekday: (p.weekday as string).toLowerCase().slice(0, 3),
  };
}
function offsetMs(d: Date, tz: string) {
  const p = zonedParts(d, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(d.getTime() / 1000) * 1000;
}
/** Local wall-clock time in tz → UTC instant (two-pass for DST zones). */
export function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - offsetMs(new Date(guess), tz);
  t = guess - offsetMs(new Date(t), tz);
  return new Date(t);
}
export function localDateKey(d: Date, tz: string) {
  const p = zonedParts(d, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}
/** UTC range [start, end) for a branch-local calendar date (YYYY-MM-DD). */
export function localDayRange(dateKey: string, tz: string) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const start = zonedToUtc(y, m, d, 0, 0, tz);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  const end = zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz);
  return { start, end };
}

export const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
export const round3 = (x: number) => Math.round(x * 1000) / 1000;
