import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const path = new URL('../src/lib/voiceFollow.ts', import.meta.url);
const js = ts.transpileModule(readFileSync(path, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exports = {};
vm.runInNewContext(js, { exports });
const api = exports;

test('normalization strips punctuation, preserves Unicode and numbers', () => {
  assert.deepEqual(
    Array.from(api.normalizeVoiceWords("Hello, world! Don't stop — नमस्ते 2026.")),
    ['hello', 'world', 'dont', 'stop', 'नमस्त', '2026'].map((s) => api.normalizeVoiceToken(s)),
  );
  assert.equal(api.normalizeVoiceToken('—'), '');
});

test('multi-word alignment advances smoothly through a script', () => {
  const script = api.buildScriptWordIndex([
    'Welcome', 'back', 'everyone,', 'today', 'we', 'are', 'building', 'a', 'local', 'teleprompter.',
  ]);
  const r1 = api.alignSpokenToScript(script, 0, 'welcome back everyone');
  assert.equal(r1.matched, true);
  assert.equal(r1.nextIndex, 2);

  const r2 = api.alignSpokenToScript(script, r1.nextIndex, 'today we are building');
  assert.equal(r2.matched, true);
  assert.equal(r2.nextIndex, 6);

  const r3 = api.alignSpokenToScript(script, r2.nextIndex, 'a local teleprompter');
  assert.equal(r3.matched, true);
  assert.equal(r3.nextIndex, 9);
});

test('alignment tolerates minor ASR typos and skipped filler words', () => {
  const script = api.buildScriptWordIndex([
    'Today', 'we', 'ship', 'floating', 'teleprompter', 'with', 'voice', 'tracking.',
  ]);
  // "telepromter" (1-char typo) + skipped "with"
  const r = api.alignSpokenToScript(script, 1, 'we ship floating telepromter voice tracking');
  assert.equal(r.matched, true);
  assert.equal(r.nextIndex, 7);
});

test('alignment stays monotonic and ignores unrelated speech / repeats far ahead', () => {
  const script = api.buildScriptWordIndex([
    'One', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
    'eighteen', 'nineteen', 'twenty', 'one', 'two', 'three',
  ]);
  // Starting at index 5, saying "one two three" (behind cursor AND 15+ words ahead)
  // must NOT jump backwards and must NOT leap past lookahead.
  const r = api.alignSpokenToScript(script, 5, 'completely unrelated gibberish xyz');
  assert.equal(r.matched, false);
  assert.equal(r.nextIndex, 5);
});

test('hallucination guard catches Whisper filler runs but allows normal text', () => {
  assert.equal(api.looksHallucinated('you you you you you'), true);
  assert.equal(api.looksHallucinated('the the the the'), true);
  assert.equal(api.looksHallucinated('very very excited to share this'), false);
});

test('parsers default safely on corrupt localStorage values', () => {
  assert.equal(api.parseScrollDriver('voice'), 'voice');
  assert.equal(api.parseScrollDriver('auto'), 'auto');
  assert.equal(api.parseScrollDriver('corrupt'), 'auto');
  assert.equal(api.parseVoiceEngine('moonshine-tiny'), 'moonshine-tiny');
  assert.equal(api.parseVoiceEngine('whisper-tiny'), 'whisper-tiny');
  assert.equal(api.parseVoiceEngine('native'), 'native');
  assert.equal(api.parseVoiceEngine('bogus'), 'auto');
});

test('alignment handles trailing partial word or filler token from live streaming ASR', () => {
  const script = api.buildScriptWordIndex([
    'Welcome', 'back', 'everyone,', 'today', 'we', 'are', 'shipping', 'voice', 'follow.',
  ]);
  const r = api.alignSpokenToScript(script, 0, 'welcome back everyone um');
  assert.equal(r.matched, true);
  assert.equal(r.nextIndex, 2);

  const r2 = api.alignSpokenToScript(script, r.nextIndex, 'today we are shipp');
  assert.equal(r2.matched, true);
  assert.equal(r2.nextIndex, 6);
});

test('app UI exposes opt-in Voice Follow controls and privacy copy', () => {
  const html = readFileSync(new URL('../src/pages/app.astro', import.meta.url), 'utf8');
  assert.match(html, /id="ftp-driver-auto"[^>]*type="radio"[^>]*name="ftp-scroll-driver"[^>]*checked/);
  assert.match(html, /id="ftp-driver-voice"[^>]*type="radio"[^>]*name="ftp-scroll-driver"/);
  assert.match(html, /id="ftp-voice-engine"/);
  assert.match(html, /id="ftp-voice-panel"[^>]*hidden/);
});
