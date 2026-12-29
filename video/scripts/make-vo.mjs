// Generates the voiceover from the `voice` lines in src/script.ts, so the read
// and the on-screen copy cannot drift apart. Writes one clip per beat plus
// durations.json, which is what the timeline reads: re-run this after any copy
// change and every cut retimes itself to the new read.
//
//   npm run vo                        macOS `say` (default, no key, scratch only)
//   VO_ENGINE=elevenlabs npm run vo   ElevenLabs   (ELEVENLABS_API_KEY)
//   VO_ENGINE=openai     npm run vo   OpenAI TTS   (OPENAI_API_KEY)
//
// Keys come from video/.env or the environment and are never logged or
// committed. This script only reads them.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';
import {build} from 'esbuild';
import {STYLES, DEFAULT_STYLE, DEFAULT_OPENAI_VOICE} from './vo-styles.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
// VO_SET=walkthrough records the walk-through's lines (src/walkthrough-script.ts)
// into their own folder with their own durations.json, so the film's clips
// and timing are never touched by it, and the other way round.
const SET = process.env.VO_SET ?? 'film';
if (!['film', 'walkthrough'].includes(SET)) {
  console.error(`Unknown VO_SET "${SET}". Use film or walkthrough.`);
  process.exit(1);
}
const voDir =
  SET === 'walkthrough' ? join(root, 'public', 'walkthrough', 'vo') : join(root, 'public', 'vo');

// Keys in video/.env, which git ignores, win over the shell's. That file is
// where `elevenlabs onboard init` stores a key, so a stale key exported in a
// shell profile cannot shadow it. Nothing here prints a key.
const envFile = join(root, '.env');
if (existsSync(envFile)) {
  const fromFile = parseEnv(readFileSync(envFile, 'utf8'));
  for (const name of ['ELEVENLABS_API_KEY', 'OPENAI_API_KEY']) {
    if (fromFile[name]) process.env[name] = fromFile[name];
  }
}

const ENGINE = process.env.VO_ENGINE ?? 'say';

// ── Engines ──────────────────────────────────────────────────────────────────
// Each returns a Buffer of encoded audio. afconvert normalises whatever comes
// back to AAC, so the rest of the pipeline does not care which one ran.

async function sayEngine(line, id) {
  const voice = process.env.VO_VOICE ?? 'Samantha';
  const rate = process.env.VO_RATE ?? '158';
  const aiff = join(voDir, `${id}.tmp.aiff`);
  execFileSync('say', ['-v', voice, '-r', String(rate), '-o', aiff, line]);
  return {path: aiff, label: `say/${voice}@${rate}wpm`};
}

async function elevenLabsEngine(line, id) {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) {
    throw new Error(
      'ELEVENLABS_API_KEY is not set. Export it in your shell first:\n' +
        '  export ELEVENLABS_API_KEY=...\n' +
        'Get one at elevenlabs.io > Profile > API Keys.',
    );
  }

  const voiceId = process.env.ELEVENLABS_VOICE_ID ?? (await pickElevenLabsVoice(key));
  const model = process.env.ELEVENLABS_MODEL ?? 'eleven_multilingual_v2';
  // pcm_44100 needs a Pro account; 44.1kHz mp3 is the free/Starter ceiling.
  const format = process.env.ELEVENLABS_FORMAT ?? 'mp3_44100_128';

  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=${format}`,
    {
      method: 'POST',
      headers: {'xi-api-key': key, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        text: line,
        model_id: model,
        // Steady and unhurried: this is product narration, not an audiobook.
        voice_settings: {stability: 0.5, similarity_boost: 0.75, style: 0.0},
      }),
    },
  );
  if (!res.ok) {
    throw new Error(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const raw = join(voDir, `${id}.tmp`);
  writeFileSync(raw, Buffer.from(await res.arrayBuffer()));
  // Raw PCM is headerless, so afconvert needs the shape spelled out; mp3
  // carries its own header.
  return {path: raw, label: `elevenlabs/${voiceId}`, rawPcm: format.startsWith('pcm_')};
}

let cachedVoiceId = null;
async function pickElevenLabsVoice(key) {
  if (cachedVoiceId) return cachedVoiceId;
  const res = await fetch('https://api.elevenlabs.io/v1/voices', {headers: {'xi-api-key': key}});
  if (!res.ok) throw new Error(`ElevenLabs /voices ${res.status}`);
  const {voices} = await res.json();
  if (!voices?.length) throw new Error('No voices on this ElevenLabs account.');

  // Names come back as "Eric - Smooth, Trustworthy", so match the part before
  // the dash rather than the whole string.
  const shortName = (v) => (v.name ?? '').split(/\s+-\s+/)[0].trim().toLowerCase();
  const wanted = process.env.ELEVENLABS_VOICE_NAME?.trim().toLowerCase();
  const match = wanted ? voices.find((v) => shortName(v) === wanted) : voices[0];
  if (!match) {
    throw new Error(
      `No voice named "${process.env.ELEVENLABS_VOICE_NAME}". Available:\n` +
        voices.map((v) => `  ${shortName(v).padEnd(10)} ${v.voice_id}  ${v.name}`).join('\n'),
    );
  }
  console.log(`  voices on this account: ${voices.map((v) => v.name).join(', ')}`);
  console.log(`  using "${match.name}" (${match.voice_id})\n`);
  cachedVoiceId = match.voice_id;
  return cachedVoiceId;
}

async function openAiEngine(line, id) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    throw new Error(
      'OPENAI_API_KEY is not set. Export it in your shell first:\n' +
        '  export OPENAI_API_KEY=...',
    );
  }
  const voice = process.env.OPENAI_VOICE ?? DEFAULT_OPENAI_VOICE;
  const style = process.env.VO_STYLE ?? DEFAULT_STYLE;
  const instructions = STYLES[style];
  if (!instructions) {
    throw new Error(`Unknown VO_STYLE "${style}". Known: ${Object.keys(STYLES).join(', ')}`);
  }

  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {Authorization: `Bearer ${key}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      model: process.env.OPENAI_TTS_MODEL ?? 'gpt-4o-mini-tts',
      voice,
      input: line,
      // Lossless. The clips were going out as mp3 and then being re-encoded to
      // 48kbps AAC, so every line was double-compressed before Remotion
      // encoded it a third time, which is what made the track sound muffled.
      response_format: 'wav',
      instructions,
    }),
  });
  if (!res.ok) {
    throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const wav = join(voDir, `${id}.tmp.wav`);
  writeFileSync(wav, Buffer.from(await res.arrayBuffer()));
  return {path: wav, label: `openai/${voice}/${style}`};
}

