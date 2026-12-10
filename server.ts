import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import { Readable } from 'stream';
import zlib from 'node:zlib';
import {
  PRESET_CHANNELS,
  resolveYouTubeChannel,
  fetchChannelRss,
  fetchChannelVideosByCursor,
  fetchBatchChannelFeeds,
  resolveAudioStreamInfo,
  resolveAudioStreamUrl,
  invalidateAudioStreamCache,
  STREAM_CHUNK_BYTES,
  parseIncomingByteRange,
  parseTotalBytesFromContentRange,
  buildAudioDownloadFilename,
  buildContentDispositionHeader,
  extractAuthFromRequest,
  buildExtractorSetCookieHeader,
  normalizeYouTubeCookies,
  isLoggedInYouTubeCookies,
  generateAutoYouTubeCookies,
  startYouTubeDeviceAuth,
  pollYouTubeDeviceAuth,
  refreshYouTubeOAuthTokens,
  ExtractorAuthConfig,
  YouTubeOAuthTokens,
  YouTubeOAuthClientIdentity,
  searchYouTubeChannels,
  searchYouTubeVideos,
} from './api/_youtube';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveListenPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  const envPort = Number(process.env.PORT);
  // In Cloud Run dev containers nginx occupies 8080 and proxies to 3000; avoid inheriting 8080 in dev mode.
  if (process.env.NODE_ENV !== 'production' && envPort === 8080) {
    return 3000;
  }
  return Number.isInteger(envPort) && envPort > 0 ? envPort : 3000;
}

function resolveListenHost(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--host' && args[i + 1]) {
      return args[i + 1];
    } else if (arg.startsWith('--host=')) {
      return arg.slice('--host='.length) || '0.0.0.0';
    }
  }
  return '0.0.0.0';
}

