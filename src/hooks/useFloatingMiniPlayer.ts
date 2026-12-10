import { useCallback, useEffect, useRef, useState } from 'react';
import { Video } from '../types';
import { formatTime } from '../utils/format';
import { getPlaybackClockSnapshot, subscribePlaybackClock } from '../utils/playbackClock';
import { getActiveCssThemeColors, THEME_COLORS_CHANGED_EVENT } from '../utils/themeColors';
import { audioKeepAlive } from '../utils/audioKeepAlive';

interface DocumentPictureInPictureAPI {
  requestWindow: (options?: { width?: number; height?: number }) => Promise<Window>;
  window?: Window | null;
}

interface UseFloatingMiniPlayerOptions {
  currentVideo: Video | null;
  isPlaying: boolean;
  hasNext: boolean;
  hasPrev?: boolean;
  playbackRate?: number;
  isMuted?: boolean;
  autoPopupOnMinimize?: boolean;
  autoClosePopupOnReturn?: boolean;
  onPlayPause: () => void;
  onSkipBack: (seconds?: number) => void;
  onSkipForward: (seconds?: number) => void;
  onSeek?: (seconds: number) => void;
  onPrev?: () => void;
  onNext: () => void;
  onCycleSpeed?: () => void;
  onToggleMute?: () => void;
}

export interface OpenFloatingPopupOptions {
  silent?: boolean;
  videoOverride?: Video;
  manual?: boolean;
}

export type FloatingPopupMode = 'document' | 'video' | 'inapp' | null;

interface PipVideoElement extends HTMLVideoElement {
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
  autoPictureInPicture?: boolean;
}

function drawSafeRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

interface CachedPipGradients {
  themeKey: string;
  colors: ReturnType<typeof getActiveCssThemeColors>;
  bgGrad: CanvasGradient;
  orb1: CanvasGradient;
  orb2: CanvasGradient;
  barGrad: CanvasGradient;
  artGrad: CanvasGradient;
}

