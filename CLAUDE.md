# HORIZON RCRDS — web (horizonrcrds.com)

Responder siempre en español. Web + panel en un Cloudflare Worker (`horizon-web`, cuenta Horizon Records), D1 `horizon-web` (binding `DB`), KV `FILES`, Workers AI, Email. Sin framework ni npm propio.

## Publicar
- `node worker/wrangler.mjs deploy` — usa wrangler y la sesión de Cloudflare de la carpeta del bot (`D:/HORIZON/HRZ - DISCORD BOT/.wrangler-home`). No usar otro wrangler ni otra sesión. Usa la clave fija `.wrangler-home/token.txt` de esa carpeta (no leerla ni copiarla); si falta, la sesión de `login`, que caduca. Siempre va a la cuenta Horizon Records: la de Neutro no tiene acceso.
- Local: `node worker/wrangler.mjs dev --port 8787` (preview "horizon-cloudflare" en `.claude/launch.json`).
- El build (`worker/build.mjs`) genera `worker/static-files.json` solo; no editarlo.
- Git: `main`, remoto `JayHertzmusic/horizon-rcrds`. GitHub Actions hace commits de backup cada 3 h → `git pull --rebase` antes de push. Mensajes de commit en inglés, describiendo el cambio visible ("Sección → qué cambia").

## Dónde está cada cosa
- Web pública: `index.html` (portada), `catalogue.html`, `release.html`, `download.html` (gates), `stream.html`, `form.html`, `sign.html`+`sign.js` (firma de contratos), `404.html`, `privacy.html`.
- Panel: `/admin` (owners, secreto `OWNER_EMAILS`) y `/team` (equipo, por roles) comparten `admin/admin.js`, `admin/admin.css`, `admin/stream.js|css`.
- Servidor `worker/`: `index.js` (rutas `/api/*`, sesiones, roles, `SECTIONS`, datos de la web), y un módulo por sección: `forms.js`, `contracts.js`+`contract-mail.js`+`gdocs.js`, `calendar.js`, `chain.js` (Gates/download gates), `stream.js`, `tracks.js`, `mail.js`+`inbound.js`+`release-mails.js`, `visits.js`+`stats.js`. Cada módulo crea sus tablas con `CREATE TABLE IF NOT EXISTS` (constante `*_SCHEMA`).
- Velocidad de la web: el Worker mete los datos en el HTML (`servePage` → `window.HZ_BOOT`); portadas ligeras `assets/s-*` y `m-*` (`scripts/web-covers.mjs`), iconos `assets/icons.*` (`scripts/web-icons.mjs`), fondo de la portada `hero-fx.js`. Los .js públicos se guardan 30 días: al cambiarlos, subir su `?v=`.
- Previews (Admin → Previews, owners): `admin/previews.js` + `worker/previews.js`. Enseña las páginas y correos de verdad con respuestas de ejemplo (`/preview/<página>`), sin enviar ni guardar. Pantalla o aviso nuevo para artistas → añadir una línea en `SCENES`.
- `send-wave.js`: ola al enviar una demo. `form-end.js`: final del Release Form (título del track en plata que se forma con polvo) y aviso de enlace no válido/caducado/usado; lo carga `form.html` con `?v=`. `admin/bots.js`: bichos del equipo conectado (tabla `panel_presence`, van en `/api/live`; se eligen en el perfil). En directo (arrastres, paseos, entradas y salidas) por WebSocket: `worker/room.js` (Durable Object `TeamRoom`, `/api/live/ws`, plan gratis).
- Datos de la web (`releases.json`, `mixtapes.json`, `playlists.json`, `sync-ignore.json`) viven en D1; los archivos del repo son solo backup.
- Sync SoundCloud/YouTube: `.github/workflows/soundcloud-sync.yml` → `scripts/sync-soundcloud.mjs` + `scripts/cloud-sync.mjs`.
- No se publican (`.assetsignore`): `worker/`, `scripts/`, `private/`, `propuestas/`, `*.md`, los JSON de datos.

## Reglas al tocar código
- `admin/admin.js` (~500 KB) e `index.html` (~140 KB) son enormes: buscar con Grep y leer solo el trozo necesario, nunca enteros.
- Al cambiar un archivo del panel, subir su `?v=` en `admin/index.html` **y** `team/index.html`. Es obligatorio: esos archivos (y `contract-pdf.js`, también en `sign.html`) se guardan un año en el navegador (`_headers`).
- Tras tocar `admin/admin.css`: `node scripts/light-theme.mjs` (regenera `admin/light.css`, no editar a mano) y subir `?v=` de `light.css`.
- Al tocar la lógica o el diseño compartido de `form.html`: pasar `node scripts/test-demo-form.mjs <url>` y con `mobile` (no envía nada). Para un texto o estilo suelto no hace falta.
- Sección nueva del panel: añadirla a `SECTIONS` en `worker/index.js` (aparece sola en Roles).
- `.dev.vars` y `private/` tienen secretos: no leerlos ni copiarlos.
- `admin/LEEME.md` está parcialmente desfasado (la parte de GitHub Pages ya no aplica).
