// Iconos de la web pública en una sola imagen pequeña (assets/icons.webp + assets/icons.css), en vez de bajar Font Awesome
// entero (270 KB) para usar unos pocos. Son los mismos dibujos: se pintan con la fuente en Chrome y se guardan como máscara.
// ¿Icono nuevo en la web? Añádelo a ICONS, ejecuta  node scripts/web-icons.mjs  y sube el ?v= de icons.css en las páginas.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ICONS = {
  solid: ['arrow-left', 'arrow-right', 'arrow-up-right-from-square', 'cart-shopping', 'circle-notch', 'link', 'magnifying-glass', 'paper-plane', 'pause', 'play', 'share-nodes', 'shield-halved', 'wave-square'],
  brands: ['apple', 'instagram', 'soundcloud', 'spotify', 'youtube'],
};
const PX = 96, root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), port = 9871;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hzicons-')), sleep = ms => new Promise(r => setTimeout(r, ms));
const chrome = spawn(process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' });
let tabs; for (let i = 0; i < 60 && !tabs?.length; i++) { await sleep(200); tabs = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json()).catch(() => null); }
const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
const out = await new Promise((ok, ko) => {
  ws.onmessage = m => { const r = JSON.parse(m.data).result; r?.result?.value ? ok(JSON.parse(r.result.value)) : ko(new Error(m.data.slice(0, 400))); };
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { awaitPromise: true, returnByValue: true, expression: `(async () => {
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css';
    await new Promise((a, b) => { l.onload = a; l.onerror = b; document.head.append(l); });
    const fams = { solid: '900 ${PX}px "Font Awesome 6 Free"', brands: '400 ${PX}px "Font Awesome 6 Brands"' }, list = [], I = ${JSON.stringify(ICONS)};
    for (const k in I) for (const n of I[k]) {
      const i = document.createElement('i'); i.className = 'fa-' + k + ' fa-' + n; document.body.append(i);
      const ch = getComputedStyle(i, '::before').content.replace(/"/g, ''); await document.fonts.load(fams[k], ch);
      const x = document.createElement('canvas').getContext('2d'); x.font = fams[k]; list.push({ n, ch, f: fams[k], w: x.measureText(ch).width });
    }
    const c = document.createElement('canvas'), pad = 8; c.width = list.reduce((a, i) => a + Math.ceil(i.w) + pad, 0); c.height = ${PX};
    const x = c.getContext('2d'); let at = 0;
    for (const i of list) { x.font = i.f; x.fillText(i.ch, at, ${PX} * .875); i.x = at; at += Math.ceil(i.w) + pad; }
    return JSON.stringify({ png: c.toDataURL('image/png').split(',')[1], W: c.width, list: list.map(i => ({ n: i.n, w: i.w, x: i.x })) });
  })()` } }));
});
ws.close(); chrome.kill();
const png = path.join(dir, 'i.png'), webp = path.join(root, 'assets', 'icons.webp');
fs.writeFileSync(png, Buffer.from(out.png, 'base64'));
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', png, '-c:v', 'libwebp', '-lossless', '1', '-compression_level', '6', webp]);
const em = v => +(v / PX).toFixed(4) + 'em', v = fs.statSync(webp).size;
fs.writeFileSync(path.join(root, 'assets', 'icons.css'), `/* generado por scripts/web-icons.mjs (Font Awesome Free 6.5, CC BY 4.0): no editar a mano */
.fa-solid,.fa-brands{display:inline-block;font-style:normal;line-height:1}
.fa-solid::before,.fa-brands::before{content:"";display:block;height:1em;width:var(--iw);background:currentColor;-webkit-mask:url(icons.webp?v=${v}) var(--ix) 0/${em(out.W)} 1em no-repeat;mask:url(icons.webp?v=${v}) var(--ix) 0/${em(out.W)} 1em no-repeat}
.fa-solid,.fa-brands{vertical-align:-.125em}
.fa-spin{animation:fa-spin 2s linear infinite}@keyframes fa-spin{to{transform:rotate(360deg)}}
${out.list.map(i => `.fa-${i.n}{--iw:${em(i.w)};--ix:-${em(i.x)}}`).join('')}
`);
console.log(`${out.list.length} iconos · icons.webp ${v} bytes`);
await sleep(400); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* nada */ }
process.exit(0);
