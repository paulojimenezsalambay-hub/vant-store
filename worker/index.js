/**
 * Vant Store · Cloudflare Worker  (v3 — catálogo persistente)
 * =============================================================
 * Sirve el catálogo de Airtable a la web SIN llamar a Airtable en cada visita.
 *
 * Por qué: el plan gratis de Airtable permite ~1.000 peticiones/mes. En
 * noviembre de 2026 se agotaron y la web se quedó sin datos ni fotos.
 *
 * Cómo funciona:
 *   - El catálogo y las fotos se guardan en Cloudflare KV (VANT_DATOS).
 *   - Las visitas leen siempre de KV (+ memoria 60 s). Nunca de Airtable.
 *   - Cada 2 h (cron) se refresca desde Airtable: 2 peticiones (≈720/mes).
 *   - /refrescar?clave=… fuerza un refresco (máx. 1 cada 10 min).
 *   - Si Airtable falla, se sigue sirviendo la última copia buena.
 *   - Fotos: se descargan al refrescar y se sirven en /img/<ID>?v=<adjunto>,
 *     URL estable (las de Airtable caducan a las ~2 h).
 *
 * Seguridad (v2): catálogo solo con Origin autorizado, CORS con origen
 * validado, Vary: Origin, nosniff, límite aproximado 60 req/min/IP.
 *
 * Secrets: AIRTABLE_TOKEN, REFRESH_KEY
 * Bindings: VANT_DATOS (KV), LIMITADOR (rate limit)
 */

const AIRTABLE_BASE  = 'appkHx2y58OuG1UuF';
const AIRTABLE_TABLE = 'Productos_Ofertas';
const WORKER_URL     = 'https://vant-productos.paulojimenezsalambay.workers.dev';

const MEM_TTL_MS          = 60 * 1000;        /* catálogo en memoria */
const REFRESCO_MIN_MS     = 10 * 60 * 1000;   /* refresco manual: 1 cada 10 min */
const MAX_FOTOS_POR_PASO  = 40;               /* plan gratis: 50 subpeticiones */
const HOSTS_FOTOS = /(^|\.)airtableusercontent\.com$|^dl\.airtable\.com$/i;

/* Orígenes autorizados exactos */
const ALLOWED_ORIGINS = [
  'https://vant-store.com',
  'https://www.vant-store.com',
  'https://vant-store.pages.dev',
];

/* Patrones permitidos: deploy previews de Pages + dev local */
const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/[a-z0-9-]+\.vant-store\.pages\.dev$/i,
  /^http:\/\/localhost(:\d+)?$/i,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/i,
];

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  return ALLOWED_ORIGIN_PATTERNS.some(re => re.test(origin));
}

/* Catálogo en memoria de la instancia */
let MEM = { body: null, ts: 0, fecha: 0 };

export default {
  async fetch(request, env, ctx) {
    const origin  = request.headers.get('Origin') || '';
    const allowed = isAllowedOrigin(origin);
    const url     = new URL(request.url);

    /* ── CORS preflight ── */
    if (request.method === 'OPTIONS') {
      if (!allowed) return new Response(null, { status: 403 });
      return corsResponse(null, 204, 'text/plain', origin);
    }

    /* ── Solo GET ── */
    if (request.method !== 'GET') {
      return corsResponse('Method not allowed', 405, 'text/plain', origin);
    }

    /* ── Fotos públicas: /img/<ID_Producto>[?v=<adjunto>] (sin Origin) ── */
    const mImg = url.pathname.match(/^\/img\/([a-z0-9-]{1,40})(?:\.(?:jpg|jpeg|png|webp))?$/i);
    if (mImg) {
      try { return await servirImagen(mImg[1].toLowerCase(), request, env, ctx); }
      catch (e) { return new Response('Error', { status: 502, headers: { 'Cache-Control': 'no-store' } }); }
    }

    /* ── Refresco manual para el dueño: /refrescar?clave=… ── */
    if (url.pathname === '/refrescar') {
      return refrescoManual(url, env);
    }

    /* ── BLOQUEO: catálogo solo con Origin válido ── */
    if (!allowed) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' }
      });
    }

    /* ── LÍMITE: 60 peticiones/minuto por IP (aproximado) ── */
    if (env.LIMITADOR) {
      const ip = request.headers.get('CF-Connecting-IP') || 'sin-ip';
      const { success } = await env.LIMITADOR.limit({ key: ip });
      if (!success) {
        const r = corsResponse(JSON.stringify({ error: 'Demasiadas peticiones, inténtalo en un minuto' }),
          429, 'application/json', origin);
        r.headers.set('Retry-After', '60');
        return r;
      }
    }

    /* ── Catálogo: memoria → KV. Nunca Airtable desde una visita. ── */
    try {
      const ahora = Date.now();
      let estado = 'MEM';
      if (!MEM.body || ahora - MEM.ts > MEM_TTL_MS) {
        const { value, metadata } = await env.VANT_DATOS.getWithMetadata('catalogo');
        if (!value) {
          return corsResponse(JSON.stringify({ error: 'Catálogo aún no disponible' }), 503, 'application/json', origin);
        }
        MEM = { body: value, ts: ahora, fecha: (metadata && metadata.ts) || 0 };
        estado = 'KV';
      }
      const res = corsResponse(MEM.body, 200, 'application/json', origin);
      res.headers.set('X-Cache', estado);
      if (MEM.fecha) res.headers.set('X-Catalogo-Fecha', new Date(MEM.fecha).toISOString());
      return res;
    } catch (e) {
      return corsResponse(JSON.stringify({ error: 'Error interno', detail: String(e && e.message).slice(0, 200) }),
        500, 'application/json', origin);
    }
  },

  /* ── Cron: refresco desde Airtable cada 2 h ── */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refrescar(env, 'cron'));
  }
};

