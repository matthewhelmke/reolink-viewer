import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import { ReolinkHttpError } from 'reolink-nvr-api/types';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
  }
  return out;
}

export function signSession(role: string, secret: string): string {
  const data = Buffer.from(JSON.stringify({ role, iat: Math.floor(Date.now() / 1000) }))
    .toString('base64url');
  const sig = createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifySession(value: string, secret: string): { role: string } | null {
  const dot = value.lastIndexOf('.');
  if (dot < 0) return null;
  const data = value.slice(0, dot);
  const sig  = value.slice(dot + 1);
  try {
    const expected = createHmac('sha256', secret).update(data).digest('base64url');
    if (!timingSafeEqual(Buffer.from(sig, 'base64url'), Buffer.from(expected, 'base64url'))) return null;
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as { role: string };
  } catch {
    return null;
  }
}

// URL-encode a user name or password. encodeURIComponent leaves ' alone, but
// buildRtspInput puts the address in single quotes, so ' must be encoded too.
function encodeCredential(text: string): string {
  return encodeURIComponent(text).replaceAll("'", '%27');
}

// Replace a secret with *** wherever it appears in text, in raw or URL-encoded
// form. Used on FFmpeg's error output, which prints its input URL, password
// included, when an RTSP stream fails to open.
export function redactSecret(text: string, secret: string): string {
  if (secret === '') return text;
  return text
    .replaceAll(encodeCredential(secret), '***')
    .replaceAll(secret, '***');
}

// The two live streams the hub serves per camera over RTSP. "main" is full
// resolution; "sub" is low resolution. On the doorbell, read 2026-11-10: main is
// HEVC at 2048×2048 and sub is H.264 at 720×720, both 15 fps.
export const RTSP_STREAMS = ['main', 'sub'];

// Build the hub's RTSP URL for one camera. Channels are 0-indexed in the API but
// 1-indexed in the path: channel 0 → "01", channel 5 → "06". The path says
// "h264" whatever the camera's real codec is.
export function buildRtspUrl(host: string, user: string, pass: string, channel: number, stream: string): string {
  const channelStr = String(channel + 1).padStart(2, '0');
  return `rtsp://${encodeCredential(user)}:${encodeCredential(pass)}@${host}:554/h264Preview_${channelStr}_${stream}`;
}

// FFmpeg reads an RTSP address from stdin, never from its arguments: every
// account on the host can read a process's command line, and the address holds
// the hub password. FFmpeg has no option for an address in a file, so this uses
// its concat reader, which takes a list of inputs. The list has one entry.
//
// "safe 0" lets the list name a network address, and the whitelist names the
// protocols the list may use.
export const RTSP_INPUT_ARGS = [
  '-f', 'concat',
  '-safe', '0',
  '-protocol_whitelist', 'pipe,rtsp,rtp,tcp',
  '-i', 'pipe:0',
];

// The list to write to FFmpeg's stdin when it runs with RTSP_INPUT_ARGS.
export function buildRtspInput(rtspUrl: string): string {
  return `ffconcat version 1.0\nfile '${rtspUrl}'\noption rtsp_transport tcp\n`;
}

// Timing-safe password comparison: compares HMACs so neither length nor content leaks.
export function safeCompare(a: string, b: string, secret: string): boolean {
  const ha = createHmac('sha256', secret).update(a).digest();
  const hb = createHmac('sha256', secret).update(b).digest();
  return timingSafeEqual(ha, hb);
}

// Convert a JS Date to the local-time object the Reolink Search API requires.
// The hub indexes recordings in its own local time, so we use local (not UTC) components.
export function toReolinkTime(date: Date) {
  return {
    year: date.getFullYear(),
    mon:  date.getMonth() + 1,
    day:  date.getDate(),
    hour: date.getHours(),
    min:  date.getMinutes(),
    sec:  date.getSeconds(),
  };
}

// Returns true if a Search response contains at least one file entry.
export function hasFiles(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const r  = result as Record<string, unknown>;
  const sr = (r['SearchResult'] ?? r) as Record<string, unknown>;
  return Array.isArray(sr['File']) && (sr['File'] as unknown[]).length > 0;
}

// Parses YYYY-MM-DD as a local-time midnight Date. Returns null for anything else.
export function parseDateLocal(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return isNaN(date.getTime()) ? null : date;
}

export function sendError(res: Response, error: unknown): void {
  if (error instanceof ReolinkHttpError) {
    if (error.rspCode === -1) {
      res.status(401).json({ error: 'Authentication failed', detail: error.detail });
    } else {
      res.status(502).json({ error: error.detail, code: error.rspCode });
    }
  } else if (error instanceof Error) {
    res.status(503).json({ error: 'Device unreachable', detail: error.message });
  } else {
    res.status(500).json({ error: 'Unknown error' });
  }
}
