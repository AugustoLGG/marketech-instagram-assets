// Publica en Instagram (@marketech.concepcion) las piezas vencidas de cola.json, desde GitHub Actions.
// "activo": false en cola.json = solo comprueba el token y lo anota en estado.json; no publica nada.
// Antes de publicar cada pieza se guarda "revisar": true en el repositorio. Si una corrida se corta ahí,
// la pieza no se reintenta sola: hay que mirar Instagram antes de borrar esa marca.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const COLA = 'instagram/cola.json';
const ESTADO = 'instagram/estado.json';
const GRAPH = 'https://graph.facebook.com/v23.0';
const CRUDO = `https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY}/main/`;
const MAX_ATRASO_MS = 12 * 3600 * 1000;
const token = process.env.IG_TOKEN;
const auth = { Authorization: `Bearer ${token}` };

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const leer = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function guardar(archivo, datos, mensaje) {
  fs.writeFileSync(archivo, JSON.stringify(datos, null, 1) + '\n');
  git('add', archivo);
  if (!git('status', '--porcelain', archivo).trim()) return;
  git('-c', 'user.name=market-tech-bot', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-m', mensaje);
  git('push', 'origin', 'HEAD:main');
}

async function api(ruta, params, metodo = 'GET') {
  const url = new URL(`${GRAPH}/${ruta}`);
  const cuerpo = new URLSearchParams(params);
  if (metodo === 'GET') url.search = cuerpo;
  const r = await fetch(url, { method: metodo, headers: auth, ...(metodo === 'POST' ? { body: cuerpo } : {}) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(`Meta (${r.status}): ${JSON.stringify(d.error || d).slice(0, 300)}`);
  return d;
}

async function listo(id) {
  for (let i = 0; i < 160; i++) {
    const s = await api(id, { fields: 'status_code,status' });
    if (s.status_code === 'FINISHED') return;
    if (['ERROR', 'EXPIRED'].includes(s.status_code)) throw new Error(`Instagram falló procesando: ${s.status}`);
    await esperar(4000);
  }
  throw new Error('Instagram no terminó de procesar a tiempo');
}

async function contenedor(ig, p) {
  const urls = p.media.map((m) => CRUDO + m);
  if (p.tipo === 'carrusel') {
    const hijos = [];
    for (const image_url of urls) hijos.push((await api(`${ig}/media`, { image_url, is_carousel_item: 'true' }, 'POST')).id);
    for (const h of hijos) await listo(h);
    return (await api(`${ig}/media`, { media_type: 'CAROUSEL', children: hijos.join(','), caption: p.caption }, 'POST')).id;
  }
  if (p.tipo === 'foto') return (await api(`${ig}/media`, { image_url: urls[0], caption: p.caption }, 'POST')).id;
  const base = p.tipo === 'story' ? { media_type: 'STORIES' } : { media_type: 'REELS', caption: p.caption };
  if (p.portada) base.cover_url = CRUDO + p.portada;
  if (/\.jpg$/.test(urls[0])) return (await api(`${ig}/media`, { ...base, image_url: urls[0] }, 'POST')).id;

  const v = await fetch(urls[0]);
  if (!v.ok) throw new Error(`No se pudo bajar ${p.media[0]} (${v.status})`);
  const buf = Buffer.from(await v.arrayBuffer());
  const c = await api(`${ig}/media`, { ...base, upload_type: 'resumable' }, 'POST');
  const PARTE = 8 * 1024 * 1024;
  for (let off = 0; off < buf.length; off += PARTE) {
    const r = await fetch(c.uri, {
      method: 'POST',
      headers: { Authorization: `OAuth ${token}`, offset: String(off), file_size: String(buf.length) },
      body: buf.subarray(off, off + PARTE)
    });
    const d = await r.json().catch(() => ({}));
    const ultima = off + PARTE >= buf.length;
    // En la última parte Meta suele responder ProcessingFailedError aunque el video quede bien: decide listo().
    const ok = (r.status === 206 && !ultima) || (r.ok && d.success !== false) || (ultima && d?.debug_info?.type === 'ProcessingFailedError');
    if (!ok) throw new Error(`Falló la subida (${r.status}, byte ${off}): ${JSON.stringify(d).slice(0, 200)}`);
  }
  return c.id;
}

let cola = leer(COLA);
if (!token) { console.log('Falta el secreto MARKETECH_IG_TOKEN: no se hace nada.'); process.exit(0); }

if (!cola.activo) {
  let estado;
  try {
    const { username } = await api(cola.igUserId, { fields: 'username' });
    const { data } = await api(`${cola.igUserId}/content_publishing_limit`, { fields: 'quota_usage' });
    estado = { tokenOk: username === cola.cuenta, cuenta: username, puedePublicar: Array.isArray(data) };
    // "ensayo": ids que se preparan en Instagram sin publicarlos (el contenedor vence solo a las 24 h).
    for (const id of cola.ensayo || []) {
      await listo(await contenedor(cola.igUserId, cola.piezas.find((p) => p.id === id)));
      (estado.ensayoOk ||= []).push(id);
    }
  } catch (e) { estado = { tokenOk: false, error: e.message }; }
  console.log(estado);
  guardar(ESTADO, estado, 'Comprobación del token de Instagram');
  process.exit(0);
}

// GitHub atrasa o saltea muchas corridas programadas. Por eso, si falta poco para una pieza,
// la corrida se queda esperando y publica a horario, releyendo la cola cada 5 minutos.
const FIN = Date.now() + 310 * 60 * 1000;
const pendientes = () => cola.piezas
  .filter((p) => !p.publicado && !p.revisar && Date.now() - Date.parse(p.cuando) < MAX_ATRASO_MS)
  .sort((a, b) => Date.parse(a.cuando) - Date.parse(b.cuando));

async function publicar(p) {
  try {
    const { username } = await api(cola.igUserId, { fields: 'username' });
    if (username !== cola.cuenta) throw new Error(`El token es de otra cuenta: ${username}`);
    const creacion = await contenedor(cola.igUserId, p);
    await listo(creacion);
    p.revisar = true;
    guardar(COLA, cola, `${p.id}: publicando`);
    let d;
    try {
      d = await api(`${cola.igUserId}/media_publish`, { creation_id: creacion }, 'POST');
    } catch (e) {
      // Meta respondió que no: se puede reintentar. Un corte de red deja la marca puesta.
      if (e.message.startsWith('Meta (4')) delete p.revisar;
      throw e;
    }
    delete p.revisar;
    delete p.error;
    Object.assign(p, { publicado: true, idPublicado: d.id, publicadoEl: new Date().toISOString() });
    guardar(COLA, cola, `${p.id}: publicado`);
    console.log(`${p.id} PUBLICADO ${d.id}`);
    return true;
  } catch (e) {
    p.error = e.message.slice(0, 300);
    console.log(`${p.id} ERROR ${p.error}`);
    guardar(COLA, cola, `${p.id}: error`);
    return false;
  }
}

const fallidas = new Set();
while (cola.activo) {
  const proxima = pendientes().find((p) => !fallidas.has(p.id));
  if (!proxima || Date.parse(proxima.cuando) > FIN) break;
  const falta = Date.parse(proxima.cuando) - Date.now();
  if (falta > 0) {
    console.log(`${proxima.id}: faltan ${Math.ceil(falta / 60000)} min`);
    await esperar(Math.min(falta, 5 * 60 * 1000));
  } else if (!(await publicar(proxima))) fallidas.add(proxima.id);
  git('fetch', '--depth=1', 'origin', 'main');
  git('reset', '--hard', 'origin/main');
  cola = leer(COLA);
}
console.log('Nada más para esta corrida');
process.exitCode = fallidas.size ? 1 : 0;
