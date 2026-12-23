'use strict';
// ===== Configuración: URL de la aplicación web de Apps Script (termina en /exec) =====
const URL_CATALOGO = 'https://script.google.com/macros/s/AKfycbybvx-jbQmZWSXjJlC5nvC3MPJ1PjDlK9tEYGN04hALuRwuSAGoYgHjSM6bJzZxAXy4/exec';
// =====================================================================================

const $ = s => document.querySelector(s);
const audio = $('#audio');
const LS_PROG = 'cuentos.progreso', LS_CAT = 'cuentos.catalogo', LS_CLAVE = 'cuentos.clave', LS_AUDIOS = 'cuentos.audios';
const LS_VECES = 'cuentos.veces', LS_VECES_NUEVAS = 'cuentos.veces.nuevas';
const MAX_CUENTOS = 2000;
const MAX_AUDIOS_GUARDADOS = 15;     // abierta en el navegador; instalada en la pantalla de inicio, se guardan todos
const ESPACIO_LIBRE_MINIMO = 200e6;  // deja de guardar cuentos si a la tablet le queda menos sitio que esto
const SEGUNDOS_PARA_CONTAR = 60;     // un cuento cuenta como escuchado tras un minuto sonando de verdad
const CARATULAS_POR_PETICION = 8;    // carátulas por petición al script
const PETICIONES_A_LA_VEZ = 4;       // peticiones en paralelo (Apps Script admite hasta 30)
const params = new URLSearchParams(location.search);
const MODO_PRUEBA = !URL_CATALOGO || params.has('local');
const URL_SCRIPT = (MODO_PRUEBA && params.get('script')) || URL_CATALOGO;   // ?script= solo en pruebas locales
const CON_SCRIPT = !MODO_PRUEBA || params.has('script');
const INSTALADA = params.has('instalada') && MODO_PRUEBA || navigator.standalone === true ||
  ['standalone', 'fullscreen', 'minimal-ui'].some(m => matchMedia(`(display-mode: ${m})`).matches);
let cuentos = [], ultimoGuardado = 0;
let actual = null;    // cuento que se ve en el reproductor
let cargado = null;   // cuento cuyo sonido está puesto en <audio> (mientras carga otro, ninguno)

const leer = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) ?? def; } catch { return def; } };
const escribir = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin almacenamiento: la app sigue */ } };
const borrar = k => { try { localStorage.removeItem(k); } catch { /* nada */ } };

