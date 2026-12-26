import express from 'express';
import path from 'node:path';
import https from 'node:https';
import { spawn } from 'node:child_process';

import { ReolinkFLVTransform } from './flv-transform.js';
import type { ReolinkClient } from 'reolink-nvr-api';
import { getDevInfo } from 'reolink-nvr-api/endpoints/system';
import { snapToBuffer } from 'reolink-nvr-api/snapshot';
import { ReolinkHttpError } from 'reolink-nvr-api/types';

import { parseCookies, signSession, verifySession, safeCompare, toReolinkTime, sendError, parseDateLocal, redactSecret, RTSP_STREAMS, RTSP_INPUT_ARGS, buildRtspUrl, buildRtspInput } from './utils.js';

// Divide [start, end] into non-overlapping slices of WINDOW_HOURS each. Searching
// one slice at a time keeps each hub call well under its undocumented per-call
// result limit (~9 results), which otherwise causes recordings near the page boundary
// to be silently dropped.
const EVENT_WINDOW_HOURS = 4;

function timeWindows(start: Date, end: Date): Array<[Date, Date]> {
  const windowMs = EVENT_WINDOW_HOURS * 60 * 60 * 1000;
  const windows: Array<[Date, Date]> = [];
  let cursor = start.getTime();
  const endMs  = end.getTime();
  while (cursor <= endMs) {
    const winEnd = Math.min(cursor + windowMs - 1000, endMs);
    windows.push([new Date(cursor), new Date(winEnd)]);
    cursor = winEnd + 1000;
  }
  return windows;
}

function reolinkTimeToMs(t: unknown): number {
  if (!t || typeof t !== 'object') return 0;
  const rt = t as { year?: number; mon?: number; day?: number; hour?: number; min?: number; sec?: number };
  return new Date(
    rt.year ?? 0, (rt.mon ?? 1) - 1, rt.day ?? 1,
    rt.hour ?? 0, rt.min ?? 0, rt.sec ?? 0
  ).getTime();
}

export interface AppConfig {
  sessionSecret:  string;
  viewerPassword: string;
  adminPassword:  string;
  nvrHost:        string;
  nvrUser:        string;
  nvrPass:        string;
  ffmpegBin:      string;
  publicDir:      string;
  nvrHttpsAgent:  https.Agent;   // trusts only the hub's pinned certificate
  streamIdleTimeoutMs?: number;  // end a live stream after this long with no data sent (default 30 s)
}

