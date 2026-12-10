import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Video } from '../types';
import { buildExtractorHeaders } from '../utils/extractorConfig';
import { parseJsonSafely } from '../utils/safeJson';
import { getPlaybackClockSnapshot } from '../utils/playbackClock';
import { audioKeepAlive } from '../utils/audioKeepAlive';

const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

let cachedSilentKeepAliveUrl: string | null = null;

function getSilentKeepAliveWavUrl(): string {
  if (cachedSilentKeepAliveUrl) return cachedSilentKeepAliveUrl;
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return SILENT_WAV_DATA_URI;
  }
  try {
    const sampleRate = 8000;
    const numSamples = sampleRate; // 1 full second avoids micro-looping overhead
    const dataByteLength = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataByteLength);
    const view = new DataView(buffer);

    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataByteLength, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // AudioFormat = PCM
    view.setUint16(22, 1, true); // NumChannels = 1
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // ByteRate
    view.setUint16(32, 2, true); // BlockAlign
    view.setUint16(34, 16, true); // BitsPerSample
    writeStr(36, 'data');
    view.setUint32(40, dataByteLength, true);

    for (let i = 0; i < numSamples; i++) {
      // Sub-audible 1 Hz sample (±1 LSB ≈ -90 dB) keeps mobile audio session alive
      const sample = Math.round(Math.sin((2 * Math.PI * i) / sampleRate));
      view.setInt16(44 + i * 2, sample, true);
    }

    const blob = new Blob([buffer], { type: 'audio/wav' });
    cachedSilentKeepAliveUrl = URL.createObjectURL(blob);
    return cachedSilentKeepAliveUrl;
  } catch {
    return SILENT_WAV_DATA_URI;
  }
}

function isKeepAliveSrc(src: string | null | undefined): boolean {
  if (!src) return false;
  return src.startsWith('data:audio/wav') || (cachedSilentKeepAliveUrl !== null && src === cachedSilentKeepAliveUrl);
}

export interface NativeAudioHandle {
  unlock: () => void;
  seek: (seconds: number) => void;
}

interface NativeAudioPlayerProps {
  active: boolean;
  keepAlivePrimed?: boolean;
  directStreamUrl?: string | null;
  currentVideo: Video | null;
  isPlaying: boolean;
  playbackRate: number;
  volume: number;
  isMuted: boolean;
  initialSeekSeconds?: number;
  seekCommand: number | null;
  onSeekHandled: () => void;
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onStateChange: (isPlaying: boolean) => void;
  onEnded: () => void;
  onFallbackNeeded: (reason?: 'login_required' | 'live_stream' | 'unavailable') => void;
}

/**
 * Persistent HTML5 <audio> playback engine.
 * Keeping a single <audio> node mounted in the DOM and unlocking it inside user
 * gesture handlers preserves mobile background & lock-screen playback permissions
 * across Video->Audio handoffs, track transitions, and screen lock on Android, iOS, Desktop, and PWAs.
 */
