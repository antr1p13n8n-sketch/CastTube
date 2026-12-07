import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  X,
  Radio,
  CheckCircle2,
  PictureInPicture2,
  KeyRound,
  Smartphone,
  RotateCcw,
  Loader2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Minimize2,
  Palette,
  Check,
} from 'lucide-react';
import {
  BackgroundAudioSettings,
  NativeAudioStatus,
  PrimaryThemeConfig,
  Video,
} from '../types';
import {
  DEFAULT_PRIMARY_THEME,
  THEME_PRESETS,
  ThemePresetDefinition,
} from '../utils/themeColors';

export type SettingsModalTab = 'popup' | 'theme';

interface BackgroundAudioModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: SettingsModalTab;
  primaryTheme: PrimaryThemeConfig;
  onPrimaryThemeChange: (next: PrimaryThemeConfig) => void;
  settings: BackgroundAudioSettings;
  onActivateNow: (next: BackgroundAudioSettings) => void;
  onDismissPrompt: (next: BackgroundAudioSettings) => void;
  currentVideo: Video | null;
  nativeAudioStatus: NativeAudioStatus;
  usingNativeAudio: boolean;
  isFloatingSupported: boolean;
  supportsAutoPip?: boolean;
  canOpenOsPip?: boolean;
  isFloatingOpen: boolean;
  floatingError: string | null;
  onToggleFloatingPopup: () => Promise<boolean>;
  onOpenOsPip?: () => Promise<void> | void;
  onOpenExtractorAuth: () => void;
  onAutoCookieReady?: () => void;
}

