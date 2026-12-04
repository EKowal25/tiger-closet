// "Clean photo": removes the background from a dress photo in the browser and puts the dress on plain white or black.
// Uses the RMBG-1.4 background-removal model (free for non-commercial use) through transformers.js, loaded only on demand.
const LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2';
const MODEL = 'briaai/RMBG-1.4';

let loading = null;
function loadModel(onStatus) {
  if (!loading) {
    loading = (async () => {
      onStatus('Loading the background remover… (about 45 MB the first time, then it is saved in your browser)');
      const { AutoModel, AutoProcessor, RawImage, env } = await import(LIB);
      env.allowLocalModels = false;
      const model = await AutoModel.from_pretrained(MODEL, { config: { model_type: 'custom' }, dtype: 'q8' });
      const processor = await AutoProcessor.from_pretrained(MODEL, {
        config: {
          do_normalize: true, do_pad: false, do_rescale: true, do_resize: true,
          image_mean: [0.5, 0.5, 0.5], image_std: [1, 1, 1], feature_extractor_type: 'ImageFeatureExtractor',
          resample: 2, rescale_factor: 1 / 255, size: { width: 1024, height: 1024 },
        },
      });
      return { model, processor, RawImage };
    })().catch((e) => { loading = null; throw e; });
  }
  return loading;
}

// Returns { file, background } where file is a JPEG of the dress on a plain background.
export async function makeCleanPhoto(file, { background = 'auto', onStatus = () => {} } = {}) {
  const { model, processor, RawImage } = await loadModel(onStatus);
  onStatus('Removing the background…');
  const url = URL.createObjectURL(file);
  try {
    // Work at up to 1600px so phones don't run out of memory.
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const W = Math.round(bmp.width * scale), H = Math.round(bmp.height * scale);
    const src = document.createElement('canvas'); src.width = W; src.height = H;
    const sctx = src.getContext('2d', { willReadFrequently: true }); sctx.drawImage(bmp, 0, 0, W, H);

    const image = await RawImage.fromURL(src.toDataURL('image/jpeg', 0.92));
    const { pixel_values } = await processor(image);
    const { output } = await model({ input: pixel_values });
    const mask = await RawImage.fromTensor(output[0].mul(255).to('uint8')).resize(W, H);

    // Keep only the main object (the dress) and anything about as big, dropping stray bits the model kept.
    const keep = mainObject(mask.data, W, H);

    // Cut out the dress: use the mask as transparency, and find its bounding box and average brightness.
    const px = sctx.getImageData(0, 0, W, H);
    let minX = W, minY = H, maxX = -1, maxY = -1, lum = 0, n = 0;
    for (let i = 0, p = 0; p < W * H; p++, i += 4) {
      const a = keep(p) ? mask.data[p] : 0;
      px.data[i + 3] = a;
      if (a > 128) {
        const x = p % W, y = (p / W) | 0;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
        lum += (0.2126 * px.data[i] + 0.7152 * px.data[i + 1] + 0.0722 * px.data[i + 2]) / 255; n++;
      }
    }
    if (n < W * H * 0.01) throw new Error("Couldn't find the dress in this photo. Try one where the dress is clearly visible.");
    sctx.putImageData(px, 0, 0);

    // White makes dark dresses pop; black makes light dresses pop.
    const bg = background === 'auto' ? (lum / n > 0.62 ? 'black' : 'white') : background;

    // Center the dress on a 3:4 canvas with some breathing room.
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    const pad = 0.08;
    let cw = bw * (1 + 2 * pad), ch = bh * (1 + 2 * pad);
    if (cw / ch > 3 / 4) ch = cw * 4 / 3; else cw = ch * 3 / 4;
    const k = Math.min(1, 1600 / ch);
    const out = document.createElement('canvas'); out.width = Math.round(cw * k); out.height = Math.round(ch * k);
    const ctx = out.getContext('2d');
    ctx.fillStyle = bg === 'black' ? '#0d0d0d' : '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    if (bg === 'white') { ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = 28 * k; ctx.shadowOffsetY = 10 * k; }
    const dx = (out.width - bw * k) / 2, dy = (out.height - bh * k) / 2;
    ctx.drawImage(src, minX, minY, bw, bh, dx, dy, bw * k, bh * k);

    const blob = await new Promise((r) => out.toBlob(r, 'image/jpeg', 0.9));
    const name = file.name.replace(/\.\w+$/, '') + '-clean.jpg';
    return { file: new File([blob], name, { type: 'image/jpeg' }), background: bg };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Finds connected regions of the mask on a small grid and returns a test for "is this pixel part of the main object".
function mainObject(alpha, W, H) {
  const G = 160, gw = Math.max(1, Math.round(W * G / Math.max(W, H))), gh = Math.max(1, Math.round(H * G / Math.max(W, H)));
  const on = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const x = Math.min(W - 1, Math.floor((gx + 0.5) * W / gw)), y = Math.min(H - 1, Math.floor((gy + 0.5) * H / gh));
    on[gy * gw + gx] = alpha[y * W + x] > 128 ? 1 : 0;
  }
  const label = new Int32Array(gw * gh), sizes = [0];
  for (let i = 0; i < on.length; i++) {
    if (!on[i] || label[i]) continue;
    const id = sizes.length; let n = 0; const stack = [i]; label[i] = id;
    while (stack.length) {
      const c = stack.pop(); n++;
      const cx = c % gw, cy = (c / gw) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const j = ny * gw + nx;
        if (on[j] && !label[j]) { label[j] = id; stack.push(j); }
      }
    }
    sizes.push(n);
  }
  const biggest = Math.max(0, ...sizes);
  const kept = new Uint8Array(sizes.length);
  sizes.forEach((n, id) => { if (id && n >= biggest * 0.25) kept[id] = 1; });
  // Grow the kept area by one cell so edges aren't clipped by the coarse grid.
  const ok = new Uint8Array(gw * gh);
  for (let i = 0; i < ok.length; i++) if (kept[label[i]]) {
    const cx = i % gw, cy = (i / gw) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx >= 0 && ny >= 0 && nx < gw && ny < gh) ok[ny * gw + nx] = 1;
    }
  }
  return (p) => ok[Math.min(gh - 1, Math.floor(((p / W) | 0) * gh / H)) * gw + Math.min(gw - 1, Math.floor((p % W) * gw / W))] === 1;
}