// ---------- Clave de acceso ----------
const FORMATO_CLAVE = /^[A-Za-z0-9]{20,128}$/;
// Un enlace con #clave=... la guarda y la quita de la barra de direcciones (el # nunca llega a ningún servidor).
(function claveDesdeEnlace() {
  const m = location.hash.match(/^#clave=([A-Za-z0-9]{20,128})$/);
  if (m) escribir(LS_CLAVE, m[1]);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
})();
const clave = () => { const k = leer(LS_CLAVE, ''); return typeof k === 'string' && FORMATO_CLAVE.test(k) ? k : ''; };

class SinPermiso extends Error {}
async function llamar(a, extra) {
  const k = clave();
  if (!k) throw new SinPermiso();
  const r = await fetch(URL_SCRIPT, {
    method: 'POST', cache: 'no-store', credentials: 'omit',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // sin preflight: Apps Script no lo admite
    body: JSON.stringify({ k, a, ...extra })
  });
  if (!r.ok) throw new Error('script ' + r.status);
  const t = (await r.text()).trim();
  if (t === 'no') throw new SinPermiso();
  return t;
}

function mostrarCandado(error) {
  $('#candado').classList.add('visible');
  $('#candado').classList.toggle('error', !!error);
  const campo = $('#campo-clave');
  campo.value = '';
  setTimeout(() => campo.focus(), 50);
}
$('#form-clave').addEventListener('submit', e => {
  e.preventDefault();
  const v = $('#campo-clave').value.trim();
  if (!FORMATO_CLAVE.test(v)) { $('#candado').classList.add('error'); return; }
  escribir(LS_CLAVE, v);
  $('#candado').classList.remove('visible', 'error');
  cargarCatalogo();
});

// ---------- Validación del catálogo (viene de fuera: se trata como no fiable) ----------
const ID_DRIVE = /^[A-Za-z0-9_-]{10,100}$/;
const VERSION_FICHERO = /^[a-z0-9]{1,12}$/;   // cambia cuando se sustituye el fichero en Drive
const RUTA_LOCAL = /^\.{0,2}\/?[A-Za-z0-9_./-]{1,200}$/;   // solo rutas relativas en modo prueba
function limpiarCuento(c) {
  if (!c || typeof c !== 'object') return null;
  const n = Number(c.n);
  if (!Number.isInteger(n) || n < 1 || n > 99999) return null;
  const titulo = typeof c.titulo === 'string' ? c.titulo.slice(0, 200) : '';
  const out = { n, titulo, audio: null, caratula: null, audioUrl: null, caratulaUrl: null };
  if (typeof c.audio === 'string' && ID_DRIVE.test(c.audio)) out.audio = c.audio;
  if (typeof c.caratula === 'string' && ID_DRIVE.test(c.caratula)) out.caratula = c.caratula;
  if (out.audio && typeof c.va === 'string' && VERSION_FICHERO.test(c.va)) out.va = c.va;
  if (out.caratula && typeof c.vc === 'string' && VERSION_FICHERO.test(c.vc)) out.vc = c.vc;
  if (MODO_PRUEBA) {
    if (typeof c.audioUrl === 'string' && RUTA_LOCAL.test(c.audioUrl) && !c.audioUrl.includes(':')) out.audioUrl = c.audioUrl;
    if (typeof c.caratulaUrl === 'string' && RUTA_LOCAL.test(c.caratulaUrl) && !c.caratulaUrl.includes(':')) out.caratulaUrl = c.caratulaUrl;
  }
  return (out.audio || out.audioUrl) ? out : null;
}
function limpiarCatalogo(lista) {
  if (!Array.isArray(lista)) return [];
  const vistos = new Set();
  return lista.slice(0, MAX_CUENTOS).map(limpiarCuento)
    .filter(c => c && !vistos.has(c.n) && vistos.add(c.n))
    .sort((a, b) => a.n - b.n);
}

// ---------- Ficheros guardados en la tablet (Cache Storage) ----------
const clavePropia = (tipo, id) => new URL(`${tipo}-guardada/${id}`, location.href).href;
// Lo guardado se busca por fichero y versión: si se cambia una carátula o un audio en Drive, se vuelve a bajar.
const claveCaratula = c => c.caratula && (c.vc ? `${c.caratula}~${c.vc}` : c.caratula);
const claveAudio = c => c.audio && (c.va ? `${c.audio}~${c.va}` : c.audio);
const abrirCache = nombre => ('caches' in window ? caches.open(nombre).catch(() => null) : Promise.resolve(null));
function base64ABlob(b64, tipo) {
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(b64) || b64.length > 60e6) throw new Error('datos no válidos');
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: tipo });
}

