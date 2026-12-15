/* Official Remix Authorization: un solo documento que firman los artistas originales y el remixer.
   Todo sale de la ficha del contrato (columna `remix`, JSON): participantes, reparto, permisos de terceros y datos de
   distribución. Al documento solo va lo legal (remixValues); lo de distribución y lo interno se queda en la ficha (meta).
   El Google Doc de la plantilla lleva huecos {{…}} con los mismos nombres que devuelve remixValues. */

export const isRemixTpl = t => t?.kind === 'template' && /remix/i.test(t.title || '');
export const MAX_ORIGINALS = 7;   // + el remixer = 8 firmantes
export const RECOUP = 50;         // $ que el sello recupera primero, también en el remix
const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i, DATE = /^(0[1-9]|[12]\d|3[01])\.(0[1-9]|1[0-2])\.\d{4}$/;
const txt = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f{}]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const bad = m => { const e = new Error(m); e.remix = true; throw e; };

/* Reparto en centésimas de % (enteros), para que siempre sume exactamente 100 */
export const equalShares = (pool, n) => Array.from({ length: n }, (_, i) => Math.floor(pool / n) + (i < pool % n ? 1 : 0));
export const DEFAULT_SPLIT = n => ({ label: 5000, originals: equalShares(2500, n), remixer: 2500 });
export const pct = h => `${+(h / 100).toFixed(2)}%`;
const sum = l => l.reduce((a, b) => a + b, 0);
const sameSplit = (a, b) => a.label === b.label && a.remixer === b.remixer && a.originals.length === b.originals.length && a.originals.every((x, i) => x === b.originals[i]);
function readSplit(v, n) {
  const h = x => { const k = typeof x === 'number' ? x : NaN; if (!Number.isInteger(k) || k < 0 || k > 10000) bad('Check the revenue split: every share goes from 0 to 100%, with two decimals at most.'); return k; };
  const r = { label: h(v?.label), originals: (Array.isArray(v?.originals) ? v.originals : []).map(h), remixer: h(v?.remixer) };
  if (r.originals.length !== n) bad('The revenue split needs one share for each original artist.');
  const t = r.label + r.remixer + sum(r.originals);
  if (t !== 10000) bad(`The revenue split adds up to ${pct(t)}: it must be exactly 100%.`);
  return r;
}
// sin ser owner: el reparto que ya tuviera la ficha (repartido otra vez si cambia el número de artistas) o 50/25/25
export function splitFor(sent, n, owner, old) {
  const base = !old ? DEFAULT_SPLIT(n) : old.originals.length === n ? old : { ...old, originals: equalShares(sum(old.originals), n) };
  if (!sent) return base;
  const r = readSplit(sent, n);
  if (!owner && !sameSplit(r, base)) { const e = new Error('Only owners can change the revenue split.'); e.status = 403; e.remix = true; throw e; }
  return r;
}

function person(p, who) {
  const o = { name: txt(p?.name, 60), legal: txt(p?.legal, 120), email: txt(p?.email, 160).toLowerCase(), address: txt(p?.address, 200), city: txt(p?.city, 120), minor: !!p?.minor, guardian: '', guardian_email: '' };
  const miss = [['name', 'artist name'], ['legal', 'legal name'], ['email', 'email'], ['address', 'address'], ['city', 'city & country']].filter(([k]) => !o[k]).map(x => x[1]);
  if (o.minor) {
    o.guardian = txt(p.guardian, 120); o.guardian_email = txt(p.guardian_email, 160).toLowerCase();
    if (!o.guardian) miss.push('legal guardian’s name');
    if (!o.guardian_email) miss.push('legal guardian’s email');
  }
  if (miss.length) bad(`${who}: fill in ${miss.join(', ')}.`);
  for (const e of [o.email, o.guardian_email]) if (e && !EMAIL.test(e)) bad(`${who}: the email “${e}” is not valid.`);
  return o;
}
// permisos de terceros: side = 'composition' (otros autores o editoriales) | 'master' (samples, voces…)
function rights(list, side, old) {
  const out = [];
  for (const x of (Array.isArray(list) ? list : []).slice(0, 10)) {
    const name = txt(x?.name, 120), role = txt(x?.role, 120), was = (old || []).find(y => y.id === x?.id && y.side === side);
    if (!name) bad(side === 'composition' ? 'Write the name of every other author or publisher of the song.' : 'Write who owns every sample or vocal.');
    if (!role) bad(side === 'composition' ? `Choose if ${name} is an author or a publisher.` : `Write what the remix uses from ${name}.`);
    // si cambia de persona o de material, su permiso de antes ya no vale
    const keep = was && was.name === name && was.role === role;
    out.push({ id: keep ? was.id : 'r_' + crypto.randomUUID().slice(0, 8), side, name, role, ...(keep && was.file ? { file: was.file, file_name: was.file_name, file_type: was.file_type, at: was.at } : {}) });
  }
  return out;
}
const yesNo = (v, q) => { if (v !== true && v !== false) bad(q); return v; };

