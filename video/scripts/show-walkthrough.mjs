// Prints the walk-through's timeline: where each line starts and how long it
// holds, as show-timeline.mjs does for the film.
//
//   npm run timeline:walkthrough
import {rmSync, mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const tmp = join(root, 'node_modules', '.cache-walkthrough.mjs');
mkdirSync(dirname(tmp), {recursive: true});
await build({
  entryPoints: [join(root, 'src', 'walkthrough-script.ts')],
  outfile: tmp,
  format: 'esm',
  bundle: true,
  platform: 'node',
  logLevel: 'silent',
});
const {wtTimeline, cardFrames, wtTotalFrames, FPS} = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, {force: true});

console.log('step       starts    holds  frame   line');
let at = 0;
for (const beat of wtTimeline) {
  console.log(
    `${beat.step.id.padEnd(9)} ${(at / FPS).toFixed(1).padStart(6)}s ${(beat.frames / FPS)
      .toFixed(1)
      .padStart(6)}s ${String(at).padStart(6)}   ${beat.step.voice.slice(0, 60)}`,
  );
  at += beat.frames;
}
console.log(
  `card      ${(at / FPS).toFixed(1).padStart(6)}s ${(cardFrames / FPS).toFixed(1).padStart(6)}s ${String(at).padStart(6)}`,
);
console.log(`\ntotal ${(wtTotalFrames / FPS).toFixed(1)}s`);