/* ============================================================
   REFRESCO DESDE AIRTABLE
   ============================================================ */

/* Lee Airtable, guarda las fotos nuevas en KV y publica el catálogo.
   Si Airtable falla, no toca la copia guardada. */
async function refrescar(env, origen) {
  const inicio = Date.now();
  let registros;
  try {
    registros = await leerAirtable(env);
  } catch (e) {
    const msg = e && e.airtableStatus ? `Airtable ${e.airtableStatus}: ${e.detail}` : String(e && e.message);
    await env.VANT_DATOS.put('estado', JSON.stringify({ ts: inicio, origen, ok: false, error: msg.slice(0, 300) }));
    return { ok: false, error: msg };
  }

  /* Índice de fotos ya guardadas: { ID_Producto: idAdjunto } */
  const indice = (await env.VANT_DATOS.get('imgs', 'json')) || {};
  let descargadas = 0, pendientes = 0;
  const productos = {};

  for (const record of registros) {
    const f  = record.fields || {};
    const id = String(f.ID_Producto || '').trim();
    if (!id || !/^[a-z0-9-]{1,40}$/i.test(id)) continue;
    const clave = id.toLowerCase();

    const adj = Array.isArray(f.Foto) && f.Foto[0] ? f.Foto[0] : null;
    let fotoUrl = null;
    if (adj) {
      if (indice[clave] !== adj.id) {
        /* Foto nueva o cambiada: descargar (con tope por paso) */
        const src = (adj.thumbnails && adj.thumbnails.large && adj.thumbnails.large.url) || adj.url;
        if (descargadas < MAX_FOTOS_POR_PASO && src && HOSTS_FOTOS.test(new URL(src).hostname)) {
          try {
            const r = await fetch(src);
            if (r.ok) {
              const tipo = r.headers.get('Content-Type') || 'image/png';
              await env.VANT_DATOS.put(`img:${clave}`, await r.arrayBuffer(), { metadata: { att: adj.id, tipo } });
              indice[clave] = adj.id;
            }
          } catch (_) {}
          descargadas++;
        } else {
          pendientes++;
        }
      }
      /* URL estable: con ?v si ya está guardada (caché larga), sin ella si aún no */
      fotoUrl = indice[clave] === adj.id
        ? `${WORKER_URL}/img/${clave}?v=${encodeURIComponent(adj.id)}`
        : `${WORKER_URL}/img/${clave}`;
    }

    productos[id] = {
      ID_Producto:      id,
      Nombre:           f.Nombre || '',
      Precio_Original:  Number(f.Precio_Original) || 0,
      Precio_Oferta:    Number(f.Precio_Oferta)   || 0,
      En_Oferta:        Boolean(f.En_Oferta),
      Etiqueta_Oferta:  f.Etiqueta_Oferta || '',
      Foto:             fotoUrl ? [{ id: adj.id, url: fotoUrl, thumbnails: { large: { url: fotoUrl } } }] : [],
      Stock_Disponible: Number(f.Stock_Disponible) || 0,
    };
  }

  const body = JSON.stringify(productos);
  await env.VANT_DATOS.put('imgs', JSON.stringify(indice));
  await env.VANT_DATOS.put('catalogo', body, { metadata: { ts: inicio, origen } });
  MEM = { body, ts: Date.now(), fecha: inicio };
  const res = { ts: inicio, origen, ok: true, productos: Object.keys(productos).length, fotosNuevas: descargadas, fotosPendientes: pendientes };
  await env.VANT_DATOS.put('estado', JSON.stringify(res));
  return res;
}

