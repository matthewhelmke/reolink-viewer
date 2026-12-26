// The RTSP route must keep the hub password off FFmpeg's command line, and
// neither streaming route may leave an FFmpeg process behind.
//
// These tests run a stand-in for FFmpeg with the trait that mattered: it ignores
// SIGTERM. The real FFmpeg catches SIGTERM and then waits to finish writing its
// output, which never happens once the viewer has gone.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createApp } from './app.js';
import { signSession } from './utils.js';

const SECRET   = 'test-secret-32-bytes-long-00000000';
const PASSWORD = "it's/p@ss";              // ' and / and @ all need encoding
const ENCODED  = 'it%27s%2Fp%40ss';
const COOKIE   = `rv_session=${encodeURIComponent(signSession('viewer', SECRET))}`;

const FAKE_FFMPEG = `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(__dirname + '/args', process.argv.slice(2).join('\\n'));
fs.writeFileSync(__dirname + '/pid', String(process.pid));
process.stdin.on('data', (chunk) => fs.appendFileSync(__dirname + '/stdin', chunk));
setInterval(() => process.stdout.write(Buffer.alloc(256 * 1024)), 10);
`;

let dir: string;
let server: http.Server;
let port: number;

const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');

function ffmpegIsRunning(): boolean {
  try { process.kill(Number(read('pid')), 0); return true; } catch { return false; }
}

/** Open a route as a raw socket, so the test controls exactly what the client does. */
function openStream(route: string): net.Socket {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(`GET ${route} HTTP/1.1\r\nHost: viewer\r\nCookie: ${COOKIE}\r\n\r\n`);
  return socket;
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-test-'));
  const ffmpegBin = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpegBin, FAKE_FFMPEG, { mode: 0o755 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = createApp({ token: 't' } as any, {
    sessionSecret: SECRET, viewerPassword: 'v', adminPassword: 'a',
    nvrHost: 'hub', nvrUser: 'admin', nvrPass: PASSWORD,
    ffmpegBin, publicDir: dir, nvrHttpsAgent: new https.Agent(),
    streamIdleTimeoutMs: 500,
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(() => {
  if (ffmpegIsRunning()) process.kill(Number(read('pid')), 'SIGKILL');
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true });
});

describe('GET /api/rtsp/:channel', () => {
  it('gives FFmpeg the hub address on stdin, not on its command line', async () => {
    const client = openStream('/api/rtsp/5?stream=sub');
    await vi.waitFor(() => expect(read('stdin')).toContain('option'), 3000);
    client.destroy();

    expect(read('stdin')).toContain(`file 'rtsp://admin:${ENCODED}@hub:554/h264Preview_06_sub'`);
    expect(read('args')).toContain('pipe:0');
    expect(read('args')).not.toMatch(/rtsp:\/\/|admin|it's|it%27s/);
  });

  it('stops FFmpeg when the client disconnects', async () => {
    const client = openStream('/api/rtsp/0');
    client.resume();
    await vi.waitFor(() => expect(ffmpegIsRunning()).toBe(true), 3000);
    client.destroy();
    await vi.waitFor(() => expect(ffmpegIsRunning()).toBe(false), 3000);
  });

  it('stops FFmpeg when the client stays connected but takes no data', async () => {
    const client = openStream('/api/rtsp/0');
    client.pause();
    await vi.waitFor(() => expect(ffmpegIsRunning()).toBe(true), 3000);
    await vi.waitFor(() => expect(ffmpegIsRunning()).toBe(false), 4000);
    client.destroy();
  });

  it('keeps FFmpeg running past the idle timeout while the client reads', async () => {
    const client = openStream('/api/rtsp/0');
    client.resume();
    await vi.waitFor(() => expect(ffmpegIsRunning()).toBe(true), 3000);
    await new Promise(resolve => setTimeout(resolve, 1500));   // three idle timeouts
    expect(ffmpegIsRunning()).toBe(true);
    client.destroy();
  });
});

describe('GET /api/playback/:channel', () => {
  it('stops FFmpeg when the client disconnects', async () => {
    // Stand in for the hub: answer 200, then send nothing more.
    const hubResponse = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(https, 'request').mockImplementation(((_options: unknown, onResponse: (r: unknown) => void) => {
      return Object.assign(new EventEmitter(), { end: () => onResponse(hubResponse), destroy: () => {} });
    }) as any);

    const client = openStream('/api/playback/0?source=x&start=20260101000000');
    client.resume();
    await vi.waitFor(() => expect(ffmpegIsRunning()).toBe(true), 3000);
    client.destroy();
    await vi.waitFor(() => expect(ffmpegIsRunning()).toBe(false), 3000);
  });
});