// ---------- Carátulas: por lotes a través del script, y se quedan en la tablet ----------
const urlsCaratula = new Map();     // clave -> blob: URL ya lista
const esperando = new Map();        // clave -> [img] que esperan esa carátula
let cargandoCaratulas = false;
function ponerCaratula(img, url) {
  img.addEventListener('load', () => img.classList.add('cargada'), { once: true });
  img.src = url;
}
async function cargarCaratulasPendientes() {
  if (cargandoCaratulas || !CON_SCRIPT) return;
  cargandoCaratulas = true;
  const intentadas = new Set();
  try {
    const cache = await abrirCache('caratulas');
    const pedirLote = async lote => {
      for (let intento = 1; ; intento++) {
        try {
          const datos = JSON.parse(await llamar('caratulas', { ids: lote.map(k => k.split('~')[0]) }));
          for (const id of lote) {
            const d = datos && datos[id.split('~')[0]];
            if (!d || !/^image\/(jpeg|png|webp)$/.test(d.t)) { esperando.delete(id); continue; }
            const blob = base64ABlob(d.b, d.t);
            if (cache) await cache.put(clavePropia('caratula', id), new Response(blob, { headers: { 'Content-Type': d.t } })).catch(() => {});
            entregarCaratula(id, blob);
          }
          return;
        } catch (e) {
          if (e instanceof SinPermiso || intento >= 3) throw e;
          await espera(2000 * intento);   // fallo de red: reintenta
        }
      }
    };
    // Mientras se cargan puede llegar la lista nueva y pedir otras: se repite hasta que no quede ninguna sin intentar
    for (;;) {
      const nuevas = [...esperando.keys()].filter(k => !intentadas.has(k));
      if (!nuevas.length) break;
      nuevas.forEach(k => intentadas.add(k));
      const cola = [];
      // 1) las que ya están en la tablet
      for (const id of nuevas) {
        const r = cache && await cache.match(clavePropia('caratula', id)).catch(() => null);
        if (r) entregarCaratula(id, await r.blob()); else cola.push(id);
      }
      // 2) el resto, del script: varios lotes a la vez, en el orden de la estantería
      const trabajador = async () => {
        while (cola.length) {
          const lote = cola.splice(0, CARATULAS_POR_PETICION).filter(k => esperando.has(k));   // las que ya no hacen falta, no
          if (lote.length) await pedirLote(lote);
        }
      };
      await Promise.all(Array.from({ length: PETICIONES_A_LA_VEZ }, trabajador));
    }
  } catch (e) {
    if (e instanceof SinPermiso) mostrarCandado(true);
  } finally {
    cargandoCaratulas = false;
  }
}
function entregarCaratula(id, blob) {
  const url = URL.createObjectURL(blob);
  urlsCaratula.set(id, url);
  (esperando.get(id) || []).forEach(img => ponerCaratula(img, url));
  esperando.delete(id);
}

// ---------- Audio: también a través del script ----------
const guardados = new Set();        // claves de los audios que ya están en la tablet
const estaGuardado = c => !!c.audioUrl || guardados.has(claveAudio(c));
function recordarAudio(k) {         // en el navegador solo se quedan los últimos
  if (INSTALADA) return;
  let lista = leer(LS_AUDIOS, []);
  if (!Array.isArray(lista)) lista = [];
  lista = [k, ...lista.filter(x => x !== k)];
  const sobran = lista.slice(MAX_AUDIOS_GUARDADOS);
  escribir(LS_AUDIOS, lista.slice(0, MAX_AUDIOS_GUARDADOS));
  if (sobran.length) abrirCache('audios').then(c => c && sobran.forEach(x => { guardados.delete(x); c.delete(clavePropia('audio', x)); }));
}
const trayendo = new Map();         // clave -> promesa: si ya se está bajando, no se pide dos veces
function blobAudio(c) {
  const k = claveAudio(c);
  if (!trayendo.has(k)) trayendo.set(k, traerAudio(c, k).finally(() => trayendo.delete(k)));
  return trayendo.get(k);
}
async function traerAudio(c, k) {
  const cache = await abrirCache('audios');
  const guardado = cache && await cache.match(clavePropia('audio', k)).catch(() => null);
  if (guardado) { recordarAudio(k); return guardado.blob(); }
  const blob = base64ABlob(await llamar('audio', { id: c.audio }), 'audio/mpeg');
  if (cache) {
    try {
      await cache.put(clavePropia('audio', k), new Response(blob, { headers: { 'Content-Type': 'audio/mpeg' } }));
      guardados.add(k); recordarAudio(k); marcarGuardado(c);
    } catch { /* sin sitio en la tablet: suena igual, pero no se queda */ }
  }
  return blob;
}

