// Ejecuta wrangler para la web con la sesión de Cloudflare de HORIZON (la misma que usa el bot),
// desde esta carpeta. Uso:  node worker/wrangler.mjs dev | deploy | d1 … | secret …
// HZ_BOT_DIR = carpeta del bot (donde están wrangler y la sesión .wrangler-home).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bot = process.env.HZ_BOT_DIR || 'D:/HORIZON/HRZ - DISCORD BOT';
const env = { ...process.env, XDG_CONFIG_HOME: path.join(bot, '.wrangler-home') };
// siempre la cuenta Horizon Records: con otra sesión abierta, Cloudflare lo rechaza en vez de subirlo a otro sitio
env.CLOUDFLARE_ACCOUNT_ID = '6bbe06d5eb1dcda6be232627c3346a7d';
// clave fija (API token, no caduca) en la carpeta del bot, fuera de git; sin ella se usa la sesión de `login`
if (!['login', 'logout'].includes(process.argv[2])) {
  try { const t = readFileSync(path.join(bot, '.wrangler-home', 'token.txt'), 'utf8').replace(/^\uFEFF/, '').trim(); if (t) env.CLOUDFLARE_API_TOKEN = t; } catch {}
}
const wrangler = path.join(bot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const child = spawn(process.execPath, [wrangler, ...process.argv.slice(2)], { cwd: web, env, stdio: 'inherit' });
child.on('exit', code => process.exit(code ?? 0));
