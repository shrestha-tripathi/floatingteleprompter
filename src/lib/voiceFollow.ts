/**
 * Pure voice-following script alignment helpers (no DOM, no audio, fully unit-testable).
 *
 * Maps live spoken transcripts from on-device speech recognition (Browser built-in
 * on-device Web Speech API, or local Moonshine / Whisper via transformers.js) onto
 * a cursor index in the tokenized teleprompter script.
 *
 * Design principles:
 * - Forward-biased local search window around the current cursor so repeated words
 *   elsewhere in a long script never cause wild jumps.
 * - Multi-word fuzzy sequence alignment (1–6 word tail of spoken text) using
 *   normalized Unicode tokens + Levenshtein similarity for short ASR typos.
 * - Monotonic forward progression by default (never jumps backwards on ASR flicker;
 *   user uses Restart to rewind).
 * - Zero dependencies; works identically for Guide Line mode and Word Highlighting mode.
 */

export type ScrollDriver = "auto" | "voice";
export type VoiceEngineId = "auto" | "native" | "moonshine-tiny" | "whisper-tiny";

export interface VoiceModelSpec {
  id: Exclude<VoiceEngineId, "auto" | "native">;
  hfId: string;
  label: string;
  sizeMB: number;
  hint: string;
}

export const VOICE_MODELS: readonly VoiceModelSpec[] = [
  {
    id: "moonshine-tiny",
    hfId: "onnx-community/moonshine-tiny-ONNX",
    label: "Moonshine Tiny (English)",
    sizeMB: 27,
    hint: "Fastest local open model (~27 MB, English)",
  },
  {
    id: "whisper-tiny",
    hfId: "onnx-community/whisper-tiny",
    label: "Whisper Tiny (Multilingual)",
    sizeMB: 39,
    hint: "99 languages including Hindi & Hinglish (~39 MB)",
  },
];

export function parseScrollDriver(value: string): ScrollDriver {
  return value === "voice" ? "voice" : "auto";
}

export function parseVoiceEngine(value: string): VoiceEngineId {
  if (
    value === "native" ||
    value === "moonshine-tiny" ||
    value === "whisper-tiny"
  ) {
    return value;
  }
  return "auto";
}

export function voiceModelById(
  id: Exclude<VoiceEngineId, "auto" | "native">,
): VoiceModelSpec {
  return VOICE_MODELS.find((m) => m.id === id) ?? VOICE_MODELS[0];
}

/**
 * Normalize a single token for resilient speech-to-script matching:
 * lowercase, strip punctuation/symbols, keep Unicode letters and digits.
 */
export function normalizeVoiceToken(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Extract normalized word tokens from any text (script or ASR transcript).
 */
export function normalizeVoiceWords(text: string): string[] {
  const parts = text.trim().split(/\s+/u).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const norm = normalizeVoiceToken(part);
    if (norm) out.push(norm);
  }
  return out;
}

/**
 * Build an array of normalized tokens aligned 1:1 with the script's word spans
 * (empty string for pure-punctuation tokens like "—").
 */
export function buildScriptWordIndex(scriptWords: readonly string[]): string[] {
  return scriptWords.map((w) => normalizeVoiceToken(w));
}

/**
 * Bounded Levenshtein edit distance (short-circuits past maxDist).
 */
export function editDistance(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  let prev = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb];
}

/**
 * Similarity score in [0, 1] for two normalized words.
 * - Exact match = 1.0
 * - 1-char typo on words >= 4 chars = 0.78
 * - 2-char typo on words >= 7 chars = 0.62
 * - Prefix match (partial spoken word, >= 3 chars) = 0.65
 * - Otherwise 0
 */
export function wordSimilarity(spoken: string, target: string): number {
  if (!spoken || !target) return 0;
  if (spoken === target) return 1;
  const maxLen = Math.max(spoken.length, target.length);
  const minLen = Math.min(spoken.length, target.length);
  if (minLen >= 3 && (target.startsWith(spoken) || spoken.startsWith(target))) {
    return 0.65;
  }
  if (maxLen >= 4) {
    const d = editDistance(spoken, target, maxLen >= 7 ? 2 : 1);
    if (d === 1) return 0.78;
    if (d === 2 && maxLen >= 7) return 0.62;
  }
  return 0;
}