// ---------- Todos los cuentos en la tablet, para que funcionen sin WiFi ----------
let guardandoTodos = false, abriendo = 0;
const espera = ms => new Promise(r => setTimeout(r, ms));
async function leerGuardados() {
  const cache = await abrirCache('audios');
  if (cache) for (const r of await cache.keys().catch(() => [])) guardados.add(decodeURIComponent(r.url.split('/').pop()));
  cuentos.forEach(marcarGuardado);
}
// Con la lista recién traída: fuera lo que ya no se usa (cuentos borrados o ficheros sustituidos)
async function limpiarGuardados() {
  const sirven = { audio: new Set(cuentos.map(claveAudio)), caratula: new Set(cuentos.map(claveCaratula)) };
  for (const [nombre, tipo] of [['audios', 'audio'], ['caratulas', 'caratula']]) {
    const cache = await abrirCache(nombre);
    if (!cache) continue;
    for (const r of await cache.keys().catch(() => [])) {
      const k = decodeURIComponent(r.url.split('/').pop());
      if (!sirven[tipo].has(k)) { await cache.delete(r).catch(() => {}); if (tipo === 'audio') guardados.delete(k); }
    }
  }
}
function redDePago() {   // con datos del móvil o ahorro de datos no se baja nada por adelantado
  const c = navigator.connection;
  return !!c && (c.saveData || c.type === 'cellular');
}
async function haySitio() {
  if (!navigator.storage || !navigator.storage.estimate) return true;
  const { quota, usage } = await navigator.storage.estimate().catch(() => ({}));
  return !quota || quota - (usage || 0) > ESPACIO_LIBRE_MINIMO;
}
async function guardarTodos() {
  if (guardandoTodos || !INSTALADA || !CON_SCRIPT || !cuentos.length) return;
  guardandoTodos = true;
  let fallos = 0;
  try {
    if (navigator.storage && navigator.storage.persist) await navigator.storage.persist().catch(() => {});   // que el sistema no lo borre
    const p = pendiente();
    const cola = [...(p ? [p.c] : []), ...cuentos].filter(c => c.audio);
    while (cola.length && fallos < 3) {
      if (!navigator.onLine || redDePago() || !(await haySitio())) break;
      if (abriendo) { await espera(500); continue; }   // primero, el cuento que han tocado
      const c = cola[0];
      if (!estaGuardado(c)) {
        try { await blobAudio(c); fallos = 0; }
        catch (e) { if (e instanceof SinPermiso) break; fallos++; await espera(5000 * fallos); continue; }
        if (!estaGuardado(c)) break;   // no ha cabido
      }
      cola.shift();
    }
  } finally {
    guardandoTodos = false;
    pintarGuardando();
  }
}
function pintarGuardando() {
  const total = cuentos.length, hechos = cuentos.filter(estaGuardado).length, el = $('#guardando');
  el.classList.toggle('visible', INSTALADA && guardandoTodos && hechos < total);
  el.setAttribute('aria-label', `Guardando los cuentos en la tablet: ${hechos} de ${total}`);
  el.querySelector('.hecho').setAttribute('stroke-dasharray', `${total ? (hechos / total * 100).toFixed(1) : 0} 100`);
}
function marcarGuardado(c) {
  document.querySelectorAll(`button[data-n="${c.n}"]`).forEach(b => b.classList.toggle('sin-guardar', !estaGuardado(c)));
  if (guardandoTodos) pintarGuardando();
}