const engines = {say: sayEngine, elevenlabs: elevenLabsEngine, openai: openAiEngine};
const engine = engines[ENGINE];
if (!engine) {
  console.error(`Unknown VO_ENGINE "${ENGINE}". Use one of: ${Object.keys(engines).join(', ')}`);
  process.exit(1);
}

// ── Run ──────────────────────────────────────────────────────────────────────

// src/script.ts is TypeScript, so bundle it to something importable rather
// than re-typing the lines here.
const tmp = join(root, 'node_modules', '.cache-vo.mjs');
mkdirSync(dirname(tmp), {recursive: true});
await build({
  entryPoints: [join(root, 'src', SET === 'walkthrough' ? 'walkthrough-script.ts' : 'script.ts')],
  outfile: tmp,
  format: 'esm',
  bundle: true,
  platform: 'node',
  logLevel: 'silent',
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, {force: true});

const camel = (id) => id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
// One {id, voice} per clip, in playing order, whichever set this is.
const lines =
  SET === 'walkthrough'
    ? mod.voLines
    : mod.timeline.map((beat) => ({id: beat.id, voice: mod.copy[camel(beat.id)]?.voice}));

mkdirSync(voDir, {recursive: true});
// VO_ONLY=act2-payout re-records that one beat and keeps every other clip
// and its timing, so changing one line does not change the whole read.
const only = (process.env.VO_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const durations = only.length
  ? {...JSON.parse(readFileSync(join(voDir, 'durations.json'), 'utf8')).seconds}
  : {};
let label = ENGINE;

for (const beat of lines) {
  const line = beat.voice;
  if (!line) {
    console.log(`  ${beat.id}: no voice line, skipping`);
    continue;
  }
  if (only.length && !only.includes(beat.id)) {
    console.log(`  ${beat.id}: kept as recorded`);
    continue;
  }

  const out = join(voDir, `${beat.id}.wav`);
  let raw, engineLabel, rawPcm;
  try {
    ({path: raw, label: engineLabel, rawPcm} = await engine(line, beat.id));
  } catch (err) {
    // A missing key or a provider error is a configuration problem, not a
    // crash: say what to do and stop, without a stack trace on top of it.
    console.error(`\n${err.message}\n`);
    process.exit(1);
  }
  label = engineLabel;

  // Stored lossless, so Remotion's own encode is the only lossy step in the
  // chain. Ten clips of speech come to a couple of megabytes, which is worth
  // it: the previous AAC intermediate was audible.
  execFileSync('afconvert', [
    '-f', 'WAVE', '-d', 'LEI16', '-c', '1',
    ...(rawPcm ? ['--raw', '--rawformat', 'LEI16@44100', '--rawchannels', '1'] : []),
    raw, out,
  ]);
  rmSync(raw, {force: true});

  const info = execFileSync('afinfo', [out], {encoding: 'utf8'});
  const seconds = Number(info.match(/estimated duration: ([\d.]+) sec/)?.[1]);
  if (!Number.isFinite(seconds)) throw new Error(`No duration for ${beat.id}`);

  durations[beat.id] = Number(seconds.toFixed(3));
  console.log(`  ${beat.id.padEnd(16)} ${seconds.toFixed(2)}s  "${line.slice(0, 50)}"`);
}

writeFileSync(
  join(voDir, 'durations.json'),
  JSON.stringify({engine: label, seconds: durations}, null, 2) + '\n',
);
const total = Object.values(durations).reduce((a, b) => a + b, 0);
console.log(`\nengine: ${label}`);
console.log(`total speech: ${total.toFixed(1)}s`);
console.log('Run `npm run render` to rebuild the video at the new timings.');
