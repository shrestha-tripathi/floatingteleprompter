/**
 * On-device Voice Follow controller for Floating Teleprompter.
 *
 * Supports two 100%-local speech recognition backends (user-selectable or auto):
 *  1. Browser built-in on-device Web Speech API (`SpeechRecognition` with
 *     `processLocally = true` — strictly never falls back to cloud Web Speech).
 *  2. Local open-weight ONNX ASR models (Moonshine Tiny ~27 MB / Whisper Tiny ~39 MB)
 *     running inside `public/voice-worker.js` via transformers.js (WebGPU → WASM).
 *
 * All audio stays on the user's device. Microphone is only requested when the user
 * explicitly enables Voice Follow and starts listening.
 */

import {
  looksHallucinated,
  voiceModelById,
  type VoiceEngineId,
} from "./voiceFollow";

export interface VoiceStatus {
  state: "idle" | "loading" | "listening" | "paused" | "error";
  label: string;
  detail?: string;
  progress?: number; // 0..1 while downloading model
  engineLabel?: string;
}

export interface VoiceControllerCallbacks {
  onTranscript: (text: string) => void;
  onStatus: (status: VoiceStatus) => void;
}

export interface VoiceController {
  start(enginePref: VoiceEngineId): Promise<boolean>;
  stop(): void;
  resetTranscript(): void;
  dispose(): void;
  isListening(): boolean;
}

// Experimental on-device Web Speech API surface (Chrome 139+ / Edge).
interface OnDeviceSpeechRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [alt: number]: { transcript: string };
    };
  };
}