export interface AlignOptions {
  /** Maximum words ahead of cursor to search (default 18). */
  lookahead?: number;
  /** Maximum words behind cursor to tolerate for anchor confirmation (default 2). */
  lookbehind?: number;
  /** How many trailing spoken words to align (default 6). */
  tailWords?: number;
}

export interface AlignResult {
  /** New 0-based word index (monotonically >= currentIndex, clamped to scriptWords.length - 1). */
  nextIndex: number;
  /** Whether a confident match advanced the cursor. */
  matched: boolean;
  /** Confidence score of the chosen match (0 if unmatched). */
  score: number;
}

/**
 * Advance the script word cursor based on the latest spoken transcript.
 *
 * Uses a local forward-biased window around `currentIndex`. Evaluates candidate
 * ending positions `end` in `[currentIndex, min(N - 1, currentIndex + lookahead)]`
 * by scoring how well the trailing spoken words align to the script ending at `end`
 * (allowing 1 skipped/inserted word via local DP).
 */
export function alignSpokenToScript(
  scriptNormWords: readonly string[],
  currentIndex: number,
  spokenText: string,
  opts: AlignOptions = {},
): AlignResult {
  const total = scriptNormWords.length;
  const clampedCur = Math.max(0, Math.min(Math.max(0, total - 1), Math.floor(currentIndex)));
  if (total === 0) {
    return { nextIndex: 0, matched: false, score: 0 };
  }

  const spokenAll = normalizeVoiceWords(spokenText);
  if (spokenAll.length === 0) {
    return { nextIndex: clampedCur, matched: false, score: 0 };
  }

  const lookahead = opts.lookahead ?? 18;
  const lookbehind = opts.lookbehind ?? 2;
  const tailCount = opts.tailWords ?? 6;
  const tail = spokenAll.slice(-tailCount);
  const m = tail.length;

  // Map non-empty normalized script words in the search window back to original indices.
  const winStart = Math.max(0, clampedCur - lookbehind);
  const winEnd = Math.min(total - 1, clampedCur + lookahead);
  const windowWords: { origIdx: number; word: string }[] = [];
  for (let i = winStart; i <= winEnd; i++) {
    const w = scriptNormWords[i];
    if (w) windowWords.push({ origIdx: i, word: w });
  }
  if (windowWords.length === 0) {
    return { nextIndex: clampedCur, matched: false, score: 0 };
  }

  // Case 1: Single spoken word — only advance 1..3 words ahead on strong match
  // to avoid jumping across a whole paragraph on common words like "the" or "and".
  if (m === 1) {
    const w = tail[0];
    const maxSingleJump = w.length >= 5 ? 6 : 2;
    let bestIdx = clampedCur;
    let bestSim = 0;
    for (const item of windowWords) {
      const dist = item.origIdx - clampedCur;
      if (dist < 0 || dist > maxSingleJump) continue;
      const sim = wordSimilarity(w, item.word);
      if (sim >= 0.78 && sim > bestSim) {
        bestSim = sim;
        bestIdx = item.origIdx;
      }
    }
    if (bestSim > 0 && bestIdx > clampedCur) {
      return { nextIndex: bestIdx, matched: true, score: bestSim };
    }
    return { nextIndex: clampedCur, matched: false, score: 0 };
  }

  // Case 2: Multi-word tail (2..6 words) — score every candidate ending index in
  // the forward window using a lightweight local sequence alignment (Smith-Waterman
  // style anchored at the end of `tail` and `windowWords[endPos]`).
  let bestOrigIdx = clampedCur;
  let bestScore = 0;

  for (let endPos = 0; endPos < windowWords.length; endPos++) {
    const candidateOrigIdx = windowWords[endPos].origIdx;
    // Never move backwards; allow matching at currentIndex (no-op) or ahead.
    if (candidateOrigIdx < clampedCur) continue;

    // Require the last spoken word (or second-to-last if ASR added a trailing filler)
    // to match near candidateOrigIdx.
    const lastSim = wordSimilarity(tail[m - 1], windowWords[endPos].word);
    if (lastSim < 0.62) continue;

    // Walk backwards up to `m + 2` script words to align the tail suffix.
    const sliceStart = Math.max(0, endPos - (m + 2) + 1);
    const segLen = endPos - sliceStart + 1;

    // Small DP table: dp[i][j] = best score aligning tail[0..i-1] with seg[0..j-1]
    // allowing skips with a small penalty.
    let bestHits = 0;
    let bestRaw = 0;

    // Evaluate all suffixes of `tail` of length k >= 2 (or full tail) ending at endPos.
    // Simple greedy-DP backwards from (m-1, endPos) handles insertions/deletions cleanly.
    const dp: number[][] = Array.from({ length: m + 1 }, () =>
      new Array<number>(segLen + 1).fill(0),
    );
    const hits: number[][] = Array.from({ length: m + 1 }, () =>
      new Array<number>(segLen + 1).fill(0),
    );

    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= segLen; j++) {
        const sim = wordSimilarity(tail[i - 1], windowWords[sliceStart + j - 1].word);
        const matchScore = dp[i - 1][j - 1] + (sim >= 0.62 ? sim : -0.35);
        const skipSpoken = dp[i - 1][j] - 0.25;
        const skipScript = dp[i][j - 1] - 0.25;

        if (matchScore >= skipSpoken && matchScore >= skipScript && matchScore > 0) {
          dp[i][j] = matchScore;
          hits[i][j] = hits[i - 1][j - 1] + (sim >= 0.62 ? 1 : 0);
        } else if (skipSpoken >= skipScript && skipSpoken > 0) {
          dp[i][j] = skipSpoken;
          hits[i][j] = hits[i - 1][j];
        } else if (skipScript > 0) {
          dp[i][j] = skipScript;
          hits[i][j] = hits[i][j - 1];
        }
      }
    }

    bestRaw = dp[m][segLen];
    bestHits = hits[m][segLen];

    // Require at least 2 matched words for jumps > 3 words, or strong 1+ word match nearby.
    const jump = candidateOrigIdx - clampedCur;
    const minHits = jump > 3 ? 2 : 1;
    const minRaw = jump > 3 ? 1.55 : 0.95;
    if (bestHits < minHits || bestRaw < minRaw) continue;

    // Mild proximity preference so closer valid matches beat distant coincidental repeats.
    const proximityBonus = Math.max(0, 0.35 - jump * 0.02);
    const finalScore = bestRaw + proximityBonus;

    if (finalScore > bestScore) {
      bestScore = finalScore;
      bestOrigIdx = candidateOrigIdx;
    }
  }

  if (bestScore > 0 && bestOrigIdx > clampedCur) {
    return { nextIndex: bestOrigIdx, matched: true, score: bestScore };
  }

  // Fallback for live streaming ASR: if the very last token is a partial word or
  // filler ("uh", "um") that didn't match, retry once without that trailing token.
  if (m >= 3) {
    const trimmed = tail.slice(0, -1).join(" ");
    return alignSpokenToScript(scriptNormWords, clampedCur, trimmed, {
      ...opts,
      tailWords: m - 1,
    });
  }

  return { nextIndex: clampedCur, matched: false, score: 0 };
}

/**
 * Simple Whisper hallucination guard — rejects repeated filler-token runs
 * like "you you you you" or "the the the the" that Whisper emits on room tone.
 */
export function looksHallucinated(text: string, maxRepeat = 4): boolean {
  const tokens = normalizeVoiceWords(text);
  if (tokens.length < maxRepeat) return false;
  let run = 1;
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i] === tokens[i - 1]) {
      run++;
      if (run >= maxRepeat) return true;
    } else {
      run = 1;
    }
  }
  return false;
}
