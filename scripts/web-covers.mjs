// Copias ligeras (WebP) de cada portada para la web pública, junto a la original en assets/:
//   s-<portada>.webp  320 px (muro de Demos, móviles)   ·   m-<portada>.webp  640 px (tarjetas, portada grande)
// Se crean solas con la sincronización de SoundCloud (cada 3 h). Para hacerlas a mano:  node scripts/web-covers.mjs   (usa ffmpeg)
// Si a una portada nueva aún le falta la copia, el Worker sirve la original en esa misma dirección.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SIZES = { s: 320, m: 640 };
/** Portadas que usa la web (solo archivos propios, no enlaces) */
export const coverFiles = (...lists) => [...new Set(lists.flat().map(r => r && r.image).filter(f => typeof f === 'string' && /^[\w-][\w.-]{0,70}$/.test(f)))];

/** Crea las que falten. resize(origen, destino, px) hace el trabajo; devuelve los nombres creados. */
export async function makeCovers(root, files, resize, { max = Infinity, dry = false } = {}) {
  const made = [];
  for (const f of files) {
    const src = path.join(root, 'assets', f);
    if (!fs.existsSync(src)) continue;
    for (const [k, px] of Object.entries(SIZES)) {
      const name = `${k}-${f}.webp`, dst = path.join(root, 'assets', name);
      if (fs.existsSync(dst)) continue;
      if (made.length >= max) return made;
      if (!dry) await resize(src, dst, px);
      made.push(name);
    }
  }
  return made;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const list = n => JSON.parse(fs.readFileSync(path.join(root, n), 'utf8'));
  const made = await makeCovers(root, coverFiles(list('releases.json'), list('mixtapes.json'), list('playlists.json')), (src, dst, px) =>
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', `scale=${px}:${px}:force_original_aspect_ratio=increase:flags=lanczos,crop=${px}:${px}`, '-c:v', 'libwebp', '-quality', '78', '-compression_level', '6', dst]));
  console.log(`${made.length} portadas ligeras creadas`);
}