export const NativeAudioPlayer = forwardRef<NativeAudioHandle, NativeAudioPlayerProps>(
  function NativeAudioPlayer(
    {
      active,
      keepAlivePrimed = false,
      directStreamUrl = null,
      currentVideo,
      isPlaying,
      playbackRate,
      volume,
      isMuted,
      initialSeekSeconds = 0,
      seekCommand,
      onSeekHandled,
      onTimeUpdate,
      onStateChange,
      onEnded,
      onFallbackNeeded,
    },
    ref
  ) {
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const [retryAttempt, setRetryAttempt] = useState(0);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const switchGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const stallWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hiddenPauseGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const recoveryTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
    const isSwitchingSrcRef = useRef(false);
    const prevStreamUrlRef = useRef<string | undefined>(undefined);
    const appliedInitialSeekForIdRef = useRef<string | null>(null);
    const latestPosRef = useRef<number>(initialSeekSeconds || 0);
    const consecutiveErrorsRef = useRef<number>(0);
    const lastHealthyPlaybackAtRef = useRef<number>(0);
    const waitingForReconnectRef = useRef<boolean>(false);
    const lastObservedTimeRef = useRef<number>(0);
    const lastAdvanceAtRef = useRef<number>(0);

    const activeRef = useRef(active);
    activeRef.current = active;
    const keepAlivePrimedRef = useRef(keepAlivePrimed);
    keepAlivePrimedRef.current = keepAlivePrimed;
    const isPlayingRef = useRef(isPlaying);
    isPlayingRef.current = isPlaying;
    const intendedPlayingRef = useRef(isPlaying);
    intendedPlayingRef.current = isPlaying;
    const videoIdRef = useRef<string | null>(currentVideo?.id || null);
    videoIdRef.current = currentVideo?.id || null;
    const retryAttemptRef = useRef(retryAttempt);
    retryAttemptRef.current = retryAttempt;
    const volumeRef = useRef(volume);
    volumeRef.current = volume;
    const isMutedRef = useRef(isMuted);
    isMutedRef.current = isMuted;
    const playbackRateRef = useRef(playbackRate);
    playbackRateRef.current = playbackRate;
    const initialSeekSecondsRef = useRef(initialSeekSeconds);
    initialSeekSecondsRef.current = initialSeekSeconds;
    const onSeekHandledRef = useRef(onSeekHandled);
    onSeekHandledRef.current = onSeekHandled;
    const onTimeUpdateRef = useRef(onTimeUpdate);
    onTimeUpdateRef.current = onTimeUpdate;
    const onStateChangeRef = useRef(onStateChange);
    onStateChangeRef.current = onStateChange;
    const onEndedRef = useRef(onEnded);
    onEndedRef.current = onEnded;
    const onFallbackNeededRef = useRef(onFallbackNeeded);
    onFallbackNeededRef.current = onFallbackNeeded;

    const silentUrl = getSilentKeepAliveWavUrl();
    const proxyStreamUrl =
      currentVideo
        ? `/api/youtube/audio-stream?videoId=${encodeURIComponent(currentVideo.id)}${
            retryAttempt > 0 ? `&r=${retryAttempt}` : ''
          }`
        : undefined;
    const streamUrl =
      active && currentVideo
        ? retryAttempt === 0 && directStreamUrl
          ? directStreamUrl
          : proxyStreamUrl
        : keepAlivePrimed && currentVideo
        ? silentUrl
        : undefined;

    const clearHiddenPauseRecovery = useCallback(() => {
      if (hiddenPauseGuardTimerRef.current) {
        clearTimeout(hiddenPauseGuardTimerRef.current);
        hiddenPauseGuardTimerRef.current = null;
      }
      if (recoveryTimersRef.current.length > 0) {
        for (const t of recoveryTimersRef.current) {
          clearTimeout(t);
        }
        recoveryTimersRef.current = [];
      }
    }, []);

    useImperativeHandle(ref, () => ({
      unlock() {
        audioKeepAlive.unlockFromGesture();
        const audio = audioRef.current;
        if (!audio) return;
        try {
          audio.muted = !activeRef.current || isMutedRef.current;
          audio.volume = Math.max(0, Math.min(1, volumeRef.current / 100));
          // Touching play() inside a synchronous user click primes mobile browsers
          // so subsequent async/background play() calls (including Video->Audio minimize handoff) remain authorized.
          if (activeRef.current && audio.src && !isKeepAliveSrc(audio.src)) {
            if (audio.paused) {
              void audio.play().catch(() => {});
            }
          } else {
            const wavUrl = getSilentKeepAliveWavUrl();
            audio.loop = true;
            audio.muted = true;
            const currentAttr = audio.getAttribute('src');
            if (!currentAttr || isKeepAliveSrc(currentAttr)) {
              if (!currentAttr) {
                audio.src = wavUrl;
              }
              if (audio.paused) {
                void audio.play().catch(() => {});
              }
            }
          }
        } catch {
          // ignore
        }
      },
      seek(seconds: number) {
        const audio = audioRef.current;
        if (!audio || !Number.isFinite(seconds)) return;
        try {
          latestPosRef.current = Math.max(0, seconds);
          audio.currentTime = Math.max(0, seconds);
        } catch {
          // ignore if metadata not ready
        }
      },
    }));

    const applyPreservesPitch = useCallback((audio: HTMLAudioElement) => {
      try {
        const pitchAudio = audio as HTMLAudioElement & {
          preservesPitch?: boolean;
          webkitPreservesPitch?: boolean;
          mozPreservesPitch?: boolean;
        };
        if ('preservesPitch' in pitchAudio) pitchAudio.preservesPitch = true;
        if ('webkitPreservesPitch' in pitchAudio) pitchAudio.webkitPreservesPitch = true;
        if ('mozPreservesPitch' in pitchAudio) pitchAudio.mozPreservesPitch = true;
      } catch {
        // ignore
      }
    }, []);

    const clearStallWatchdog = useCallback(() => {
      if (stallWatchdogRef.current) {
        clearTimeout(stallWatchdogRef.current);
        stallWatchdogRef.current = null;
      }
    }, []);

    const applyInitialSetup = useCallback(
      (audio: HTMLAudioElement) => {
        const vidId = videoIdRef.current;
        const clockSnap = getPlaybackClockSnapshot();
        const clockResume =
          vidId && clockSnap.videoId === vidId && clockSnap.currentTime > 0
            ? clockSnap.currentTime
            : 0;
        const targetResume =
          latestPosRef.current > 0
            ? latestPosRef.current
            : clockResume > 0
            ? clockResume
            : initialSeekSecondsRef.current;
        if (
          vidId &&
          appliedInitialSeekForIdRef.current !== vidId &&
          targetResume > 0 &&
          Number.isFinite(targetResume)
        ) {
          try {
            if (audio.readyState >= 1) {
              appliedInitialSeekForIdRef.current = vidId;
              audio.currentTime = targetResume;
            }
          } catch {
            // ignore
          }
        }
        audio.muted = !activeRef.current || isMutedRef.current;
        audio.volume = Math.max(0, Math.min(1, volumeRef.current / 100));
        applyPreservesPitch(audio);
        try {
          audio.playbackRate = playbackRateRef.current;
        } catch {
          // ignore
        }
      },
      [applyPreservesPitch]
    );

    const handleStreamFailure = useCallback(() => {
      if (!activeRef.current || !videoIdRef.current) return;
      const failedVidId = videoIdRef.current;

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        waitingForReconnectRef.current = true;
        return;
      }

      fetch(`/api/youtube/audio-stream?videoId=${encodeURIComponent(failedVidId)}&check=1`, {
        cache: 'no-store',
        headers: {
          Accept: 'application/json',
          ...buildExtractorHeaders(),
        },
      })
        .then(async (r) => {
          if (!r.ok) return { available: false, status: 'unavailable' as const };
          const { data } = await parseJsonSafely<{ available?: boolean; status?: string }>(r);
          return data || { available: false, status: 'unavailable' as const };
        })
        .then((data) => {
          if (videoIdRef.current !== failedVidId || !activeRef.current) return;
          if (data?.available && consecutiveErrorsRef.current < 8) {
            waitingForReconnectRef.current = false;
            consecutiveErrorsRef.current += 1;
            const backoffMs = Math.min(5000, 600 * consecutiveErrorsRef.current);
            if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
            appliedInitialSeekForIdRef.current = null;
            retryTimerRef.current = setTimeout(() => {
              setRetryAttempt((prev) => prev + 1);
            }, backoffMs);
            return;
          }
          const nextStatus =
            data?.status === 'login_required' || data?.status === 'live_stream'
              ? data.status
              : 'unavailable';
          onFallbackNeededRef.current(nextStatus);
        })
        .catch(() => {
          if (videoIdRef.current !== failedVidId || !activeRef.current) return;
          if (consecutiveErrorsRef.current < 5) {
            consecutiveErrorsRef.current += 1;
            waitingForReconnectRef.current = true;
            if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
            retryTimerRef.current = setTimeout(() => {
              waitingForReconnectRef.current = false;
              appliedInitialSeekForIdRef.current = null;
              setRetryAttempt((prev) => prev + 1);
            }, 2500);
          } else {
            onFallbackNeededRef.current('unavailable');
          }
        });
    }, []);

    const armStallWatchdog = useCallback(() => {
      clearStallWatchdog();
      if (!activeRef.current || !isPlayingRef.current) return;
      stallWatchdogRef.current = setTimeout(() => {
        stallWatchdogRef.current = null;
        const audio = audioRef.current;
        if (
          audio &&
          activeRef.current &&
          isPlayingRef.current &&
          !isSwitchingSrcRef.current &&
          !audio.ended &&
          !audio.paused &&
          audio.readyState < 3
        ) {
          handleStreamFailure();
        }
      }, 12000);
    }, [clearStallWatchdog, handleStreamFailure]);

    const handlePlayError = useCallback(
      (err: unknown) => {
        const name = (err as { name?: string })?.name;
        if (name === 'NotSupportedError') {
          handleStreamFailure();
          return;
        }
        if (name === 'NotAllowedError') {
          if (
            typeof document !== 'undefined' &&
            document.visibilityState === 'hidden' &&
            intendedPlayingRef.current
          ) {
            const retryTimer = setTimeout(() => {
              const audio = audioRef.current;
              if (
                audio &&
                activeRef.current &&
                intendedPlayingRef.current &&
                audio.paused &&
                !audio.ended
              ) {
                audio.muted = isMutedRef.current;
                void audio.play().catch(() => {});
              }
            }, 420);
            recoveryTimersRef.current.push(retryTimer);
            return;
          }
          onStateChangeRef.current(false);
        }
      },
      [handleStreamFailure]
    );

    // Reset track-specific state when video changes
    useEffect(() => {
      setRetryAttempt(0);
      consecutiveErrorsRef.current = 0;
      waitingForReconnectRef.current = false;
      lastHealthyPlaybackAtRef.current = 0;
      lastObservedTimeRef.current = 0;
      lastAdvanceAtRef.current = 0;
      appliedInitialSeekForIdRef.current = null;
      latestPosRef.current = initialSeekSeconds || 0;
      clearStallWatchdog();
      clearHiddenPauseRecovery();
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    }, [currentVideo?.id, clearStallWatchdog, clearHiddenPauseRecovery]);

    // Protect isPlaying against spurious browser `pause` events fired while swapping `src`
    // and ensure smooth muted->unmuted handoff when Video switches to Audio on minimize/screen-lock.
    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return;

      const prevUrl = prevStreamUrlRef.current;
      prevStreamUrlRef.current = streamUrl;

      if (switchGuardTimerRef.current) {
        clearTimeout(switchGuardTimerRef.current);
        switchGuardTimerRef.current = null;
      }

      if (!active && !keepAlivePrimed) {
        isSwitchingSrcRef.current = false;
        appliedInitialSeekForIdRef.current = null;
        latestPosRef.current = 0;
        clearHiddenPauseRecovery();
        audio.loop = false;
        audio.muted = true;
        const wavUrl = getSilentKeepAliveWavUrl();
        const curSrc = audio.getAttribute('src');
        if (curSrc && !isKeepAliveSrc(curSrc)) {
          if (!audio.paused) audio.pause();
          // Keep tiny silent WAV src instead of removeAttribute('src')+load() so iOS/Android
          // preserves user-gesture activation on this <audio> node for seamless background handoff.
          audio.src = wavUrl;
        }
        return;
      }

      if (!active && keepAlivePrimed) {
        isSwitchingSrcRef.current = true;
        clearHiddenPauseRecovery();
        audio.loop = true;
        audio.muted = true;
        if (isPlayingRef.current && audio.paused && streamUrl) {
          void audio.play().catch(() => {});
        }
        return;
      }

      // Active native audio mode
      audio.loop = false;
      audio.muted = isMutedRef.current;
      audio.volume = Math.max(0, Math.min(1, volumeRef.current / 100));
      isSwitchingSrcRef.current = true;
      switchGuardTimerRef.current = setTimeout(() => {
        isSwitchingSrcRef.current = false;
      }, 14000);

      if (streamUrl && prevUrl !== streamUrl) {
        if (audio.getAttribute('src') !== streamUrl) {
          audio.src = streamUrl;
        }
        if (retryAttempt > 0) {
          try {
            audio.load();
          } catch {
            // ignore load errors
          }
        }
        if (isPlayingRef.current) {
          void audio.play().catch(handlePlayError);
        }
      }

      return () => {
        if (switchGuardTimerRef.current) {
          clearTimeout(switchGuardTimerRef.current);
          switchGuardTimerRef.current = null;
        }
      };
    }, [
      active,
      keepAlivePrimed,
      streamUrl,
      retryAttempt,
      clearHiddenPauseRecovery,
      handlePlayError,
    ]);

    // Sync play / pause state cleanly
    useEffect(() => {
      const audio = audioRef.current;
      if (!audio || !active || !currentVideo) return;

      if (isPlaying) {
        lastAdvanceAtRef.current = Date.now();
        if (audio.paused) {
          audio.play().catch(handlePlayError);
        }
      } else {
        isSwitchingSrcRef.current = false;
        clearHiddenPauseRecovery();
        if (!audio.paused) {
          audio.pause();
        }
      }
    }, [active, isPlaying, currentVideo?.id, retryAttempt, handlePlayError, clearHiddenPauseRecovery]);

    // Sync volume & mute (force muted whenever keep-alive is running in the background of Video mode)
    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return;
      audio.muted = !active || isMuted;
      audio.volume = Math.max(0, Math.min(1, volume / 100));
    }, [active, volume, isMuted]);

    // Sync playback rate & pitch preservation
    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return;
      applyPreservesPitch(audio);
      try {
        audio.playbackRate = playbackRate;
      } catch {
        // ignore unsupported rate
      }
    }, [playbackRate, applyPreservesPitch]);

    // Handle seek commands when active
    useEffect(() => {
      if (seekCommand === null || !active) return;
      const audio = audioRef.current;
      if (audio && Number.isFinite(seekCommand)) {
        try {
          latestPosRef.current = Math.max(0, seekCommand);
          audio.currentTime = Math.max(0, seekCommand);
        } catch {
          // ignore if metadata not yet loaded
        }
      }
      onSeekHandledRef.current();
    }, [seekCommand, active]);

    // Re-assert audio playback when minimized / screen-locked or when network/device recovers
    useEffect(() => {
      const handleVisibilityRecover = () => {
        if (document.visibilityState !== 'hidden') return;
        const audio = audioRef.current;
        if (!audio || !activeRef.current || !intendedPlayingRef.current || audio.ended) return;

        for (const delay of [80, 280, 750, 1600]) {
          const timer = setTimeout(() => {
            const el = audioRef.current;
            if (
              el &&
              document.visibilityState === 'hidden' &&
              activeRef.current &&
              intendedPlayingRef.current &&
              el.paused &&
              !el.ended
            ) {
              el.muted = isMutedRef.current;
              void el.play().catch(() => {});
            }
          }, delay);
          recoveryTimersRef.current.push(timer);
        }
      };

      const tryRecoverNetworkDrop = () => {
        const audio = audioRef.current;
        waitingForReconnectRef.current = false;
        if (
          audio &&
          activeRef.current &&
          isPlayingRef.current &&
          audio.paused &&
          !audio.ended &&
          !isSwitchingSrcRef.current
        ) {
          appliedInitialSeekForIdRef.current = null;
          setRetryAttempt((prev) => prev + 1);
        }
      };

      const unsubWorker = audioKeepAlive.subscribeHeartbeat(() => {
        const audio = audioRef.current;
        if (!audio || !activeRef.current || !intendedPlayingRef.current || audio.ended) return;

        if (waitingForReconnectRef.current && (typeof navigator === 'undefined' || navigator.onLine)) {
          waitingForReconnectRef.current = false;
          appliedInitialSeekForIdRef.current = null;
          setRetryAttempt((prev) => prev + 1);
          return;
        }

        if (isSwitchingSrcRef.current) return;

        if (document.visibilityState === 'hidden' && audio.paused) {
          audio.muted = isMutedRef.current;
          void audio.play().catch(() => {});
          return;
        }

        if (!audio.paused) {
          const cur = audio.currentTime || 0;
          if (Math.abs(cur - lastObservedTimeRef.current) > 0.05) {
            lastObservedTimeRef.current = cur;
            lastAdvanceAtRef.current = Date.now();
          } else {
            if (lastAdvanceAtRef.current === 0) {
              lastAdvanceAtRef.current = Date.now();
            } else if (Date.now() - lastAdvanceAtRef.current >= 9500) {
              lastAdvanceAtRef.current = Date.now();
              handleStreamFailure();
            }
          }
        }
      });

      document.addEventListener('visibilitychange', handleVisibilityRecover);
      window.addEventListener('online', tryRecoverNetworkDrop);
      window.addEventListener('pageshow', tryRecoverNetworkDrop);
      return () => {
        unsubWorker();
        document.removeEventListener('visibilitychange', handleVisibilityRecover);
        window.removeEventListener('online', tryRecoverNetworkDrop);
        window.removeEventListener('pageshow', tryRecoverNetworkDrop);
      };
    }, [handleStreamFailure]);

    // Cleanup timers on unmount
    useEffect(() => {
      return () => {
        clearStallWatchdog();
        clearHiddenPauseRecovery();
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        if (switchGuardTimerRef.current) clearTimeout(switchGuardTimerRef.current);
      };
    }, [clearStallWatchdog, clearHiddenPauseRecovery]);

    return (
      <audio
        ref={audioRef}
        src={streamUrl}
        preload={active || keepAlivePrimed ? 'auto' : 'none'}
        playsInline
        x-webkit-airplay="allow"
        onLoadedMetadata={(e) => {
          if (!activeRef.current) return;
          const audio = e.currentTarget;
          applyInitialSetup(audio);
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            onTimeUpdateRef.current(audio.currentTime || 0, audio.duration);
          }
          if (isPlayingRef.current && audio.paused) {
            audio.play().catch(handlePlayError);
          }
        }}
        onCanPlay={(e) => {
          if (!activeRef.current) return;
          const audio = e.currentTarget;
          applyInitialSetup(audio);
          if (isPlayingRef.current && audio.paused) {
            audio.play().catch(handlePlayError);
          }
        }}
        onPlaying={() => {
          isSwitchingSrcRef.current = false;
          if (switchGuardTimerRef.current) {
            clearTimeout(switchGuardTimerRef.current);
            switchGuardTimerRef.current = null;
          }
          lastHealthyPlaybackAtRef.current = Date.now();
          lastAdvanceAtRef.current = Date.now();
          clearStallWatchdog();
          clearHiddenPauseRecovery();
          if (!activeRef.current) return;
          onStateChangeRef.current(true);
        }}
        onWaiting={() => {
          if (activeRef.current && isPlayingRef.current) {
            armStallWatchdog();
          }
        }}
        onStalled={() => {
          if (activeRef.current && isPlayingRef.current) {
            armStallWatchdog();
          }
        }}
        onTimeUpdate={(e) => {
          clearStallWatchdog();
          if (!activeRef.current) return;
          const audio = e.currentTarget;
          const cur = audio.currentTime || 0;
          if (cur > 0) latestPosRef.current = cur;
          lastObservedTimeRef.current = cur;
          lastAdvanceAtRef.current = Date.now();
          if (
            consecutiveErrorsRef.current > 0 &&
            lastHealthyPlaybackAtRef.current > 0 &&
            Date.now() - lastHealthyPlaybackAtRef.current >= 12000
          ) {
            consecutiveErrorsRef.current = 0;
          }
          const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
          onTimeUpdateRef.current(cur, dur);
        }}
        onPlay={() => {
          isSwitchingSrcRef.current = false;
          if (switchGuardTimerRef.current) {
            clearTimeout(switchGuardTimerRef.current);
            switchGuardTimerRef.current = null;
          }
          lastAdvanceAtRef.current = Date.now();
          clearStallWatchdog();
          clearHiddenPauseRecovery();
          if (!activeRef.current) return;
          onStateChangeRef.current(true);
        }}
        onPause={(e) => {
          clearStallWatchdog();
          if (!activeRef.current || isSwitchingSrcRef.current) return;
          if (e.currentTarget.ended) return;

          // Guard against spurious OS pause events emitted during screen-lock / app switch on Android & iOS
          if (document.visibilityState === 'hidden' && intendedPlayingRef.current) {
            clearHiddenPauseRecovery();
            for (const delay of [80, 320, 850, 1800, 3500]) {
              const timer = setTimeout(() => {
                const audio = audioRef.current;
                if (
                  audio &&
                  activeRef.current &&
                  intendedPlayingRef.current &&
                  audio.paused &&
                  !audio.ended
                ) {
                  audio.muted = isMutedRef.current;
                  void audio.play().catch(() => {});
                }
              }, delay);
              recoveryTimersRef.current.push(timer);
            }
            hiddenPauseGuardTimerRef.current = setTimeout(() => {
              hiddenPauseGuardTimerRef.current = null;
              const audio = audioRef.current;
              if (
                audio &&
                activeRef.current &&
                intendedPlayingRef.current &&
                audio.paused &&
                !audio.ended
              ) {
                onStateChangeRef.current(false);
              }
            }, 9500);
            return;
          }

          onStateChangeRef.current(false);
        }}
        onEnded={() => {
          clearStallWatchdog();
          clearHiddenPauseRecovery();
          if (!activeRef.current) return;
          isSwitchingSrcRef.current = true;
          onEndedRef.current();
        }}
        onError={() => {
          clearStallWatchdog();
          clearHiddenPauseRecovery();
          handleStreamFailure();
        }}
        className="fixed opacity-0 pointer-events-none w-1 h-1 -z-50"
      />
    );
  }
);