interface OnDeviceSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  processLocally?: boolean;
  onresult: ((e: OnDeviceSpeechRecognitionEvent) => void) | null;
  onerror: ((e: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

interface OnDeviceSpeechRecognitionCtor {
  new (): OnDeviceSpeechRecognition;
  available?: (opts: {
    langs: string[];
    processLocally: boolean;
  }) => Promise<string>;
  install?: (opts: { langs: string[] }) => Promise<boolean>;
}

function getSpeechCtor(): OnDeviceSpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: OnDeviceSpeechRecognitionCtor;
    webkitSpeechRecognition?: OnDeviceSpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Detect whether the browser exposes STRICTLY ON-DEVICE Web Speech API
 * (`processLocally` + `available()`). Standard cloud-backed Web Speech is NOT
 * accepted because Floating Teleprompter guarantees audio never leaves the device.
 */
export async function probeNativeOnDeviceSpeech(
  lang = "en-US",
): Promise<"available" | "downloadable" | "downloading" | "unavailable"> {
  if (!window.isSecureContext) return "unavailable";
  const Ctor = getSpeechCtor();
  if (!Ctor || typeof Ctor.available !== "function") return "unavailable";
  if (!("processLocally" in Ctor.prototype)) return "unavailable";
  try {
    const status = await Ctor.available({ langs: [lang], processLocally: true });
    if (
      status === "available" ||
      status === "downloadable" ||
      status === "downloading"
    ) {
      return status;
    }
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function isLocalModelCached(): Promise<boolean> {
  try {
    return "caches" in window ? await caches.has("transformers-cache") : false;
  } catch {
    return false;
  }
}

function isMobileDevice(): boolean {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

/** Append-only 16kHz rolling audio buffer with fresh-alloc trimFront (never detach-unsafe subarray). */
function createRollingBuffer(maxSamples = 5 * 16_000) {
  let buf = new Float32Array(0);
  return {
    append(samples: Float32Array): void {
      const merged = new Float32Array(buf.length + samples.length);
      merged.set(buf, 0);
      merged.set(samples, buf.length);
      buf = merged;
    },
    snapshot(): Float32Array {
      return new Float32Array(buf);
    },
    trimToTrailing(keepSamples: number): void {
      if (buf.length <= keepSamples) return;
      buf = new Float32Array(buf.subarray(buf.length - keepSamples));
    },
    isOverCap: (): boolean => buf.length >= maxSamples,
    durationSeconds: (): number => buf.length / 16_000,
    length: (): number => buf.length,
    reset: (): void => {
      buf = new Float32Array(0);
    },
  };
}

/**
 * Linearly downsample any AudioContext sampleRate to 16 kHz mono for Whisper/Moonshine.
 */
function resampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  if (fromRate === 16_000) return new Float32Array(input);
  const ratio = fromRate / 16_000;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(input.length - 1, low + 1);
    const frac = srcIdx - low;
    out[i] = input[low] * (1 - frac) + input[high] * frac;
  }
  return out;
}

const WORKER_VERSION = "1";

export function createVoiceController(
  cb: VoiceControllerCallbacks,
): VoiceController {
  let listening = false;
  let activeBackend: "native" | "worker" | null = null;
  let startGeneration = 0; // monotonic token to cancel stale async start() calls

  // Native on-device SpeechRecognition state
  let nativeRec: OnDeviceSpeechRecognition | null = null;
  let nativeFinalTail = "";
  let nativeRestartTimer: number | null = null;

  // Local ONNX Worker + Mic state
  let worker: Worker | null = null;
  let workerReadyModel = "";
  let workerLoadingModel = "";
  let workerDevice = "";
  let workerInitPromise: Promise<void> | null = null;
  let pendingTranscribe:
    | {
        id: number;
        resolve: (res: { text: string; durationMs: number }) => void;
        reject: (err: Error) => void;
      }
    | null = null;
  let reqSeq = 0;

  let mediaStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let silentGain: GainNode | null = null;

  const rolling = createRollingBuffer(5 * 16_000);
  const SILENCE_RMS_THRESHOLD = 0.005;
  const SILENCE_RESET_MS = 2500;
  const MIN_AUDIO_SEC = 1.1;
  const BASE_TICK_MS = 550;
  const MAX_TICK_MS = 1800;
  const KEEP_TRAILING_SAMPLES = Math.floor(2.2 * 16_000);

  let lastNonSilentMs = 0;
  let tickTimer: number | null = null;
  let inFlight = false;
  let nextTickMs = BASE_TICK_MS;

  function ensureWorker(modelHfId: string): Promise<void> {
    if (worker && workerReadyModel === modelHfId) {
      return Promise.resolve();
    }
    if (workerInitPromise && workerLoadingModel === modelHfId) {
      return workerInitPromise;
    }

    if (!worker) {
      worker = new Worker(`/voice-worker.js?v=${WORKER_VERSION}`, {
        type: "module",
      });
    } else {
      worker.onmessage = null;
    }

    workerLoadingModel = modelHfId;
    workerInitPromise = new Promise<void>((resolve, reject) => {
      if (!worker) return reject(new Error("Worker unavailable"));
      const cleanup = () => {
        worker?.removeEventListener("message", onMsg);
        worker?.removeEventListener("error", onErr);
      };
      const onErr = (ev: ErrorEvent) => {
        cleanup();
        workerLoadingModel = "";
        workerInitPromise = null;
        reject(new Error(ev.message || "Failed to load speech worker"));
      };
      const onMsg = (e: MessageEvent) => {
        const d = e.data || {};
        if (d.type === "loading") {
          cb.onStatus({
            state: "loading",
            label: "Loading local AI model…",
            detail: d.message,
            progress: typeof d.progress === "number" ? d.progress : undefined,
          });
        } else if (d.type === "ready") {
          workerReadyModel = d.model || modelHfId;
          workerLoadingModel = "";
          workerDevice = d.device || "wasm";
          cleanup();
          wireWorkerRuntime();
          resolve();
        } else if (d.type === "error") {
          cleanup();
          workerLoadingModel = "";
          workerInitPromise = null;
          reject(new Error(d.message || "Model load failed"));
        }
      };
      worker.addEventListener("message", onMsg);
      worker.addEventListener("error", onErr);
      worker.postMessage({
        type: "init",
        model: modelHfId,
        forceDevice: isMobileDevice() ? "wasm" : undefined,
      });
    });

    return workerInitPromise;
  }

  function wireWorkerRuntime(): void {
    if (!worker) return;
    worker.onmessage = (e: MessageEvent) => {
      const d = e.data || {};
      if (d.type === "result" && pendingTranscribe && d.id === pendingTranscribe.id) {
        const p = pendingTranscribe;
        pendingTranscribe = null;
        p.resolve({ text: d.text || "", durationMs: d.durationMs || 0 });
      } else if (d.type === "error" && pendingTranscribe) {
        const p = pendingTranscribe;
        pendingTranscribe = null;
        p.reject(new Error(d.message || "Transcription error"));
      }
    };
  }

  function transcribeWindow(
    audio: Float32Array,
  ): Promise<{ text: string; durationMs: number }> {
    return new Promise((resolve, reject) => {
      if (!worker) return reject(new Error("Worker not running"));
      const id = ++reqSeq;
      pendingTranscribe = { id, resolve, reject };
      worker.postMessage({ type: "transcribe", audio, id }, [audio.buffer]);
    });
  }

  function scheduleNextTick(): void {
    if (!listening || activeBackend !== "worker") return;
    if (tickTimer !== null) window.clearTimeout(tickTimer);
    tickTimer = window.setTimeout(() => void runTick(), nextTickMs);
  }

  async function runTick(): Promise<void> {
    if (!listening || activeBackend !== "worker") return;
    if (inFlight) {
      scheduleNextTick();
      return;
    }

    const silenceMs = performance.now() - lastNonSilentMs;
    if (silenceMs > SILENCE_RESET_MS) {
      if (rolling.length() > 0) rolling.reset();
      scheduleNextTick();
      return;
    }

    if (rolling.durationSeconds() < MIN_AUDIO_SEC) {
      scheduleNextTick();
      return;
    }

    inFlight = true;
    try {
      const audio = rolling.snapshot();
      const overCap = rolling.isOverCap();
      const { text, durationMs } = await transcribeWindow(audio);
      nextTickMs = Math.min(
        MAX_TICK_MS,
        Math.max(BASE_TICK_MS, Math.ceil(durationMs * 1.15)),
      );
      if (text && !looksHallucinated(text)) {
        cb.onTranscript(text);
      }
      if (overCap) {
        // Keep trailing ~2.2s so the next tick immediately has context (no gap).
        rolling.trimToTrailing(KEEP_TRAILING_SAMPLES);
      }
    } catch {
      /* ignore transient decode errors while stopping */
    } finally {
      inFlight = false;
      scheduleNextTick();
    }
  }

  async function startWorkerMic(
    modelId: Exclude<VoiceEngineId, "auto" | "native">,
    gen: number,
  ): Promise<boolean> {
    if (!navigator.mediaDevices?.getUserMedia) {
      if (gen !== startGeneration) return false;
      cb.onStatus({
        state: "error",
        label: "Microphone unavailable",
        detail: "This browser does not expose navigator.mediaDevices.getUserMedia.",
      });
      return false;
    }

    const spec = voiceModelById(modelId);
    cb.onStatus({
      state: "loading",
      label: `Loading ${spec.label}…`,
      detail: `~${spec.sizeMB} MB one-time download, cached locally in this browser.`,
    });

    // Request mic permission inside the user gesture before long model download,
    // or right after if already cached, so browsers never drop gesture activation.
    let acquiredStream: MediaStream;
    try {
      acquiredStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          autoGainControl: false,
          noiseSuppression: true,
          channelCount: 1,
        },
        video: false,
      });
    } catch (err) {
      if (gen !== startGeneration) return false;
      const msg =
        err instanceof DOMException && err.name === "NotAllowedError"
          ? "Microphone permission was denied. Allow mic access or switch back to Auto-scroll."
          : `Could not access microphone: ${(err as Error)?.message || err}`;
      cb.onStatus({ state: "error", label: "Mic blocked", detail: msg });
      return false;
    }

    if (gen !== startGeneration) {
      for (const t of acquiredStream.getTracks()) t.stop();
      return false;
    }
    mediaStream = acquiredStream;

    try {
      await ensureWorker(spec.hfId);
    } catch (err) {
      if (gen !== startGeneration) return false;
      stopMicAudio();
      cb.onStatus({
        state: "error",
        label: "Local AI load failed",
        detail: (err as Error)?.message || String(err),
      });
      return false;
    }

    if (gen !== startGeneration) {
      stopMicAudio();
      return false;
    }

    // Wire AudioContext → 16 kHz resampled Float32Array rolling buffer.
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    audioCtx = new AudioCtx({ sampleRate: 16_000 });
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }
    if (gen !== startGeneration || !mediaStream || !audioCtx) {
      stopMicAudio();
      return false;
    }
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    processor = audioCtx.createScriptProcessor(4096, 1, 1);
    silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;

    rolling.reset();
    lastNonSilentMs = performance.now(); // load-bearing: avoid immediate silence wipe
    nextTickMs = BASE_TICK_MS;
    inFlight = false;

    const actualRate = audioCtx.sampleRate;
    processor.onaudioprocess = (ev) => {
      if (!listening) return;
      const input = ev.inputBuffer.getChannelData(0);
      // Compute RMS for silence gating
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
      const rms = Math.sqrt(sumSq / Math.max(1, input.length));
      if (rms > SILENCE_RMS_THRESHOLD) lastNonSilentMs = performance.now();
      // ALWAYS copy/resample — Web Audio reuses inputBuffer on next callback
      const samples16k = resampleTo16k(input, actualRate);
      rolling.append(samples16k);
    };

    sourceNode.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioCtx.destination);

    listening = true;
    activeBackend = "worker";
    const engineLabel = `${spec.label} (${workerDevice.toUpperCase()})`;
    cb.onStatus({
      state: "listening",
      label: "Listening locally",
      detail: `${engineLabel} · audio never leaves your device`,
      engineLabel,
    });
    scheduleNextTick();
    return true;
  }

  async function startNativeOnDevice(gen: number): Promise<boolean> {
    const Ctor = getSpeechCtor();
    const lang = navigator.language && /^[a-z]{2}(-[A-Z]{2})?$/.test(navigator.language)
      ? navigator.language
      : "en-US";
    const avail = await probeNativeOnDeviceSpeech(lang);
    if (gen !== startGeneration) return false;
    const effectiveLang = avail !== "unavailable" ? lang : "en-US";
    const effectiveAvail =
      avail !== "unavailable" ? avail : await probeNativeOnDeviceSpeech("en-US");
    if (gen !== startGeneration) return false;

    if (!Ctor || effectiveAvail === "unavailable") {
      return false;
    }

    if (effectiveAvail === "downloadable" || effectiveAvail === "downloading") {
      if (typeof Ctor.install !== "function") return false;
      cb.onStatus({
        state: "loading",
        label: "Preparing browser on-device speech…",
        detail: `Downloading ${effectiveLang} on-device language pack (up to 20s)…`,
      });
      try {
        const installed = await Promise.race<boolean>([
          Ctor.install({ langs: [effectiveLang] }),
          new Promise<boolean>((_, rej) =>
            window.setTimeout(
              () => rej(new Error("Browser speech pack timed out")),
              20_000,
            ),
          ),
        ]);
        if (gen !== startGeneration) return false;
        if (!installed) return false;
      } catch {
        return false;
      }
    }

    if (gen !== startGeneration) return false;
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = effectiveLang;
    rec.processLocally = true;

    nativeRec = rec;
    nativeFinalTail = "";
    listening = true;
    activeBackend = "native";

    rec.onresult = (ev) => {
      if (!listening) return;
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const txt = res[0]?.transcript ?? "";
        if (res.isFinal) {
          nativeFinalTail = `${nativeFinalTail} ${txt}`.trim().split(/\s+/).slice(-12).join(" ");
        } else {
          interim += ` ${txt}`;
        }
      }
      const combined = `${nativeFinalTail} ${interim}`.trim();
      if (combined) cb.onTranscript(combined);
    };

    rec.onerror = (ev) => {
      if (!listening) return;
      if (ev.error === "no-speech" || ev.error === "aborted") return;
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        stop();
        cb.onStatus({
          state: "error",
          label: "Mic blocked",
          detail: "Microphone permission was denied. Allow mic access or switch to Auto-scroll.",
        });
      }
    };

    rec.onend = () => {
      // Browser SpeechRecognition stops after silence pauses; auto-restart while listening.
      if (!listening || activeBackend !== "native" || !nativeRec) return;
      nativeRestartTimer = window.setTimeout(() => {
        if (!listening || !nativeRec) return;
        try {
          nativeRec.start();
        } catch {
          /* ignore InvalidStateError if already started */
        }
      }, 150);
    };

    try {
      rec.start();
    } catch {
      nativeRec = null;
      listening = false;
      activeBackend = null;
      return false;
    }

    cb.onStatus({
      state: "listening",
      label: "Listening locally",
      detail: `Browser on-device speech (${effectiveLang}) · zero download`,
      engineLabel: `Browser on-device (${effectiveLang})`,
    });
    return true;
  }

  function stopMicAudio(): void {
    if (tickTimer !== null) {
      window.clearTimeout(tickTimer);
      tickTimer = null;
    }
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        /* ignore */
      }
      processor = null;
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        /* ignore */
      }
      sourceNode = null;
    }
    if (silentGain) {
      try {
        silentGain.disconnect();
      } catch {
        /* ignore */
      }
      silentGain = null;
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) track.stop();
      mediaStream = null;
    }
    rolling.reset();
    inFlight = false;
  }

  function stop(): void {
    startGeneration += 1;
    listening = false;
    activeBackend = null;
    if (nativeRestartTimer !== null) {
      window.clearTimeout(nativeRestartTimer);
      nativeRestartTimer = null;
    }
    if (nativeRec) {
      nativeRec.onresult = null;
      nativeRec.onerror = null;
      nativeRec.onend = null;
      try {
        nativeRec.stop();
      } catch {
        /* ignore */
      }
      nativeRec = null;
    }
    nativeFinalTail = "";
    stopMicAudio();
    if (pendingTranscribe) {
      pendingTranscribe.reject(new Error("Stopped"));
      pendingTranscribe = null;
    }
  }

  function resetTranscript(): void {
    nativeFinalTail = "";
    rolling.reset();
    lastNonSilentMs = performance.now();
  }

  async function start(enginePref: VoiceEngineId): Promise<boolean> {
    stop();
    const gen = startGeneration;

    if (enginePref === "native") {
      const ok = await startNativeOnDevice(gen);
      if (ok || gen !== startGeneration) return ok;
      cb.onStatus({
        state: "loading",
        label: "Browser on-device unavailable",
        detail: "Falling back to local Moonshine Tiny model…",
      });
      return startWorkerMic("moonshine-tiny", gen);
    }

    if (enginePref === "auto") {
      // Try browser's built-in strictly-on-device speech first (zero download),
      // then fall back seamlessly to Moonshine Tiny local ONNX model.
      const nativeOk = await startNativeOnDevice(gen);
      if (nativeOk || gen !== startGeneration) return nativeOk;
      return startWorkerMic("moonshine-tiny", gen);
    }

    return startWorkerMic(enginePref, gen);
  }

  function dispose(): void {
    stop();
    if (worker) {
      try {
        worker.postMessage({ type: "dispose" });
        worker.terminate();
      } catch {
        /* ignore */
      }
      worker = null;
      workerReadyModel = "";
      workerLoadingModel = "";
      workerInitPromise = null;
    }
  }

  return {
    start,
    stop,
    resetTranscript,
    dispose,
    isListening: () => listening,
  };
}
