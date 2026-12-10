// Service worker del panel instalado como app: solo recibe los avisos push y abre el panel al tocarlos.
// (No guarda nada en caché: el panel se carga siempre de la red, como en el navegador.)
// Sirve para /admin/ y para /team/ (team/sw.js lo carga): abre el panel de su sitio.
const BASE = new URL(self.registration.scope).pathname;   // '/admin/' o '/team/'
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'HORIZON RCRDS', {
    body: d.body || '',
    icon: '/admin/app/icon-192.png',
    badge: '/admin/app/icon-192.png',
    tag: d.tag || undefined,
    data: { open: d.open || '' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const open = e.notification.data?.open || '';
  const url = new URL(BASE + (open ? '?open=' + encodeURIComponent(open) : ''), self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find(c => new URL(c.url).pathname.startsWith(BASE));
    if (w) { await w.focus(); if (open) w.postMessage({ type: 'open', open }); return; }
    await self.clients.openWindow(url);
  })());
});