export const BackgroundAudioModal: React.FC<BackgroundAudioModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'popup',
  primaryTheme,
  onPrimaryThemeChange,
  settings,
  onDismissPrompt,
  currentVideo,
  nativeAudioStatus,
  usingNativeAudio,
  isFloatingSupported,
  supportsAutoPip = false,
  canOpenOsPip = false,
  isFloatingOpen,
  floatingError,
  onToggleFloatingPopup,
  onOpenOsPip,
  onOpenExtractorAuth,
}) => {
  const [activeSection, setActiveSection] = useState<SettingsModalTab>(initialTab);
  const [isTogglingPip, setIsTogglingPip] = useState(false);
  const [isOpeningOsPip, setIsOpeningOsPip] = useState(false);

  const supportsWakeLock = typeof navigator !== 'undefined' && 'wakeLock' in navigator;

  useEffect(() => {
    if (isOpen) {
      setActiveSection(initialTab);
    }
  }, [isOpen, initialTab]);

  const handleSelectPreset = (preset: ThemePresetDefinition) => {
    onPrimaryThemeChange({
      presetId: preset.id,
      startHex: preset.startHex,
      midHex: preset.midHex,
      endHex: preset.endHex,
      glowHex: preset.glowHex,
    });
  };

  const handleUpdateCustomColor = (
    field: 'startHex' | 'midHex' | 'endHex' | 'glowHex',
    hex: string
  ) => {
    onPrimaryThemeChange({
      ...primaryTheme,
      presetId: 'custom',
      [field]: hex.toLowerCase(),
    });
  };

  const handleTogglePip = async () => {
    setIsTogglingPip(true);
    try {
      await onToggleFloatingPopup();
    } finally {
      setIsTogglingPip(false);
    }
  };

  const handleOpenOsPipClick = async () => {
    if (!onOpenOsPip) return;
    setIsOpeningOsPip(true);
    try {
      await onOpenOsPip();
    } finally {
      setIsOpeningOsPip(false);
    }
  };

  const handleCloseClean = () => {
    onDismissPrompt({
      ...settings,
      enabled: true,
      autoSwitchOnMinimize: true,
      autoResumeOnReopen: true,
      keepScreenAwake: true,
      autoPopupOnMinimize: true,
      autoPopupOnPlay: true,
      autoClosePopupOnReturn: false,
      autoPromptActivation: false,
      promptDismissed: true,
    });
    onClose();
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="bg-audio-modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={handleCloseClean}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/65 backdrop-blur-sm"
        >
          <motion.div
            key="bg-audio-modal-card"
            initial={{ opacity: 0, scale: 0.95, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90dvh] flex flex-col rounded-3xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-xl border casttube-accent-border shadow-2xl overflow-hidden text-left"
          >
            <div className="h-1 w-full casttube-gradient-bar shrink-0" />
            {/* Header */}
            <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-4 border-b border-slate-100 dark:border-slate-800 shrink-0">
              <div className="flex items-start gap-3 min-w-0">
                <div className="p-2.5 rounded-2xl casttube-soft-surface border casttube-accent-icon shrink-0">
                  {activeSection === 'theme' ? (
                    <Palette className="w-5 h-5" />
                  ) : (
                    <Radio className="w-5 h-5" />
                  )}
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                    {activeSection === 'theme'
                      ? 'Setelan Warna Tema Utama'
                      : 'Status Audio Latar, Popup & Tema'}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                    {activeSection === 'theme'
                      ? 'Pilih palet warna utama atau atur gradasi kustom Anda secara langsung di seluruh aplikasi.'
                      : 'Seluruh audio latar, sesi YouTube otomatis, dan jendela PiP aktif otomatis tanpa pengaturan manual.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleCloseClean}
                className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                title="Tutup"
                aria-label="Tutup"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Section Switcher Tabs */}
            <div className="px-4 sm:px-6 pt-3 pb-1 shrink-0">
              <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800/90">
                <button
                  type="button"
                  onClick={() => setActiveSection('theme')}
                  className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                    activeSection === 'theme'
                      ? 'casttube-gradient-btn'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Palette className="w-3.5 h-3.5" />
                  <span>Warna Tema Utama</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSection('popup')}
                  className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                    activeSection === 'popup'
                      ? 'casttube-gradient-btn'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>Audio Latar &amp; Popup</span>
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-6 space-y-4">
              {activeSection === 'theme' ? (
                <>
                  {/* Live Theme Preview Card */}
                  <div className="rounded-2xl p-4 border casttube-soft-surface space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-bold uppercase tracking-wider casttube-accent-text">
                        Pratinjau Tema Aktif
                      </span>
                      <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {primaryTheme.presetId === 'custom'
                          ? 'Kustom'
                          : THEME_PRESETS.find((p) => p.id === primaryTheme.presetId)?.name || 'Prisma Neon'}
                      </span>
                    </div>
                    <div className="h-2.5 w-full rounded-full casttube-gradient-bar" />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-extrabold casttube-gradient-text">
                        CastTube Modern Gradient
                      </span>
                      <span className="px-3 py-1 rounded-xl text-xs font-bold casttube-gradient-btn">
                        Tombol Utama
                      </span>
                    </div>
                  </div>

                  {/* Curated Presets Grid */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between px-1">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Palet Warna Siap Pakai
                      </span>
                      {primaryTheme.presetId !== 'prism' && (
                        <button
                          type="button"
                          onClick={() => onPrimaryThemeChange(DEFAULT_PRIMARY_THEME)}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold casttube-accent-text hover:underline cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Reset Default</span>
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {THEME_PRESETS.map((preset) => {
                        const isSelected = primaryTheme.presetId === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => handleSelectPreset(preset)}
                            className={`flex items-start gap-3 p-3 rounded-2xl border text-left transition-all cursor-pointer ${
                              isSelected
                                ? 'casttube-card-active bg-slate-50/95 dark:bg-slate-800/90'
                                : 'border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 hover:bg-slate-100/80 dark:hover:bg-slate-800'
                            }`}
                          >
                            <div
                              className="w-10 h-10 rounded-xl shrink-0 shadow-sm flex items-center justify-center text-white"
                              style={{
                                backgroundImage: `linear-gradient(135deg, ${preset.startHex} 0%, ${preset.midHex} 52%, ${preset.endHex} 100%)`,
                              }}
                            >
                              {isSelected && <Check className="w-4 h-4 drop-shadow" />}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                                <span className="truncate">{preset.name}</span>
                              </div>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5 line-clamp-2">
                                {preset.description}
                              </p>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Custom Hex Color Pickers */}
                  <div className="p-4 rounded-2xl bg-slate-50/90 dark:bg-slate-800/65 border border-slate-200/80 dark:border-slate-700/70 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-bold text-slate-900 dark:text-white">
                          Warna Gradasi Kustom
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          Sesuaikan tiap titik warna sesuai selera Anda — otomatis tersimpan.
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onPrimaryThemeChange(DEFAULT_PRIMARY_THEME)}
                        className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                      >
                        Default
                      </button>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      {(
                        [
                          { key: 'startHex', label: 'Awal' },
                          { key: 'midHex', label: 'Utama' },
                          { key: 'endHex', label: 'Akhir' },
                          { key: 'glowHex', label: 'Kilau' },
                        ] as const
                      ).map((item) => {
                        const val = primaryTheme[item.key];
                        return (
                          <label
                            key={item.key}
                            className="flex flex-col gap-1.5 p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-700/70 cursor-pointer hover:border-slate-300 dark:hover:border-slate-600 transition-colors"
                          >
                            <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                              {item.label}
                            </span>
                            <div className="flex items-center gap-2">
                              <input
                                type="color"
                                value={val}
                                onChange={(e) => handleUpdateCustomColor(item.key, e.target.value)}
                                aria-label={`Pilih warna ${item.label}`}
                                className="w-7 h-7 rounded-lg border-0 bg-transparent p-0 cursor-pointer shrink-0"
                              />
                              <span className="text-[11px] font-mono tabular-nums uppercase text-slate-700 dark:text-slate-200 truncate">
                                {val}
                              </span>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {/* Always-On Automatic Background Audio Status Banner */}
                  <div className="rounded-2xl p-3.5 border border-emerald-300/70 dark:border-emerald-700/50 bg-gradient-to-r from-emerald-50/90 via-cyan-50/85 to-indigo-50/90 dark:from-emerald-950/35 dark:via-cyan-950/30 dark:to-indigo-950/35 text-xs space-y-1.5">
                    <div className="flex items-center gap-2 font-bold text-emerald-800 dark:text-emerald-300">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <span>Audio Latar &amp; Popup Otomatis Aktif 100%</span>
                    </div>
                    <p className="text-emerald-900/80 dark:text-emerald-200/85 leading-relaxed">
                      Begitu Anda memutar, audio latar langsung dikunci ke sistem agar tetap berbunyi saat layar diminimize, berpindah aplikasi, atau ponsel dikunci — tanpa perlu menyetel apa pun.
                    </p>
                  </div>

                  {/* Current track audio engine info */}
                  {currentVideo && (
                    <div
                      className={`rounded-2xl p-3.5 border text-xs space-y-2.5 ${
                        usingNativeAudio || nativeAudioStatus === 'available'
                          ? 'bg-emerald-50/80 dark:bg-emerald-950/25 border-emerald-200 dark:border-emerald-800/60 text-emerald-900 dark:text-emerald-200'
                          : nativeAudioStatus === 'checking'
                          ? 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
                          : 'casttube-soft-surface text-slate-800 dark:text-slate-100'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        {usingNativeAudio || nativeAudioStatus === 'available' ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                        ) : nativeAudioStatus === 'checking' ? (
                          <Loader2 className="w-4 h-4 casttube-accent-icon animate-spin shrink-0 mt-0.5" />
                        ) : (
                          <PictureInPicture2 className="w-4 h-4 casttube-accent-icon shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0 flex-1 leading-relaxed">
                          <div className="font-bold">
                            {usingNativeAudio
                              ? 'Mesin Audio Native Aktif'
                              : nativeAudioStatus === 'available'
                              ? 'Jalur Audio Latar Siap Otomatis'
                              : nativeAudioStatus === 'checking'
                              ? 'Menghubungkan Jalur Audio Otomatis...'
                              : nativeAudioStatus === 'live_stream'
                              ? 'Siaran Live · Cadangan PiP Otomatis'
                              : 'Jalur Audio Cadangan & PiP Otomatis'}
                          </div>
                          <p className="mt-0.5 opacity-90">
                            {usingNativeAudio
                              ? 'Audio native aktif dan tetap berbunyi penuh saat aplikasi diminimize atau layar HP dikunci.'
                              : nativeAudioStatus === 'available'
                              ? 'Mode Video otomatis beralih ke audio latar native begitu layar diminimize atau dikunci.'
                              : nativeAudioStatus === 'checking'
                              ? 'Menyiapkan jalur audio latar otomatis untuk "' + currentVideo.title + '".'
                              : nativeAudioStatus === 'live_stream'
                              ? 'Siaran langsung otomatis terhubung ke jendela PiP mengambang saat diminimize.'
                              : nativeAudioStatus === 'login_required'
                              ? 'Video ini dibatasi akun oleh YouTube. Cadangan PiP tetap aktif otomatis saat layar diminimize.'
                              : 'Sistem otomatis beralih ke jalur cadangan dan jendela PiP mengambang agar suara tetap terjaga.'}
                          </p>
                        </div>
                      </div>

                      {nativeAudioStatus === 'login_required' && (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onOpenExtractorAuth();
                          }}
                          className="w-full py-2 px-3 rounded-xl casttube-gradient-btn hover:brightness-110 font-bold text-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>Video Terbatas · Tautkan Akun TV (Opsional)</span>
                        </button>
                      )}
                    </div>
                  )}

                  {/* Section 1: Sistem Otomatis Latar & Popup */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 px-1">
                      <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        <SlidersHorizontal className="w-3.5 h-3.5 casttube-accent-icon" />
                        <span>Otomatisasi Audio Latar &amp; Popup</span>
                      </div>
                      <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-100 dark:bg-emerald-950/60 px-2 py-0.5 rounded-full">
                        100% Otomatis
                      </span>
                    </div>

                    {isFloatingSupported && (
                      <>
                        <div className="flex items-start justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-emerald-200/80 dark:border-emerald-800/40">
                          <div className="flex items-start gap-2.5 min-w-0">
                            <Smartphone className="w-4 h-4 casttube-accent-icon shrink-0 mt-0.5" />
                            <div className="text-xs">
                              <div className="font-bold text-slate-900 dark:text-white">
                                Otomatis Pindah Video ke Audio Latar
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                                Saat menonton video lalu meminimalkan layar atau mengunci HP, suara otomatis berpindah mulus ke mesin Audio Latar tanpa jeda.
                              </div>
                            </div>
                          </div>
                          <span className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Otomatis</span>
                          </span>
                        </div>

                        <div className="flex items-start justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-emerald-200/80 dark:border-emerald-800/40">
                          <div className="flex items-start gap-2.5 min-w-0">
                            <PictureInPicture2 className="w-4 h-4 casttube-accent-icon shrink-0 mt-0.5" />
                            <div className="text-xs">
                              <div className="font-bold text-slate-900 dark:text-white">
                                Otomatis Popup &amp; Jendela PiP Saat Minimize
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                                {supportsAutoPip
                                  ? 'Popup mengambang dan OS Picture-in-Picture otomatis aktif saat berpindah tab, pindah aplikasi, atau meminimalkan layar.'
                                  : 'Popup mengambang universal aktif otomatis di semua perangkat tanpa pembatasan.'}
                              </div>
                            </div>
                          </div>
                          <span className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Otomatis</span>
                          </span>
                        </div>

                        <div className="flex items-start justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-emerald-200/80 dark:border-emerald-800/40">
                          <div className="flex items-start gap-2.5 min-w-0">
                            <Sparkles className="w-4 h-4 casttube-accent-icon shrink-0 mt-0.5" />
                            <div className="text-xs">
                              <div className="font-bold text-slate-900 dark:text-white">
                                Pemulihan Jaringan &amp; Cookie Sesi Otomatis
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                                Cookie sesi tamu, fallback server cadangan, dan penyambungan ulang saat pindah Wi-Fi/seluler berjalan senyap tanpa dialog.
                              </div>
                            </div>
                          </div>
                          <span className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Otomatis</span>
                          </span>
                        </div>

                        <div className="flex items-start justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-emerald-200/80 dark:border-emerald-800/40">
                          <div className="flex items-start gap-2.5 min-w-0">
                            <Minimize2 className="w-4 h-4 text-cyan-500 shrink-0 mt-0.5" />
                            <div className="text-xs">
                              <div className="font-bold text-slate-900 dark:text-white">
                                Kontrol Layar Kunci &amp; Antrean Latar
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                                Tombol Putar/Jeda, lompat -15s/+30s, dan pergantian antrean berikutnya tetap berjalan meski layar mati.
                              </div>
                            </div>
                          </div>
                          <span className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Otomatis</span>
                          </span>
                        </div>
                      </>
                    )}

                    {supportsWakeLock && (
                      <div className="flex items-start justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-emerald-200/80 dark:border-emerald-800/40">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <ShieldCheck className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                          <div className="text-xs">
                            <div className="font-bold text-slate-900 dark:text-white">
                              Mesin Anti-Suspend Modern
                            </div>
                            <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                              Web Locks, Web Audio Keep-Alive non-zero, Web Worker heartbeat, dan penjaga jeda OS melindungi pemutaran agar tidak dimatikan browser HP.
                            </div>
                          </div>
                        </div>
                        <span className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 className="w-4 h-4" />
                          <span>Otomatis</span>
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Floating Picture-in-Picture Mini-Player Window Quick Trigger */}
                  {isFloatingSupported && (
                    <div className="p-3.5 rounded-2xl casttube-soft-surface border space-y-2.5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="text-xs min-w-0">
                          <div className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                            <PictureInPicture2 className="w-4 h-4 casttube-accent-icon shrink-0" />
                            <span>Popup Audio Mengambang</span>
                          </div>
                          <p className="text-slate-600 dark:text-slate-300 mt-0.5">
                            Buka jendela mengambang sekarang bila ingin menggesernya di atas layar.
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {canOpenOsPip && onOpenOsPip && (
                            <button
                              type="button"
                              onClick={handleOpenOsPipClick}
                              disabled={isOpeningOsPip || !currentVideo}
                              className="px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 casttube-gradient-btn hover:brightness-110 transition-all cursor-pointer disabled:opacity-50"
                            >
                              {isOpeningOsPip ? 'Membuka...' : 'Buka PiP'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={handleTogglePip}
                            disabled={isTogglingPip}
                            className={`px-3.5 py-2 rounded-xl text-xs font-bold whitespace-nowrap shrink-0 transition-all cursor-pointer disabled:opacity-50 ${
                              isFloatingOpen
                                ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                                : canOpenOsPip && onOpenOsPip
                                ? 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
                                : 'casttube-gradient-btn hover:brightness-110'
                            }`}
                          >
                            {isTogglingPip
                              ? 'Membuka...'
                              : isFloatingOpen
                              ? 'Tutup Popup'
                              : 'Buka Popup'}
                          </button>
                        </div>
                      </div>
                      {floatingError && (
                        <div className="text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                          {floatingError}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Footer */}
            <div className="px-4 sm:px-6 py-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end gap-2.5 shrink-0 bg-slate-50/70 dark:bg-slate-900">
              {activeSection === 'theme' ? (
                <>
                  <button
                    type="button"
                    onClick={handleCloseClean}
                    className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-300 bg-slate-200/70 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                  >
                    Tutup
                  </button>
                  <button
                    type="button"
                    onClick={handleCloseClean}
                    className="px-4 py-2 rounded-xl text-xs font-bold casttube-gradient-btn hover:brightness-110 flex items-center gap-1.5 transition-all cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Terapkan Tema</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={handleCloseClean}
                  className="px-5 py-2 rounded-xl text-xs font-bold casttube-gradient-btn hover:brightness-110 transition-all cursor-pointer"
                >
                  Tutup
                </button>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
