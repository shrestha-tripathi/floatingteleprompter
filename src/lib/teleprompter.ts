/**
 * Floating Teleprompter — scroll engine + controls + Document Picture-in-Picture.
 *
 * Everything runs client-side; the script is persisted only to localStorage.
 * The scroll is a requestAnimationFrame loop translating the .ftp-track on the
 * Y axis at a rate derived from WPM. The "Float on top" feature MOVES the
 * .ftp-stage wrapper element itself (not its children) into a Document PiP
 * window so the same DOM node — and therefore the same rAF loop + state —
 * keeps running while floating over OBS/Zoom/Loom. Move-the-wrapper, restore
 * on close (originParent + originNextSibling), and clone stylesheets into the
 * PiP document so the design tokens apply.
 */

const LS = {
  script: "ftp:script",
  speed: "ftp:speed",
  font: "ftp:font",
  lh: "ftp:lh",
  width: "ftp:width",
  mirror: "ftp:mirror",
  countdown: "ftp:countdown",
  readingMode: "ftp:reading-mode",
  colourRead: "ftp:colour-read",
  scrollDriver: "ftp:scroll-driver",
  voiceEngine: "ftp:voice-engine",
};

function lsGet(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function lsSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode — ignore */
  }
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

// Document Picture-in-Picture isn't in the DOM lib types yet.
interface DocumentPiP {
  requestWindow(opts?: { width?: number; height?: number }): Promise<Window>;
  window: Window | null;
}
function getDocPiP(): DocumentPiP | null {
  return (window as unknown as { documentPictureInPicture?: DocumentPiP })
    .documentPictureInPicture ?? null;
}

import { registerWebMcpTools, text as mcpText } from "./webmcp";
import { parseReadingMode, tokenizeScript, paintedWordCount, wordRowOffsets, wordScrollOffset, type ReadingMode } from "./reading";
import {
  alignSpokenToScript,
  buildScriptWordIndex,
  parseScrollDriver,
  parseVoiceEngine,
  type ScrollDriver,
  type VoiceEngineId,
} from "./voiceFollow";
import {
  createVoiceController,
  isLocalModelCached,
  probeNativeOnDeviceSpeech,
  type VoiceStatus,
} from "./voiceController";