// lo que llega del formulario → ficha limpia y completa (o un aviso claro de lo que falta)
export function remixInput(b, { owner, old } = {}) {
  const os = Array.isArray(b?.originals) ? b.originals : [];
  if (!os.length) bad('Add at least one original artist.');
  if (os.length > MAX_ORIGINALS) bad(`Maximum ${MAX_ORIGINALS} original artists.`);
  const r = { v: 1, track: txt(b.track, 160), remix_title: txt(b.remix_title, 160), date: txt(b.date, 10), original_date: txt(b.original_date, 10), original_id: /^c_[\w-]{1,40}$/.test(b.original_id || '') ? b.original_id : '' };
  if (!r.track) bad('Write the title of the original track.');
  if (!r.remix_title) bad('Write the title of the remix.');
  if (!DATE.test(r.original_date)) bad('Write the date of the original contract as DD.MM.YYYY.');
  if (!DATE.test(r.date)) bad('Write the date of this authorization as DD.MM.YYYY.');
  r.originals = os.map((p, i) => person(p, os.length > 1 ? `Original artist ${i + 1}` : 'Original artist'));
  r.remixer = person(b.remixer, 'Remixer');
  r.all_authors = yesNo(b.all_authors, 'Say if all the authors and publishers of the song sign this authorization.');
  r.third_party = yesNo(b.third_party, 'Say if the remix uses samples or vocals owned by someone else.');
  const comp = r.all_authors ? [] : rights(b.composition, 'composition', old?.rights), mast = r.third_party ? rights(b.master, 'master', old?.rights) : [];
  if (!r.all_authors && !comp.length) bad('Add the other authors or publishers of the song.');
  if (r.third_party && !mast.length) bad('Add who owns the samples or vocals.');
  r.rights = [...comp, ...mast];
  r.split = splitFor(b.split, r.originals.length, owner, old?.split);
  r.meta = old?.meta || {};
  return r;
}
// quién firma, en orden: artistas originales y, al final, el remixer (si es menor, el enlace va a su tutor)
export const remixSigners = r => [...r.originals, r.remixer].map(p => ({ label: p.name, email: p.minor ? p.guardian_email : p.email }));
// nombre legal con el que firma cada uno (la página de firma lo busca como «Artist N legal name») y datos del contrato
export function remixVars(r) {
  const v = { Track: r.track, 'Remix title': r.remix_title, Date: r.date, 'Original agreement date': r.original_date };
  [...r.originals, r.remixer].forEach((p, i) => { v[`Artist ${i + 1} name`] = p.name; v[`Artist ${i + 1} legal name`] = p.minor ? p.guardian : p.legal; });
  return v;
}
// permisos que faltan: sin ellos no se puede enviar a firmar
export const remixNeeds = r => (r?.rights || []).filter(x => !x.file);