// ---------- Veces que se escucha cada cuento ----------
// Se cuentan en la tablet y se mandan al script, que guarda el total de todos los aparatos.
function limpiarVeces(o) {
  const out = {};
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    for (const [n, v] of Object.entries(o)) if (/^\d{1,5}$/.test(n) && Number.isInteger(v) && v > 0 && v < 1e7) out[n] = v;
  }
  return out;
}
function contarEscucha(n) {
  const nuevas = limpiarVeces(leer(LS_VECES_NUEVAS, {}));
  nuevas[n] = (nuevas[n] || 0) + 1;
  escribir(LS_VECES_NUEVAS, nuevas);
  pintarFavoritos();
  mandarVeces();
}
let mandandoVeces = false;
async function mandarVeces() {
  if (mandandoVeces || !CON_SCRIPT) return;
  mandandoVeces = true;
  try {
    const envio = limpiarVeces(leer(LS_VECES_NUEVAS, {}));
    const totales = limpiarVeces(JSON.parse(await llamar('veces', { suma: envio })));
    const quedan = limpiarVeces(leer(LS_VECES_NUEVAS, {}));   // por si han oído otro mientras tanto
    for (const n of Object.keys(envio)) { quedan[n] -= envio[n]; if (!(quedan[n] > 0)) delete quedan[n]; }
    escribir(LS_VECES_NUEVAS, quedan); escribir(LS_VECES, totales);
    pintarFavoritos();
  } catch { /* sin conexión: se mandan la próxima vez */ }
  finally { mandandoVeces = false; }
}
function conVeces() {
  const totales = limpiarVeces(leer(LS_VECES, {})), nuevas = limpiarVeces(leer(LS_VECES_NUEVAS, {}));
  return cuentos.map(c => ({ c, veces: (totales[c.n] || 0) + (nuevas[c.n] || 0) }));
}
function masEscuchados() {
  return conVeces().filter(x => x.veces > 0).sort((a, b) => b.veces - a.veces || a.c.n - b.c.n);
}
// Los menos escuchados, a suertes entre los empatados para que no salgan siempre los mismos.
// Fuera el que acaba de sonar, los que están a medias (ya salen arriba) y, sin WiFi, los que no se pueden abrir.
function sugerencias(terminado) {
  const p = progresos();
  return conVeces()
    .filter(x => x.c.n !== terminado && !aMedias(p[x.c.n]) && (navigator.onLine || estaGuardado(x.c)))
    .map(x => ({ ...x, suerte: Math.random() }))
    .sort((a, b) => a.veces - b.veces || a.suerte - b.suerte)
    .slice(0, 4).map(x => x.c);
}

// ---------- Catálogo ----------
async function cargarCatalogo() {
  if (!MODO_PRUEBA && !clave()) {   // sin clave no se enseña nada, ni lo que guardaran versiones anteriores
    borrar(LS_CAT); if ('caches' in window) { caches.delete('caratulas').catch(() => {}); caches.delete('audios').catch(() => {}); }
    mostrarCandado(false); return;
  }
  const guardado = limpiarCatalogo(leer(LS_CAT, null));
  if (guardado.length) { cuentos = guardado; pintar(); }
  try {
    let datos;
    if (!CON_SCRIPT) {
      const r = await fetch('catalogo-local.json', { cache: 'no-store' });
      datos = await r.json();
    } else {
      datos = JSON.parse(await llamar('catalogo'));
    }
    const nuevos = limpiarCatalogo(datos && datos.cuentos);
    if (nuevos.length) {
      cuentos = nuevos; escribir(LS_CAT, cuentos); pintar();
      if (CON_SCRIPT) { await limpiarGuardados(); mandarVeces(); guardarTodos(); }
    }
  } catch (e) {
    if (e instanceof SinPermiso) {
      // Clave cambiada o borrada: no se enseña nada de lo guardado
      borrar(LS_CLAVE); borrar(LS_CAT); cuentos = []; $('#rejilla').replaceChildren(); pintarContinuar(); pintarFavoritos();
      mostrarCandado(true);
    } else if (!guardado.length) {
      mostrarAviso(true);
    }
  }
}

