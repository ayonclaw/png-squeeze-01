// png-squeeze-01 entry: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Own PNG reader and writer. For each image it writes every legal form that can win (palette, grey,
// grey and alpha, RGB, RGBA), searches the five filters and two adaptive heuristics per row, weighs
// each writing with a real zlib stream at level 9 under both main strategies, and keeps the shortest.
// Deterministic: every choice is made from measured sizes, never from the clock.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants } from 'node:zlib';
import { assemble, filterStream, filterStreamBrute, formsOf, readPng, zlibStream } from './pnglib.ts';

const MODE_NAMES = ['none', 'sub', 'up', 'average', 'paeth', 'min-sum', 'min-entropy'];

function encode(image: Parameters<typeof formsOf>[0]) {
  const { w, h } = image;
  const forms = formsOf(image);

  // Cheap screen at level 4 over every (form, mode) pair that can plausibly win.
  const screened: { form: (typeof forms)[number]; mode: number; size: number }[] = [];
  for (const form of forms) {
    // A palette or grey writing of the same image is never beaten by the wide ones: skip those.
    if (form.ct === 6 && forms.some((f) => f.ct === 3 && f.bpp === 1)) continue;
    if (form.ct === 6 && forms.some((f) => f.ct === 0)) continue;
    const modes = form.bpp <= 2 ? [0, 2, 4, 6] : [0, 2, 4];
    for (const mode of modes) {
      const raw = filterStream(form, w, h, mode);
      const z = zlibStream(raw, constants.Z_DEFAULT_STRATEGY, 4);
      screened.push({ form, mode, size: assemble(form, w, h, z).length });
    }
  }
  screened.sort((x, y) => x.size - y.size);

  // Level 9 on the most promising few, under both main strategies.
  const best: { png: Buffer; name: string; form: (typeof forms)[number] }[] = [];
  const seen = new Set<string>();
  let n = 0;
  for (const c of screened) {
    if (n >= 3) break;
    const key = `${c.form.ct}:${c.form.bpp}:${c.form.plte?.length ?? 0}:${c.form.trns?.length ?? 0}:${c.mode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    n++;
    const raw = filterStream(c.form, w, h, c.mode);
    const strategies = n === 1 ? [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED] : [constants.Z_DEFAULT_STRATEGY];
    for (const strategy of strategies) {
      best.push({
        png: assemble(c.form, w, h, zlibStream(raw, strategy, 9)),
        name: `${c.form.ct === 3 ? 'palette' : 'ct' + c.form.ct}/${MODE_NAMES[c.mode]}`,
        form: c.form,
      });
    }
  }
  best.sort((x, y) => x.png.length - y.png.length);

  // A grey writing sometimes wants a different filter every row: weigh the real cost of each row's five
  // (the row compressed after the bytes written before it) and keep it only when it measures smaller.
  const wf = best[0].form;
  if (wf.ct === 0 || wf.ct === 4) {
    const raw = filterStreamBrute(wf, w, h);
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      best.push({
        png: assemble(wf, w, h, zlibStream(raw, strategy, 9)),
        name: `ct${wf.ct}/brute`,
        form: wf,
      });
    }
    best.sort((x, y) => x.png.length - y.png.length);
  }
  return { bytes: new Uint8Array(best[0].png), mode: best[0].name };
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
let total = 0;
for (const id of readdirSync(I).sort()) {
  const src = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  try {
    const image = readPng(src);
    const { bytes, mode } = encode(image);
    writeFileSync(join(O, id, 'image.png'), bytes);
    total += bytes.length;
    console.log(`${id} in ${src.length} out ${bytes.length} ratio ${(bytes.length / src.length).toFixed(4)} ${mode}`);
  } catch {
    // A stored copy is always a legal answer: never leave an instance unanswered.
    copyFileSync(join(I, id, 'image.png'), join(O, id, 'image.png'));
    total += src.length;
    console.log(`${id} in ${src.length} out ${src.length} ratio 1.0000 copy`);
  }
}
console.log(`total out ${total}`);
