/* HORIZON RCRDS — pantalla final de la firma: pase dorado del artista, colgado de su cordón (estilos: sign-pass.css).
   Delante: nombre, SU firma (la imagen que guardó al firmar), track y fecha. Detrás: la H grabada, las firmas de todos y el track.
   Cae girando y se asienta; se arrastra y se lanza, y con un clic se da la vuelta. Parado no gasta nada.
   HZPass.show(elemento, { name, track, signature, at, signers: [{ signature }], message, buttons }) */
window.HZPass = (() => {
  const STILL = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const day = t => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const img = s => /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(s || '');
  // la firma de cada uno, tal cual: su imagen hace de plantilla y se tiñe con la tinta del pase (las antiguas escritas, como texto)
  const ink = (s, tag, cls) => img(s) ? `<${tag} class="${cls}" style="--s:url('${s}')"></${tag}>` : `<${tag} class="${cls} is-text">${esc(String(s || '').replace(/^typed:/, ''))}</${tag}>`;
  // la H del dorso: el mismo oro con otro pulido (su brillo va al contrario) y un filo de luz y sombra muy fino
  const LOGO = '<div class="eng"><div class="sat"><div class="gold2"></div></div><svg viewBox="0 0 286.4 330.6" aria-hidden="true"><defs><filter id="hz-cut" x="-3%" y="-3%" width="106%" height="106%" color-interpolation-filters="sRGB"><feOffset in="SourceAlpha" dx="1.5" dy="1.8" result="o"/><feComposite in="SourceAlpha" in2="o" operator="out" result="t"/><feFlood flood-color="#4a2c00" flood-opacity=".6"/><feComposite in2="t" operator="in" result="sh"/><feComposite in="o" in2="SourceAlpha" operator="out" result="b"/><feFlood flood-color="#fff8dc" flood-opacity=".85"/><feComposite in2="b" operator="in" result="li"/><feMerge><feMergeNode in="sh"/><feMergeNode in="li"/></feMerge></filter></defs><path filter="url(#hz-cut)" fill-rule="evenodd" d="M61.9 204.5L45.0 221.4L72.8 325.4L75.5 328.6L92.8 312.0L64.9 208.0ZM232.0 156.5L230.9 159.6L260.4 268.8L283.5 274.2L284.4 270.5L256.4 166.2ZM2.0 57.5L27.1 155.5L29.8 158.8L47.2 143.5L28.6 74.1L30.9 71.0L40.5 70.5L103.9 304.5L124.8 286.5L99.8 191.2L178.6 127.5L184.1 145.5L123.6 195.2L125.9 209.6L129.2 211.0L189.1 163.8L216.4 263.0L241.5 267.8L186.1 59.9L104.9 124.1L107.1 140.4L111.5 148.1L153.1 114.0L155.9 114.9L93.2 166.4L59.5 43.6L54.0 42.8ZM152.0 16.9L151.0 20.2L160.8 52.8L179.8 38.5L180.2 31.2L195.8 28.4L222.5 127.9L247.1 137.1L212.0 2.0Z"/></svg></div>';

  function show(root, o) {
    document.body.classList.add('has-pass');
    const end = '<div class="hole"></div><div class="rim"></div>';
    const front = `<div class="gold"></div><div class="logos"></div><div class="in">
      <div class="lg">HORIZON RCRDS</div><div class="mark"></div><div class="nm"><span>${esc(o.name)}</span></div><div class="sgw">${ink(o.signature, 'div', 'sg')}</div>
      <div class="ft">${o.track ? `<div class="tk"><small>Track</small><span class="v fit">${esc(o.track)}</span></div>` : ''}<div class="dt"><small>Signed</small><span class="v">${day(o.at)}</span></div></div></div>`;
    // dorso: la H grabada, las firmas de quienes ya han firmado y el track. Todo centrado
    const sg = o.signers.filter(s => s.signature);
    const back = `<div class="gold"></div><div class="logos"></div><div class="in"><div class="lg">HORIZON RCRDS</div>${LOGO}
      <div class="sgs">${sg.map(s => ink(s.signature, 'b', 'sn')).join('')}</div>
      ${o.track ? `<div class="tt"><span class="fit">${esc(o.track)}</span></div>` : ''}</div>`;
    root.innerHTML = `
      <section class="pg">
        <div class="hang"><div class="swing">
          <div class="band"><span></span></div><div class="ring"></div><div class="crimp"></div>
          <button type="button" class="pass" aria-label="Your artist pass. Press to turn it over">
            <div class="edge" style="transform:translateZ(-1.5px)"></div><div class="edge"></div><div class="edge" style="transform:translateZ(1.5px)"></div>
            <div class="face fr">${front}${end}</div><div class="face bk">${back}${end}</div>
            <div class="loop"><i></i></div><div class="loop bk2"><i></i></div>
          </button>
        </div></div>
        <div class="txt"><h1>Welcome to <br>the family</h1><p>${esc(o.message)}</p><div class="btns">${o.buttons}</div></div>
      </section>`;
    const pass = root.querySelector('.pass');
    let width = 0;
    const refit = () => { if (pass.offsetWidth !== width) { width = pass.offsetWidth; fit(pass); } };
    (document.fonts?.load("50px 'Bebas Neue'") || Promise.resolve()).catch(() => {}).then(() => { refit(); move(root.querySelector('.pg'), pass); });
    addEventListener('resize', refit);
    document.fonts?.ready.then(() => fit(pass));
    place(root.querySelector('.bk'), sg.map(s => s.signature));
  }

  /* todo en una línea: la letra baja hasta que cabe entero. Si el track es muy largo, ocupa todo el ancho y la fecha baja a su propia línea */
  function fit(pass) {
    const pw = pass.offsetWidth, name = pass.querySelector('.nm'), ft = pass.querySelector('.ft'), track = ft.querySelector('.tk .v'), box = ft.closest('.in');
    pass.querySelectorAll('.fit').forEach(e => { e.style.fontSize = ''; });
    ft.classList.remove('stack'); box.classList.remove('has-stack');
    if (track && track.clientWidth / track.scrollWidth < .62) { ft.classList.add('stack'); box.classList.add('has-stack'); }
    // título del dorso: con una línea a cada lado, salvo que sea tan largo que necesite todo el ancho
    const tt = pass.querySelector('.tt'), t = tt?.firstElementChild;
    if (t) { tt.classList.remove('wide'); tt.classList.toggle('wide', t.clientWidth / t.scrollWidth < .42); }
    name.style.cssText = 'font-size:100px;display:inline-block;align-self:center';
    const size = Math.min(pw * .83 / name.offsetWidth * 100, pw * .35);
    name.style.cssText = `font-size:${size}px`;
    pass.querySelectorAll('.fit').forEach(e => { const k = e.clientWidth / e.scrollWidth; if (k < 1) e.style.fontSize = parseFloat(getComputedStyle(e).fontSize) * k * .985 + 'px'; });
  }

  /* péndulo con muelles: a = balanceo, r = giro, x = inclinación, y = altura */
  function move(stage, pass) {
    const swing = stage.querySelector('.swing'), gold = pass.querySelectorAll('.gold'), gold2 = pass.querySelector('.gold2'), H = pass.offsetHeight, R = Math.PI / 180;
    const lim = (v, m) => Math.max(-m, Math.min(m, v));
    let a = STILL ? 0 : 9, va = 0, r = STILL ? 0 : -330, vr = 0, y = STILL ? 0 : -H * 1.35, vy = 0, x = 0, vx = 0, flip = 0, mx = 0, my = 0, drag = null, last = 0, on = false;
    const paint = () => {
      swing.style.transform = `translateY(${y.toFixed(2)}px) rotateZ(${a.toFixed(3)}deg)`;
      pass.style.transform = `rotateY(${r.toFixed(2)}deg) rotateX(${x.toFixed(2)}deg)`;
      // la luz va con el seno del giro: no salta ni al dar la vuelta, y la lámina nunca llega a su borde
      const lx = Math.tanh(1.5 * Math.sin(r * R) + .9 * Math.sin(a * R)), ly = Math.tanh(2.2 * Math.sin(x * R) + .5 * Math.sin(a * R));
      const t = `translate3d(${(-28 + 26 * lx).toFixed(3)}%,${(-26 + 20 * ly).toFixed(3)}%,0)`;
      gold.forEach(g => { g.style.transform = t; });
      gold2.style.transform = `translate3d(${(-28 - 26 * lx).toFixed(3)}%,${(-28 - 20 * ly).toFixed(3)}%,0)`;
    };
    const step = now => {
      const d = Math.min(.03, last ? (now - last) / 1000 : .016) / 2; last = now;
      for (let i = 0; i < 2; i++) {
        const ta = drag ? drag.a : 0, ty = drag ? drag.y : 0, tr = flip + (drag ? drag.r : mx * 15), tx = drag ? 0 : -my * 7;
        va += ((ta - a) * (drag ? 160 : 26) - va * (drag ? 20 : 1.5)) * d; a += va * d;
        vy += ((ty - y) * (drag ? 200 : 75) - vy * (drag ? 24 : 9)) * d; y += vy * d;
        vr += ((tr - r) * (drag ? 70 : 20) - vr * (drag ? 13 : 4.6)) * d; r += vr * d;
        vx += ((tx - x) * 40 - vx * 9) * d; x += vx * d;
      }
      paint();
      if (pass.isConnected && (drag || Math.abs(va) + Math.abs(vy) + Math.abs(vr) + Math.abs(vx) > .12 || Math.abs(a) > .05 || Math.abs(flip + mx * 15 - r) > .1)) requestAnimationFrame(step);
      else on = false;
    };
    const wake = () => { if (!on) { on = true; last = 0; requestAnimationFrame(step); } };
    paint();
    if (STILL) { pass.addEventListener('click', () => { flip += 180; r = flip; paint(); }); return; }
    setTimeout(wake, 150);
    stage.addEventListener('pointermove', e => {
      if (drag && e.pointerId === drag.id) {
        const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
        drag.m = Math.max(drag.m, Math.hypot(dx, dy)); drag.a = -lim(Math.atan2(dx, H * .75) / R, 32); drag.y = Math.max(-40, Math.min(46, dy * .3)); drag.r = lim(dx * .16, 34);
      } else if (e.pointerType === 'mouse') { const b = stage.getBoundingClientRect(); mx = (e.clientX - b.left) / b.width * 2 - 1; my = (e.clientY - b.top) / b.height * 2 - 1; }
      else return;
      wake();
    });
    // se coge desde cualquier punto del pase o del cordón: se mira la posición, no la pieza en 3D que haya debajo (que deja huecos al girar)
    const hang = stage.querySelector('.hang');
    const over = e => [hang, pass].some(x => { const b = x.getBoundingClientRect(); return e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom; });
    stage.addEventListener('pointerdown', e => {
      if (e.button || drag || e.target.closest('.txt') || !over(e)) return;
      drag = { id: e.pointerId, at: e.timeStamp, x0: e.clientX, y0: e.clientY, m: 0, a: 0, y: 0, r: 0 };
      try { stage.setPointerCapture(e.pointerId); } catch { /* nada */ }
      wake();
    });
    // un toque le da la vuelta, aunque la mano se mueva un poco; si se ha arrastrado, solo se suelta
    stage.addEventListener('pointerup', e => { if (!drag || e.pointerId !== drag.id) return; if (drag.m < 10 || drag.m < 28 && e.timeStamp - drag.at < 260) flip += 180; drag = null; wake(); });
    stage.addEventListener('pointercancel', () => { drag = null; wake(); });
    pass.addEventListener('click', e => { if (!e.detail) { flip += 180; wake(); } });   // (con el teclado)
  }
  // firmas del dorso: se mide la forma de cada una y se elige el reparto en filas en el que salen más grandes
  // (dos largas, una debajo de otra; dos cortas, lado a lado). Medidas en centésimas del ancho del pase
  async function place(back, sigs) {
    const W = 83, gx = 5, gy = 3, n = sigs.length; if (!n) return;
    const shape = await Promise.all(sigs.map(s => new Promise(ok => {
      if (!/^data:image/.test(s)) return ok(4.5);
      const i = new Image(); i.onload = () => ok(i.naturalWidth / i.naturalHeight || 3); i.onerror = () => ok(3); i.src = s;
    })));
    const room = n < 3 ? 27 : 32; let best = null;
    for (let c = Math.min(n, 4); c; c--) {   // más filas, solo si se gana bastante tamaño: le quitan sitio a la H
      const rows = Math.ceil(n / c), w = (W - gx * (c - 1)) / c, top = Math.min(18, (room - gy * (rows - 1)) / rows);
      const hs = shape.map(a => Math.min(top, w / a)), score = Math.min(...hs.map((h, i) => h * Math.sqrt(shape[i])));
      if (!best || score > best.score * 1.3) best = { score, w, h: Math.max(...hs), rows };
    }
    const all = best.h * best.rows + gy * (best.rows - 1);
    back.style.setProperty('--sw', best.w); back.style.setProperty('--sh', best.h); back.style.setProperty('--eh', Math.min(78, (parseFloat(getComputedStyle(back).getPropertyValue('--room')) || 90) - all));
  }
  return { show };
})();