export function useFloatingMiniPlayer({
  currentVideo,
  isPlaying,
  hasNext,
  hasPrev = false,
  playbackRate = 1,
  isMuted = false,
  autoPopupOnMinimize = true,
  autoClosePopupOnReturn = false,
  onPlayPause,
  onSkipBack,
  onSkipForward,
  onSeek,
  onPrev,
  onNext,
  onCycleSpeed,
  onToggleMute,
}: UseFloatingMiniPlayerOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const [mode, setMode] = useState<FloatingPopupMode>(null);
  const [openNonce, setOpenNonce] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [supportsAutoPip, setSupportsAutoPip] = useState(false);

  const pipWindowRef = useRef<Window | null>(null);
  const clockUnsubRef = useRef<(() => void) | null>(null);
  const syncingVideoPipRef = useRef(false);
  const videoPipStateRef = useRef<{
    videoEl: PipVideoElement | null;
    canvasEl: HTMLCanvasElement | null;
    drawInterval: ReturnType<typeof setInterval> | null;
    primedInterval: ReturnType<typeof setInterval> | null;
    thumbImg: HTMLImageElement | null;
    thumbVideoId: string | null;
    cachedGrads: CachedPipGradients | null;
    cleanupListeners: (() => void) | null;
  }>({
    videoEl: null,
    canvasEl: null,
    drawInterval: null,
    primedInterval: null,
    thumbImg: null,
    thumbVideoId: null,
    cachedGrads: null,
    cleanupListeners: null,
  });

  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const modeRef = useRef<FloatingPopupMode>(mode);
  modeRef.current = mode;
  const wasHiddenSinceOpenRef = useRef(false);
  const openedByMinimizeRef = useRef(false);
  const lastAutoTriggerAtRef = useRef(0);
  const exitingOsPipRef = useRef(false);
  const osPipPauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastVisibilityChangeAtRef = useRef(0);

  const propsRef = useRef({
    currentVideo,
    isPlaying,
    hasNext,
    hasPrev,
    playbackRate,
    isMuted,
    autoPopupOnMinimize,
    autoClosePopupOnReturn,
    onPlayPause,
    onSkipBack,
    onSkipForward,
    onSeek,
    onPrev,
    onNext,
    onCycleSpeed,
    onToggleMute,
  });
  propsRef.current = {
    currentVideo,
    isPlaying,
    hasNext,
    hasPrev,
    playbackRate,
    isMuted,
    autoPopupOnMinimize,
    autoClosePopupOnReturn,
    onPlayPause,
    onSkipBack,
    onSkipForward,
    onSeek,
    onPrev,
    onNext,
    onCycleSpeed,
    onToggleMute,
  };

  const isTopWindow = typeof window !== 'undefined' && window.self === window.top;
  const supportsDocumentPip =
    typeof window !== 'undefined' && 'documentPictureInPicture' in window && isTopWindow;
  const supportsVideoPip =
    typeof document !== 'undefined' &&
    Boolean(
      document.pictureInPictureEnabled ||
        (typeof HTMLVideoElement !== 'undefined' &&
          ('requestPictureInPicture' in HTMLVideoElement.prototype ||
            'webkitSetPresentationMode' in HTMLVideoElement.prototype))
    );
  const supportsCanvasCapture =
    typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.captureStream === 'function';
  const canOpenOsPip = supportsDocumentPip || (supportsVideoPip && supportsCanvasCapture);
  const isSupported = true;

  const exitActiveOsPip = useCallback(() => {
    exitingOsPipRef.current = true;
    if (osPipPauseTimerRef.current) {
      clearTimeout(osPipPauseTimerRef.current);
      osPipPauseTimerRef.current = null;
    }
    const vp = videoPipStateRef.current;
    if (vp.drawInterval) {
      clearInterval(vp.drawInterval);
      vp.drawInterval = null;
    }
    if (vp.cleanupListeners) {
      vp.cleanupListeners();
      vp.cleanupListeners = null;
    }
    if (typeof document !== 'undefined' && vp.videoEl && document.pictureInPictureElement === vp.videoEl) {
      try {
        void document.exitPictureInPicture().catch(() => {});
      } catch {
        // ignore
      }
    }
    if (vp.videoEl) {
      try {
        if (vp.videoEl.webkitPresentationMode === 'picture-in-picture') {
          vp.videoEl.webkitSetPresentationMode?.('inline');
        }
        if (!propsRef.current.isPlaying) {
          vp.videoEl.pause();
        }
      } catch {
        // ignore
      }
    }
    setTimeout(() => {
      exitingOsPipRef.current = false;
    }, 450);
  }, []);

  const destroyVideoPip = useCallback(() => {
    exitActiveOsPip();
    const vp = videoPipStateRef.current;
    if (vp.primedInterval) {
      clearInterval(vp.primedInterval);
      vp.primedInterval = null;
    }
    if (vp.videoEl) {
      try {
        const srcObj = vp.videoEl.srcObject as MediaStream | null;
        if (srcObj) {
          srcObj.getTracks().forEach((t) => t.stop());
        }
        vp.videoEl.srcObject = null;
        vp.videoEl.remove();
      } catch {
        // ignore
      }
      vp.videoEl = null;
    }
    vp.canvasEl = null;
    vp.thumbImg = null;
    vp.thumbVideoId = null;
    vp.cachedGrads = null;
  }, [exitActiveOsPip]);

  const cleanupResources = useCallback(() => {
    if (clockUnsubRef.current) {
      clockUnsubRef.current();
      clockUnsubRef.current = null;
    }
    exitActiveOsPip();
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      try {
        pipWindowRef.current.close();
      } catch {
        // ignore
      }
    }
    pipWindowRef.current = null;
    isOpenRef.current = false;
    modeRef.current = null;
    setIsOpen(false);
    setMode(null);
    wasHiddenSinceOpenRef.current = false;
    openedByMinimizeRef.current = false;
  }, [exitActiveOsPip]);

  const renderDocumentPipContents = useCallback((win: Window) => {
    const doc = win.document;
    const {
      currentVideo: vid,
      isPlaying: playing,
      hasNext: nextAvail,
      hasPrev: prevAvail,
      playbackRate: rate,
      isMuted: muted,
    } = propsRef.current;

    const titleEl = doc.getElementById('ct-pip-title');
    const channelEl = doc.getElementById('ct-pip-channel');
    const thumbEl = doc.getElementById('ct-pip-thumb') as HTMLImageElement | null;
    const statusEl = doc.getElementById('ct-pip-status');
    const playBtn = doc.getElementById('ct-pip-play');
    const prevBtn = doc.getElementById('ct-pip-prev') as HTMLButtonElement | null;
    const nextBtn = doc.getElementById('ct-pip-next') as HTMLButtonElement | null;
    const speedBtn = doc.getElementById('ct-pip-speed');
    const muteBtn = doc.getElementById('ct-pip-mute');

    if (titleEl) titleEl.textContent = vid?.title || 'Tidak ada audio aktif';
    if (channelEl) channelEl.textContent = vid?.channelTitle || 'CastTube';
    if (thumbEl && vid?.thumbnail && thumbEl.src !== vid.thumbnail) {
      thumbEl.src = vid.thumbnail;
      thumbEl.alt = vid.title;
    }
    if (statusEl) {
      statusEl.textContent = playing ? 'Audio Popup Aktif · Audio Saja' : 'Audio Dijeda · Audio Saja';
      statusEl.style.color = playing ? '#34d399' : '#94a3b8';
    }
    if (playBtn) {
      playBtn.textContent = playing ? 'Jeda' : 'Putar';
      playBtn.setAttribute('aria-label', playing ? 'Jeda' : 'Putar');
    }
    if (prevBtn) {
      prevBtn.disabled = !prevAvail;
      prevBtn.style.opacity = prevAvail ? '1' : '0.4';
    }
    if (nextBtn) {
      nextBtn.disabled = !nextAvail;
      nextBtn.style.opacity = nextAvail ? '1' : '0.4';
    }
    if (speedBtn) {
      speedBtn.textContent = `${rate}x`;
    }
    if (muteBtn) {
      muteBtn.textContent = muted ? 'Bisu' : 'Suara';
      muteBtn.style.color = muted ? '#fb7185' : '#e2e8f0';
    }

    const snap = getPlaybackClockSnapshot();
    const timeEl = doc.getElementById('ct-pip-time');
    const barFillEl = doc.getElementById('ct-pip-bar-fill');
    if (timeEl) {
      timeEl.textContent = `${formatTime(snap.currentTime)} / ${formatTime(snap.duration)}`;
    }
    if (barFillEl) {
      const pct =
        snap.duration > 0
          ? Math.min(100, Math.max(0, (snap.currentTime / snap.duration) * 100))
          : 0;
      barFillEl.style.width = `${pct}%`;
    }
  }, []);

  useEffect(() => {
    if (mode === 'document' && pipWindowRef.current && !pipWindowRef.current.closed) {
      renderDocumentPipContents(pipWindowRef.current);
    }
  }, [
    mode,
    currentVideo?.id,
    currentVideo?.title,
    isPlaying,
    hasNext,
    hasPrev,
    playbackRate,
    isMuted,
    renderDocumentPipContents,
  ]);

  const drawAudioPipFrame = useCallback(() => {
    const vp = videoPipStateRef.current;
    const canvas = vp.canvasEl;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const vid = propsRef.current.currentVideo;
    const playing = propsRef.current.isPlaying;
    const w = canvas.width;
    const h = canvas.height;
    const artX = 28;
    const artY = 44;
    const artW = 192;
    const artH = 144;

    if (!vp.cachedGrads) {
      const colors = getActiveCssThemeColors();
      const bgGrad = ctx.createLinearGradient(0, 0, w, h);
      bgGrad.addColorStop(0, '#090d1a');
      bgGrad.addColorStop(1, '#111827');

      const orb1 = ctx.createRadialGradient(w * 0.15, h * 0.18, 10, w * 0.15, h * 0.18, w * 0.55);
      orb1.addColorStop(0, `${colors.startHex}44`);
      orb1.addColorStop(1, 'transparent');

      const orb2 = ctx.createRadialGradient(w * 0.88, h * 0.82, 10, w * 0.88, h * 0.82, w * 0.55);
      orb2.addColorStop(0, `${colors.glowHex}3d`);
      orb2.addColorStop(1, 'transparent');

      const barGrad = ctx.createLinearGradient(0, 0, w, 0);
      barGrad.addColorStop(0, colors.startHex);
      barGrad.addColorStop(0.5, colors.midHex);
      barGrad.addColorStop(1, colors.glowHex);

      const artGrad = ctx.createLinearGradient(artX, artY, artX + artW, artY + artH);
      artGrad.addColorStop(0, colors.startHex);
      artGrad.addColorStop(1, colors.endHex);

      vp.cachedGrads = {
        themeKey: `${colors.startHex}-${colors.midHex}-${colors.endHex}-${colors.glowHex}`,
        colors,
        bgGrad,
        orb1,
        orb2,
        barGrad,
        artGrad,
      };
    }

    const { colors, bgGrad, orb1, orb2, barGrad, artGrad } = vp.cachedGrads;

    if (vid && vp.thumbVideoId !== vid.id) {
      vp.thumbVideoId = vid.id;
      vp.thumbImg = null;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.referrerPolicy = 'no-referrer';
      img.onload = () => {
        if (videoPipStateRef.current.thumbVideoId === vid.id) {
          videoPipStateRef.current.thumbImg = img;
          drawAudioPipFrame();
        }
      };
      img.onerror = () => {
        if (videoPipStateRef.current.thumbVideoId === vid.id) {
          videoPipStateRef.current.thumbImg = null;
        }
      };
      // Distinct query avoids CORS cache collision with non-CORS <img> tags elsewhere in DOM
      img.src = `https://i.ytimg.com/vi/${encodeURIComponent(vid.id)}/mqdefault.jpg?pip=1`;
    }

    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = orb1;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = orb2;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = barGrad;
    ctx.fillRect(0, 0, w, 6);

    ctx.save();
    drawSafeRoundRect(ctx, artX, artY, artW, artH, 18);
    ctx.clip();
    if (vp.thumbImg && vp.thumbImg.complete && vp.thumbImg.naturalWidth > 0) {
      try {
        ctx.drawImage(vp.thumbImg, artX, artY, artW, artH);
      } catch {
        ctx.fillStyle = artGrad;
        ctx.fillRect(artX, artY, artW, artH);
      }
    } else {
      ctx.fillStyle = artGrad;
      ctx.fillRect(artX, artY, artW, artH);
    }
    ctx.restore();

    // Animated equalizer bars representing audio-only mode (also emits fresh stream frames)
    const eqCount = 14;
    const nowSec = Date.now() / 160;
    const eqStartX = 244;
    const eqBaseY = 236;
    for (let i = 0; i < eqCount; i++) {
      const amp = playing ? 0.35 + 0.65 * Math.abs(Math.sin(nowSec + i * 0.65)) : 0.18;
      const barH = Math.round(10 + amp * 34);
      const bx = eqStartX + i * 16;
      ctx.fillStyle = i % 2 === 0 ? colors.midHex : colors.glowHex;
      drawSafeRoundRect(ctx, bx, eqBaseY - barH, 9, barH, 4);
      ctx.fill();
    }

    ctx.fillStyle = playing ? '#34d399' : '#94a3b8';
    ctx.font = '700 16px system-ui, -apple-system, sans-serif';
    ctx.fillText(playing ? 'AUDIO POPUP AKTIF' : 'AUDIO DIJEDA', 244, 68);

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 22px system-ui, -apple-system, sans-serif';
    const rawTitle = vid?.title || 'CastTube';
    const words = rawTitle.split(' ');
    let line1 = '';
    let line2 = '';
    for (const word of words) {
      if ((line1 + ' ' + word).trim().length <= 28 && !line2) {
        line1 = (line1 + ' ' + word).trim();
      } else if ((line2 + ' ' + word).trim().length <= 26) {
        line2 = (line2 + ' ' + word).trim();
      } else {
        line2 = line2 ? `${line2.replace(/\s+$/, '')}…` : `${line1}…`;
        break;
      }
    }
    ctx.fillText(line1, 244, 108);
    if (line2) {
      ctx.fillText(line2, 244, 138);
    }

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 17px system-ui, -apple-system, sans-serif';
    ctx.fillText((vid?.channelTitle || 'CastTube').slice(0, 34), 244, 174);

    const snap = getPlaybackClockSnapshot();
    const pct = snap.duration > 0 ? Math.min(1, Math.max(0, snap.currentTime / snap.duration)) : 0;
    const trackX = 28;
    const trackY = 288;
    const trackW = w - 56;
    ctx.fillStyle = 'rgba(148, 163, 184, 0.25)';
    drawSafeRoundRect(ctx, trackX, trackY, trackW, 10, 5);
    ctx.fill();
    if (pct > 0) {
      ctx.fillStyle = barGrad;
      drawSafeRoundRect(ctx, trackX, trackY, Math.max(12, trackW * pct), 10, 5);
      ctx.fill();
    }

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '600 16px ui-monospace, monospace';
    ctx.fillText(`${formatTime(snap.currentTime)} / ${formatTime(snap.duration)}`, trackX, 326);
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('CastTube Audio PiP', w - 196, 326);
  }, []);

  // Keep primed canvas stream + OS Video PiP synchronized with play/pause state
  useEffect(() => {
    const vp = videoPipStateRef.current;
    if (vp.primedInterval) {
      clearInterval(vp.primedInterval);
      vp.primedInterval = null;
    }
    if (vp.drawInterval) {
      clearInterval(vp.drawInterval);
      vp.drawInterval = null;
    }

    if (!vp.videoEl || !vp.canvasEl) return;

    vp.videoEl.autoPictureInPicture = Boolean(
      autoPopupOnMinimize && isPlaying && currentVideo
    );

    drawAudioPipFrame();

    let unsubBeat: (() => void) | null = null;
    if (mode === 'video') {
      syncingVideoPipRef.current = true;
      try {
        if (isPlaying && vp.videoEl.paused) {
          void vp.videoEl.play().catch(() => {});
        } else if (!isPlaying && !vp.videoEl.paused) {
          vp.videoEl.pause();
        }
      } finally {
        setTimeout(() => {
          syncingVideoPipRef.current = false;
        }, 120);
      }

      if (isPlaying) {
        vp.drawInterval = setInterval(drawAudioPipFrame, 160);
        unsubBeat = audioKeepAlive.subscribeHeartbeat(drawAudioPipFrame);
      }
    } else if (isPlaying && currentVideo && autoPopupOnMinimize) {
      // Keep the muted canvas stream warm with decoded frames on mobile Chrome / iOS Safari
      // so native Auto-PiP & manual OS PiP launch synchronously with zero readyState=0 errors.
      if (vp.videoEl.paused) {
        void vp.videoEl.play().catch(() => {});
      }
      vp.primedInterval = setInterval(drawAudioPipFrame, 500);
      unsubBeat = audioKeepAlive.subscribeHeartbeat(drawAudioPipFrame);
    } else if (!isPlaying && !vp.videoEl.paused) {
      vp.videoEl.pause();
    }

    return () => {
      if (unsubBeat) {
        unsubBeat();
      }
      if (vp.drawInterval) {
        clearInterval(vp.drawInterval);
        vp.drawInterval = null;
      }
      if (vp.primedInterval) {
        clearInterval(vp.primedInterval);
        vp.primedInterval = null;
      }
    };
  }, [mode, isPlaying, currentVideo?.id, autoPopupOnMinimize, drawAudioPipFrame]);

  useEffect(() => {
    const syncPipTheme = () => {
      videoPipStateRef.current.cachedGrads = null;
      if (modeRef.current === 'video') {
        drawAudioPipFrame();
      }
      const pipWin = pipWindowRef.current;
      if (!pipWin || pipWin.closed) return;
      const colors = getActiveCssThemeColors();
      const rootStyle = pipWin.document.documentElement.style;
      rootStyle.setProperty('--ct-start', colors.startHex);
      rootStyle.setProperty('--ct-mid', colors.midHex);
      rootStyle.setProperty('--ct-end', colors.endHex);
      rootStyle.setProperty('--ct-glow', colors.glowHex);
      rootStyle.setProperty('--ct-btn-text', colors.btnText);
    };
    window.addEventListener(THEME_COLORS_CHANGED_EVENT, syncPipTheme);
    return () => {
      window.removeEventListener(THEME_COLORS_CHANGED_EVENT, syncPipTheme);
      cleanupResources();
      destroyVideoPip();
    };
  }, [cleanupResources, destroyVideoPip, drawAudioPipFrame]);

  const ensurePrimedVideoPip = useCallback((): PipVideoElement | null => {
    if (
      typeof document === 'undefined' ||
      !supportsVideoPip ||
      !supportsCanvasCapture
    ) {
      return null;
    }
    const vp = videoPipStateRef.current;
    if (!vp.canvasEl) {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      vp.canvasEl = canvas;
    }
    if (!vp.videoEl || !vp.videoEl.isConnected) {
      const videoEl = document.createElement('video') as PipVideoElement;
      videoEl.muted = true;
      videoEl.loop = true;
      videoEl.playsInline = true;
      videoEl.autoplay = true;
      videoEl.disablePictureInPicture = false;
      videoEl.autoPictureInPicture = Boolean(propsRef.current.autoPopupOnMinimize);
      videoEl.setAttribute('playsinline', '');
      videoEl.setAttribute('webkit-playsinline', '');
      videoEl.setAttribute('muted', '');
      videoEl.setAttribute('aria-hidden', 'true');
      // Use a real 160x90 opacity:1 compositor layer behind main app UI instead of a 2x2 pixel
      // so mobile Chrome Auto-PiP heuristics treat it as an eligible playing video element.
      videoEl.style.position = 'fixed';
      videoEl.style.bottom = '8px';
      videoEl.style.left = '8px';
      videoEl.style.width = '160px';
      videoEl.style.height = '90px';
      videoEl.style.opacity = '1';
      videoEl.style.pointerEvents = 'none';
      videoEl.style.zIndex = '-1';
      document.body.appendChild(videoEl);
      vp.videoEl = videoEl;
    }

    if (!vp.videoEl.srcObject) {
      try {
        vp.videoEl.srcObject = vp.canvasEl.captureStream(10);
      } catch {
        return null;
      }
    }

    // Draw immediately AFTER captureStream() is wired and nudge a second frame on rAF
    // so Chrome Android and iOS Safari receive decoded video frames and fire loadedmetadata quickly.
    drawAudioPipFrame();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => drawAudioPipFrame());
    }
    return vp.videoEl;
  }, [supportsVideoPip, supportsCanvasCapture, drawAudioPipFrame]);

  // Pre-warm the canvas stream lazily whenever an active track is loaded so manual PiP taps
  // already have loadedmetadata (readyState >= 1) synchronously inside the mobile tap gesture.
  useEffect(() => {
    if (supportsDocumentPip || !supportsVideoPip || !supportsCanvasCapture || !currentVideo) {
      return;
    }
    ensurePrimedVideoPip();
  }, [
    supportsDocumentPip,
    supportsVideoPip,
    supportsCanvasCapture,
    currentVideo?.id,
    ensurePrimedVideoPip,
  ]);

  // Synchronously warm up the muted canvas <video> inside mobile Play/Popup tap gestures
  // for both Chromium Android (standard Picture-in-Picture) and iOS Safari (webkitSetPresentationMode).
  const primeOsPip = useCallback(() => {
    if (supportsDocumentPip || !supportsVideoPip || !supportsCanvasCapture) {
      return;
    }
    const videoEl = ensurePrimedVideoPip();
    if (!videoEl) return;
    try {
      videoEl.autoPictureInPicture = Boolean(propsRef.current.autoPopupOnMinimize);
      if (videoEl.paused) {
        void videoEl.play().catch(() => {});
      }
      const vp = videoPipStateRef.current;
      if (!vp.primedInterval && propsRef.current.isPlaying) {
        vp.primedInterval = setInterval(drawAudioPipFrame, 500);
      }
    } catch {
      // ignore
    }
  }, [supportsDocumentPip, supportsVideoPip, supportsCanvasCapture, ensurePrimedVideoPip, drawAudioPipFrame]);

  const openOsPipWindow = useCallback(
    async (options?: OpenFloatingPopupOptions): Promise<FloatingPopupMode> => {
      setError(null);
      if (options?.videoOverride) {
        propsRef.current.currentVideo = options.videoOverride;
      }
      if (!propsRef.current.currentVideo) {
        if (!options?.silent) {
          setError('Pilih atau putar audio terlebih dahulu untuk membuka jendela mengambang.');
        }
        return null;
      }

      // Desktop Document Picture-in-Picture (Audio-Only Interactive Controller Card)
      if (supportsDocumentPip) {
        try {
          if (pipWindowRef.current && !pipWindowRef.current.closed) {
            if (!options?.silent) pipWindowRef.current.focus();
            renderDocumentPipContents(pipWindowRef.current);
            setIsOpen(true);
            setMode('document');
            return 'document';
          }
          cleanupResources();

          const api = (window as unknown as { documentPictureInPicture: DocumentPictureInPictureAPI })
            .documentPictureInPicture;
          const pipWin = await api.requestWindow({
            width: 416,
            height: 224,
          });
          pipWindowRef.current = pipWin;

          const doc = pipWin.document;
          doc.title = 'CastTube · Audio Popup';
          const themeColors = getActiveCssThemeColors();
          const pipRootStyle = doc.documentElement.style;
          pipRootStyle.setProperty('--ct-start', themeColors.startHex);
          pipRootStyle.setProperty('--ct-mid', themeColors.midHex);
          pipRootStyle.setProperty('--ct-end', themeColors.endHex);
          pipRootStyle.setProperty('--ct-glow', themeColors.glowHex);
          pipRootStyle.setProperty('--ct-btn-text', themeColors.btnText);
          const style = doc.createElement('style');
          style.textContent = `
            * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }
            body {
              background: radial-gradient(circle at 0% 0%, color-mix(in srgb, var(--ct-start) 26%, transparent), transparent 55%),
                          radial-gradient(circle at 100% 100%, color-mix(in srgb, var(--ct-glow) 24%, transparent), transparent 55%),
                          #090d1a;
              color: #f8fafc; padding: 14px; display: flex;
              flex-direction: column; justify-content: space-between; height: 100vh; overflow: hidden; gap: 10px;
            }
            .top { display: flex; gap: 12px; align-items: center; }
            .thumb { width: 64px; height: 64px; border-radius: 14px; object-fit: cover; background: #1e293b; flex-shrink: 0; border: 1px solid rgba(255,255,255,0.14); }
            .meta { min-width: 0; flex: 1; }
            .status { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 3px; }
            .title { font-size: 13px; font-weight: 700; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
            .channel { font-size: 11px; color: #94a3b8; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .progress-wrap { margin-top: 2px; }
            .bar-hit { padding: 5px 0; cursor: pointer; }
            .bar { width: 100%; height: 7px; border-radius: 999px; background: rgba(148,163,184,0.22); overflow: hidden; }
            .bar-fill { height: 100%; width: 0%; background: linear-gradient(90deg, var(--ct-start), var(--ct-mid), var(--ct-end), var(--ct-glow)); transition: width 0.2s linear; }
            .time { margin-top: 2px; font-size: 11px; color: #cbd5e1; font-family: ui-monospace, monospace; display: flex; justify-content: space-between; }
            .controls { display: flex; align-items: center; justify-content: space-between; gap: 5px; }
            button {
              border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; padding: 7px 9px; font-size: 11px; font-weight: 700;
              cursor: pointer; background: rgba(30,41,59,0.85); color: #e2e8f0; transition: transform 0.15s, background 0.15s; white-space: nowrap;
            }
            button:hover { background: rgba(51,65,85,0.95); }
            button.primary { background: linear-gradient(135deg, var(--ct-start), var(--ct-mid), var(--ct-end)); color: var(--ct-btn-text); flex: 1; border: 0; }
            button.primary:hover { filter: brightness(1.08); }
            button:disabled { cursor: not-allowed; }
          `;
          doc.head.appendChild(style);

          doc.body.innerHTML = `
            <div class="top">
              <img id="ct-pip-thumb" class="thumb" referrerpolicy="no-referrer" alt="" />
              <div class="meta">
                <div id="ct-pip-status" class="status"></div>
                <div id="ct-pip-title" class="title"></div>
                <div id="ct-pip-channel" class="channel"></div>
              </div>
            </div>
            <div class="progress-wrap">
              <div id="ct-pip-bar-hit" class="bar-hit" title="Ketuk untuk melompat posisi audio">
                <div class="bar"><div id="ct-pip-bar-fill" class="bar-fill"></div></div>
              </div>
              <div class="time">
                <span id="ct-pip-time">0:00 / 0:00</span>
                <span>Audio Saja</span>
              </div>
            </div>
            <div class="controls">
              <button id="ct-pip-prev" type="button" title="Sebelumnya">&lt;&lt;</button>
              <button id="ct-pip-back" type="button">-15d</button>
              <button id="ct-pip-play" class="primary" type="button">Putar</button>
              <button id="ct-pip-fwd" type="button">+30d</button>
              <button id="ct-pip-next" type="button" title="Berikutnya">&gt;&gt;</button>
              <button id="ct-pip-mute" type="button">Suara</button>
              <button id="ct-pip-speed" type="button">1x</button>
            </div>
          `;

          doc.getElementById('ct-pip-bar-hit')?.addEventListener('click', (ev) => {
            const snap = getPlaybackClockSnapshot();
            if (snap.duration <= 0) return;
            const target = ev.currentTarget as HTMLElement;
            const rect = target.getBoundingClientRect();
            const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
            propsRef.current.onSeek?.(ratio * snap.duration);
          });
          doc.getElementById('ct-pip-prev')?.addEventListener('click', () => propsRef.current.onPrev?.());
          doc.getElementById('ct-pip-back')?.addEventListener('click', () => propsRef.current.onSkipBack(15));
          doc.getElementById('ct-pip-play')?.addEventListener('click', () => propsRef.current.onPlayPause());
          doc.getElementById('ct-pip-fwd')?.addEventListener('click', () => propsRef.current.onSkipForward(30));
          doc.getElementById('ct-pip-next')?.addEventListener('click', () => propsRef.current.onNext());
          doc.getElementById('ct-pip-mute')?.addEventListener('click', () => propsRef.current.onToggleMute?.());
          doc.getElementById('ct-pip-speed')?.addEventListener('click', () => propsRef.current.onCycleSpeed?.());

          renderDocumentPipContents(pipWin);
          clockUnsubRef.current = subscribePlaybackClock(() => {
            const snap = getPlaybackClockSnapshot();
            const timeEl = doc.getElementById('ct-pip-time');
            const barFillEl = doc.getElementById('ct-pip-bar-fill');
            if (timeEl) {
              timeEl.textContent = `${formatTime(snap.currentTime)} / ${formatTime(snap.duration)}`;
            }
            if (barFillEl) {
              const pct =
                snap.duration > 0
                  ? Math.min(100, Math.max(0, (snap.currentTime / snap.duration) * 100))
                  : 0;
              barFillEl.style.width = `${pct}%`;
            }
          });

          pipWin.addEventListener('pagehide', () => {
            cleanupResources();
          });

          setIsOpen(true);
          setMode('document');
          openedByMinimizeRef.current = false;
          wasHiddenSinceOpenRef.current =
            typeof document !== 'undefined' && document.visibilityState === 'hidden';
          return 'document';
        } catch {
          cleanupResources();
        }
      }

      // Mobile/Desktop Visual Audio OS PiP via muted Canvas Stream
      if (supportsVideoPip && supportsCanvasCapture) {
        try {
          if (pipWindowRef.current && !pipWindowRef.current.closed) {
            try {
              pipWindowRef.current.close();
            } catch {
              // ignore
            }
            pipWindowRef.current = null;
          }
          const videoEl = ensurePrimedVideoPip();
          if (!videoEl) {
            setIsOpen(true);
            setMode('inapp');
            setOpenNonce((n) => n + 1);
            return 'inapp';
          }

          // Start play() synchronously WITHOUT awaiting before PiP when metadata is already loaded,
          // so iOS Safari and Android Chrome retain the user tap activation token!
          const playPromise = videoEl.paused ? videoEl.play().catch(() => {}) : null;

          if (videoEl.readyState < 1) {
            await Promise.race([
              new Promise<void>((resolve) => {
                const onMeta = () => {
                  videoEl.removeEventListener('loadedmetadata', onMeta);
                  resolve();
                };
                videoEl.addEventListener('loadedmetadata', onMeta, { once: true });
                drawAudioPipFrame();
              }),
              new Promise<void>((resolve) => setTimeout(resolve, 750)),
            ]);
            if (playPromise) {
              await playPromise;
            }
          }

          let entered = false;
          if (
            document.pictureInPictureElement === videoEl ||
            videoEl.webkitPresentationMode === 'picture-in-picture'
          ) {
            entered = true;
          } else if (
            typeof videoEl.webkitSupportsPresentationMode === 'function' &&
            videoEl.webkitSupportsPresentationMode('picture-in-picture') &&
            typeof videoEl.webkitSetPresentationMode === 'function'
          ) {
            videoEl.webkitSetPresentationMode('picture-in-picture');
            if (videoEl.webkitPresentationMode === 'picture-in-picture') {
              entered = true;
            } else {
              // iOS Safari often updates webkitPresentationMode asynchronously via webkitpresentationmodechanged
              entered = await new Promise<boolean>((resolve) => {
                let settled = false;
                const finish = (ok: boolean) => {
                  if (settled) return;
                  settled = true;
                  videoEl.removeEventListener('webkitpresentationmodechanged', onModeChange);
                  resolve(ok);
                };
                const onModeChange = () => {
                  if (videoEl.webkitPresentationMode === 'picture-in-picture') {
                    finish(true);
                  }
                };
                videoEl.addEventListener('webkitpresentationmodechanged', onModeChange);
                setTimeout(() => {
                  finish(videoEl.webkitPresentationMode === 'picture-in-picture');
                }, 360);
              });
            }
          }

          if (
            !entered &&
            typeof videoEl.requestPictureInPicture === 'function' &&
            document.pictureInPictureEnabled
          ) {
            if (playPromise) {
              void playPromise;
            }
            await videoEl.requestPictureInPicture();
            entered = true;
          }

          if (entered) {
            if (videoPipStateRef.current.cleanupListeners) {
              videoPipStateRef.current.cleanupListeners();
              videoPipStateRef.current.cleanupListeners = null;
            }
            const onLeavePip = () => {
              // Mark exiting immediately so any paired `pause` event fired during OS PiP window dismissal never pauses audio
              exitingOsPipRef.current = true;
              if (osPipPauseTimerRef.current) {
                clearTimeout(osPipPauseTimerRef.current);
                osPipPauseTimerRef.current = null;
              }
              exitActiveOsPip();
              if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
                isOpenRef.current = true;
                modeRef.current = 'inapp';
                setIsOpen(true);
                setMode('inapp');
                setOpenNonce((n) => n + 1);
              } else {
                isOpenRef.current = false;
                modeRef.current = null;
                setIsOpen(false);
                setMode(null);
              }
            };
            const onWebkitMode = () => {
              if (videoEl.webkitPresentationMode !== 'picture-in-picture') {
                onLeavePip();
              }
            };
            const onVideoPlay = () => {
              if (osPipPauseTimerRef.current) {
                clearTimeout(osPipPauseTimerRef.current);
                osPipPauseTimerRef.current = null;
              }
              if (!syncingVideoPipRef.current && !exitingOsPipRef.current && !propsRef.current.isPlaying) {
                propsRef.current.onPlayPause();
              }
            };
            const onVideoPause = () => {
              if (osPipPauseTimerRef.current) {
                clearTimeout(osPipPauseTimerRef.current);
                osPipPauseTimerRef.current = null;
              }
              // Ignore OS video decoder pauses fired right around visibility/screen-lock transitions or PiP exit
              if (Date.now() - lastVisibilityChangeAtRef.current < 1800) {
                return;
              }
              // Defer briefly because Android Chrome & iOS Safari emit `pause` right before `leavepictureinpicture`
              // when closing the PiP popup window; audio must continue uninterrupted when PiP is closed.
              osPipPauseTimerRef.current = setTimeout(() => {
                osPipPauseTimerRef.current = null;
                if (exitingOsPipRef.current || syncingVideoPipRef.current) return;
                if (Date.now() - lastVisibilityChangeAtRef.current < 1800) return;
                const stillInPip =
                  (typeof document !== 'undefined' && document.pictureInPictureElement === videoEl) ||
                  videoEl.webkitPresentationMode === 'picture-in-picture';
                if (stillInPip && videoEl.paused && propsRef.current.isPlaying) {
                  propsRef.current.onPlayPause();
                }
              }, 260);
            };
            videoEl.addEventListener('leavepictureinpicture', onLeavePip);
            videoEl.addEventListener('webkitpresentationmodechanged', onWebkitMode);
            videoEl.addEventListener('play', onVideoPlay);
            videoEl.addEventListener('pause', onVideoPause);
            videoPipStateRef.current.cleanupListeners = () => {
              if (osPipPauseTimerRef.current) {
                clearTimeout(osPipPauseTimerRef.current);
                osPipPauseTimerRef.current = null;
              }
              videoEl.removeEventListener('leavepictureinpicture', onLeavePip);
              videoEl.removeEventListener('webkitpresentationmodechanged', onWebkitMode);
              videoEl.removeEventListener('play', onVideoPlay);
              videoEl.removeEventListener('pause', onVideoPause);
            };

            isOpenRef.current = true;
            modeRef.current = 'video';
            setIsOpen(true);
            setMode('video');
            openedByMinimizeRef.current = false;
            wasHiddenSinceOpenRef.current =
              typeof document !== 'undefined' && document.visibilityState === 'hidden';
            return 'video';
          }
          exitActiveOsPip();
        } catch {
          exitActiveOsPip();
        }
      }

      // Always fall back seamlessly to Audio-Only In-App Floating Popup
      isOpenRef.current = true;
      modeRef.current = 'inapp';
      setIsOpen(true);
      setMode('inapp');
      setOpenNonce((n) => n + 1);
      return 'inapp';
    },
    [
      supportsDocumentPip,
      supportsVideoPip,
      supportsCanvasCapture,
      cleanupResources,
      ensurePrimedVideoPip,
      drawAudioPipFrame,
      exitActiveOsPip,
      renderDocumentPipContents,
    ]
  );

  const openPopup = useCallback(
    async (options?: OpenFloatingPopupOptions): Promise<boolean> => {
      setError(null);
      if (options?.videoOverride) {
        propsRef.current.currentVideo = options.videoOverride;
      }
      if (!propsRef.current.currentVideo) {
        if (!options?.silent) {
          setError('Putar audio atau episode terlebih dahulu sebelum membuka popup.');
        }
        return false;
      }

      const isMinimizeContext =
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden' &&
        !options?.manual;

      const vp = videoPipStateRef.current;
      const isActuallyInOsVideoPip = Boolean(
        vp.videoEl &&
          ((typeof document !== 'undefined' && document.pictureInPictureElement === vp.videoEl) ||
            vp.videoEl.webkitPresentationMode === 'picture-in-picture')
      );

      if (modeRef.current === 'video' && isOpenRef.current && isActuallyInOsVideoPip) {
        if (options?.manual) {
          openedByMinimizeRef.current = false;
        }
        return true;
      }

      if (modeRef.current === 'inapp' && isOpenRef.current) {
        if (options?.manual) {
          openedByMinimizeRef.current = false;
        }
        setOpenNonce((n) => n + 1);
        return true;
      }

      if (modeRef.current === 'document' && isOpenRef.current && pipWindowRef.current && !pipWindowRef.current.closed) {
        if (!options?.silent) pipWindowRef.current.focus();
        renderDocumentPipContents(pipWindowRef.current);
        return true;
      }

      // Clean up any stale Document PiP or actively presenting OS PiP without pausing a primed idle <video>
      if (clockUnsubRef.current) {
        clockUnsubRef.current();
        clockUnsubRef.current = null;
      }
      if (pipWindowRef.current && !pipWindowRef.current.closed) {
        try {
          pipWindowRef.current.close();
        } catch {
          // ignore
        }
      }
      pipWindowRef.current = null;
      if (isActuallyInOsVideoPip) {
        exitActiveOsPip();
      }

      isOpenRef.current = true;
      modeRef.current = 'inapp';
      setIsOpen(true);
      setMode('inapp');
      setOpenNonce((n) => n + 1);
      openedByMinimizeRef.current = isMinimizeContext;
      wasHiddenSinceOpenRef.current = isMinimizeContext;
      return true;
    },
    [exitActiveOsPip, renderDocumentPipContents]
  );

  const closePopup = useCallback(() => {
    cleanupResources();
  }, [cleanupResources]);

  const togglePopup = useCallback(async () => {
    if (isOpenRef.current) {
      closePopup();
      return false;
    }
    return openPopup({ manual: true });
  }, [closePopup, openPopup]);

  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      !(supportsDocumentPip || supportsVideoPip)
    ) {
      setSupportsAutoPip(true);
      return;
    }

    const mediaSession = navigator.mediaSession as MediaSession & {
      setActionHandler: (action: string, handler: (() => void) | null) => void;
    };

    if (!autoPopupOnMinimize || !currentVideo || !isPlaying) {
      try {
        mediaSession.setActionHandler('enterpictureinpicture', null);
      } catch {
        // ignore if unsupported
      }
      setSupportsAutoPip(true);
      return;
    }

    try {
      mediaSession.setActionHandler('enterpictureinpicture', () => {
        lastAutoTriggerAtRef.current = Date.now();
        if (canOpenOsPip) {
          void openOsPipWindow({ silent: true });
        } else {
          void openPopup({ silent: true });
        }
      });
      setSupportsAutoPip(true);
    } catch {
      setSupportsAutoPip(true);
    }

    return () => {
      try {
        mediaSession.setActionHandler('enterpictureinpicture', null);
      } catch {
        // ignore
      }
    };
  }, [
    autoPopupOnMinimize,
    currentVideo?.id,
    isPlaying,
    canOpenOsPip,
    openOsPipWindow,
    openPopup,
    supportsDocumentPip,
    supportsVideoPip,
  ]);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const triggerMinimizePopup = () => {
      if (
        !propsRef.current.autoPopupOnMinimize ||
        !propsRef.current.isPlaying ||
        !propsRef.current.currentVideo
      ) {
        return;
      }

      if (isOpenRef.current) {
        wasHiddenSinceOpenRef.current = true;
        return;
      }

      if (Date.now() - lastAutoTriggerAtRef.current > 250) {
        lastAutoTriggerAtRef.current = Date.now();
        // Keep in-app popup open automatically on minimize without invoking gesture-gated OS PiP
        // (Chromium/Safari OS Auto-PiP uses mediaSession 'enterpictureinpicture' above when authorized).
        void openPopup({ silent: true });
      }
    };

    const handleVisibility = () => {
      lastVisibilityChangeAtRef.current = Date.now();
      if (document.visibilityState === 'hidden') {
        triggerMinimizePopup();
      } else if (
        propsRef.current.autoClosePopupOnReturn &&
        isOpenRef.current &&
        wasHiddenSinceOpenRef.current &&
        openedByMinimizeRef.current
      ) {
        cleanupResources();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', triggerMinimizePopup);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', triggerMinimizePopup);
    };
  }, [openPopup, cleanupResources]);

  return {
    isSupported,
    supportsAutoPip,
    canOpenOsPip,
    isOpen,
    mode,
    openNonce,
    error,
    primeOsPip,
    openPopup,
    openOsPipWindow,
    closePopup,
    togglePopup,
  };
}