/* Lee todos los registros (2 peticiones para ~111 productos) */
async function leerAirtable(env) {
  if (!env.AIRTABLE_TOKEN) throw new Error('Falta AIRTABLE_TOKEN');
  let todos = [], offset = null;
  do {
    const u = new URL(`https://api.airtable.com/v0/${AIRTABLE_BASE}/${encodeURIComponent(AIRTABLE_TABLE)}`);
    u.searchParams.set('pageSize', '100');
    if (offset) u.searchParams.set('offset', offset);
    const res = await fetch(u.toString(), { headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}` } });
    if (!res.ok) {
      const err = new Error('Airtable');
      err.airtableStatus = res.status;
      err.detail = (await res.text()).slice(0, 200);
      throw err;
    }
    const data = await res.json();
    todos = todos.concat(data.records || []);
    offset = data.offset || null;
  } while (offset);
  return todos;
}

/* /refrescar?clave=… — para que el dueño publique cambios al momento */
async function refrescoManual(url, env) {
  const texto = (s, status = 200) => new Response(s, {
    status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
  if (!env.REFRESH_KEY || url.searchParams.get('clave') !== env.REFRESH_KEY) return texto('No encontrado', 404);

  const previo = await env.VANT_DATOS.get('estado', 'json');
  if (previo && previo.ok && Date.now() - previo.ts < REFRESCO_MIN_MS) {
    const min = Math.ceil((REFRESCO_MIN_MS - (Date.now() - previo.ts)) / 60000);
    return texto(`Ya se actualizó hace poco. Vuelve a intentarlo en ${min} min.\n(Así no se gasta el límite mensual de Airtable.)`);
  }
  const r = await refrescar(env, 'manual');
  if (!r.ok) return texto(`No se pudo leer Airtable. La web sigue mostrando la última copia guardada.\nDetalle: ${r.error}`, 502);
  return texto(`Catálogo actualizado: ${r.productos} productos.` +
    (r.fotosNuevas ? `\nFotos nuevas guardadas: ${r.fotosNuevas}.` : '') +
    (r.fotosPendientes ? `\nFotos pendientes (se guardan en el siguiente refresco): ${r.fotosPendientes}.` : '') +
    `\nLos cambios se ven en la web en 1-2 minutos.`);
}

/* ============================================================
   FOTOS
   ============================================================ */
async function servirImagen(id, request, env, ctx) {
  const cache = caches.default;
  const clave = new Request(request.url);
  const enCache = await cache.match(clave);
  if (enCache) return enCache;

  const { value, metadata } = await env.VANT_DATOS.getWithMetadata(`img:${id}`, 'arrayBuffer');
  if (!value) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'public, max-age=300' } });

  const versionada = new URL(request.url).searchParams.has('v');
  const res = new Response(value, {
    headers: {
      'Content-Type':                (metadata && metadata.tipo) || 'image/png',
      'Cache-Control':               versionada ? 'public, max-age=31536000, immutable' : 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options':      'nosniff',
    }
  });
  ctx.waitUntil(cache.put(clave, res.clone()).catch(() => {}));
  return res;
}

/**
 * Construye una respuesta con cabeceras CORS SEGURAS.
 * Devuelve el origen validado — NUNCA el comodín '*'.
 */
function corsResponse(body, status = 200, contentType = 'text/plain', origin = '') {
  const allowOrigin = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
  return new Response(body, {
    status,
    headers: {
      'Content-Type':                 contentType,
      'Access-Control-Allow-Origin':  allowOrigin,
      'Vary':                         'Origin',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Max-Age':       '86400',
      'Cache-Control':                'no-cache, no-store',
      'X-Content-Type-Options':       'nosniff',
    }
  });
}