// ---------- Dibujo (solo DOM, nada de HTML con datos) ----------
const SVG = 'http://www.w3.org/2000/svg';
const FORMAS = [
  ['circle', { cx: 12, cy: 12, r: 9, fill: '#FFC94A' }],
  ['path', { d: 'M12 2l2.9 6.6 7.1.6-5.4 4.7 1.6 7L12 17.3 5.8 21l1.6-7L2 9.2l7.1-.6z', fill: '#FF8FAB' }],
  ['path', { d: 'M12 21s-8-5.1-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 10c0 5.9-8 11-8 11z', fill: '#7FD6C2' }],
  ['path', { d: 'M20 15.5A8.5 8.5 0 1 1 8.5 4a7 7 0 0 0 11.5 11.5z', fill: '#B9A7FF' }]
];
function libro(c) {
  const span = document.createElement('span');
  span.className = 'libro';
  if (c.caratula || c.caratulaUrl) {
    const img = document.createElement('img');
    img.alt = ''; img.decoding = 'async';
    if (c.caratulaUrl) ponerCaratula(img, c.caratulaUrl);
    else {
      const k = claveCaratula(c);
      if (urlsCaratula.has(k)) ponerCaratula(img, urlsCaratula.get(k));
      else { if (!esperando.has(k)) esperando.set(k, []); esperando.get(k).push(img); }
    }
    span.append(img);
  } else {
    const hueco = document.createElement('span');
    hueco.className = 'sin-caratula';
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const [tag, attrs] = FORMAS[c.n % FORMAS.length];
    const forma = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) forma.setAttribute(k, v);
    svg.append(forma); hueco.append(svg); span.append(hueco);
  }
  return span;
}

function ficha(c, veces) {
  const li = document.createElement('li');
  const b = document.createElement('button');
  b.dataset.n = String(c.n);
  b.classList.toggle('sin-guardar', !estaGuardado(c));
  b.setAttribute('aria-label', (c.titulo || 'Cuento') + (veces ? `, escuchado ${veces} ${veces === 1 ? 'vez' : 'veces'}` : ''));
  b.append(libro(c));
  if (veces) {
    const num = document.createElement('span');
    num.className = 'veces'; num.textContent = String(veces);
    b.append(num);
  }
  li.append(b);
  return li;
}
function pintar() {
  esperando.clear();
  $('#rejilla').replaceChildren(...cuentos.map(c => ficha(c)));
  pintarContinuar();
  pintarFavoritos();
  if (reproductorAbierto() && actual) $('#grande').replaceChildren(libro(actual));
  cargarCaratulasPendientes();
}
function pintarFavoritos() {
  const lista = masEscuchados();
  $('#favoritos').replaceChildren(...lista.map(x => ficha(x.c, x.veces)));
  $('#sin-favoritos').hidden = lista.length > 0;
  cargarCaratulasPendientes();
}

// ---------- Menú: todos los cuentos / los más escuchados ----------
let enFavoritos = false, alturaTodos = 0;
function mostrarVista(favoritos) {
  if (favoritos === enFavoritos) return;
  if (favoritos) { alturaTodos = window.scrollY; pintarFavoritos(); }
  enFavoritos = favoritos;
  document.body.classList.toggle('en-favoritos', favoritos);
  $('#ver-todos').setAttribute('aria-pressed', String(!favoritos));
  $('#ver-favoritos').setAttribute('aria-pressed', String(favoritos));
  window.scrollTo(0, favoritos ? 0 : alturaTodos);
}
const estadoFavoritos = () => !!(history.state && history.state.favoritos);
$('#ver-favoritos').addEventListener('click', () => {
  if (enFavoritos) return;
  history.pushState({ favoritos: true }, '');   // el botón atrás de la tablet vuelve a todos los cuentos
  mostrarVista(true);
});
$('#ver-todos').addEventListener('click', () => {
  if (!enFavoritos) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (estadoFavoritos()) history.back(); else mostrarVista(false);
});