export function createApp(client: ReolinkClient, config: AppConfig): express.Application {
  const {
    sessionSecret, viewerPassword, adminPassword,
    nvrHost, nvrUser, nvrPass, ffmpegBin, publicDir, nvrHttpsAgent,
    streamIdleTimeoutMs = 30_000,
  } = config;

  // The Hub Pro uses rspCode -6 for "please login first", but the library's built-in
  // retry logic only recognises rspCode -1. This wrapper catches -6, re-authenticates,
  // and retries the call once before giving up.
  async function withRelogin<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (
        error instanceof ReolinkHttpError &&
        (error.rspCode === -6 || error.detail.toLowerCase().includes('login'))
      ) {
        console.log('Session expired, re-authenticating...');
        await client.login();
        return fn();
      }
      throw error;
    }
  }

  const COOKIE_NAME       = 'rv_session';
  const COOKIE_MAX_AGE_S  = 365 * 24 * 60 * 60; // 1 year
  const MJPEG_BOUNDARY    = 'reoframe';
  const MJPEG_INTERVAL_MS = 500;
  const STALL_TIMEOUT_MS  = 10_000;

  const app = express();
  app.use(express.json());

  // ── Unprotected routes ───────────────────────────────────────────────────────

  app.get('/login', (_req, res) => {
    res.sendFile(path.join(publicDir, 'login.html'));
  });

  app.post('/api/login', (req, res) => {
    const { password } = req.body as { password?: string };
    if (typeof password !== 'string' || !password) {
      res.status(400).json({ error: 'Password required' });
      return;
    }
    let role: string | null = null;
    if (safeCompare(password, adminPassword, sessionSecret))       role = 'admin';
    else if (safeCompare(password, viewerPassword, sessionSecret)) role = 'viewer';
    if (!role) {
      res.status(401).json({ error: 'Incorrect password' });
      return;
    }
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${encodeURIComponent(signSession(role, sessionSecret))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_S}`
    );
    res.json({ role });
  });

  app.post('/api/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  // ── Auth middleware (protects everything below) ──────────────────────────────
  // Stateless signed cookies: no server-side session store, so container restarts
  // do not log anyone out. To revoke all sessions, rotate SESSION_SECRET and restart.

  app.use((req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const session = verifySession(cookies[COOKIE_NAME] ?? '', sessionSecret);
    if (session) {
      res.locals['role'] = session.role;
      next();
      return;
    }
    if (req.path.startsWith('/api/')) {
      res.status(401).json({ error: 'Unauthorized' });
    } else {
      res.redirect('/login');
    }
  });

  // ── Protected static files and API ──────────────────────────────────────────

  app.use(express.static(publicDir));

  app.get('/api/me', (_req, res) => {
    res.json({ role: res.locals['role'] });
  });

  app.get('/api/snapshot/:channel', async (req, res) => {
    const channel = parseInt(req.params['channel'] ?? '', 10);
    if (isNaN(channel) || channel < 0) {
      res.status(400).json({ error: 'Invalid channel' });
      return;
    }
    try {
      const jpeg = await withRelogin(() => snapToBuffer(client, channel));
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(jpeg);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get('/api/device-info', async (_req, res) => {
    try {
      const info = await withRelogin(() => getDevInfo(client));
      res.json(info);
    } catch (error) {
      sendError(res, error);
    }
  });

  // MJPEG live stream — one JPEG frame per snapshot call, pushed as multipart chunks.
  // The browser consumes this natively in an <img> tag; no client-side library needed.
  // Frame rate is limited by round-trip latency to the hub (typically 1–3 fps on LAN).
  app.get('/api/live/:channel', async (req, res) => {
    const channel = parseInt(req.params['channel'] ?? '', 10);
    if (isNaN(channel) || channel < 0) {
      res.status(400).json({ error: 'Invalid channel' });
      return;
    }

    res.setHeader('Content-Type', `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    let active = true;
    req.on('close', () => { active = false; });

    while (active) {
      try {
        const jpeg = await withRelogin(() => snapToBuffer(client, channel));
        if (!active) break;

        res.write(
          `--${MJPEG_BOUNDARY}\r\n` +
          `Content-Type: image/jpeg\r\n` +
          `Content-Length: ${jpeg.length}\r\n` +
          `\r\n`
        );
        res.write(jpeg);
        res.write('\r\n');
      } catch (error) {
        // Log and stop the stream — client will see a broken image
        console.error(`Live stream error on channel ${channel}:`, error instanceof Error ? error.message : error);
        break;
      }

      await new Promise(resolve => setTimeout(resolve, MJPEG_INTERVAL_MS));
    }

    res.end();
  });

  app.get('/api/recordings/:channel', async (req, res) => {
    const channel = parseInt(req.params['channel'] ?? '', 10);
    if (isNaN(channel) || channel < 0) {
      res.status(400).json({ error: 'Invalid channel' });
      return;
    }
    const { start, end } = req.query;
    if (typeof start !== 'string' || typeof end !== 'string') {
      res.status(400).json({ error: 'start and end query parameters are required (ISO 8601)' });
      return;
    }
    const startDate = new Date(start);
    const endDate   = new Date(end);
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      res.status(400).json({ error: 'start and end must be valid ISO 8601 timestamps' });
      return;
    }

    try {
      const result = await withRelogin(() =>
        client.api('Search', {
          Search: {
            channel,
            iLogicChannel: 0,
            onlyStatus: 0,
            streamType: 'main',
            StartTime: toReolinkTime(startDate),
            EndTime:   toReolinkTime(endDate),
          },
        })
      ) as { SearchResult?: { File?: unknown[]; Status?: unknown[] } };

      const sr = result?.SearchResult ?? {};
      res.json({ files: sr.File ?? [], status: sr.Status ?? [] });
    } catch (error) {
      sendError(res, error);
    }
  });

  // Proxy the hub's Playback endpoint so the browser never talks to the hub directly
  // and we avoid self-signed TLS issues in the browser.
  app.get('/api/playback/:channel', (req, res) => {
    const channel = parseInt(req.params['channel'] ?? '', 10);
    if (isNaN(channel) || channel < 0) {
      res.status(400).json({ error: 'Invalid channel' });
      return;
    }

    const { source, start, seek } = req.query;
    if (typeof source !== 'string' || !source || typeof start !== 'string' || !start) {
      res.status(400).json({ error: 'source and start query parameters are required' });
      return;
    }

    const token = (client as unknown as { token?: string }).token ?? '';
    const seekVal = typeof seek === 'string' ? seek : '0';

    const hubUrl = new URL(`https://${nvrHost}/cgi-bin/api.cgi`);
    hubUrl.searchParams.set('cmd',     'Playback');
    hubUrl.searchParams.set('channel', String(channel));
    hubUrl.searchParams.set('source',  source);
    hubUrl.searchParams.set('start',   start);
    hubUrl.searchParams.set('type',    '1');
    hubUrl.searchParams.set('seek',    seekVal);
    hubUrl.searchParams.set('token',   token);

    const hubReq = https.request(
      {
        hostname: hubUrl.hostname,
        port: Number(hubUrl.port) || 443,
        path: hubUrl.pathname + hubUrl.search,
        method: 'GET',
        agent: nvrHttpsAgent,
      },
      (hubRes) => {
        console.log(`[playback ch${channel}] hub status=${hubRes.statusCode} content-type=${hubRes.headers['content-type']} content-length=${hubRes.headers['content-length'] ?? 'unset'}`);

        if (hubRes.statusCode !== 200) {
          hubRes.resume(); // drain so the socket can be reused
          if (!res.headersSent) res.status(502).json({ error: `Hub returned status ${hubRes.statusCode}` });
          return;
        }

        // Start FFmpeg now that we have a confirmed 200.
        // frag_keyframe+empty_moov lets FFmpeg write fragmented MP4 to a non-seekable pipe.
        const ffmpeg = spawn(ffmpegBin, [
          '-loglevel', 'error',
          '-i', 'pipe:0',
          '-vf', 'scale=1920:-2',
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-g', '15',
          '-c:a', 'aac',
          '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
          '-f', 'mp4',
          'pipe:1',
        ]);

        ffmpeg.on('error', (e) => {
          console.error('[playback] ffmpeg spawn error:', e.message);
          if (!res.headersSent) res.status(503).json({ error: 'FFmpeg unavailable', detail: e.message });
        });
        ffmpeg.stderr.on('data', (data: Buffer) => {
          console.error(`[playback ch${channel}] ffmpeg: ${data.toString().trim()}`);
        });
        ffmpeg.stdin.on('error', () => {}); // ignore broken pipe

        // SIGKILL for the reason given in the /api/rtsp handler. There is no idle
        // timeout here, because a paused recording also stops taking data.
        res.on('close', () => { ffmpeg.kill('SIGKILL'); });

        // Commit response headers and stream MP4 output straight to the client.
        // Accept-Ranges: none tells the browser not to issue Range sub-requests
        // against this streaming endpoint.
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Accept-Ranges', 'none');
        ffmpeg.stdout.pipe(res);

        ffmpeg.on('close', (code) => {
          console.log(`[playback ch${channel}] ffmpeg exited code=${code}`);
          if (!res.writableEnded) res.end();
        });

        // Transform Reolink codec-12 FLV → Enhanced FLV 'hvc1' → FFmpeg.
        const transformer = new ReolinkFLVTransform();
        transformer.pipe(ffmpeg.stdin);

        // If the hub stops sending data for 10 s, end the stream so FFmpeg flushes
        // whatever it has rather than waiting forever.
        let stallTimer: ReturnType<typeof setTimeout> | null = null;
        const resetStallTimer = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            console.log(`[playback ch${channel}] hub stalled, ending stream`);
            hubReq.destroy();
            transformer.end();
          }, STALL_TIMEOUT_MS);
        };

        let flvBytesReceived = 0;
        hubRes.on('data', (chunk: Buffer) => {
          flvBytesReceived += chunk.length;
          resetStallTimer();
          transformer.write(chunk);
        });
        hubRes.on('end', () => {
          if (stallTimer) clearTimeout(stallTimer);
          console.log(`[playback ch${channel}] hub FLV stream ended, total: ${flvBytesReceived} bytes`);
          transformer.end();
        });
        resetStallTimer(); // start timer even before first byte arrives
        console.log(`[playback ch${channel}] waiting for FLV data...`);
      }
    );

    hubReq.on('error', (e) => {
      console.error(`[playback ch${channel}] error:`, e.message);
      if (!res.headersSent) {
        res.status(503).json({ error: 'Playback request failed', detail: e.message });
      }
    });

    // If the browser cancels the fetch, tear down the hub connection.
    res.on('close', () => { hubReq.destroy(); });

    hubReq.end();
  });

  // Proxy the hub's RTSP stream for live view.
  // FFmpeg reads RTSP over TCP and outputs fragmented MP4 to the browser.
  // ?stream=sub asks for the camera's low-resolution stream, for slow clients
  // such as an old tablet; without it the full-resolution main stream is used.
  app.get('/api/rtsp/:channel', (req, res) => {
    const channel = parseInt(req.params['channel'] ?? '', 10);
    if (isNaN(channel) || channel < 0) {
      res.status(400).json({ error: 'Invalid channel' });
      return;
    }

    // Only a known stream name may reach the URL. A repeated parameter arrives
    // as an array and is refused too.
    const stream = req.query['stream'] ?? 'main';
    if (typeof stream !== 'string' || !RTSP_STREAMS.includes(stream)) {
      res.status(400).json({ error: 'Invalid stream: use main or sub' });
      return;
    }

    const rtspUrl = buildRtspUrl(nvrHost, nvrUser, nvrPass, channel, stream);

    const ffmpeg = spawn(ffmpegBin, [
      '-loglevel', 'error',
      ...RTSP_INPUT_ARGS,
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-g', '15',
      '-c:a', 'aac',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4',
      'pipe:1',
    ]);

    ffmpeg.on('error', (e) => {
      console.error(`[rtsp ch${channel}] ffmpeg spawn error:`, e.message);
      if (!res.headersSent) res.status(503).json({ error: 'FFmpeg unavailable', detail: e.message });
    });
    // FFmpeg's errors include the RTSP URL, and so the hub password.
    ffmpeg.stderr.on('data', (data: Buffer) => {
      console.error(`[rtsp ch${channel}] ffmpeg: ${redactSecret(data.toString().trim(), nvrPass)}`);
    });
    ffmpeg.stdin.on('error', () => {}); // ignore broken pipe
    ffmpeg.stdin.end(buildRtspInput(rtspUrl));

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'none');
    ffmpeg.stdout.pipe(res);

    ffmpeg.on('close', (code) => {
      console.log(`[rtsp ch${channel}] ffmpeg exited code=${code}`);
      if (!res.writableEnded) res.end();
    });

    // Stop FFmpeg when the browser disconnects. It must be SIGKILL: FFmpeg catches
    // SIGTERM and first finishes writing its output, but nothing reads that output
    // any more, so it would wait forever.
    res.on('close', () => { ffmpeg.kill('SIGKILL'); });

    // A client that loses its network never closes the connection. Close it here
    // once no data has moved for a while, which also covers a silent hub.
    res.setTimeout(streamIdleTimeoutMs, () => {
      console.log(`[rtsp ch${channel}] no data sent for ${streamIdleTimeoutMs / 1000} s, closing`);
      res.destroy();
    });
  });

  app.get('/api/devices', async (_req, res) => {
    try {
      // NOTE: GetChannelstatus is the most likely command for listing connected devices
      // on the Reolink Hub Pro, but has not been confirmed against this specific device.
      // If this returns an error (especially rspCode -9 "not supported"), we will need
      // to try alternative commands such as GetDevInfo with channel params or GetAbility.
      const devices = await withRelogin(() => client.api('GetChannelstatus'));
      res.json(devices);
    } catch (error) {
      sendError(res, error);
    }
  });

  // ── Admin routes ─────────────────────────────────────────────────────────────

  function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction): void {
    if (res.locals['role'] === 'admin') { next(); return; }
    if (req.path.startsWith('/api/')) {
      res.status(403).json({ error: 'Admin access required' });
    } else {
      res.redirect('/');
    }
  }

  app.get('/admin', requireAdmin, (_req, res) => {
    res.sendFile(path.join(publicDir, 'admin.html'));
  });

  app.get('/api/admin/ability', requireAdmin, async (_req, res) => {
    try {
      // The Hub Pro requires userName nested under a User key; the SDK helper passes
      // it at the top level which causes fcgi read failed (-11).
      const ability = await withRelogin(() =>
        client.api('GetAbility', { User: { userName: nvrUser } })
      );
      res.json(ability);
    } catch (error) {
      console.error('[admin/ability] error:', error instanceof Error ? error.message : error);
      if (error instanceof ReolinkHttpError) {
        console.error(`[admin/ability] rspCode=${error.rspCode} detail=${error.detail}`);
      }
      sendError(res, error);
    }
  });

  // AI detection config: fetches GetAiCfg for each named channel sequentially.
  // Sequential calls are conservative given the hub's -17 error on concurrent requests.
  // Returns null config for any channel that fails so the others are still shown.
  app.get('/api/admin/ai-config', requireAdmin, async (_req, res) => {
    try {
      const devicesResult = await withRelogin(() => client.api('GetChannelstatus')) as {
        status?: Array<{ channel: number; name: string }>;
      };
      const namedDevices = (devicesResult?.status ?? []).filter(d => d.name);

      const configs: Array<{ channel: number; channelName: string; config: unknown }> = [];
      for (const device of namedDevices) {
        try {
          const config = await withRelogin(() =>
            client.api('GetAiCfg', { channel: device.channel })
          );
          configs.push({ channel: device.channel, channelName: device.name, config });
        } catch (err) {
          console.error(`[admin/ai-config] ch${device.channel}:`, err instanceof Error ? err.message : err);
          configs.push({ channel: device.channel, channelName: device.name, config: null });
        }
      }
      res.json({ configs });
    } catch (error) {
      sendError(res, error);
    }
  });

  // Write AI detection config for one channel. The client sends the complete config
  // object (all fields from GetAiCfg) with the modified values; the channel in the
  // URL always wins over any channel field in the body.
  app.post('/api/admin/ai-config/:channel', requireAdmin, async (req, res) => {
    const channel = parseInt(req.params['channel']?.toString() ?? '', 10);
    if (isNaN(channel) || channel < 0) {
      res.status(400).json({ error: 'Invalid channel' });
      return;
    }
    const body = req.body as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object' });
      return;
    }
    try {
      const result = await withRelogin(() =>
        client.api('SetAiCfg', { ...(body as Record<string, unknown>), channel })
      ) as Record<string, unknown>;
      res.json({ ok: true, rspCode: result?.['rspCode'] ?? null });
    } catch (error) {
      console.error(`[admin/ai-config] ch${channel} write:`, error instanceof Error ? error.message : error);
      sendError(res, error);
    }
  });

  // Cross-camera event history: searches all named channels in parallel and returns
  // a merged, reverse-chronological list. Accepts optional channel and type filters.
  app.get('/api/admin/events', requireAdmin, async (req, res) => {
    const { start, end, channels: channelsParam, types: typesParam } = req.query;

    if (typeof start !== 'string' || typeof end !== 'string') {
      res.status(400).json({ error: 'start and end query parameters are required (YYYY-MM-DD)' });
      return;
    }

    const startDate = parseDateLocal(start);
    const endDate   = parseDateLocal(end);
    if (!startDate || !endDate) {
      res.status(400).json({ error: 'start and end must be valid dates (YYYY-MM-DD)' });
      return;
    }
    endDate.setHours(23, 59, 59, 0);

    const requestedChannels = typeof channelsParam === 'string'
      ? channelsParam.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n))
      : null;

    const requestedTypes = typeof typesParam === 'string'
      ? typesParam.split(',').map(s => s.trim()).filter(Boolean)
      : null;

    try {
      const devicesResult = await withRelogin(() => client.api('GetChannelstatus')) as {
        status?: Array<{ channel: number; name: string }>;
      };
      const namedDevices = (devicesResult?.status ?? []).filter(d => d.name);
      const targetDevices = requestedChannels
        ? namedDevices.filter(d => requestedChannels.includes(d.channel))
        : namedDevices;

      type SearchFile = Record<string, unknown>;

      // The hub rejects concurrent Search calls with error -17 "rcv failed".
      // Sequential iteration avoids this; per-channel errors are caught individually.
      // Each channel is searched in 4-hour windows to stay under the hub's per-call
      // result limit (~9 results). Without windows, a recording whose StartTime falls
      // inside an already-returned batch can be silently dropped by forward pagination.
      // Results are deduplicated by name in case a recording straddles a window boundary.
      const windows = timeWindows(startDate, endDate);
      console.log(`[admin/events] searching ${targetDevices.length} channel(s) over ${windows.length} windows (${start}→${end})`);

      const events: Array<Record<string, unknown>> = [];
      for (const device of targetDevices) {
        try {
          const seenNames = new Set<string>();
          for (const [winStart, winEnd] of windows) {
            let pageStart = new Date(winStart.getTime());
            for (let page = 0; page < 20; page++) {
              const result = await withRelogin(() =>
                client.api('Search', {
                  Search: {
                    channel:       device.channel,
                    iLogicChannel: 0,
                    onlyStatus:    0,
                    streamType:    'main',
                    StartTime:     toReolinkTime(pageStart),
                    EndTime:       toReolinkTime(winEnd),
                  },
                })
              ) as { SearchResult?: { File?: SearchFile[] } };
              const batch = result?.SearchResult?.File ?? [];
              if (batch.length === 0) break;

              for (const f of batch) {
                const name = String(f['name'] ?? '');
                if (name && !seenNames.has(name)) {
                  seenNames.add(name);
                  events.push({ ...f, channel: device.channel, channelName: device.name });
                }
              }

              // Advance past the last result's EndTime for the next page within this window.
              const lastEnd = (batch[batch.length - 1] as Record<string, unknown>)['EndTime'] as
                { year?: number; mon?: number; day?: number; hour?: number; min?: number; sec?: number } | undefined;
              if (!lastEnd?.year) break;
              pageStart = new Date(
                lastEnd.year, (lastEnd.mon ?? 1) - 1, lastEnd.day ?? 1,
                lastEnd.hour ?? 0, lastEnd.min ?? 0, (lastEnd.sec ?? 0) + 1,
              );
              if (pageStart > winEnd) break;
            }
          }
        } catch (err) {
          console.error(`[admin/events] ch${device.channel} search aborted:`,
            err instanceof Error ? err.message : err);
        }
      }
      console.log(`[admin/events] ${events.length} recording(s) found across all channels`);

      const MIN_DURATION_MS = 30_000;
      const playable = events.filter(e => {
        if (parseInt(String(e['size'] ?? '0'), 10) <= 0) return false;
        const dur = reolinkTimeToMs(e['EndTime']) - reolinkTimeToMs(e['StartTime']);
        // dur <= 0 means EndTime is missing or not yet written by the hub (recent recording).
        // Keep it — size > 0 is sufficient evidence it's real.
        return dur <= 0 || dur >= MIN_DURATION_MS;
      });
      const filtered = requestedTypes
        ? playable.filter(e => requestedTypes.includes(String(e['type'] ?? '')))
        : playable;

      filtered.sort((a, b) => reolinkTimeToMs(b['StartTime']) - reolinkTimeToMs(a['StartTime']));

      res.json({ events: filtered });
    } catch (error) {
      sendError(res, error);
    }
  });

  return app;
}
