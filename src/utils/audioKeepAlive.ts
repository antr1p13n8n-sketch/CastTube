/**
 * Modern Browser Anti-Suspend & Background Audio Keep-Alive Coordinator
 *
 * Combines:
 * 1. Web Locks API (`navigator.locks`) to exempt active media tabs from Chrome/Edge Memory Saver & Tab Freezing
 * 2. Silent Web Audio API graph (`AudioContext` + `AudioBufferSourceNode` -> `GainNode(0)` -> `destination`)
 *    activated only AFTER playback starts so audio focus / MediaSession stay anchored without blocking gestures
 * 3. Background Web Worker 1s heartbeat (unthrottled across minimized tabs)
 * 4. Multi-tab BroadcastChannel coordination
 */

const WEB_LOCK_NAME = 'casttube_active_media_playback_v1';
const BROADCAST_CHANNEL_NAME = 'casttube_playback_channel_v1';

class AudioKeepAliveEngine {
  private isActive = false;
  private audioCtx: AudioContext | null = null;
  private sourceNode: AudioBufferSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private lockRelease: (() => void) | null = null;
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  private tickListeners = new Set<() => void>();
  private broadcastChannel: BroadcastChannel | null = null;
  private visibilityBound = false;

  private attachAudioContextWatchdog(ctx: AudioContext) {
    try {
      ctx.onstatechange = () => {
        if (!this.isActive) return;
        const state = ctx.state as string;
        if (state === 'suspended' || state === 'interrupted') {
          void ctx.resume().catch(() => {});
        }
      };
    } catch {
      // ignore if onstatechange unsupported
    }
  }

  private ensureVisibilityHook() {
    if (this.visibilityBound || typeof document === 'undefined') return;
    this.visibilityBound = true;
    const onRestore = () => {
      if (!this.isActive) return;
      if (document.visibilityState === 'hidden') {
        if (this.audioCtx && (this.audioCtx.state as string) !== 'running') {
          void this.audioCtx.resume().catch(() => {});
        }
        this.startWebLock();
        this.emitTick();
        return;
      }
      if (!this.sourceNode) {
        this.startSilentAudioGraph();
      } else if (this.audioCtx && (this.audioCtx.state as string) !== 'running') {
        void this.audioCtx.resume().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onRestore);
    window.addEventListener('focus', onRestore);
    window.addEventListener('pageshow', onRestore);
  }

  private startWebLock() {
    if (this.lockRelease || typeof navigator === 'undefined') return;
    const locks = (
      navigator as unknown as {
        locks?: {
          request: (
            name: string,
            options: { mode: 'shared' | 'exclusive'; ifAvailable?: boolean },
            cb: () => Promise<void>
          ) => Promise<void>;
        };
      }
    ).locks;
    if (!locks || typeof locks.request !== 'function') return;

    try {
      void locks
        .request(WEB_LOCK_NAME, { mode: 'shared', ifAvailable: true }, () => {
          return new Promise<void>((resolve) => {
            if (!this.isActive) {
              resolve();
              return;
            }
            this.lockRelease = resolve;
          });
        })
        .catch(() => {});
    } catch {
      // ignore on unsupported environments
    }
  }

  private stopWebLock() {
    if (this.lockRelease) {
      try {
        this.lockRelease();
      } catch {
        // ignore
      }
      this.lockRelease = null;
    }
  }

  private startSilentAudioGraph() {
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioCtx();
      }
      this.attachAudioContextWatchdog(this.audioCtx);
      if ((this.audioCtx.state as string) !== 'running') {
        void this.audioCtx.resume().catch(() => {});
      }
      if (!this.sourceNode) {
        const sampleRate = this.audioCtx.sampleRate || 44100;
        const buffer = this.audioCtx.createBuffer(1, sampleRate, sampleRate);
        // Emit a sub-audible 1 Hz sine wave (~-88 dB after gain) rather than strict zeros
        // so iOS Safari and Chromium Android do not suspend the background AudioContext.
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < sampleRate; i++) {
          channel[i] = Math.sin((2 * Math.PI * i) / sampleRate) * 0.00015;
        }
        const source = this.audioCtx.createBufferSource();
        source.buffer = buffer;
        source.loop = true;

        const gain = this.audioCtx.createGain();
        gain.gain.value = 0.25;

        source.connect(gain);
        gain.connect(this.audioCtx.destination);
        source.start(0);

        this.sourceNode = source;
        this.gainNode = gain;
      }
    } catch {
      // ignore Web Audio restriction if not yet unlocked
    }
  }

  private stopSilentAudioGraph() {
    if (this.audioCtx) {
      try {
        this.audioCtx.onstatechange = null;
      } catch {
        // ignore
      }
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.stop();
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch {
        // ignore
      }
      this.gainNode = null;
    }
  }

  private emitTick = () => {
    if (this.isActive) {
      if (this.audioCtx && (this.audioCtx.state as string) !== 'running') {
        void this.audioCtx.resume().catch(() => {});
      }
      if (!this.lockRelease) {
        this.startWebLock();
      }
    }
    this.tickListeners.forEach((cb) => {
      try {
        cb();
      } catch {
        // ignore listener failure
      }
    });
  };

  private startHeartbeat() {
    if (this.worker || this.fallbackTimer || typeof window === 'undefined') return;

    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
      try {
        const blob = new Blob(
          [
            `let id = setInterval(() => postMessage(Date.now()), 1000);
             self.onmessage = (e) => { if (e.data === 'stop') { clearInterval(id); self.close(); } };`,
          ],
          { type: 'application/javascript' }
        );
        const url = URL.createObjectURL(blob);
        const worker = new Worker(url);
        worker.onmessage = this.emitTick;
        worker.onerror = () => {
          this.stopHeartbeat();
          this.startFallbackInterval();
        };
        this.worker = worker;
        this.workerUrl = url;
        return;
      } catch {
        // fall through to setInterval fallback if Worker CSP blocked
      }
    }

    this.startFallbackInterval();
  }

  private startFallbackInterval() {
    if (this.fallbackTimer) return;
    this.fallbackTimer = setInterval(this.emitTick, 1000);
  }

  private stopHeartbeat() {
    if (this.worker) {
      try {
        this.worker.postMessage('stop');
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    if (this.workerUrl) {
      try {
        URL.revokeObjectURL(this.workerUrl);
      } catch {
        // ignore
      }
      this.workerUrl = null;
    }
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  public unlockFromGesture() {
    this.ensureVisibilityHook();
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioCtx();
      }
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume().catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  public setActive(active: boolean) {
    this.ensureVisibilityHook();
    if (active) {
      this.isActive = true;
      this.startWebLock();
      this.startSilentAudioGraph();
      this.startHeartbeat();
    } else {
      this.isActive = false;
      this.stopWebLock();
      this.stopSilentAudioGraph();
      this.stopHeartbeat();
    }
  }

  public subscribeHeartbeat(cb: () => void): () => void {
    this.tickListeners.add(cb);
    return () => {
      this.tickListeners.delete(cb);
    };
  }

  public notifyPlaybackClaim(videoId: string) {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      if (!this.broadcastChannel) {
        this.broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      }
      this.broadcastChannel.postMessage({ type: 'playback_started', videoId, ts: Date.now() });
    } catch {
      // ignore
    }
  }
}

export const audioKeepAlive = new AudioKeepAliveEngine();
