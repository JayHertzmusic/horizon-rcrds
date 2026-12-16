/* Final del Release Form (form.html): el título del track se forma con polvo plateado y debajo se abre una línea con el nombre del artista.
   HZFormEnd.show(contenedor, { track, name }). La luz de las letras se mueve sola.
   HZFormEnd.lost(contenedor, { title, text }): aviso de enlace no válido, caducado, ya usado…; metal a oscuras con una luz que pasa siempre hacia la derecha. Sin animaciones si el dispositivo pide menos movimiento. */
(() => {
  const CSS = `
.fe{--metal:linear-gradient(112deg,#777,#a6a6a6 9%,#e0e0e0 17%,#fff 21%,#d2d2d2 26%,#a0a0a0 37%,#7c7c7c 45%,#b0b0b0 54%,#ebebeb 62%,#fff 65.5%,#cbcbcb 71%,#8e8e8e 83%,#777);--tx:#f3f3f3;position:fixed;inset:0;z-index:20;overflow:hidden auto;background:#060607;color:#e8e8e8;font:400 16px/1.5 Barlow,sans-serif;text-align:center}
.fe *{box-sizing:border-box}
.fe-in{position:relative;min-height:100%;overflow:hidden;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:clamp(76px,12.5vh,112px) 20px clamp(34px,6vh,56px);isolation:isolate;background:radial-gradient(58% 44% at 50% 40%,rgba(255,255,255,.09),transparent),radial-gradient(90% 75% at 50% 38%,#1f1f1f,#0d0d0e 60%,#060607)}
.fe-pat{position:absolute;inset:0;z-index:-1;-webkit-mask:radial-gradient(90% 90% at 50% 45%,#000 30%,#0006);mask:radial-gradient(90% 90% at 50% 45%,#000 30%,#0006)}
.fe-pat::before,.fe-pat::after{content:'';position:absolute;inset:0;-webkit-mask:url(/assets/logo.png) center/74px 74px;mask:url(/assets/logo.png) center/74px 74px}
.fe-pat::before{background:rgba(255,255,255,.045);transform:translate(.8px,1px)}.fe-pat::after{background:rgba(0,0,0,.5)}
.fe-brand{position:absolute;top:clamp(34px,6.2vh,58px);left:0;right:0;display:flex;justify-content:center;align-items:center;gap:11px;font:400 21px/1 'Bebas Neue',sans-serif;letter-spacing:.12em;color:var(--tx)}
.fe-brand i{width:27px;height:27px;background:currentColor;-webkit-mask:url(/assets/logo.png) center/contain no-repeat;mask:url(/assets/logo.png) center/contain no-repeat}
.fe-hi{margin:0;font:500 clamp(17px,2.6vh,22px)/1.3 Barlow,sans-serif;color:#d6d7da}
.fe h1{position:relative;width:max-content;margin:max(.02em,8px) 0 max(.04em,12px);font:400 100px/1 'Bebas Neue',sans-serif;letter-spacing:0;text-transform:none;white-space:nowrap;color:#505050;text-shadow:0 max(-1px,-.006em) 0 #fff,0 .006em 0 #707070,0 .012em 0 #505050,0 .018em 0 #373737,0 .024em 0 #212121,0 .08em .15em #000,0 .03em .035em #000c}
.fe h1.ac{margin-top:.2em}.fe h1.sm{margin:.5em 0 .6em;color:transparent;text-shadow:none}
.fe-cut{position:absolute;inset:-.25em 0 0;overflow:hidden;-webkit-mask:var(--m) 0 0/100% 100% no-repeat;mask:var(--m) 0 0/100% 100% no-repeat}
.fe-sheet{position:absolute;left:0;top:0;width:260%;height:300%;background:var(--metal);transform:translate3d(-52%,-28%,0);will-change:transform;animation:fe-foil 9s cubic-bezier(.45,0,.55,1) 1s infinite alternate both}
.fe-by{position:relative;display:flex;justify-content:center;width:min(620px,100%);margin:0;font:400 clamp(21px,3.4vh,30px)/1 'Bebas Neue',sans-serif;letter-spacing:.04em;white-space:nowrap;color:var(--tx)}
.fe-by span{animation:fe-name 1.45s .65s both}
.fe-by i{position:absolute;top:calc(.45em - .5px);width:50%;height:1px;background:var(--tx);opacity:.55}
.fe-by i:first-child{left:0;clip-path:inset(0 var(--gap) 0 0);animation:fe-la 1.45s .65s both}.fe-by i:last-child{right:0;clip-path:inset(0 0 0 var(--gap));animation:fe-lb 1.45s .65s both}
.fe-steps{display:flex;list-style:none;width:min(820px,100%);margin:clamp(26px,6.4vh,62px) 0 0;padding:0}
.fe-steps li{flex:1;position:relative;padding-top:27px;color:#8f9299;font-size:14.5px;line-height:1.35}
.fe-steps b{display:block;font:400 23px/1.15 'Bebas Neue',sans-serif;letter-spacing:.03em;color:#b5b7bd}
.fe-steps li::before{content:'';position:absolute;top:6px;left:50%;right:-50%;height:1px;background:#3a3c42}.fe-steps li:last-child::before{display:none}
.fe-steps li::after{content:'';position:absolute;top:1px;left:50%;width:11px;height:11px;margin-left:-5.5px;border-radius:50%;background:#0b0b0d;border:1px solid #6a6d75}
.fe-steps .ok{color:#d0d2d6}.fe-steps .ok b{color:#fff}.fe-steps .ok::before{background:linear-gradient(90deg,#fff 30%,#3a3c42)}.fe-steps .ok::after{background:#fff;border-color:#fff;box-shadow:0 0 0 4px rgba(255,255,255,.2)}
.fe-back{position:relative;display:inline-flex;align-items:center;justify-content:center;min-height:48px;margin-top:clamp(18px,4.2vh,40px);padding:0 10px;color:#fff;font:400 20px/1 'Bebas Neue',sans-serif;letter-spacing:.12em;text-decoration:none}
.fe-back::after{content:'';position:absolute;left:10px;right:calc(10px + .12em);bottom:7px;height:2px;background:linear-gradient(90deg,#8a8a8a 35%,#fff 50%,#8a8a8a 65%) 100% 0/300% 100%;transition:height .2s;animation:fe-under 3.8s 2.4s infinite both}.fe-back:hover::after{height:3px;background:#fff}.fe-back:focus-visible{outline:2px solid #fff;outline-offset:3px}
.fe h1.fe-dim{margin:0;color:#2a2a2a;text-shadow:0 max(-1px,-.006em) 0 #9a9a9a,0 .006em 0 #3c3c3c,0 .012em 0 #2a2a2a,0 .02em 0 #171717,0 .07em .14em #000;animation:fe-form .7s ease-out both}
.fe-dim .fe-cut{background:linear-gradient(176deg,#7c7c7c,#5f5f5f 48%,#474747)}
.fe-ray{position:absolute;top:0;bottom:0;left:0;width:52%;background:linear-gradient(90deg,transparent,rgba(255,255,255,.1) 18%,rgba(255,255,255,.38) 36%,#fff 50%,rgba(255,255,255,.38) 64%,rgba(255,255,255,.1) 82%,transparent);transform:translate3d(45%,0,0) skewX(-14deg);will-change:transform;animation:fe-ray 3.8s .5s infinite both}
.fe-line{width:min(620px,100%);height:1px;margin:clamp(14px,2.8vh,26px) 0 clamp(18px,3.2vh,30px);background:linear-gradient(90deg,transparent,rgba(255,255,255,.5) 22%,rgba(255,255,255,.5) 78%,transparent);animation:fe-line 1s cubic-bezier(.6,0,.15,1) .25s both}
.fe-tx{margin:0;max-width:540px;font-size:clamp(16px,2.4vh,19px);line-height:1.5;color:#cfcfd1;text-wrap:balance}.fe-tx.fe-up{animation-delay:.4s}.fe-tx+.fe-back{animation-delay:.55s}
.fe-dust{position:absolute;inset:0;z-index:2;width:100%;height:100%;pointer-events:none}
.fe h1{animation:fe-form .4s ease-in-out .95s both}.fe-up{animation:fe-up .9s cubic-bezier(.2,.8,.2,1) both}.fe-hi{animation-delay:.05s}.fe-steps{animation-delay:1.7s}.fe-back{animation-delay:1.85s}
@keyframes fe-up{from{opacity:0;transform:translateY(14px)}}@keyframes fe-form{from{opacity:0}}@keyframes fe-name{0%,56%{clip-path:inset(-30% 50%);animation-timing-function:cubic-bezier(.5,0,.15,1)}100%{clip-path:inset(-30% 0)}}
@keyframes fe-ray{0%{transform:translate3d(-125%,0,0) skewX(-14deg);animation-timing-function:cubic-bezier(.4,.1,.6,.9)}70%,100%{transform:translate3d(215%,0,0) skewX(-14deg)}}@keyframes fe-under{0%{background-position:100% 0}60%,100%{background-position:0 0}}@keyframes fe-line{from{transform:scaleX(0)}}
@keyframes fe-foil{from{transform:translate3d(-52%,-28%,0)}to{transform:translate3d(-6%,-28%,0)}}
@keyframes fe-la{0%{clip-path:inset(0 0 0 100%);opacity:1;animation-timing-function:cubic-bezier(.6,0,.15,1)}42%,56%{clip-path:inset(0);opacity:1;animation-timing-function:cubic-bezier(.5,0,.15,1)}100%{clip-path:inset(0 var(--gap) 0 0);opacity:.55}}
@keyframes fe-lb{0%{clip-path:inset(0 100% 0 0);opacity:1;animation-timing-function:cubic-bezier(.6,0,.15,1)}42%,56%{clip-path:inset(0);opacity:1;animation-timing-function:cubic-bezier(.5,0,.15,1)}100%{clip-path:inset(0 0 0 var(--gap));opacity:.55}}
@media(max-width:700px){.fe-pat::before,.fe-pat::after{-webkit-mask-size:50px 50px;mask-size:50px 50px}.fe-hi{margin-bottom:6px}.fe-by,.fe-steps{width:calc(100% - 16px)}.fe-steps li{padding-left:4px;padding-right:4px;font-size:13px}.fe-steps b{font-size:20px}}
@media(prefers-reduced-motion:reduce){.fe-sheet,.fe-ray,.fe-back::after{animation:none!important}}`;
  // la entrada (polvo y nombre) sale siempre, también con «Reducir movimiento» en el iPhone; solo se paran los brillos que no acaban

  function build(root, o) {
    const el = document.createElement('section'); el.className = 'fe';
    el.innerHTML = `<div class="fe-in"><div class="fe-pat"></div><div class="fe-brand fe-up"><i></i>HORIZON RCRDS</div><p class="fe-hi fe-up">Thank you. We have received</p>
      <h1><span></span><div class="fe-cut"><div class="fe-sheet"></div></div></h1><p class="fe-by"><i></i><span></span><i></i></p>
      <ol class="fe-steps fe-up"><li class="ok"><b>Form</b>Received</li><li><b>Contract</b>We’ll email it to you to sign</li><li><b>Release</b>Your track goes out</li></ol><a class="fe-back fe-up" href="/">Back to the website</a></div>`;
    const box = el.firstElementChild, h = el.querySelector('h1'), by = el.querySelector('.fe-by'), tt = h.firstElementChild, nm = by.children[1], cut = el.querySelector('.fe-cut');
    tt.textContent = o.track; nm.textContent = o.name; if (!o.name) by.hidden = true;
    const css = document.createElement('style'); css.textContent = CSS; el.prepend(css); root.replaceChildren(el);

    let mask = null;
    function size() {   // título y nombre siempre en una línea, lo más grandes que quepan
      const W = el.clientWidth, small = W <= 700;
      h.className = /[À-ÖØ-Þ]/.test(o.track.normalize('NFC').toUpperCase()) ? 'ac' : ''; h.style.fontSize = '100px'; const f = Math.min(innerHeight * .31, Math.min(W * .84, 1320) / h.offsetWidth * 100); h.style.fontSize = f + 'px'; h.classList.toggle('sm', f < 34);
      by.style.fontSize = ''; const bf = parseFloat(getComputedStyle(by).fontSize), room = by.clientWidth - (small ? 70 : 110); let nw = nm.offsetWidth, nf = bf; if (nw > room) nf = bf * room / nw; if (f < 34) nf = Math.min(nf, f * 1.05); if (nf !== bf) { by.style.fontSize = nf + 'px'; nw = nm.offsetWidth; }
      by.style.setProperty('--gap', Math.round(nw / 2 + (small ? 14 : 20)) + 'px');
      const w = h.offsetWidth, H = h.offsetHeight + f * .25, d = Math.min(3, Math.max(2, devicePixelRatio || 1)), c = document.createElement('canvas'); c.width = Math.round(w * d); c.height = Math.round(H * d);
      const x = c.getContext('2d', { willReadFrequently: true }); x.font = `400 ${f * d}px 'Bebas Neue', sans-serif`; x.scale(c.width / x.measureText(o.track).width, 1); x.fillText(o.track, 0, f * 1.05 * d);
      mask = { c, x, d, w, H }; cut.style.setProperty('--m', `url(${c.toDataURL()})`);
    }
    size();

    // polvo: cada mota sale de la oscuridad y se posa en un punto de las letras; después aparece el título de verdad
    let raf = 0, cv = null; const end = () => { cancelAnimationFrame(raf); cv?.remove(); cv = null; };
    try {
      const R = box.getBoundingClientRect(), D = Math.min(1.5, devicePixelRatio || 1), small = R.width < 700, { c, w, H, d } = mask, px = mask.x.getImageData(0, 0, c.width, c.height).data;
      cv = document.createElement('canvas'); cv.className = 'fe-dust'; cv.setAttribute('aria-hidden', 'true'); cv.width = R.width * D; cv.height = R.height * D; box.append(cv);
      const g = cv.getContext('2d'), ox = h.offsetLeft, oy = h.offsetTop - (H - h.offsetHeight), lite = document.documentElement.classList.contains('hz-lite'), P = [], N = Math.min((small ? 4200 : 10500) * (lite ? .5 : 1), w * H * .55);
      for (let i = 0; P.length < N && i < N * 9; i++) {
        const a = Math.random() * w, b = Math.random() * H; if (px[((b * d | 0) * c.width + (a * d | 0)) * 4 + 3] < 128) continue;
        const t = Math.random() * 6.283, r = (.25 + Math.random() * .75) * Math.max(w * .42, 220), X = ox + a, Y = oy + b;
        P.push({ X, Y, x: X + Math.cos(t) * r, y: Y + Math.sin(t) * r * .6 + 60, c: (Math.random() - .5) * 190, d: Math.random() * .3 + Math.abs(a / w - .5) * .2, s: (.9 + Math.random() * 1.7) * D * (small ? .75 : 1) * (H < 40 ? .7 : 1), k: Math.random() * 4 | 0 });
      }
      P.sort((a, b) => a.k - b.k); const C = ['#808080', '#b6b6b6', '#e3e3e3', '#ffffff']; let t0 = 0;
      const draw = T => {
        g.clearRect(0, 0, cv.width, cv.height); const out = T < 1.15 ? 1 : Math.max(0, 1 - (T - 1.15) / .35); let k = -1;
        for (const p of P) { const q = Math.min(1, (T - p.d) / .75); if (q <= 0) continue; const e = 1 - Math.pow(1 - q, 3.2), m = Math.sin(e * Math.PI) * p.c; if (p.k !== k) g.fillStyle = C[k = p.k]; g.globalAlpha = Math.min(1, q * 3.5) * out * (q < 1 ? .9 : 1); g.fillRect((p.x + (p.X - p.x) * e + m * .55) * D, (p.y + (p.Y - p.y) * e - m * .4) * D, p.s, p.s); }
      };
      const tick = n => { t0 ||= n; const T = (n - t0) / 1000; if (T > 1.5 || !cv) return end(); draw(T); raf = requestAnimationFrame(tick); }; raf = requestAnimationFrame(tick);
    } catch (e) { console.error('polvo', e); end(); }
    addEventListener('resize', () => { end(); size(); });
  }
  function dim(root, o) {
    const el = document.createElement('section'); el.className = 'fe';
    el.innerHTML = `<div class="fe-in"><div class="fe-pat"></div><div class="fe-brand fe-up"><i></i>HORIZON RCRDS</div>
      <h1 class="fe-dim"><span></span><div class="fe-cut"><div class="fe-ray"></div></div></h1><div class="fe-line"></div><p class="fe-tx fe-up"></p><a class="fe-back fe-up" href="/">Back to the website</a></div>`;
    const h = el.querySelector('h1'), cut = el.querySelector('.fe-cut'), css = document.createElement('style'); css.textContent = CSS; el.prepend(css);
    h.firstElementChild.textContent = o.title; el.querySelector('.fe-tx').textContent = o.text; root.replaceChildren(el);
    const size = () => {
      h.style.fontSize = '100px'; const f = Math.min(innerHeight * .3, Math.min(el.clientWidth * .84, 1150) / h.offsetWidth * 100); h.style.fontSize = f + 'px';
      const d = Math.min(3, Math.max(2, devicePixelRatio || 1)), c = document.createElement('canvas'); c.width = Math.round(h.offsetWidth * d); c.height = Math.round((h.offsetHeight + f * .25) * d);
      const x = c.getContext('2d'); x.font = `400 ${f * d}px 'Bebas Neue', sans-serif`; x.scale(c.width / x.measureText(o.title).width, 1); x.fillText(o.title, 0, f * 1.05 * d); cut.style.setProperty('--m', `url(${c.toDataURL()})`);
    };
    size(); addEventListener('resize', size);
  }
  // la letra tiene que estar cargada para medir; si tarda más de un segundo, se sigue sin esperar
  const ready = (t, go) => Promise.race([document.fonts.load("50px 'Bebas Neue'", t), new Promise(r => setTimeout(r, 1000))]).then(go, go);
  window.HZFormEnd = { show: (root, o) => ready(o.track + o.name, () => build(root, o)), lost: (root, o) => ready(o.title, () => dim(root, o)) };
})();
