// Portable Web-Standard utilities for Supabase Edge Functions (Deno).
// No Node.js filesystem, HTTP, or process-global dependencies.

import { scryptSync } from 'node:crypto';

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

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256(s: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return toHex(digest);
}

export async function hmacHex(secret: string, data: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const payload = typeof data === 'string' ? enc.encode(data) : data;
  const sig = await crypto.subtle.sign('HMAC', key, payload);
  return toHex(sig);
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

export function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length || a.length % 2 !== 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function hashPassword(pw: string): string {
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const salt = toHex(saltBytes);
  const derived = scryptSync(pw, salt, 32);
  return `scrypt$${salt}$${toHex(derived)}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const derived = scryptSync(pw, salt, 32);
  return safeEqualHex(toHex(derived), hash);
}

export function str(v: unknown, field: string, { min = 1, max = 200, pattern }: { min?: number; max?: number; pattern?: RegExp } = {}) {
  if (typeof v !== 'string') throw bad('validation', `${field} must be a string`);
  const s = v.trim();
  if (s.length < min || s.length > max) throw bad('validation', `${field} must be ${min}-${max} characters`);
  if (pattern && !pattern.test(s)) throw bad('validation', `${field} has an invalid format`);
  return s;
}

export function int(v: unknown, field: string, min: number, max: number) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    throw bad('validation', `${field} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export function num(v: unknown, field: string, min: number, max: number) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) {
    throw bad('validation', `${field} must be a number between ${min} and ${max}`);
  }
  return n;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuid(v: unknown, field: string) {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw bad('validation', `${field} must be a UUID`);
  return v.toLowerCase();
}
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

export const PHONE_RE = /^[6-9]\d{9}$/;
export function phone(v: unknown, field = 'phone') {
  const s = typeof v === 'string' ? v.replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, '') : '';
  if (!PHONE_RE.test(s)) throw bad('validation', `${field} must be a valid 10-digit Indian mobile number`);
  return s;
}

export const maskPhone = (p: string) => (p.length >= 4 ? `••••••${p.slice(-4)}` : '••••');
export const firstName = (n: string) => n.trim().split(/\s+/)[0]?.slice(0, 20) ?? '';
export const round3 = (v: number) => Math.round(v * 1000) / 1000;
export const n = (v: unknown) => Number(v ?? 0);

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

export function localDateKey(d: Date, tz: string): string {
  const p = zonedParts(d, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

function offsetMs(d: Date, tz: string) {
  const p = zonedParts(d, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(d.getTime() / 1000) * 1000;
}

export function zonedWallTimeToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  const off = offsetMs(new Date(guess), tz);
  return new Date(guess - off);
}

export function localDayRange(dateKey: string, tz: string) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const start = zonedWallTimeToUtc(y, m, d, 0, 0, tz);
  const next = new Date(Date.UTC(y, m - 1, d + 1, 0, 0, 0));
  const end = zonedWallTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz);
  return { start, end };
}
