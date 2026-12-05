/* Contador de visitas: cada página pública avisa una vez al servidor (sin cookies ni datos personales). */
(function () {
  try {
    var body = JSON.stringify({ p: location.pathname });
    if (navigator.sendBeacon) navigator.sendBeacon('/api/visit', new Blob([body], { type: 'text/plain' }));
    else fetch('/api/visit', { method: 'POST', body: body, keepalive: true });
  } catch (e) { /* nada */ }
})();
