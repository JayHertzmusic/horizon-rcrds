/* La sala del equipo: un WebSocket por panel abierto (Durable Object, plan gratis: duerme cuando nadie dice nada). Por aquí
   van los bichos en directo: quién entra y sale, si está despierto, sus paseos y cuando alguien agarra el de otro.
   Posiciones de 0 a 1 (x: a lo ancho del panel · u: altura), para que se vea igual en un PC y en un móvil.
     d  alguien lo tiene en la mano (h: 1) o va por el aire (h: 0)     e  ya está en el suelo
     w  pasea hasta x · j  salta  (solo el propio)                      s  w trabajando · i tranquilo · z dormido
     r  cambió su bicho o su color                                      no  ya lo tiene otro                        */
import { DurableObject } from 'cloudflare:workers';
const num = (v, a, b) => typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(b, Math.max(a, v)) * 1e4) / 1e4 : null;
const AWAKE = ['z', 'i', 'w'];

export class TeamRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.hold = new Map();   // bicho → quién lo está moviendo
    this.rate = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));   // (contesta sin despertarse)
  }
  // (el Worker ya comprobó la sesión; aquí solo llega el número del bicho y su dueño)
  async fetch(req) {
    const id = Number(req.headers.get('x-bot-id')), email = req.headers.get('x-bot-email') || '';
    const { 0: client, 1: ws } = new WebSocketPair();
    const first = !this.of(id).length, x = this.of(id).map(w => w.deserializeAttachment().x).find(v => v != null) ?? null;
    // (al recargar, la salida de la página vieja puede llegar después de la entrada: se vuelve a marcar como conectado)
    if (first) await this.env.DB.prepare('UPDATE panel_presence SET at = ? WHERE email = ?').bind(Date.now(), email).run().catch(() => {});
    this.ctx.acceptWebSocket(ws, [String(id)]);
    ws.serializeAttachment({ id, email, st: 'w', x });
    const on = new Map();
    for (const w of this.ctx.getWebSockets()) { const a = w.deserializeAttachment(); if (a && w.readyState === 1 && !on.has(a.id)) on.set(a.id, [a.id, this.state(a.id), a.x]); }
    ws.send(JSON.stringify({ t: 'hi', id, on: [...on.values()] }));
    if (first) this.tell({ t: 'in', id, st: 'w' }, ws);
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'hz' } });
  }
  of(id, except) { return this.ctx.getWebSockets(String(id)).filter(w => w !== except && w.readyState === 1); }
  // con el panel abierto en dos sitios (PC y móvil) cuenta el que esté más despierto
  state(id, except) { return AWAKE[Math.max(0, ...this.of(id, except).map(w => AWAKE.indexOf(w.deserializeAttachment().st)))]; }
  tell(o, except) { const m = JSON.stringify(o); for (const w of this.ctx.getWebSockets()) if (w !== except) { try { w.send(m); } catch { /* ya cerrado */ } } }
  place(id, x) { for (const w of this.of(id)) w.serializeAttachment({ ...w.deserializeAttachment(), x }); }

  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 200) return;
    const now = Date.now(), r = this.rate.get(ws) || { at: now, n: 0 };
    if (now - r.at > 1000) { r.at = now; r.n = 0; }
    this.rate.set(ws, r); if (++r.n > 60) return;
    let o; try { o = JSON.parse(msg); } catch { return; }
    const me = ws.deserializeAttachment(); if (!o || !me) return;
    const id = Number(o.id), x = num(o.x, -.5, 1.5);
    if (o.t === 'd' && Number.isInteger(id) && x != null) {
      const h = this.hold.get(id), hand = o.h ? 1 : 0;
      if (h && h.ws !== ws && now - h.at < 900 && (h.hand || !hand)) { if (hand) ws.send(JSON.stringify({ t: 'no', id })); return; }
      this.hold.set(id, { ws, at: now, hand });
      this.tell({ t: 'd', id, x, u: num(o.u, 0, 1) ?? 0, h: hand }, ws);
    } else if (o.t === 'e' && Number.isInteger(id) && x != null) {
      const h = this.hold.get(id); if (h && h.ws !== ws) return;
      this.hold.delete(id); this.place(id, x); this.tell({ t: 'e', id, x }, ws);
    } else if (o.t === 'w' && x != null) { if (this.hold.has(me.id) && now - this.hold.get(me.id).at < 900) return; this.place(me.id, x); this.tell({ t: 'w', id: me.id, x }, ws); }
    else if (o.t === 'j' || o.t === 'r') this.tell({ t: o.t, id: me.id }, ws);
    else if (o.t === 's' && AWAKE.includes(o.st)) {
      const was = this.state(me.id); ws.serializeAttachment({ ...me, st: o.st });
      const st = this.state(me.id); if (st !== was) this.tell({ t: 's', id: me.id, st });
    }
  }
  async gone(ws) {
    const me = ws.deserializeAttachment(); this.rate.delete(ws);
    for (const [id, h] of this.hold) if (h.ws === ws) this.hold.delete(id);
    if (!me || me.out) return; ws.serializeAttachment({ ...me, out: true });
    if (this.of(me.id, ws).length) { this.tell({ t: 's', id: me.id, st: this.state(me.id, ws) }, ws); return; }
    // era su último panel abierto: deja de estar conectado ya (sin esperar a que caduque)
    await this.env.DB.prepare('UPDATE panel_presence SET at = 0 WHERE email = ?').bind(me.email).run().catch(() => {});
    this.tell({ t: 'out', id: me.id }, ws);
  }
  async webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, ''); } catch { /* ya cerrado */ } await this.gone(ws); }
  async webSocketError(ws) { await this.gone(ws); }
}
