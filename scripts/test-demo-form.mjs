// Prueba de Demo Submission con 2 y 3 artistas (nombres, cambios de opción, recarga y envío). No manda nada: el envío se intercepta.
// node scripts/test-demo-form.mjs https://horizonrcrds.com/demo-submission [mobile]   (o http://localhost:8787/demo-submission)
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const [,,url,mode]=process.argv,port=9400+Math.floor(Math.random()*400),dir=fs.mkdtempSync(path.join(os.tmpdir(),'hzn-')),sleep=ms=>new Promise(r=>setTimeout(r,ms)),mob=mode==='mobile';
spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new',`--remote-debugging-port=${port}`,`--user-data-dir=${dir}`,'about:blank'],{stdio:'ignore'});let tabs;for(let i=0;i<60&&!tabs?.length;i++){await sleep(200);tabs=await fetch(`http://127.0.0.1:${port}/json`).then(r=>r.json()).catch(()=>null)}
const ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);let id=0;const w=new Map();ws.onmessage=m=>{const d=JSON.parse(m.data);if(d.id)w.get(d.id)?.(d.result??d);if(d.method==='Runtime.exceptionThrown')console.log('ERR',d.params.exceptionDetails.exception?.description?.slice(0,300))};
const send=(method,params={})=>new Promise(r=>{w.set(++id,r);ws.send(JSON.stringify({id,method,params}))}),ev=async e=>{const r=await send('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});return r.result?.value??(r.exceptionDetails?'EX '+r.exceptionDetails.exception?.description:undefined)};
for(const x of ['Page','Runtime'])await send(x+'.enable');
await send('Emulation.setDeviceMetricsOverride',mob?{width:375,height:812,deviceScaleFactor:2,mobile:true}:{width:1440,height:900,deviceScaleFactor:1,mobile:false});
await send('Page.addScriptToEvaluateOnNewDocument',{source:`{const F=window.fetch;window.fetch=(u,o)=>{if(o&&o.method==='POST'){window.__post=o.body;return Promise.resolve(new Response('{"ok":true}',{status:200,headers:{'Content-Type':'application/json'}}))}return F(u,o)}}`});
const load=async()=>{await send('Page.navigate',{url});await sleep(1800);await ev(`localStorage.clear()`);await send('Page.navigate',{url:'about:blank'});await sleep(200);await send('Page.navigate',{url});await sleep(2200)};
const A=`document.querySelector('[data-role="a1n"] input')`,foc=s=>ev(`(()=>{const e=${s};if(!e)return 'NO';e.focus();e.setSelectionRange?.(e.value.length,e.value.length)})()`);
const type=async t=>{for(const c of t){await send('Input.dispatchKeyEvent',{type:'keyDown',text:c,unmodifiedText:c,key:c});await send('Input.dispatchKeyEvent',{type:'keyUp',key:c});await sleep(12)}await sleep(450)};
const back=async n=>{for(let i=0;i<n;i++){await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8})}await sleep(60)};
const btn=async s=>{await ev(`document.querySelector('.x-mode [data-${s}]').click()`);await sleep(650)};
const st=()=>ev(`(()=>{const f=document.getElementById('f'),m=document.querySelector('.x-mode [data-mode].on').dataset.mode,n=document.querySelector('.x-mode [data-n].on')?.dataset.n;const v=[${A}?.value,...[...f.querySelectorAll('[data-co-field=name]')].map(i=>i.value)];const vis=[...f.querySelectorAll('.x-co')].every(q=>getComputedStyle(q).opacity==='1');return (m==='solo'?'solo':'collab '+n)+' ['+v.join(' | ')+']'+(vis?'':' INVISIBLE')})()`);
let ok=0,bad=0;const is=async(n,want)=>{const g=await st();const y=g===want;y?ok++:bad++;console.log(y?'  bien':'  MAL ',n.padEnd(46),g,y?'':'  (debería: '+want+')')};
await load();
await foc(A);await type('Ana & Bob');await is('escribir «Ana & Bob»','collab 2 [Ana | Bob]');
await btn('mode="solo"');await is('volver a Solo','solo [Ana & Bob]');
await btn('mode="collab"');await is('otra vez Collaboration','collab 2 [Ana | Bob]');
await btn('mode="solo"');await foc(A);await back(9);await type('Cleo & Dan');await is('borrar y escribir otros dos','collab 2 [Cleo | Dan]');
await load();await foc(A);await type('Ana, Bob, Cleo');await is('escribir tres seguidos','collab 3 [Ana | Bob | Cleo]');
await btn('n="2"');await is('pasar a 2','collab 2 [Ana | Bob]');await btn('n="3"');await is('volver a 3','collab 3 [Ana | Bob | Cleo]');
await btn('mode="solo"');await is('a Solo','solo [Ana, Bob, Cleo]');await btn('mode="collab"');await is('a Collaboration','collab 3 [Ana | Bob | Cleo]');
await load();await btn('mode="collab"');await foc(A);await type('Ana x Bob');await is('en Collaboration, dos en la primera casilla','collab 2 [Ana | Bob]');
await load();await btn('mode="collab"');await foc(A);await type('Ana');await foc(`document.querySelector('#co2n')`);await type('Bob');await foc(`document.querySelector('#co2e')`);await type('bob@x.com');
await btn('n="3"');await foc(`document.querySelector('#co3n')`);await type('Cleo');await btn('n="2"');await btn('n="3"');await is('casillas a mano: 3 → 2 → 3','collab 3 [Ana | Bob | Cleo]');
await btn('mode="solo"');await is('casillas a mano → Solo','solo [Ana]');await btn('mode="collab"');await is('→ Collaboration','collab 3 [Ana | Bob | Cleo]');
console.log('   email del 2º:',await ev(`document.querySelector('#co2e').value`));
await load();await foc(A);await type('Chase & Status');await btn('mode="solo"');await is('dúo «Chase & Status» en Solo','solo [Chase & Status]');await foc(A);await type(' Jr');await is('seguir escribiendo en el dúo','solo [Chase & Status Jr]');
await ev(`document.querySelector('.x-mode [data-mode="collab"]').click()`);await sleep(60);await ev(`document.querySelector('.x-mode [data-mode="solo"]').click()`);await sleep(40);await ev(`document.querySelector('.x-mode [data-mode="collab"]').click()`);await sleep(900);await is('clics muy rápidos','collab 2 [Chase | Status Jr]');
// recargar y enviar
await load();await foc(A);await type('Ana & Bob & Cleo');await sleep(500);await send('Page.reload');await sleep(2400);await is('recargar la página','collab 3 [Ana | Bob | Cleo]');
await foc(`document.querySelector('[data-role="a1e"] input')`);await type('a@x.com');await foc(`document.querySelector('#co2e')`);await type('b@x.com');await foc(`document.querySelector('#co3e')`);await type('c@x.com');await foc(`document.querySelector('[data-role=trk] input')`);await type('Tema');await foc(`document.querySelector('[data-role=lnk] input')`);await type('https://soundcloud.com/x/y');
await ev(`document.querySelector('#f .send').click()`);await sleep(1800);console.log('   enviado:',await ev(`window.__post||document.getElementById('err')?.textContent`));
console.log(ok+' bien, '+bad+' mal');await send('Browser.close');await sleep(900);try{fs.rmSync(dir,{recursive:true,force:true})}catch{}process.exit(0);