// ---------- Progreso (tipo Spotify) ----------
function progresos() {
  const p = leer(LS_PROG, {});
  return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
}
const aMedias = v => v && Number.isFinite(v.t) && v.t > 5 && (!v.d || v.t < v.d - 10);
function pendiente() {
  const lista = Object.entries(progresos())
    .filter(([n, v]) => aMedias(v) && cuentos.some(c => c.n === Number(n)))
    .sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  return lista.length ? { ...lista[0][1], c: cuentos.find(c => c.n === Number(lista[0][0])) } : null;
}
function pintarContinuar() {
  const btn = $('#continuar'), p = pendiente();
  btn.classList.toggle('visible', !!p);
  if (!p) return;
  btn.dataset.n = String(p.c.n);
  btn.querySelector('.libro').replaceWith(libro(p.c));
  cargarCaratulasPendientes();
  const pct = p.d ? Math.min(100, Math.max(0, (p.t / p.d) * 100)) : 0;
  btn.querySelector('.aro .hecho').setAttribute('stroke-dasharray', `${pct.toFixed(1)} 100`);
}
function guardarProgreso(forzar) {
  if (!cargado || !audio.currentTime) return;   // siempre del cuento que suena, no del que se ve
  const ahora = Date.now();
  if (!forzar && ahora - ultimoGuardado < 3000) return;
  ultimoGuardado = ahora;
  const p = progresos();
  p[cargado.n] = { t: audio.currentTime, d: Number.isFinite(audio.duration) ? audio.duration : 0, at: ahora, oido: Math.round(oido), contado };
  escribir(LS_PROG, p);
}
function borrarProgreso(n) { const p = progresos(); delete p[n]; escribir(LS_PROG, p); }

// ---------- Reproductor ----------
let urlBlobActual = null, peticion = 0;
let oido = 0, contado = false, ultimoT = 0;   // segundos que ha sonado de verdad (sin contar los saltos)
function soltarAudio() {
  audio.pause();
  cargado = null;
  audio.removeAttribute('src'); audio.load();
  if (urlBlobActual) { URL.revokeObjectURL(urlBlobActual); urlBlobActual = null; }
}
async function abrir(n) {
  const c = cuentos.find(x => x.n === Number(n)); if (!c) return;
  const mia = ++peticion;
  if (cargado && cargado.n === c.n) { actual = c; mostrarReproductor(c); audio.play().catch(() => {}); return; }
  guardarProgreso(true);   // del que sonaba hasta ahora
  soltarAudio();
  actual = c;
  mostrarReproductor(c);
  const p = progresos()[c.n];
  const inicio = aMedias(p) ? p.t : 0;
  $('#barra div').style.width = inicio && p.d ? (inicio / p.d * 100) + '%' : '0%';
  $('#play').classList.add('cargando');
  let src;
  abriendo++;
  try {
    src = c.audioUrl || URL.createObjectURL(await blobAudio(c));
  } catch (e) {
    if (mia === peticion) {
      $('#play').classList.remove('cargando');
      if (e instanceof SinPermiso) { cerrar(false); mostrarCandado(true); } else mostrarAviso(true);
    }
    return;
  } finally {
    abriendo--;
  }
  if (mia !== peticion) { if (!c.audioUrl) URL.revokeObjectURL(src); return; }  // ya han salido o elegido otro
  urlBlobActual = c.audioUrl ? null : src;
  oido = inicio && Number.isFinite(p.oido) ? p.oido : 0;
  contado = !!(inicio && p.contado);
  ultimoT = inicio;
  audio.src = src;
  cargado = c;
  if (inicio) audio.addEventListener('loadedmetadata', () => { audio.currentTime = inicio; }, { once: true });
  audio.play().catch(() => $('#play').classList.remove('cargando'));
  if ('mediaSession' in navigator) {
    const art = c.caratulaUrl || urlsCaratula.get(claveCaratula(c));
    navigator.mediaSession.metadata = new MediaMetadata({ title: c.titulo || 'Cuento', artist: 'Cuentos',
      artwork: art ? [{ src: art, sizes: '500x750', type: 'image/jpeg' }] : [] });
  }
}
const reproductorAbierto = () => $('#reproductor').classList.contains('abierto');
function mostrarReproductor(c) {
  $('#grande').replaceChildren(libro(c));
  cargarCaratulasPendientes();
  $('#reproductor').classList.remove('fin');
  if (reproductorAbierto()) return;
  $('#reproductor').classList.add('abierto');
  history.pushState({ reproductor: true, favoritos: enFavoritos }, '');
}
// Al terminar: cuatro cuentos para elegir. Si no tocan ninguno, se queda en silencio.
function mostrarFin(terminado) {
  const lista = sugerencias(terminado);
  if (!lista.length) { cerrar(false); return; }
  $('#sugerencias').replaceChildren(...lista.map(c => ficha(c)));
  cargarCaratulasPendientes();
  $('#reproductor').classList.add('fin');
}
function cerrar(desdeHistorial) {
  peticion++;
  guardarProgreso(true);
  audio.pause();
  $('#play').classList.remove('cargando');
  $('#reproductor').classList.remove('abierto', 'fin');
  pintarContinuar();
  if (!desdeHistorial && history.state && history.state.reproductor) history.back();
}