const line = p => `${p.name} – Legal name: ${p.legal}${p.minor ? ` (a minor, represented by their legal guardian ${p.guardian}, ${p.guardian_email})` : ''}. Email: ${p.email}. Address: ${p.address}, ${p.city}.`;
const short = (s, n) => s.length > n ? s.slice(0, n - 1).trim() + '…' : s;
// hoja de firmas: artistas en filas de 2 o 3 (2 → 2 · 4 → 2+2 · 5 → 3+2 · 7 → 3+2+2 · 8 → 3+3+2) y HORIZON centrado debajo
export const signRows = n => { const r = []; while (n > 0) { const k = n === 2 || n === 4 ? 2 : 3; r.push(k); n -= k; } return r; };
// cuánto baja el bloque (pt) para acabar al pie de la página, como en los demás contratos
export const signLead = r => Math.max(0, SIGN_ROOM - signRows(r.originals.length + 1).length * SIGN_STEP);
const SIGN_ROOM = 480, SIGN_STEP = 84;
const spot = (i, p, last) => `Signed By Artist ${i} (${last ? 'Remixer' : short(p.name, 19)})`;
/* Lo que va en cada hueco {{…}} del Google Doc. Solo información legal. */
export function remixValues(r) {
  const many = r.originals.length > 1, list = k => r.rights.filter(x => x.side === k).map(x => `${x.name} (${x.role})`).join('; ');
  const people = [...r.originals, r.remixer];
  return {
    'Header title': `${r.originals.map(p => p.name).join(', ')} - ${r.remix_title}`.toUpperCase(),
    Date: r.date, Track: r.track, 'Remix title': r.remix_title, 'Original agreement date': r.original_date,
    'Original artists': r.originals.map((p, i) => `${many ? `${i + 1}) ` : ''}${line(p)}`).join('\n'),
    Remixer: line(r.remixer),
    'Master permissions': r.third_party
      ? `The Remix contains material owned by the following third parties: ${list('master')}. Their written permission has been obtained, forms part of the file of this Authorization and is kept by the Label.`
      : 'The Remixer declares that the Remix contains no samples, vocals or other recorded material owned by third parties, other than the Original Master.',
    'Composition permissions': r.all_authors
      ? 'The Original Artist declares that all the authors and rights holders of the Composition, including any publisher, are parties to this Authorization and that no other permission is needed.'
      : `Rights in the Composition are also held by the following authors or publishers: ${list('composition')}. Their written permission for the Remix has been obtained, forms part of the file of this Authorization and is kept by the Label.`,
    'Revenue split': [`${pct(r.split.label)} to the Label (HORIZON RCRDS).`,
      ...r.originals.map((p, i) => `${pct(r.split.originals[i])} to the Original Artist ${p.name} (${p.legal}).`),
      `${pct(r.split.remixer)} to the Remixer ${r.remixer.name} (${r.remixer.legal}).`].join('\n'),
    Signatures: (() => { let i = 0; return signRows(people.length).map(k => people.slice(i, i + k).map(p => spot(++i, p, i === people.length))); })(),
  };
}

/* Datos de distribución e internos: solo en la ficha, nunca en el contrato. Se pueden completar en cualquier momento. */
export const META = { genre: 80, language: 60, explicit: 3, writers: 400, producers: 400, isrc_original: 20, isrc: 20, upc: 20, spotify: 300, apple: 300, files: 600, release_date: 10 };
export function metaInput(b, old = {}) {
  const m = { ...old };
  for (const [k, max] of Object.entries(META)) if (k in (b || {})) m[k] = txt(b[k], max);
  if (m.explicit && !['yes', 'no'].includes(m.explicit)) m.explicit = '';
  for (const k of ['isrc_original', 'isrc']) if (m[k]) {
    const v = m[k].toUpperCase().replace(/[\s-]+/g, '');
    if (!/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(v)) bad(`The ISRC “${m[k]}” is not valid (12 characters, e.g. QZ-ABC-26-12345).`);
    m[k] = v;
  }
  if (m.upc) { m.upc = m.upc.replace(/[\s-]+/g, ''); if (!/^\d{12,13}$/.test(m.upc)) bad('The UPC must have 12 or 13 digits.'); }
  for (const k of ['spotify', 'apple']) if (m[k] && !/^https?:\/\/\S+$/i.test(m[k])) bad(`The ${k === 'apple' ? 'Apple Music' : 'Spotify'} profile must be a link (https://…).`);
  if (m.release_date && !/^\d{4}-\d\d-\d\d$/.test(m.release_date)) bad('The planned release date is not valid.');
  return m;
}
// ficha para el panel: los archivos de los permisos no enseñan su clave
export const remixOut = r => r ? { ...r, rights: (r.rights || []).map(({ file, ...x }) => ({ ...x, file: !!file })) } : null;
// tipo real del permiso (PDF, PNG o JPG), por sus primeros bytes
export function permitType(buf) {
  const b = new Uint8Array(buf.slice(0, 8)), is = (...x) => x.every((v, i) => b[i] === v);
  return is(0x25, 0x50, 0x44, 0x46, 0x2d) ? 'application/pdf' : is(0x89, 0x50, 0x4e, 0x47) ? 'image/png' : is(0xff, 0xd8, 0xff) ? 'image/jpeg' : '';
}