export function initTeleprompter(): void {
  const editor = $("ftp-editor");
  const prompter = $("ftp-prompter");
  const scriptBox = $<HTMLTextAreaElement>("ftp-script");
  const meta = $("ftp-meta");
  const stage = $("ftp-stage");
  const viewport = $("ftp-viewport");
  const track = $("ftp-track");
  const readTrack = $("ftp-read-track");
  const readLayer = $("ftp-read-layer");
  const modeGuide = $<HTMLInputElement>("ftp-mode-guide");
  const modeWords = $<HTMLInputElement>("ftp-mode-words");
  const colourReadToggle = $<HTMLInputElement>("ftp-colour-read");
  const colourReadSetting = $("ftp-colour-read-setting");
  const statusBadge = $("ftp-status-badge");
  const countdownEl = $("ftp-countdown");
  const endcard = $("ftp-endcard");
  const progress = $("ftp-progress");
  const timeEl = $("ftp-time");

  // Controls
  const startBtn = $("ftp-start");
  const playBtn = $("ftp-play");
  const playLabel = $("ftp-play-label");
  const restartBtn = $("ftp-restart");
  const restartEndBtn = $("ftp-restart-end");
  const mirrorBtn = $("ftp-mirror");
  const floatBtn = $("ftp-float");
  const fullscreenBtn = $("ftp-fullscreen");
  const fauxExitBtn = $("ftp-faux-exit");
  const editBtn = $("ftp-edit");
  const helpBtn = $("ftp-help");
  const clearBtn = $("ftp-clear");
  const importFileBtn = $("ftp-import-file");
  const exportFileBtn = $("ftp-export-file");
  const fileInput = $<HTMLInputElement>("ftp-file-input");
  const fileStatus = $("ftp-file-status");
  const wakeLockPill = $("ftp-wakelock-pill");
  const gamepadPill = $("ftp-gamepad-pill");
  const voicePill = $("ftp-voice-pill");
  const driverAuto = $<HTMLInputElement>("ftp-driver-auto");
  const driverVoice = $<HTMLInputElement>("ftp-driver-voice");
  const voicePanel = $("ftp-voice-panel");
  const voiceEngineSelect = $<HTMLSelectElement>("ftp-voice-engine");
  const voiceStatusEl = $("ftp-voice-status");
  const voiceProgressWrap = $("ftp-voice-progress-wrap");
  const voiceProgressBar = $("ftp-voice-progress");

  // Sliders
  const speed = $<HTMLInputElement>("ftp-speed");
  const speedVal = $("ftp-speed-val");
  const font = $<HTMLInputElement>("ftp-font");
  const fontVal = $("ftp-font-val");
  const lh = $<HTMLInputElement>("ftp-lh");
  const lhVal = $("ftp-lh-val");
  const width = $<HTMLInputElement>("ftp-width");
  const widthVal = $("ftp-width-val");
  const countdownToggle = $<HTMLInputElement>("ftp-countdown-toggle");

  // Shortcuts overlay
  const shortcuts = $("ftp-shortcuts");
  const shortcutsClose = $("ftp-shortcuts-close");

  if (!scriptBox || !stage || !viewport || !track) return; // not the /app page

  // ---- state ----
  let playing = false;
  let rafId = 0;
  let lastTs = 0;
  let offset = 0; // px scrolled from the start position
  let maxOffset = 1; // recomputed on layout
  let mirrored = lsGet(LS.mirror, "0") === "1";
  let textHeight = 1; // rendered height of the script text (excl. padding)
  let readingMode: ReadingMode = parseReadingMode(lsGet(LS.readingMode, "guide"));
  let colourRead = lsGet(LS.colourRead, "0") === "1";
  let scrollDriver: ScrollDriver = parseScrollDriver(lsGet(LS.scrollDriver, "auto"));
  let voiceEngine: VoiceEngineId = parseVoiceEngine(lsGet(LS.voiceEngine, "auto"));
  let wordPosition = 0; // fractional words elapsed, independent of viewport reflow
  let voiceTargetWord = 0; // smoothed target word index when scrollDriver === "voice"
  let voiceTargetOffset = 0; // smoothed target Y offset for guide mode in voice follow
  let scriptNormWords: string[] = [];
  let wordNodes: HTMLSpanElement[] = [];
  let wordRows: number[] = [];
  let paintedCount = 0;
  // Silent-audio element used to arm OS media keys (see MediaSession section).
  let silentAudio: HTMLAudioElement | null = null;
  let mediaSessionWired = false;

  function currentWordCount(): number {
    const t = scriptBox?.value ?? "";
    return t.trim() ? t.trim().split(/\s+/).length : 0;
  }

  // Scroll speed derived from the ACTUAL rendered text height and the reading
  // time (wordCount / WPM). This guarantees the scroll covers exactly the whole
  // script in exactly the estimated reading time — no fragile words-per-line
  // guess that made short scripts race to the end instantly.
  function pxPerSecond(): number {
    const wpm = Number(speed?.value ?? 130);
    const words = currentWordCount();
    if (words < 1 || textHeight < 1) return 40;
    const totalSec = (words / wpm) * 60;
    return Math.max(8, textHeight / Math.max(1, totalSec));
  }

  function applyTypography(): void {
    if (!track) return;
    for (const node of [track, readTrack]) {
      if (!node) continue;
      node.style.fontSize = `${font?.value ?? 48}px`;
      node.style.lineHeight = String(lh?.value ?? 1.5);
      node.style.maxWidth = `${width?.value ?? 80}%`;
    }
  }

  function renderScript(): void {
    if (!track) return;
    const text = scriptBox?.value ?? "";
    const content = text.trim().length ? text : "Your script will appear here…";
    wordNodes = [];
    wordRows = [];
    paintedCount = 0;
    const tokens = tokenizeScript(content);
    const rawWords = tokens.filter((t) => t.word).map((t) => t.text);
    scriptNormWords = text.trim().length ? buildScriptWordIndex(rawWords) : [];
    if (readingMode === "words") {
      const doc = track.ownerDocument;
      const fragment = doc.createDocumentFragment();
      for (const token of tokens) {
        if (!token.word) {
          fragment.appendChild(doc.createTextNode(token.text));
          continue;
        }
        const span = doc.createElement("span");
        span.className = "ftp-word";
        span.textContent = token.text;
        wordNodes.push(span);
        fragment.appendChild(span);
      }
      track.replaceChildren(fragment);
      updateWordPaint();
    } else {
      track.textContent = content;
    }
    if (readTrack) readTrack.textContent = content;
  }

  function updateWordPaint(): void {
    const next = paintedWordCount(wordPosition, wordNodes.length);
    // Touch only words whose state changed, never every word on every frame.
    for (let i = Math.min(next, paintedCount); i < Math.max(next, paintedCount); i++) {
      wordNodes[i].classList.toggle("is-read", i < next);
    }
    paintedCount = next;
  }

  function syncReadingStyle(): void {
    const split = readingMode === "guide" && colourRead;
    stage?.classList.toggle("is-word-mode", readingMode === "words");
    stage?.classList.toggle("is-colour-read", split);
    if (readLayer) readLayer.hidden = !split;
    if (colourReadSetting) colourReadSetting.hidden = readingMode === "words";
    if (colourReadToggle) colourReadToggle.checked = colourRead;
    if (modeGuide) modeGuide.checked = readingMode === "guide";
    if (modeWords) modeWords.checked = readingMode === "words";
  }

  function setReadingMode(mode: ReadingMode): void {
    if (mode === readingMode) return;
    const ratio = readingMode === "words"
      ? wordPosition / Math.max(1, wordNodes.length)
      : offset / Math.max(1, maxOffset);
    readingMode = mode;
    wordPosition = Math.min(currentWordCount(), Math.max(0, ratio * currentWordCount()));
    voiceTargetWord = wordPosition;
    syncReadingStyle();
    renderScript();
    applyTypography();
    if (recomputeBounds() && readingMode === "guide") {
      offset = Math.min(1, ratio) * maxOffset;
      voiceTargetOffset = offset;
    }
    applyTransform();
    updateProgress();
    lsSet(LS.readingMode, mode);
  }

  // The track starts with its first line on the eyeline (≈42% down the stage),
  // and scrolls until the last line passes the eyeline. We measure the REAL
  // rendered text height (via a marker) so pxPerSecond can pace the whole
  // script across its reading time. Returns false if the stage isn't laid out
  // yet (height 0) so callers can retry — this was the mobile "instant Done" bug.
  function recomputeBounds(): boolean {
    if (!viewport || !track) return false;
    const vpH = viewport.clientHeight;
    if (vpH < 40) return false; // not laid out yet — caller should retry
    const startPad = vpH * 0.42;
    for (const node of [track, readTrack]) {
      if (!node) continue;
      node.style.paddingTop = `${startPad}px`;
      node.style.paddingBottom = `${vpH * 0.55}px`;
    }
    // Real text height = full scrollHeight minus the top+bottom padding we added.
    textHeight = Math.max(1, track.scrollHeight - startPad - vpH * 0.55);
    // Scroll distance: move the whole text past the eyeline. The first line sits
    // at startPad; we scroll until the text bottom reaches the eyeline.
    maxOffset = Math.max(1, textHeight);
    if (readingMode === "words" && wordNodes.length) {
      wordRows = wordRowOffsets(wordNodes.map((node) => node.offsetTop), startPad);
      offset = wordScrollOffset(wordPosition, wordRows);
      applyTransform();
    }
    return true;
  }

  // Try to measure bounds, retrying across a few frames until layout settles.
  // Mobile Safari frequently reports height 0 on the first 1-2 frames after a
  // panel is un-hidden, which previously made the script "finish" instantly.
  function recomputeBoundsWhenReady(cb?: () => void, tries = 0): void {
    if (recomputeBounds()) {
      cb?.();
      return;
    }
    if (tries > 30) {
      // give up gracefully — use a safe fallback so it still scrolls
      maxOffset = Math.max(1, textHeight);
      cb?.();
      return;
    }
    requestAnimationFrame(() => recomputeBoundsWhenReady(cb, tries + 1));
  }

  // ---- progress-preserving re-measure (resize / PiP-resize / fullscreen) ----
  // ANY viewport size change must re-run recomputeBounds so startPad, textHeight
  // and maxOffset match the NEW size — and must keep the reader at the same
  // FRACTION scrolled instead of snapping. The original code only handled
  // MAIN-window resize, so resizing the floating Document-PiP window was missed
  // entirely: the geometry stayed frozen at open-time values, which is why the
  // eyeline drifted out of alignment, lines fell outside the visible area, and
  // the script "finished" before reaching the orange line after a PiP resize.
  let remeasureScheduled = false;
  function remeasureNow(): void {
    const prevRatio = maxOffset > 0 ? offset / maxOffset : 0;
    if (!recomputeBounds()) return; // not laid out yet — a later trigger retries
    if (readingMode === "guide") {
      offset = Math.min(maxOffset, Math.max(0, prevRatio * maxOffset));
      if (scrollDriver === "voice") {
        const denom = Math.max(1, scriptNormWords.length - 1);
        voiceTargetOffset = Math.min(maxOffset, (voiceTargetWord / denom) * maxOffset);
      }
    }
    applyTransform();
    updateProgress();
  }
  function scheduleRemeasure(): void {
    if (remeasureScheduled) return;
    remeasureScheduled = true;
    const run = (): void => {
      remeasureScheduled = false;
      if (prompter && !prompter.classList.contains("hidden")) remeasureNow();
    };
    // Use the floating window's own animation clock while in PiP — the main
    // tab's requestAnimationFrame can be throttled when the user has clicked
    // away into their recording app, which would delay the re-measure.
    if (pipActive && pipWin) pipWin.requestAnimationFrame(run);
    else requestAnimationFrame(run);
  }

  function applyTransform(): void {
    if (!track) return;
    // translate3d (not 2D translate) so the moving text rides a real GPU layer
    // and its sub-pixel Y is INTERPOLATED on the compositor instead of the glyphs
    // being re-rasterized + re-snapped to the pixel grid every frame — that
    // per-frame re-snap is what read as a tiny vertical shimmer/shake mid-scroll.
    const base = `translate3d(-50%, ${-offset}px, 0)`;
    track.style.transform = mirrored ? `${base} scaleX(-1)` : base;
    if (readingMode === "guide" && colourRead && readTrack) {
      readTrack.style.transform = track.style.transform;
    }
  }

  function fmtTime(sec: number): string {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s.toString().padStart(2, "0")} left`;
  }

  function updateProgress(): void {
    const wordsMode = readingMode === "words";
    const ratio = Math.min(1, wordsMode ? wordPosition / Math.max(1, wordNodes.length) : offset / maxOffset);
    if (progress) progress.style.width = `${ratio * 100}%`;
    const pps = pxPerSecond();
    const remainingPx = Math.max(0, maxOffset - offset);
    const remainingSec = wordsMode
      ? Math.max(0, wordNodes.length - wordPosition) * 60 / Number(speed?.value ?? 130)
      : (pps > 0 ? remainingPx / pps : 0);
    if (timeEl) {
      timeEl.textContent = scrollDriver === "voice"
        ? `${Math.round(ratio * 100)}% read`
        : fmtTime(remainingSec);
    }
  }

  // ================= Opt-in Local AI Voice Follow =================
  function renderVoiceStatus(status: VoiceStatus): void {
    if (voiceStatusEl) {
      voiceStatusEl.textContent = status.detail
        ? `${status.label} — ${status.detail}`
        : status.label;
    }
    if (voiceProgressWrap && voiceProgressBar) {
      if (status.state === "loading" && typeof status.progress === "number") {
        voiceProgressWrap.classList.remove("hidden");
        voiceProgressBar.style.width = `${Math.round(Math.min(1, Math.max(0, status.progress)) * 100)}%`;
      } else {
        voiceProgressWrap.classList.add("hidden");
      }
    }
    if (voicePill) {
      const active = scrollDriver === "voice" && (status.state === "listening" || status.state === "loading");
      voicePill.classList.toggle("hidden", !active);
      if (status.state === "loading") voicePill.textContent = "Loading voice AI…";
      else if (status.state === "listening") voicePill.textContent = status.engineLabel ? `Voice: ${status.engineLabel}` : "Voice listening";
    }
    if (status.state === "error" && playing && scrollDriver === "voice") {
      pause();
    }
  }

  const voice = createVoiceController({
    onTranscript(spokenText) {
      if (!playing || scrollDriver !== "voice" || !scriptNormWords.length) return;
      const curIdx = Math.floor(voiceTargetWord);
      const res = alignSpokenToScript(scriptNormWords, curIdx, spokenText);
      if (!res.matched) return;
      voiceTargetWord = res.nextIndex;
      if (readingMode === "guide") {
        const denom = Math.max(1, scriptNormWords.length - 1);
        voiceTargetOffset = Math.min(maxOffset, (voiceTargetWord / denom) * maxOffset);
      }
    },
    onStatus: renderVoiceStatus,
  });

  function syncScrollDriverUi(): void {
    const isVoice = scrollDriver === "voice";
    if (driverAuto) driverAuto.checked = !isVoice;
    if (driverVoice) driverVoice.checked = isVoice;
    if (voicePanel) voicePanel.hidden = !isVoice;
    if (voiceEngineSelect) voiceEngineSelect.value = voiceEngine;
    if (!isVoice) {
      voicePill?.classList.add("hidden");
      voiceProgressWrap?.classList.add("hidden");
    }
  }

  async function refreshVoiceHint(): Promise<void> {
    if (!voiceStatusEl || scrollDriver !== "voice" || voice.isListening()) return;
    const [nativeStatus, cached] = await Promise.all([
      probeNativeOnDeviceSpeech(),
      isLocalModelCached(),
    ]);
    if (voice.isListening()) return;
    if (voiceEngine === "native" || (voiceEngine === "auto" && nativeStatus !== "unavailable")) {
      voiceStatusEl.textContent =
        nativeStatus === "available"
          ? "Browser built-in on-device speech is ready (0 MB download). Press Play to start listening."
          : nativeStatus === "downloadable" || nativeStatus === "downloading"
            ? "Browser on-device speech pack available (installs on Play). Falls back to Moonshine Tiny if unavailable."
            : "Browser on-device speech unavailable here — will use Moonshine Tiny (~27 MB, cached locally).";
      return;
    }
    voiceStatusEl.textContent = cached
      ? "Local speech model cached in this browser — press Play to start listening privately."
      : "Audio stays 100% on this device — model downloads once on Play and caches locally.";
  }

  function setScrollDriver(next: ScrollDriver): void {
    if (next === scrollDriver) return;
    const wasPlaying = playing;
    if (scrollDriver === "voice") voice.stop();
    scrollDriver = next;
    lsSet(LS.scrollDriver, next);
    syncScrollDriverUi();
    // Sync voice targets to current visual position so switching mid-script never jumps.
    if (readingMode === "words") {
      voiceTargetWord = wordPosition;
    } else {
      const ratio = maxOffset > 0 ? offset / maxOffset : 0;
      voiceTargetWord = ratio * Math.max(0, scriptNormWords.length - 1);
      voiceTargetOffset = offset;
    }
    if (next === "voice") {
      void refreshVoiceHint();
      if (wasPlaying) void voice.start(voiceEngine);
    }
    updateProgress();
  }

  function tick(ts: number): void {
    if (!playing) return;
    if (!lastTs) lastTs = ts;
    const dt = Math.min(0.1, (ts - lastTs) / 1000);
    lastTs = ts;
    const smooth = 1 - Math.exp(-8 * dt);

    if (scrollDriver === "voice") {
      const totalWords = readingMode === "words" ? wordNodes.length : scriptNormWords.length;
      if (readingMode === "words") {
        const targetPos = Math.min(wordNodes.length, voiceTargetWord);
        wordPosition += (targetPos - wordPosition) * smooth;
        if (Math.abs(targetPos - wordPosition) < 0.02) wordPosition = targetPos;
        updateWordPaint();
        const targetY = wordScrollOffset(wordPosition, wordRows);
        offset += (targetY - offset) * smooth;
      } else {
        offset += (voiceTargetOffset - offset) * smooth;
        if (Math.abs(voiceTargetOffset - offset) < 0.25) offset = voiceTargetOffset;
      }
      const atEnd =
        totalWords > 0 &&
        voiceTargetWord >= totalWords - 1 &&
        (readingMode === "words"
          ? wordPosition >= totalWords - 1.05
          : offset >= maxOffset - 1);
      if (atEnd) {
        if (readingMode === "words") {
          wordPosition = wordNodes.length;
          updateWordPaint();
          offset = wordScrollOffset(wordPosition, wordRows);
        } else {
          offset = maxOffset;
        }
        applyTransform();
        updateProgress();
        pause();
        endcard?.classList.remove("hidden");
        return;
      }
      applyTransform();
      updateProgress();
      rafId = requestAnimationFrame(tick);
      return;
    }

    if (readingMode === "words") {
      wordPosition = Math.min(wordNodes.length, wordPosition + Number(speed?.value ?? 130) * dt / 60);
      updateWordPaint();
      offset = wordScrollOffset(wordPosition, wordRows);
    } else {
      offset += pxPerSecond() * dt;
    }
    const finished = readingMode === "words" ? wordPosition >= wordNodes.length : offset >= maxOffset;
    if (finished) {
      if (readingMode === "guide") offset = maxOffset;
      applyTransform();
      updateProgress();
      pause();
      endcard?.classList.remove("hidden");
      return;
    }
    applyTransform();
    updateProgress();
    rafId = requestAnimationFrame(tick);
  }

  // ================= Screen Wake Lock API =================
  // Keeps the monitor/phone screen awake during long takes; automatically
  // released on pause, end-of-script, or return to editor, and re-acquired
  // if the tab returns to foreground while still playing.
  let wakeLock: WakeLockSentinel | null = null;

  async function requestWakeLock(): Promise<void> {
    if (!("wakeLock" in navigator) || wakeLock) return;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      wakeLock = sentinel;
      wakeLockPill?.classList.remove("hidden");
      sentinel.addEventListener("release", () => {
        if (wakeLock === sentinel) wakeLock = null;
        wakeLockPill?.classList.add("hidden");
      });
    } catch {
      /* battery saver / visibility restriction — degrade silently */
    }
  }

  function releaseWakeLock(): void {
    if (!wakeLock) return;
    const s = wakeLock;
    wakeLock = null;
    wakeLockPill?.classList.add("hidden");
    s.release().catch(() => {});
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && playing) {
      void requestWakeLock();
    }
  });

  // ================= Gamepad / Foot Pedal API =================
  // Standard Gamepad polling for Bluetooth presentation remotes & USB foot pedals:
  // Button 0 (A/Primary) = Play/Pause, Button 1 (B) = Restart,
  // D-Pad Up/Down (12/13) or Bumpers (4/5) = Speed ±10 WPM.
  let gamepadActive = false;
  let gamepadRaf = 0;
  let prevButtons: boolean[] = [];

  function pollGamepad(): void {
    if (!gamepadActive) return;
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    const pad = Array.from(pads).find((p) => p && p.connected) ?? null;
    if (!pad) {
      gamepadActive = false;
      gamepadPill?.classList.add("hidden");
      prevButtons = [];
      return;
    }
    const pressed = pad.buttons.map((b) => b.pressed);
    const justPressed = (idx: number): boolean => !!pressed[idx] && !prevButtons[idx];
    if (!prompter?.classList.contains("hidden")) {
      if (justPressed(0)) togglePlay();
      else if (justPressed(1)) restart();
      else if (justPressed(12) || justPressed(5)) nudgeSpeed(10);
      else if (justPressed(13) || justPressed(4)) nudgeSpeed(-10);
    }
    prevButtons = pressed;
    gamepadRaf = requestAnimationFrame(pollGamepad);
  }

  if ("getGamepads" in navigator) {
    window.addEventListener("gamepadconnected", () => {
      gamepadPill?.classList.remove("hidden");
      if (!gamepadActive) {
        gamepadActive = true;
        gamepadRaf = requestAnimationFrame(pollGamepad);
      }
    });
    window.addEventListener("gamepaddisconnected", () => {
      const anyLeft = Array.from(navigator.getGamepads()).some((p) => p && p.connected);
      if (!anyLeft) {
        gamepadActive = false;
        cancelAnimationFrame(gamepadRaf);
        gamepadPill?.classList.add("hidden");
        prevButtons = [];
      }
    });
  }

  function play(): void {
    if (playing) return;
    endcard?.classList.add("hidden");
    playing = true;
    lastTs = 0;
    statusBadge?.classList.add("hidden");
    if (playLabel) playLabel.textContent = "Pause";
    playBtn?.classList.add("is-active");
    rafId = requestAnimationFrame(tick);
    void requestWakeLock();
    if (scrollDriver === "voice") {
      void voice.start(voiceEngine);
    }
    // Arm OS media keys so the user can control the scroll while focused on their
    // recording app (PiP scenario). Safe to call repeatedly; only the first call
    // creates the silent audio. play() is reached from button/Start gestures.
    void armMediaKeys();
    syncMediaState();
  }

  function pause(): void {
    playing = false;
    cancelAnimationFrame(rafId);
    voice.stop();
    voicePill?.classList.add("hidden");
    releaseWakeLock();
    statusBadge?.classList.remove("hidden");
    if (playLabel) playLabel.textContent = "Play";
    playBtn?.classList.remove("is-active");
    syncMediaState();
  }

  function togglePlay(): void {
    playing ? pause() : play();
  }

  function restart(): void {
    wordPosition = 0;
    voiceTargetWord = 0;
    voiceTargetOffset = 0;
    voice.resetTranscript();
    updateWordPaint();
    lastTs = 0;
    offset = readingMode === "words" ? wordScrollOffset(0, wordRows) : 0;
    applyTransform();
    updateProgress();
    endcard?.classList.add("hidden");
    // Re-warm the track's GPU compositing layer before a restarted scroll.
    // The shake fix (1ffba8c) pins the layer via will-change + backface-
    // visibility, but Chrome can recycle that layer while the track sits idle
    // on the end-card. A *restarted* scroll then runs its first frames un-
    // composited → glyphs re-snap to the pixel grid → the tiny vertical
    // shimmer briefly returns (smooth on first run, shaky after restart).
    // Toggling will-change forces a fresh promotion now, on the user gesture,
    // so the rAF loop starts on an already-warm layer. Defensive + cheap (one
    // reflow on a click, never per-frame); restart() never fires mid-scroll so
    // there's no resume hitch risk.
    if (track) {
      track.style.willChange = "auto";
      void track.offsetHeight; // flush so the de-promote is processed
      track.style.willChange = "transform";
    }
  }

  let countingDown = false;
  function startWithCountdown(): void {
    restart();
    if (countdownToggle && !countdownToggle.checked) {
      play();
      return;
    }
    if (countingDown) return;
    countingDown = true;
    let n = 3;
    if (countdownEl) {
      countdownEl.classList.remove("hidden");
      countdownEl.textContent = String(n);
    }
    const iv = setInterval(() => {
      n -= 1;
      if (n <= 0) {
        clearInterval(iv);
        countingDown = false;
        countdownEl?.classList.add("hidden");
        play();
      } else if (countdownEl) {
        countdownEl.textContent = String(n);
      }
    }, 1000);
  }

  function setMirror(on: boolean): void {
    mirrored = on;
    track?.classList.toggle("is-mirrored", on);
    mirrorBtn?.classList.toggle("is-active", on);
    applyTransform();
    lsSet(LS.mirror, on ? "1" : "0");
  }

  // ---- view switching ----
  function showPrompter(): void {
    // Guard: nothing to read → keep the user in the editor with a nudge.
    if (currentWordCount() < 1) {
      scriptBox?.focus();
      scriptBox?.classList.add("ftp-shake");
      setTimeout(() => scriptBox?.classList.remove("ftp-shake"), 500);
      if (meta) meta.textContent = "Paste or type a script first ↑";
      return;
    }
    editor?.classList.add("hidden");
    prompter?.classList.remove("hidden");
    renderScript();
    applyTypography();
    endcard?.classList.add("hidden");
    // Wait until the stage actually has a height (mobile Safari reports 0 for a
    // frame or two after un-hiding) before measuring + starting — otherwise the
    // scroll distance is wrong and the script "finishes" instantly.
    recomputeBoundsWhenReady(() => {
      restart();
      startWithCountdown();
    });
  }
  function showEditor(): void {
    pause();
    disarmMediaKeys();
    if (pipActive) closePip();
    if (fauxFull) exitFaux();
    prompter?.classList.add("hidden");
    editor?.classList.remove("hidden");
  }

  // ---- script meta ----
  function updateMeta(): void {
    const text = scriptBox?.value ?? "";
    const words = text.trim().length ? text.trim().split(/\s+/).length : 0;
    const wpm = Number(speed?.value ?? 130);
    const sec = words > 0 ? Math.round((words / wpm) * 60) : 0;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    const dur = m > 0 ? `~${m} min ${s} sec` : `~${s} sec`;
    if (meta) meta.textContent = `${words} words · ${dur} at ${wpm} WPM`;
  }

  // ================= Document Picture-in-Picture =================
  let pipActive = false;
  let pipWin: Window | null = null;
  let pipResizeHandler: (() => void) | null = null;
  let stageOriginParent: Node | null = null;
  let stageOriginNext: Node | null = null;

  function cloneStylesIntoPip(win: Window): void {
    // Copy <style> + <link rel=stylesheet> so the design tokens + .ftp-* rules apply.
    document
      .querySelectorAll('style, link[rel="stylesheet"]')
      .forEach((node) => {
        win.document.head.appendChild(node.cloneNode(true));
      });
    win.document.documentElement.classList.add("pip-mode");
  }

  async function openPip(): Promise<void> {
    const pip = getDocPiP();
    if (!pip || !stage) return;
    // Leaving faux-fullscreen first: the stage is about to move into the PiP doc,
    // and the `.ftp-fauxscreen` fixed-position styles would follow it there.
    if (fauxFull) exitFaux();
    try {
      pipWin = await pip.requestWindow({ width: 420, height: 680 });
    } catch {
      return; // user dismissed / blocked
    }
    pipActive = true;
    cloneStylesIntoPip(pipWin);
    // Remember where the stage lived so we can put it back.
    stageOriginParent = stage.parentNode;
    stageOriginNext = stage.nextSibling;
    // MOVE THE WRAPPER ITSELF (not its children) — keeps the rAF loop + node identity.
    pipWin.document.body.appendChild(stage);
    floatBtn?.classList.add("is-active");
    // Keyboard control inside the floating window.
    pipWin.addEventListener("keydown", onKey as EventListener);
    // Explicit PiP-window resize listener. The ResizeObserver on the viewport is
    // the primary trigger, but cross-realm observer delivery into a detached
    // Document-PiP document isn't guaranteed across browsers — this guarantees a
    // re-measure when the user drags the floating window's edges.
    pipResizeHandler = () => scheduleRemeasure();
    pipWin.addEventListener("resize", pipResizeHandler);
    // Ensure media keys are armed so the user can control the scroll once they
    // click away into their recording app and the PiP/browser loses focus.
    void armMediaKeys();
    showMediaKeyHint();
    // Restore when the PiP window closes (user clicks its native ✕, or tab closes).
    pipWin.addEventListener("pagehide", restoreFromPip, { once: true });
    // Measure for the small window, preserving scroll progress, once laid out.
    recomputeBoundsWhenReady(() => remeasureNow());
  }

  function restoreFromPip(): void {
    if (!stage) return;
    if (pipWin && pipResizeHandler) {
      try {
        pipWin.removeEventListener("resize", pipResizeHandler);
      } catch {
        /* ignore */
      }
    }
    pipResizeHandler = null;
    if (stageOriginParent) {
      stageOriginParent.insertBefore(stage, stageOriginNext);
    }
    pipActive = false;
    pipWin = null;
    floatBtn?.classList.remove("is-active");
    // Back in the main document — re-measure for the page-sized stage, keeping
    // the reader's scroll progress.
    recomputeBoundsWhenReady(() => remeasureNow());
  }

  function closePip(): void {
    try {
      pipWin?.close();
    } catch {
      /* ignore */
    }
    // pagehide handler does the DOM restore.
    if (pipActive) restoreFromPip();
  }

  // ================= Fullscreen =================
  // Native Fullscreen API where it exists (desktop Chrome/Edge/Firefox, Android
  // Chrome), with a CSS "faux fullscreen" fallback for iOS Safari — which does
  // NOT implement requestFullscreen on non-<video> elements, so the native call
  // is `undefined` there and tapping the button would silently do nothing.
  let fauxFull = false;

  function enterFaux(): void {
    if (!stage) return;
    fauxFull = true;
    stage.classList.add("ftp-fauxscreen");
    document.documentElement.classList.add("ftp-noscroll");
    // Geometry changed (now full-viewport) — re-measure, tolerating the 0-height
    // first frame on mobile via the retry helper.
    recomputeBoundsWhenReady();
  }
  function exitFaux(): void {
    if (!stage) return;
    fauxFull = false;
    stage.classList.remove("ftp-fauxscreen");
    document.documentElement.classList.remove("ftp-noscroll");
    recomputeBoundsWhenReady();
  }

  function toggleFullscreen(): void {
    if (!stage) return;
    // If we're in the CSS fallback, just toggle it back off.
    if (fauxFull) {
      exitFaux();
      return;
    }
    // Native fullscreen path (preferred where supported).
    if (document.fullscreenElement) {
      document.exitFullscreen?.();
      return;
    }
    if (typeof stage.requestFullscreen === "function") {
      stage
        .requestFullscreen()
        .then(() => requestAnimationFrame(recomputeBounds))
        .catch(() => enterFaux()); // e.g. user-gesture/permission rejection
      return;
    }
    // No native element-fullscreen (iOS Safari) → CSS fallback.
    enterFaux();
  }

  function nudgeSpeed(delta: number): void {
    if (!speed) return;
    const next = Math.max(60, Math.min(300, Number(speed.value) + delta));
    speed.value = String(next);
    speed.dispatchEvent(new Event("input"));
  }

  // ================= Hands-off control via OS media keys =================
  //
  // Problem: when the teleprompter is floating in a Document Picture-in-Picture
  // window and the user clicks into their RECORDING app (OBS/Zoom/Loom), the
  // browser loses keyboard focus — so the keydown shortcuts stop working. The
  // user can't pause or adjust speed without clicking back to the browser.
  //
  // Fix: the OS media keys (the play/pause and ⏮/⏭ keys on keyboards, headsets,
  // Stream Decks, etc.) are delivered via the MediaSession API and fire REGARDLESS
  // of which window has focus. But the OS only routes them to a tab that is
  // actively producing media. So we play a looping, effectively-silent <audio>
  // element to "arm" the media session, then map the media-key actions onto the
  // teleprompter controls.
  //
  // Constraints learned the hard way (do not "simplify" these away):
  //  - It MUST be an <audio> element. The Web Audio API does NOT request OS audio
  //    focus, so an oscillator/GainNode will NOT capture media keys (per Chrome's
  //    own Media Session docs).
  //  - The <audio> + navigator.mediaSession live on the MAIN page, never inside
  //    the PiP document. mediaSession is global to the top-level browsing context,
  //    and keeping audio in the opener means it survives PiP open/close cleanly.
  //  - play() needs a user gesture — we only ever start it from the Play button /
  //    Start, which are gestures, so autoplay policy is satisfied.
  //  - Desktop Chrome/Edge only. Safari partial, Firefox lacks it. Feature-detect
  //    and degrade silently — the on-screen + keyboard controls always still work.

  function makeSilentWavUri(): string {
    // ~0.4s of near-silence, 8kHz mono 16-bit. Tiny non-zero samples so the audio
    // graph is "active" (some engines optimize away a literally-all-zero buffer),
    // played at volume ~0.0001 so it's inaudible.
    const sampleRate = 8000;
    const seconds = 0.4;
    const n = Math.floor(seconds * sampleRate);
    const dataLen = n * 2;
    const buf = new ArrayBuffer(44 + dataLen);
    const dv = new DataView(buf);
    const w = (o: number, s: string) => {
      for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i));
    };
    w(0, "RIFF");
    dv.setUint32(4, 36 + dataLen, true);
    w(8, "WAVE");
    w(12, "fmt ");
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    w(36, "data");
    dv.setUint32(40, dataLen, true);
    for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, i % 2 ? 1 : -1, true);
    let bin = "";
    const u8 = new Uint8Array(buf);
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return "data:audio/wav;base64," + btoa(bin);
  }

  function mediaSupported(): boolean {
    return "mediaSession" in navigator &&
      typeof navigator.mediaSession?.setActionHandler === "function";
  }

  function ensureMediaSession(): void {
    if (mediaSessionWired || !mediaSupported()) return;
    mediaSessionWired = true;

    silentAudio = new Audio(makeSilentWavUri());
    silentAudio.loop = true;
    silentAudio.volume = 0.0001;
    // Keep it out of the AT / tab-audio UI as much as possible.
    silentAudio.setAttribute("aria-hidden", "true");

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: "Teleprompter",
        artist: "Floating Teleprompter",
        album: "Hands-free control",
      });
    } catch {
      /* MediaMetadata may be unavailable — non-fatal */
    }

    const set = (
      action: MediaSessionAction,
      handler: (() => void) | null,
    ) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        /* unsupported action on this browser — ignore */
      }
    };

    // Map media keys → teleprompter controls.
    set("play", () => play());
    set("pause", () => pause());
    set("stop", () => pause());
    // Seek keys → speed up / down (most useful hands-off adjustment).
    set("seekforward", () => nudgeSpeed(10));
    set("seekbackward", () => nudgeSpeed(-10));
    // Track keys → restart / jump to top.
    set("previoustrack", () => restart());
    set("nexttrack", () => {
      restart();
      play();
    });
  }

  // Start the silent audio (arms the media keys). Called from a user gesture.
  async function armMediaKeys(): Promise<void> {
    if (!mediaSupported()) return;
    ensureMediaSession();
    if (!silentAudio) return;
    try {
      await silentAudio.play();
      navigator.mediaSession.playbackState = "playing";
    } catch {
      // Autoplay blocked (no gesture yet) — harmless; on-screen controls work.
    }
  }

  function disarmMediaKeys(): void {
    if (!mediaSupported()) return;
    try {
      navigator.mediaSession.playbackState = "none";
    } catch {
      /* ignore */
    }
    if (silentAudio) {
      silentAudio.pause();
    }
  }

  // Keep the OS notification's play/pause state in sync with the scroll state.
  function syncMediaState(): void {
    if (!mediaSupported() || !mediaSessionWired) return;
    try {
      navigator.mediaSession.playbackState = playing ? "playing" : "paused";
    } catch {
      /* ignore */
    }
  }

  // One-time discovery hint shown inside the PiP window the first time the user
  // floats the teleprompter — tells them media keys work hands-free.
  function showMediaKeyHint(): void {
    if (!mediaSupported() || !pipWin) return;
    if (lsGet("ftp:mediahint", "0") === "1") return;
    lsSet("ftp:mediahint", "1");
    try {
      const doc = pipWin.document;
      const hint = doc.createElement("div");
      hint.textContent = "Tip: use your ⏯ media keys to play/pause hands-free while recording.";
      hint.style.cssText =
        "position:fixed;left:8px;right:8px;bottom:8px;z-index:50;" +
        "background:rgba(20,20,20,0.92);color:#fff;font:500 12px/1.4 system-ui,sans-serif;" +
        "padding:10px 12px;border-radius:8px;text-align:center;box-shadow:0 6px 24px rgba(0,0,0,.5)";
      doc.body.appendChild(hint);
      pipWin.setTimeout(() => hint.remove(), 6000);
    } catch {
      /* PiP doc may already be gone — ignore */
    }
  }

  // ================= Keyboard =================
  function onKey(e: KeyboardEvent): void {
    // don't hijack typing in the editor
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT")) return;
    if (prompter?.classList.contains("hidden")) {
      if (e.key === "?") {
        e.preventDefault();
        shortcuts?.removeAttribute("hidden");
      }
      return;
    }
    switch (e.key) {
      case " ":
        e.preventDefault();
        togglePlay();
        break;
      case "ArrowUp":
        e.preventDefault();
        nudgeSpeed(10);
        break;
      case "ArrowDown":
        e.preventDefault();
        nudgeSpeed(-10);
        break;
      case "r":
      case "R":
        e.preventDefault();
        restart();
        break;
      case "m":
      case "M":
        e.preventDefault();
        setMirror(!mirrored);
        break;
      case "p":
      case "P":
        e.preventDefault();
        if (getDocPiP()) (pipActive ? closePip() : openPip());
        break;
      case "f":
      case "F":
        e.preventDefault();
        toggleFullscreen();
        break;
      case "?":
        e.preventDefault();
        shortcuts?.removeAttribute("hidden");
        break;
      case "Escape":
        if (fauxFull) {
          e.preventDefault();
          exitFaux();
        }
        shortcuts?.setAttribute("hidden", "");
        break;
    }
  }

  // ================= Wire everything =================
  // Restore persisted settings
  scriptBox.value = lsGet(LS.script, "");
  if (speed) speed.value = lsGet(LS.speed, "130");
  if (font) font.value = lsGet(LS.font, "48");
  if (lh) lh.value = lsGet(LS.lh, "1.5");
  if (width) width.value = lsGet(LS.width, "80");
  if (countdownToggle) countdownToggle.checked = lsGet(LS.countdown, "1") === "1";
  syncReadingStyle();
  syncScrollDriverUi();
  if (scrollDriver === "voice") void refreshVoiceHint();
  setMirror(mirrored);

  function syncSliderLabels(): void {
    if (speedVal) speedVal.textContent = `${speed?.value ?? 130} WPM`;
    if (fontVal) fontVal.textContent = `${font?.value ?? 48} px`;
    if (lhVal) lhVal.textContent = String(lh?.value ?? 1.5);
    if (widthVal) widthVal.textContent = `${width?.value ?? 80}%`;
  }
  syncSliderLabels();
  updateMeta();

  scriptBox.addEventListener("input", () => {
    lsSet(LS.script, scriptBox.value);
    updateMeta();
  });
  clearBtn?.addEventListener("click", () => {
    scriptBox.value = "";
    lsSet(LS.script, "");
    updateMeta();
    if (fileStatus) fileStatus.textContent = "Saved locally in this browser";
    scriptBox.focus();
  });

  // ---- Local file open/save (File System Access API with clean fallback) ----
  interface FsPickerWindow {
    showOpenFilePicker?: (opts?: unknown) => Promise<Array<{ getFile(): Promise<File> }>>;
    showSaveFilePicker?: (opts?: unknown) => Promise<{
      name: string;
      createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
    }>;
  }

  function loadTextIntoEditor(text: string, filename: string): void {
    if (!scriptBox) return;
    scriptBox.value = text;
    lsSet(LS.script, text);
    updateMeta();
    if (fileStatus) fileStatus.textContent = `Loaded ${filename}`;
  }

  importFileBtn?.addEventListener("click", async () => {
    const fsWin = window as unknown as FsPickerWindow;
    if (typeof fsWin.showOpenFilePicker === "function") {
      try {
        const [handle] = await fsWin.showOpenFilePicker({
          multiple: false,
          types: [
            {
              description: "Script files (.txt, .md)",
              accept: { "text/plain": [".txt", ".md", ".markdown"] },
            },
          ],
        });
        const file = await handle.getFile();
        loadTextIntoEditor(await file.text(), file.name);
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
      }
    }
    fileInput?.click();
  });

  fileInput?.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    loadTextIntoEditor(await file.text(), file.name);
    fileInput.value = "";
  });

  exportFileBtn?.addEventListener("click", async () => {
    const text = scriptBox.value;
    if (!text.trim()) {
      scriptBox.focus();
      return;
    }
    const fsWin = window as unknown as FsPickerWindow;
    if (typeof fsWin.showSaveFilePicker === "function") {
      try {
        const handle = await fsWin.showSaveFilePicker({
          suggestedName: "teleprompter-script.txt",
          types: [{ description: "Plain text", accept: { "text/plain": [".txt"] } }],
        });
        const writable = await handle.createWritable();
        await writable.write(text);
        await writable.close();
        if (fileStatus) fileStatus.textContent = `Saved ${handle.name}`;
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
      }
    }
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "teleprompter-script.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (fileStatus) fileStatus.textContent = "Downloaded teleprompter-script.txt";
  });

  startBtn?.addEventListener("click", showPrompter);
  editBtn?.addEventListener("click", showEditor);
  playBtn?.addEventListener("click", togglePlay);
  restartBtn?.addEventListener("click", restart);
  restartEndBtn?.addEventListener("click", () => {
    restart();
    play();
  });
  mirrorBtn?.addEventListener("click", () => setMirror(!mirrored));
  fullscreenBtn?.addEventListener("click", toggleFullscreen);
  fauxExitBtn?.addEventListener("click", exitFaux);
  helpBtn?.addEventListener("click", () => shortcuts?.removeAttribute("hidden"));
  shortcutsClose?.addEventListener("click", () => shortcuts?.setAttribute("hidden", ""));
  shortcuts?.addEventListener("click", (e) => {
    if (e.target === shortcuts) shortcuts.setAttribute("hidden", "");
  });

  // Float button: feature-detect Document PiP; otherwise hide it (Fullscreen stays).
  if (getDocPiP()) {
    floatBtn?.addEventListener("click", () => (pipActive ? closePip() : openPip()));
  } else {
    floatBtn?.classList.add("hidden");
  }

  // Sliders → live update + persist
  speed?.addEventListener("input", () => {
    syncSliderLabels();
    updateMeta();
    updateProgress();
    lsSet(LS.speed, speed.value);
  });
  font?.addEventListener("input", () => {
    syncSliderLabels();
    applyTypography();
    recomputeBounds();
    lsSet(LS.font, font.value);
  });
  lh?.addEventListener("input", () => {
    syncSliderLabels();
    applyTypography();
    recomputeBounds();
    lsSet(LS.lh, lh.value);
  });
  width?.addEventListener("input", () => {
    syncSliderLabels();
    applyTypography();
    recomputeBounds();
    lsSet(LS.width, width.value);
  });
  driverAuto?.addEventListener("change", () => {
    if (driverAuto.checked) setScrollDriver("auto");
  });
  driverVoice?.addEventListener("change", () => {
    if (driverVoice.checked) setScrollDriver("voice");
  });
  voiceEngineSelect?.addEventListener("change", () => {
    voiceEngine = parseVoiceEngine(voiceEngineSelect.value);
    lsSet(LS.voiceEngine, voiceEngine);
    if (playing && scrollDriver === "voice") {
      void voice.start(voiceEngine);
    } else {
      void refreshVoiceHint();
    }
  });
  window.addEventListener("beforeunload", () => voice.dispose());

  modeGuide?.addEventListener("change", () => {
    if (modeGuide.checked) setReadingMode("guide");
  });
  modeWords?.addEventListener("change", () => {
    if (modeWords.checked) setReadingMode("words");
  });
  colourReadToggle?.addEventListener("change", () => {
    colourRead = colourReadToggle.checked;
    syncReadingStyle();
    applyTransform();
    lsSet(LS.colourRead, colourRead ? "1" : "0");
  });
  countdownToggle?.addEventListener("change", () =>
    lsSet(LS.countdown, countdownToggle.checked ? "1" : "0"),
  );

  document.addEventListener("keydown", onKey);
  // Re-measure on ANY size change of the stage's viewport — this is the single
  // catch-all that fires no matter which document/window owns the element, so it
  // covers main-window resize, Document-PiP window resize, fullscreen enter/exit,
  // device rotation, and the on-screen-keyboard reflow. (The old window-only
  // resize listener missed PiP-window resizes entirely.)
  if (viewport && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => scheduleRemeasure());
    ro.observe(viewport);
  } else {
    // Legacy fallback: main-window resize only.
    window.addEventListener("resize", () => scheduleRemeasure());
  }
  // Belt-and-suspenders for fullscreen on browsers where the observer is slow to
  // fire on the synchronous enter/exit.
  document.addEventListener("fullscreenchange", () => scheduleRemeasure());

  // ---- WebMCP (progressive enhancement; no-op without navigator.modelContext) ----
  // Tools only drive the existing UI/functions above — no duplicate logic.
  const inPrompter = (): boolean => !!prompter && !prompter.classList.contains("hidden");
  registerWebMcpTools([
    {
      name: "load_script",
      description:
        "Replace the teleprompter script with the given text (saved only in this browser's localStorage). Returns to the editor if currently reading.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "The full script to read." } },
        required: ["text"],
      },
      execute: async (args) => {
        const t = typeof args.text === "string" ? args.text : "";
        if (!t.trim()) return mcpText("No text provided; script unchanged.");
        if (inPrompter()) showEditor();
        scriptBox.value = t;
        scriptBox.dispatchEvent(new Event("input", { bubbles: true }));
        return mcpText(`Script loaded: ${meta?.textContent ?? ""}`.trim());
      },
    },
    {
      name: "set_speed",
      description: "Set the scroll speed in words per minute (60–300, step 5). Applies live, even while scrolling.",
      inputSchema: {
        type: "object",
        properties: { wpm: { type: "number", minimum: 60, maximum: 300 } },
        required: ["wpm"],
      },
      execute: async (args) => {
        const n = Number(args.wpm);
        if (!speed || !Number.isFinite(n)) return mcpText("Invalid wpm.");
        const v = Math.min(300, Math.max(60, Math.round(n / 5) * 5));
        speed.value = String(v);
        speed.dispatchEvent(new Event("input", { bubbles: true }));
        return mcpText(`Speed set to ${v} WPM.`);
      },
    },
    {
      name: "start_teleprompter",
      description:
        "Start reading: opens the prompter view from the editor (with the 3-2-1 countdown if enabled), or resumes scrolling if paused. The floating always-on-top window needs a user click on 'Float on top' (browser rule).",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        if (currentWordCount() < 1) return mcpText("Script is empty — call load_script first.");
        if (!inPrompter()) {
          showPrompter();
          return mcpText("Prompter opened; scrolling starts after the countdown (if enabled).");
        }
        play();
        return mcpText("Scrolling resumed.");
      },
    },
    {
      name: "stop_teleprompter",
      description: "Pause scrolling (keeps position). Pass return_to_editor=true to go back to the script editor.",
      inputSchema: {
        type: "object",
        properties: { return_to_editor: { type: "boolean" } },
      },
      execute: async (args) => {
        if (args.return_to_editor === true) {
          showEditor();
          return mcpText("Stopped and returned to the editor.");
        }
        pause();
        return mcpText("Scrolling paused.");
      },
    },
  ]);
}