async function startServer() {
  const app = express();
  const PORT = resolveListenPort();
  const HOST = resolveListenHost();

  app.use(express.json({ limit: '2mb' }));
  app.use(
    (
      err: unknown,
      req: Request,
      res: Response,
      next: express.NextFunction
    ) => {
      if (req.path.startsWith('/api/') && err && typeof err === 'object') {
        const errObj = err as { status?: number; type?: string };
        if (errObj.type === 'entity.too.large' || errObj.status === 413) {
          res.status(413).json({ error: 'Ukuran data permintaan terlalu besar' });
          return;
        }
        if (
          (err instanceof SyntaxError && 'body' in err) ||
          errObj.status === 400 ||
          errObj.type === 'entity.parse.failed'
        ) {
          res.status(400).json({ error: 'Payload JSON tidak valid' });
          return;
        }
      }
      next(err);
    }
  );
  app.use((req, res, next) => {
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Permissions-Policy',
      'autoplay=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), encrypted-media=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), picture-in-picture=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), clipboard-read=(self), clipboard-write=(self)'
    );
    if (req.path.startsWith('/api/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Range, Content-Type, X-YouTube-Cookies, X-YouTube-OAuth, X-Extractor-Url'
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Disposition, Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Suggested-Filename'
      );
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  // Compress API JSON payloads >= 1KB using built-in gzip (skipping binary audio streaming)
  app.use('/api', (req, res, next) => {
    if (req.path === '/youtube/audio-stream' || req.method === 'HEAD') {
      next();
      return;
    }
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!acceptEncoding.includes('gzip')) {
      next();
      return;
    }
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (res.headersSent || res.getHeader('Content-Encoding') || res.statusCode >= 400) {
        return originalJson(body);
      }
      try {
        const raw = JSON.stringify(body);
        if (typeof raw !== 'string' || Buffer.byteLength(raw) < 1024) {
          return originalJson(body);
        }
        const compressed = zlib.gzipSync(Buffer.from(raw, 'utf8'));
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', String(compressed.length));
        res.end(compressed);
        return res;
      } catch {
        return originalJson(body);
      }
    }) as typeof res.json;
    next();
  });

  // API: Get preset default channels
  app.get('/api/youtube/presets', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    const presets = Object.values(PRESET_CHANNELS).map((p) => ({
      channel: p.channel,
      videoCount: p.videos.length,
    }));
    res.json({ presets });
  });

  // API: Resolve input and return channel data + all fetched videos
  app.post('/api/youtube/resolve', async (req: Request, res: Response) => {
    try {
      const { input } = req.body;
      if (!input || typeof input !== 'string') {
        res.status(400).json({ error: 'Parameter input harus berupa URL atau handle YouTube' });
        return;
      }

      const { channelId, handle, title: resolvedTitle } = await resolveYouTubeChannel(input);
      const data = await fetchChannelRss(channelId, 2);

      if (handle && !data.channel.handle) {
        data.channel.handle = handle;
      }
      if (resolvedTitle && (!data.channel.title || data.channel.title === 'YouTube Channel')) {
        data.channel.title = resolvedTitle;
      }

      res.json(data);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Terjadi kesalahan saat memproses channel';
      res.status(400).json({ error: message });
    }
  });

  // API: Search YouTube channels by keyword
  app.get('/api/youtube/search-channels', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(400).json({ error: 'Parameter pencarian q diperlukan' });
        return;
      }
      const channels = await searchYouTubeChannels(q);
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.json({ channels });
    } catch (err: unknown) {
      res.setHeader('Cache-Control', 'no-store');
      const message = err instanceof Error ? err.message : 'Gagal mencari channel YouTube';
      res.status(502).json({ error: message });
    }
  });

  // API: Search YouTube videos by title / keyword
  app.get('/api/youtube/search-videos', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(400).json({ error: 'Parameter pencarian judul video q diperlukan' });
        return;
      }
      const videos = await searchYouTubeVideos(q);
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.json({ videos });
    } catch (err: unknown) {
      res.setHeader('Cache-Control', 'no-store');
      const message = err instanceof Error ? err.message : 'Gagal mencari video di YouTube';
      res.status(502).json({ error: message });
    }
  });

  // API: Fetch single channel feed (supports cursor pagination for full channel catalogs)
  app.get('/api/youtube/feed', async (req: Request, res: Response) => {
    try {
      const channelId = typeof req.query.channelId === 'string' ? req.query.channelId.trim() : '';
      if (!channelId || !/^UC[a-zA-Z0-9_-]{22}$/.test(channelId)) {
        res.status(400).json({ error: 'Parameter channelId YouTube tidak valid' });
        return;
      }

      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : '';
      const rawPages =
        typeof req.query.pages === 'string' ? parseInt(req.query.pages, 10) : NaN;
      const pages = Number.isFinite(rawPages) ? Math.min(10, Math.max(1, rawPages)) : undefined;

      if (cursor) {
        const rawStart =
          typeof req.query.startIndex === 'string' ? parseInt(req.query.startIndex, 10) : NaN;
        const startIndex = Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 0;
        const channelTitle =
          typeof req.query.channelTitle === 'string' && req.query.channelTitle.trim()
            ? req.query.channelTitle.trim()
            : `Channel ${channelId.slice(0, 8)}`;
        const pageData = await fetchChannelVideosByCursor(
          channelId,
          channelTitle,
          cursor,
          pages ?? 6,
          startIndex
        );
        res.setHeader('Cache-Control', 'no-store');
        res.json(pageData);
        return;
      }

      const forceRefresh = req.query.force === '1' || req.query.force === 'true';
      const includeAllTabs =
        req.query.includeAllTabs === '1' || req.query.includeAllTabs === 'true';

      const data = await fetchChannelRss(channelId, pages ?? 5, forceRefresh, includeAllTabs);
      res.setHeader(
        'Cache-Control',
        forceRefresh ? 'no-store' : 'public, max-age=180, stale-while-revalidate=300'
      );
      res.json(data);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Gagal mengambil feed channel';
      res.status(502).json({ error: message });
    }
  });

  // API: Batch fetch multiple channels feeds
  app.post('/api/youtube/batch-feed', async (req: Request, res: Response) => {
    try {
      const { channelIds, force } = req.body || {};
      if (!Array.isArray(channelIds)) {
        res.status(400).json({ error: 'channelIds harus berupa array string' });
        return;
      }

      const payload = await fetchBatchChannelFeeds(channelIds, 1, 8, Boolean(force));
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Gagal memproses batch feeds';
      res.status(502).json({ error: message });
    }
  });

  // API: Audio Extractor Auth & Config (YouTube TV OAuth / Cookies / Custom Extractor)
  app.get('/api/youtube/extractor-auth', (req: Request, res: Response) => {
    try {
      const auth = extractAuthFromRequest(req.headers);
      const hasEnvCookies = Boolean(normalizeYouTubeCookies(process.env.YOUTUBE_COOKIES));
      const hasEnvExtractor = Boolean(
        process.env.COBALT_API_URL?.trim() ||
          process.env.PIPED_API_URL?.trim() ||
          process.env.INVIDIOUS_API_URL?.trim()
      );
      const mode = auth.oauthTokens
        ? 'oauth'
        : auth.cookies
        ? 'cookies'
        : auth.extractorUrl
        ? 'custom_server'
        : hasEnvCookies || hasEnvExtractor
        ? 'env'
        : 'none';

      res.json({
        authenticated: mode !== 'none',
        mode,
        hasOAuth: Boolean(auth.oauthTokens?.access_token),
        hasCookies: Boolean(auth.cookies),
        isGuestCookie: Boolean(auth.cookies && !isLoggedInYouTubeCookies(auth.cookies)),
        extractorUrl: auth.extractorUrl || null,
        hasEnvFallback: hasEnvCookies || hasEnvExtractor,
      });
    } catch {
      res.json({
        authenticated: false,
        mode: 'none',
        hasOAuth: false,
        hasCookies: false,
        extractorUrl: null,
        hasEnvFallback: false,
      });
    }
  });

  app.post('/api/youtube/extractor-auth', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, any>;
      const action = typeof body.action === 'string' ? body.action.trim() : '';
      const secure = req.headers['x-forwarded-proto'] === 'https' || req.secure;

      if (action === 'start_device') {
        const deviceData = await startYouTubeDeviceAuth();
        res.json(deviceData);
        return;
      }

      if (action === 'poll_device') {
        const deviceCode = typeof body.deviceCode === 'string' ? body.deviceCode.trim() : '';
        const client = body.client as YouTubeOAuthClientIdentity | undefined;
        if (!deviceCode) {
          res.status(400).json({ error: 'deviceCode diperlukan' });
          return;
        }
        const pollRes = await pollYouTubeDeviceAuth({ deviceCode, client });
        if (pollRes.status === 'authorized' && pollRes.credentials) {
          const existing = extractAuthFromRequest(req.headers);
          const nextConfig: ExtractorAuthConfig = {
            ...existing,
            oauthTokens: pollRes.credentials,
          };
          res.setHeader('Set-Cookie', buildExtractorSetCookieHeader(nextConfig, secure));
        }
        res.json(pollRes);
        return;
      }

      if (action === 'restore' || action === 'save_config') {
        const existing = extractAuthFromRequest(req.headers);
        let oauthTokens = body.oauthTokens as YouTubeOAuthTokens | undefined;
        if (oauthTokens === undefined && body.clearOAuth !== true) {
          oauthTokens = existing.oauthTokens;
        }

        if (oauthTokens?.refresh_token) {
          const expMs = new Date(oauthTokens.expiry_date || 0).getTime();
          if (!Number.isFinite(expMs) || Date.now() >= expMs - 60_000) {
            try {
              oauthTokens = await refreshYouTubeOAuthTokens(oauthTokens);
            } catch {
              // keep existing tokens if refresh fails temporarily
            }
          }
        }

        const rawCookies =
          typeof body.cookies === 'string'
            ? normalizeYouTubeCookies(body.cookies)
            : body.clearCookies === true
            ? undefined
            : existing.cookies;

        const rawExtractorUrl =
          typeof body.extractorUrl === 'string'
            ? body.extractorUrl.trim().replace(/\/+$/, '') || undefined
            : body.clearExtractorUrl === true
            ? undefined
            : existing.extractorUrl;

        if (rawExtractorUrl && !/^https?:\/\//i.test(rawExtractorUrl)) {
          res.status(400).json({
            error: 'URL server ekstraktor harus diawali http:// atau https://',
          });
          return;
        }

        const nextConfig: ExtractorAuthConfig = {
          oauthTokens: oauthTokens?.access_token ? oauthTokens : undefined,
          cookies: rawCookies || undefined,
          extractorUrl: rawExtractorUrl || undefined,
        };

        res.setHeader('Set-Cookie', buildExtractorSetCookieHeader(nextConfig, secure));

        const testVideoId = typeof body.testVideoId === 'string' ? body.testVideoId.trim() : '';
        let verification: { available: boolean; status: string; reason?: string } | undefined;
        if (body.verify && testVideoId) {
          invalidateAudioStreamCache(testVideoId);
          const resolved = await resolveAudioStreamInfo(testVideoId, nextConfig);
          if (resolved.refreshedOAuth) {
            nextConfig.oauthTokens = resolved.refreshedOAuth;
            res.setHeader('Set-Cookie', buildExtractorSetCookieHeader(nextConfig, secure));
          }
          verification = {
            available: Boolean(resolved.stream),
            status: resolved.status,
            reason: resolved.reason,
          };
        }

        res.json({
          ok: true,
          oauthTokens: nextConfig.oauthTokens,
          hasCookies: Boolean(nextConfig.cookies),
          extractorUrl: nextConfig.extractorUrl || null,
          verification,
        });
        return;
      }

      if (action === 'auto_cookie') {
        const existing = extractAuthFromRequest(req.headers);
        const force = body.force === true;
        const keepExistingLoggedIn =
          !force && existing.cookies && isLoggedInYouTubeCookies(existing.cookies);

        const autoResult = keepExistingLoggedIn
          ? { cookies: existing.cookies!, visitorData: undefined }
          : await generateAutoYouTubeCookies();

        const nextConfig: ExtractorAuthConfig = {
          oauthTokens: existing.oauthTokens,
          cookies: autoResult.cookies || existing.cookies,
          extractorUrl: existing.extractorUrl,
        };

        res.setHeader('Set-Cookie', buildExtractorSetCookieHeader(nextConfig, secure));

        const testVideoId = typeof body.testVideoId === 'string' ? body.testVideoId.trim() : '';
        let verification: { available: boolean; status: string; reason?: string } | undefined;
        if (body.verify && testVideoId) {
          invalidateAudioStreamCache(testVideoId);
          const resolved = await resolveAudioStreamInfo(testVideoId, nextConfig);
          if (resolved.refreshedOAuth) {
            nextConfig.oauthTokens = resolved.refreshedOAuth;
            res.setHeader('Set-Cookie', buildExtractorSetCookieHeader(nextConfig, secure));
          }
          verification = {
            available: Boolean(resolved.stream),
            status: resolved.status,
            reason: resolved.reason,
          };
        }

        res.json({
          ok: true,
          autoGenerated: !keepExistingLoggedIn,
          cookies: nextConfig.cookies || null,
          visitorData: autoResult.visitorData || null,
          isGuestCookie: Boolean(nextConfig.cookies && !isLoggedInYouTubeCookies(nextConfig.cookies)),
          oauthTokens: nextConfig.oauthTokens,
          hasCookies: Boolean(nextConfig.cookies),
          extractorUrl: nextConfig.extractorUrl || null,
          verification,
        });
        return;
      }

      if (action === 'disconnect') {
        res.setHeader('Set-Cookie', buildExtractorSetCookieHeader(null, secure));
        res.json({ ok: true });
        return;
      }

      res.status(400).json({ error: 'Aksi extractor-auth tidak dikenal' });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Gagal memproses otorisasi YouTube';
      res.status(502).json({ error: message });
    }
  });

  // API: Stream native audio or muxed MP4 video directly (for mobile background, PiP & downloads)
  const handleAudioStream = async (req: Request, res: Response) => {
    try {
      const videoId = typeof req.query.videoId === 'string' ? req.query.videoId.trim() : '';
      if (!videoId) {
        res.status(400).json({ error: 'Parameter videoId diperlukan' });
        return;
      }

      const mediaType: 'audio' | 'video' = req.query.media === 'video' ? 'video' : 'audio';
      const authConfig = extractAuthFromRequest(req.headers);
      let resolution;
      try {
        resolution = await resolveAudioStreamInfo(videoId, authConfig, { media: mediaType });
      } catch (resolveErr: unknown) {
        if (req.query.check === '1') {
          res.status(200).json({
            available: false,
            status: 'unavailable',
            reason: resolveErr instanceof Error ? resolveErr.message : 'Gagal memeriksa stream',
            media: mediaType,
          });
          return;
        }
        res.status(502).json({
          error: 'Gagal menghubungi sumber audio YouTube',
          status: 'unavailable',
        });
        return;
      }

      if (resolution.refreshedOAuth) {
        const secure = req.headers['x-forwarded-proto'] === 'https' || req.secure;
        res.setHeader(
          'Set-Cookie',
          buildExtractorSetCookieHeader(
            { ...authConfig, oauthTokens: resolution.refreshedOAuth },
            secure
          )
        );
      }

      if (req.query.check === '1') {
        res.status(200).json({
          available: Boolean(resolution.stream),
          status: resolution.status,
          reason: resolution.reason,
          media: mediaType,
        });
        return;
      }
      let streamInfo = resolution.stream;
      if (!streamInfo || !/^https?:\/\//i.test(streamInfo.url)) {
        res.status(404).json({
          error:
            mediaType === 'video'
              ? 'Video stream tidak tersedia untuk video ini'
              : 'Audio stream tidak tersedia untuk video ini',
          status: resolution.status,
          reason: resolution.reason,
        });
        return;
      }

      const controller = new AbortController();
      req.on('close', () => controller.abort());

      const incomingRange =
        typeof req.headers.range === 'string' && req.headers.range.trim()
          ? req.headers.range.trim()
          : undefined;
      const rangePlan = parseIncomingByteRange(
        incomingRange,
        req.method === 'HEAD' && !incomingRange ? 2 : STREAM_CHUNK_BYTES
      );

      const fetchChunkWithRange = async (info: NonNullable<typeof streamInfo>, rangeStr: string) => {
        const headers: Record<string, string> = {
          'User-Agent': info.userAgent,
          Range: rangeStr,
          ...(info.extraHeaders || {}),
        };
        const timeoutCtrl = new AbortController();
        const timeoutId = setTimeout(() => timeoutCtrl.abort(), 16000);
        const onParentAbort = () => timeoutCtrl.abort();
        controller.signal.addEventListener('abort', onParentAbort, { once: true });
        try {
          return await fetch(info.url, {
            headers,
            redirect: 'follow',
            signal: timeoutCtrl.signal,
          });
        } finally {
          clearTimeout(timeoutId);
          controller.signal.removeEventListener('abort', onParentAbort);
        }
      };

      const fetchChunkWithRetry = async (rangeStr: string): Promise<globalThis.Response> => {
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 3 && !controller.signal.aborted; attempt++) {
          try {
            const response = await fetchChunkWithRange(streamInfo!, rangeStr);
            if (response.status !== 403 && response.status !== 410 && response.status < 500) {
              return response;
            }
            if (attempt === 2) {
              return response;
            }
            void response.body?.cancel().catch(() => {});
          } catch (err: unknown) {
            if (controller.signal.aborted) throw err;
            lastErr = err;
            if (attempt === 2) throw err;
          }
          invalidateAudioStreamCache(videoId);
          const refreshed = await resolveAudioStreamUrl(videoId, authConfig, { media: mediaType });
          if (refreshed && /^https?:\/\//i.test(refreshed.url)) {
            streamInfo = refreshed;
          } else if (lastErr && attempt >= 1) {
            throw lastErr;
          }
        }
        throw lastErr || new Error('Upstream chunk retry exhausted');
      };

      let upstream: globalThis.Response;
      try {
        upstream = await fetchChunkWithRetry(rangePlan.upstreamRangeHeader);
      } catch (fetchErr: unknown) {
        if (controller.signal.aborted || (fetchErr as { name?: string })?.name === 'AbortError') return;
        res.status(502).json({ error: 'Gagal menghubungi upstream audio YouTube' });
        return;
      }

      if (upstream.status === 416) {
        void upstream.body?.cancel().catch(() => {});
        const cr = upstream.headers.get('content-range');
        if (cr) res.setHeader('Content-Range', cr);
        res.status(416).end();
        return;
      }

      if (!upstream.ok && upstream.status !== 206) {
        void upstream.body?.cancel().catch(() => {});
        res.status(502).json({ error: `Upstream media status ${upstream.status}` });
        return;
      }

      const upstreamType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const resolvedMime =
        upstreamType.startsWith('audio/') || upstreamType.startsWith('video/')
          ? upstreamType
          : streamInfo.mimeType;

      const knownTotalBytes =
        parseTotalBytesFromContentRange(upstream.headers.get('content-range')) ??
        (streamInfo.contentLength && Number.isFinite(Number(streamInfo.contentLength))
          ? Number(streamInfo.contentLength)
          : null);

      res.setHeader('Content-Type', resolvedMime);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'no-store');

      if (req.query.download === '1' || req.query.download === 'true') {
        const rawTitle = typeof req.query.title === 'string' ? req.query.title : undefined;
        const filename = buildAudioDownloadFilename(rawTitle, videoId, resolvedMime);
        res.setHeader('Content-Disposition', buildContentDispositionHeader(filename));
        res.setHeader('X-Suggested-Filename', encodeURIComponent(filename));
      }

      if (req.method === 'HEAD') {
        void upstream.body?.cancel().catch(() => {});
        if (incomingRange && knownTotalBytes !== null) {
          const effectiveEnd = Math.min(rangePlan.boundedEnd, Math.max(0, knownTotalBytes - 1));
          const partLen = Math.max(0, effectiveEnd - rangePlan.start + 1);
          res.status(206);
          res.setHeader('Content-Range', `bytes ${rangePlan.start}-${effectiveEnd}/${knownTotalBytes}`);
          res.setHeader('Content-Length', String(partLen));
        } else {
          res.status(200);
          if (knownTotalBytes !== null) {
            res.setHeader('Content-Length', String(knownTotalBytes));
          }
        }
        res.end();
        return;
      }

      if (!upstream.body) {
        res.status(502).json({ error: 'Stream media kosong dari upstream' });
        return;
      }

      // Client requested a specific Range: return this bounded 206 chunk directly so <audio>/<video>
      // native buffering and seeking seamlessly request subsequent ranges as playback advances.
      if (incomingRange) {
        res.status(upstream.status);
        const contentLength = upstream.headers.get('content-length');
        if (contentLength) res.setHeader('Content-Length', contentLength);
        const contentRange = upstream.headers.get('content-range');
        if (contentRange) res.setHeader('Content-Range', contentRange);

        const nodeStream = Readable.fromWeb(upstream.body as any);
        nodeStream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        req.on('close', () => {
          nodeStream.destroy();
        });
        nodeStream.pipe(res);
        return;
      }

      // Full-file 200 OK request (e.g. direct download or non-ranged client):
      // Stitch bounded 2 MiB chunks seamlessly into a single 200 OK stream.
      res.status(200);
      if (knownTotalBytes !== null) {
        res.setHeader('Content-Length', String(knownTotalBytes));
      } else {
        const contentLength = upstream.headers.get('content-length');
        if (contentLength) res.setHeader('Content-Length', contentLength);
      }

      async function* streamBoundedChunks() {
        const firstChunkLen = Number(upstream.headers.get('content-length') || 0);
        const firstReader = upstream.body!.getReader();
        let bytesReadFirst = 0;
        try {
          while (!controller.signal.aborted) {
            const { done, value } = await firstReader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              bytesReadFirst += value.byteLength;
              yield value;
            }
          }
        } finally {
          firstReader.releaseLock();
        }

        if (
          controller.signal.aborted ||
          upstream.status !== 206 ||
          knownTotalBytes === null
        ) {
          return;
        }

        let offset = bytesReadFirst > 0 ? bytesReadFirst : firstChunkLen;
        while (offset < knownTotalBytes && !controller.signal.aborted) {
          const nextEnd = Math.min(offset + STREAM_CHUNK_BYTES - 1, knownTotalBytes - 1);
          const nextRange = `bytes=${offset}-${nextEnd}`;
          let nextRes: globalThis.Response;
          try {
            nextRes = await fetchChunkWithRetry(nextRange);
          } catch {
            break;
          }
          if ((!nextRes.ok && nextRes.status !== 206) || !nextRes.body) {
            void nextRes.body?.cancel().catch(() => {});
            break;
          }
          const reader = nextRes.body.getReader();
          let chunkBytes = 0;
          let readFailed = false;
          try {
            while (!controller.signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                chunkBytes += value.byteLength;
                yield value;
              }
            }
          } catch {
            readFailed = true;
          } finally {
            reader.releaseLock();
          }
          if (chunkBytes <= 0 && !readFailed) break;
          offset += chunkBytes;
        }
      }

      const stitchedStream = Readable.from(streamBoundedChunks());
      stitchedStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      req.on('close', () => {
        controller.abort();
        stitchedStream.destroy();
      });
      stitchedStream.pipe(res);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      const message = err instanceof Error ? err.message : 'Gagal memutar stream media';
      if (!res.headersSent) {
        res.status(502).json({ error: message });
      }
    }
  };

  app.get('/api/youtube/audio-stream', handleAudioStream);
  app.head('/api/youtube/audio-stream', handleAudioStream);

  app.use('/api', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ error: 'Endpoint API tidak ditemukan' });
  });

  // Setup Vite middlewares for dev or static files for prod
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      '/assets',
      express.static(path.join(distDir, 'assets'), {
        maxAge: '365d',
        immutable: true,
      })
    );
    app.use(
      express.static(distDir, {
        maxAge: '1h',
      })
    );
  app.get('*', (req: Request, res: Response, next: express.NextFunction) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'), (err) => {
        if (err && !res.headersSent) {
          res.status(404).send('Halaman tidak ditemukan');
        }
      });
    });
  } else {
    const viteReady = createViteServer({
      server: {
        middlewareMode: true,
        host: HOST,
        port: PORT,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.get('/@vite/client', (_req: Request, res: Response) => {
      res.type('application/javascript').send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) { return url; }
export class ErrorOverlay {}
`);
    });
    app.use((req: Request, res: Response, next: express.NextFunction) => {
      viteReady
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  }

  app.use(
    (
      err: unknown,
      req: Request,
      res: Response,
      _next: express.NextFunction
    ) => {
      if (res.headersSent) return;
      const errObj = (err && typeof err === 'object' ? err : {}) as {
        status?: number;
        statusCode?: number;
        message?: string;
      };
      const status =
        Number.isInteger(errObj.status) && (errObj.status as number) >= 400 && (errObj.status as number) < 500
          ? (errObj.status as number)
          : 502;
      if (req.path.startsWith('/api/')) {
        res.status(status).json({
          error: errObj.message || 'Terjadi gangguan sementara pada layanan server',
        });
        return;
      }
      res.status(status).type('text/plain').send('Layanan sedang sibuk, silakan muat ulang halaman.');
    }
  );

  const server = app.listen(PORT, HOST, () => {
    console.log(`CastTube server active on port ${PORT}`);
  });
  server.on('error', (err) => {
    console.error('Server listen error:', err);
    process.exit(1);
  });
}

startServer().catch((err) => {
  console.error('Fatal server start error:', err);
  process.exit(1);
});
