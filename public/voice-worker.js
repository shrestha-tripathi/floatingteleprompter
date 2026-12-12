// Floating Teleprompter — on-device speech recognition Web Worker.
//
// Runs local open-weight ASR models (Moonshine Tiny or Whisper Tiny) inside a
// Web Worker using transformers.js loaded from jsDelivr CDN (keeps the main
// app bundle zero-overhead when Voice Follow is not used). Model weights are
// downloaded lazily from Hugging Face Hub on first opt-in and cached in the
// browser Cache API ("transformers-cache").
//
// Message protocol:
//   incoming: { type: "init", model?: string, forceDevice?: "wasm" }
//             { type: "transcribe", audio: Float32Array, id?: number }
//             { type: "dispose" }
//   outgoing: { type: "loading", message: string, progress?: number }
//             { type: "ready", model: string, device: "webgpu" | "wasm" }
//             { type: "result", text: string, id?: number, durationMs: number }
//             { type: "error", message: string }

import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.5/dist/transformers.min.js";

env.allowLocalModels = false;
env.useBrowserCache = true;

let asr = null;
let currentModel = "";
let currentDevice = "wasm";

const DEFAULT_MODEL = "onnx-community/moonshine-tiny-ONNX";

function familyOf(model) {
  return /moonshine/i.test(model || "") ? "moonshine" : "whisper";
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `Timed out after ${Math.round(ms / 1000)}s waiting for ${label}. Check network or try again.`,
            ),
          ),
        ms,
      ),
    ),
  ]);
}

function buildProgressCallback() {
  return (data) => {
    if (!data || data.status === "ready") return;
    const file = data.file || data.name || "";
    const pct = typeof data.progress === "number" ? Math.round(data.progress) : undefined;
    let msg;
    if (data.status === "progress" && pct !== undefined) {
      msg = `Downloading ${file} — ${pct}%`;
    } else if (data.status === "done") {
      msg = `Loaded ${file}`;
    } else if (data.status === "initiate" || data.status === "download" || data.status === "downloading") {
      msg = `Fetching ${file}…`;
    } else {
      msg = file ? `${data.status} ${file}` : String(data.status || "Loading…");
    }
    self.postMessage({
      type: "loading",
      message: msg,
      progress: pct !== undefined ? pct / 100 : undefined,
    });
  };
}

async function init(model = DEFAULT_MODEL, opts = {}) {
  if (asr && currentModel === model) {
    self.postMessage({ type: "ready", model: currentModel, device: currentDevice });
    return;
  }
  currentModel = model;
  const progress_callback = buildProgressCallback();
  const forceWasm = !!(opts && opts.forceDevice === "wasm");

  // WebGPU first on desktop — per-component dtype proven across onnx-community
  // Moonshine and Whisper ports (encoder fp32 + decoder q4).
  if (!forceWasm && typeof navigator !== "undefined" && "gpu" in navigator) {
    try {
      self.postMessage({ type: "loading", message: "Initializing WebGPU speech engine…" });
      asr = await withTimeout(
        pipeline("automatic-speech-recognition", model, {
          device: "webgpu",
          dtype: { encoder_model: "fp32", decoder_model_merged: "q4" },
          progress_callback,
        }),
        120_000,
        "WebGPU model load",
      );
      currentDevice = "webgpu";
      self.postMessage({ type: "ready", model: currentModel, device: "webgpu" });
      return;
    } catch (gpuErr) {
      self.postMessage({
        type: "loading",
        message: `WebGPU unavailable — switching to WASM (${(gpuErr && gpuErr.message) || gpuErr})`,
      });
    }
  } else {
    self.postMessage({ type: "loading", message: "Loading local speech model (WASM)…" });
  }

  // WASM fallback: q8/q4 keeps heap small enough for mobile Safari & low-RAM laptops.
  try {
    const wasmDtype =
      familyOf(model) === "moonshine"
        ? { encoder_model: "q4", decoder_model_merged: "q4" }
        : { encoder_model: "q4", decoder_model_merged: "q4" };
    asr = await withTimeout(
      pipeline("automatic-speech-recognition", model, {
        device: "wasm",
        dtype: wasmDtype,
        progress_callback,
      }),
      180_000,
      "WASM model load",
    );
    currentDevice = "wasm";
    self.postMessage({ type: "ready", model: currentModel, device: "wasm" });
  } catch (wasmErr) {
    self.postMessage({
      type: "error",
      message: `Local model init failed: ${(wasmErr && wasmErr.message) || wasmErr}`,
    });
  }
}

async function transcribe(audio, id) {
  if (!asr) {
    self.postMessage({ type: "error", message: "Speech worker not initialized." });
    return;
  }
  const start = performance.now();
  try {
    let result;
    if (familyOf(currentModel) === "moonshine") {
      // Moonshine is variable-length English-only; does not accept Whisper's extra options.
      result = await asr(audio, { return_timestamps: false });
    } else {
      // Whisper — deterministic greedy decode for stable rolling-window alignment.
      result = await asr(audio, {
        task: "transcribe",
        num_beams: 1,
        temperature: 0,
        no_repeat_ngram_size: 3,
        return_timestamps: false,
      });
    }
    const text = (result && result.text ? result.text : "").trim();
    const durationMs = Math.round(performance.now() - start);
    self.postMessage({ type: "result", text, id, durationMs });
  } catch (e) {
    self.postMessage({
      type: "error",
      message: (e && e.message) || String(e),
    });
  }
}

self.onmessage = async (e) => {
  const data = e.data || {};
  switch (data.type) {
    case "init":
      await init(data.model, { forceDevice: data.forceDevice });
      break;
    case "transcribe":
      await transcribe(data.audio, data.id);
      break;
    case "dispose":
      asr = null;
      currentModel = "";
      break;
    default:
      break;
  }
};

self.addEventListener("error", (e) => {
  self.postMessage({
    type: "error",
    message: `Speech worker error: ${e.message || String(e)}`,
  });
});

self.addEventListener("unhandledrejection", (e) => {
  const reason = e.reason;
  self.postMessage({
    type: "error",
    message: `Speech worker rejection: ${(reason && reason.message) || String(reason)}`,
  });
});
