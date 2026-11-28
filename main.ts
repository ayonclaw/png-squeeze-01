// png-squeeze-01 entry: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Own PNG reader/writer; picks the smallest legal writing (RGBA, RGB, grey, grey+alpha, palette),
// each with its own filter search, each weighed by a real zlib stream, deterministically.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants } from 'node:zlib';
import { assemble, filterStream, formsOf, readPng, zlibStream } from './pnglib.ts';

function encode(image: Parameters<typeof formsOf>[0]): Uint8Array {
  const { w, h } = image;
  const forms = formsOf(image);
  const best: Buffer[] = [];

  // Cheap screen at level 6 over every (form, mode) pair that can plausibly win.
  const screened: { form: (typeof forms)[number]; mode: number; size: number }[] = [];
  for (const form of forms) {
    // A palette or grey form of the same image is never beaten by the wide forms: skip those.
    if (form.ct === 6 && forms.some((f) => f.ct === 3 && f.bpp === 1)) continue;
    if (form.ct === 6 && forms.some((f) => f.ct === 0)) continue;
    const modes = form.bpp <= 2 ? [0, 2, 4, 6] : [0, 2, 4, 5];
    for (const mode of modes) {
      const raw = filterStream(form, w, h, mode);
      const z = zlibStream(raw, constants.Z_DEFAULT_STRATEGY, 6);
      screened.push({ form, mode, size: assemble(form, w, h, z).length });
    }
  }
  screened.sort((x, y) => x.size - y.size);

  // Level 9 on the most promising few, both main strategies.
  const seen = new Set<string>();
  let n = 0;
  for (const c of screened) {
    if (n >= 3) break;
    const key = `${c.form.ct}:${c.form.bpp}:${c.form.plte?.length ?? 0}:${c.form.trns?.length ?? 0}:${c.mode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    n++;
    const raw = filterStream(c.form, w, h, c.mode);
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      best.push(assemble(c.form, w, h, zlibStream(raw, strategy, 9)));
    }
  }
  best.sort((x, y) => x.length - y.length);
  return new Uint8Array(best[0]);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const src = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const image = readPng(src);
  const out = encode(image);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
  console.log(`${id} in ${src.length} out ${out.length} ratio ${(out.length / src.length).toFixed(4)}`);
}