audio.addEventListener('playing', () => { $('#play').classList.remove('cargando'); $('#play').classList.add('sonando'); });
audio.addEventListener('waiting', () => $('#play').classList.add('cargando'));
audio.addEventListener('pause', () => { $('#play').classList.remove('sonando', 'cargando'); guardarProgreso(true); });
audio.addEventListener('timeupdate', () => {
  if (!cargado) return;
  if (audio.duration) $('#barra div').style.width = (audio.currentTime / audio.duration * 100) + '%';
  const paso = audio.currentTime - ultimoT;
  ultimoT = audio.currentTime;
  if (paso > 0 && paso < 3) oido += paso;
  if (!contado && oido >= SEGUNDOS_PARA_CONTAR) { contado = true; contarEscucha(cargado.n); }
  guardarProgreso(false);
});
audio.addEventListener('ended', () => {
  const terminado = cargado && cargado.n;
  if (cargado) { borrarProgreso(cargado.n); cargado = null; }  // terminado: no se vuelve a guardar
  $('#barra div').style.width = '100%';
  const mia = peticion;
  setTimeout(() => { if (mia === peticion && reproductorAbierto()) mostrarFin(terminado); }, 1500);
});
audio.addEventListener('error', () => { if (cargado) { $('#play').classList.remove('cargando'); mostrarAviso(true); } });

for (const lista of ['#rejilla', '#favoritos', '#sugerencias']) {
  $(lista).addEventListener('click', e => {
    const b = e.target.closest('button[data-n]'); if (!b) return;
    if (!navigator.onLine && b.classList.contains('sin-guardar')) {   // sin WiFi y sin guardar: se menea y ya está
      b.classList.remove('no-puede'); void b.offsetWidth; b.classList.add('no-puede'); return;
    }
    abrir(b.dataset.n);
  });
}
$('#continuar').addEventListener('click', e => abrir(e.currentTarget.dataset.n));
$('#volver').addEventListener('click', () => cerrar(false));
$('#play').addEventListener('click', () => { if (!cargado) return; if (audio.paused) audio.play().catch(() => {}); else audio.pause(); });
$('#atras').addEventListener('click', () => { if (cargado) audio.currentTime = Math.max(0, audio.currentTime - 15); });
// Avanza 15 s, pero sin llegar al final: un toque de más no da el cuento por terminado
$('#adelante').addEventListener('click', () => {
  if (!cargado || !Number.isFinite(audio.duration)) return;
  audio.currentTime = Math.min(audio.duration - 2, audio.currentTime + 15);
});
window.addEventListener('popstate', () => { if (reproductorAbierto()) cerrar(true); mostrarVista(estadoFavoritos()); });
window.addEventListener('pagehide', () => guardarProgreso(true));
document.addEventListener('visibilitychange', () => { if (document.hidden) guardarProgreso(true); else guardarTodos(); });
function pintarRed() { document.body.classList.toggle('sin-red', !navigator.onLine); }
window.addEventListener('offline', pintarRed);
window.addEventListener('online', () => { pintarRed(); mandarVeces(); guardarTodos(); cargarCaratulasPendientes(); });
pintarRed();

function mostrarAviso(si) { $('#aviso').classList.toggle('visible', si); }
$('#reintentar').addEventListener('click', () => {
  mostrarAviso(false);
  if (actual && reproductorAbierto()) { soltarAudio(); abrir(actual.n); }
  else cargarCatalogo();
});

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => audio.play());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
leerGuardados().finally(cargarCatalogo);
