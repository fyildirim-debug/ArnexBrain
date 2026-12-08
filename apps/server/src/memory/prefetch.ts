/**
 * Downloads the semantic models into the image during the Docker build (ARNEX_MODEL_DIR) and loads
 * each one once. ARNEX_PREFETCH_MODELS (space separated Hugging Face ids) limits it to the models
 * baked into this image; without it every known profile is fetched.
 * A failure does not stop the build; the server tries the download at run time.
 */
import { createPipeline, EMBED_PROFILES } from './vector.js';

const dir = process.env.ARNEX_MODEL_DIR;
if (!dir) {
  console.error('ARNEX_MODEL_DIR is not set');
  process.exit(1);
}
process.env.HF_HOME = dir;
let failed = 0;
const wanted = (process.env.ARNEX_PREFETCH_MODELS ?? '').split(/\s+/).filter(Boolean);
for (const profile of Object.values(EMBED_PROFILES).filter((p) => !wanted.length || wanted.includes(p.id))) {
  try {
    const pipe = await createPipeline(profile);
    const out = await pipe(`${profile.prefix.query}test`, { pooling: profile.pooling, normalize: true });
    console.log(`[model] ${profile.key} downloaded into ${dir}, dimension ${out.data.length}`);
    await pipe.dispose?.();
  } catch (err) {
    failed++;
    console.error(`[model] ${profile.key} could not be pre-downloaded:`, (err as Error).message);
  }
}
if (failed) process.exit(1);
