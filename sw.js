/*
 * Service worker de FieldTrack: permite instalar la app y usarla sin conexión
 * en obra. Los datos (planos, equipos, fotos) NO pasan por aquí: viven en
 * IndexedDB. Este archivo solo guarda la propia aplicación.
 *
 * Desde pci-v10 (2026-12-02 b) la app NO se actualiza sola: se queda la versión
 * guardada hasta que el usuario dice «Actualizar».
 * - Página (navegación): la guardada; si aún no hay, la de la red.
 * - Recursos con hash (assets/…): primero caché (nunca cambian de contenido).
 * - Resto (iconos, manifest): caché y se refresca en segundo plano.
 * - version.json y /__od/ (OneDrive del PC): siempre a la red.
 * - Un service worker nuevo espera hasta que la app le dice «activar»,
 *   salvo que sea el primero de esta dirección.
 *
 * Desde pci-v11 (2026-12-15):
 * - Guarda TODOS los recursos de la versión (lista en manifiesto.json), no solo
 *   los ya abiertos: así Informes, Excel, etc. funcionan sin conexión aunque no
 *   se hayan usado antes. Al actualizar borra los de la versión vieja (C2).
 * - Busca en caché sin mirar la cabecera Vary (C1): algunos servidores la ponen
 *   y entonces la página guardada no se encontraba sin conexión.
 * - Nunca guarda como recurso una página HTML (B4).
 */
const VERSION = 'pci-v11';
const CACHE_APP = `${VERSION}-app`;
const OPC = { ignoreVary: true };
const buscar = (req) => caches.match(req, OPC);

/** Lista de recursos (assets/…) de la versión publicada, o null si no hay manifiesto. */
async function recursosDeLaVersion() {
  try {
    const r = await fetch('./manifiesto.json', { cache: 'no-store' });
    if (!r.ok) return null;
    const m = await r.json();
    return Object.keys(m.archivos || {}).filter((k) => k.startsWith('assets/')).map((k) => new URL(k, self.registration.scope).href);
  } catch {
    return null;
  }
}

/** Guarda todos los recursos que falten. Si alguno falla, lanza (no se da la versión por buena). */
async function guardarRecursos(c, lista) {
  await Promise.all(
    lista.map(async (u) => {
      if (await c.match(u, OPC)) return;
      const r = await fetch(u, { cache: 'reload' });
      if (!r.ok || (r.headers.get('content-type') || '').includes('text/html')) throw new Error(`recurso ${u} ${r.status}`);
      await c.put(u, r);
    }),
  );
}

/** Quita de la caché los recursos que ya no son de esta versión. */
async function limpiarRecursos(c, lista) {
  const validos = new Set(lista);
  for (const req of await c.keys()) {
    if (new URL(req.url).pathname.includes('/assets/') && !validos.has(req.url)) await c.delete(req);
  }
}

const ESTATICOS = ['./manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './favicon-64.png', './logo-fieldtrack.webp', './fieldtrack-fondo.jpg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const c = await caches.open(CACHE_APP);
      // La página siempre fresca (sin la caché HTTP del navegador)
      const pagina = await fetch('./', { cache: 'reload' });
      if (!pagina.ok) throw new Error(`página ${pagina.status}`);
      await c.put('./', pagina);
      await Promise.all(ESTATICOS.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => undefined)));
      const lista = await recursosDeLaVersion();
      if (lista) {
        if (self.registration.active) await guardarRecursos(c, lista);
        // Primera vez en este equipo: si falla algún recurso no se pierde el modo sin
        // conexión entero (la página ya está); lo que falte se guarda al usarlo.
        else await guardarRecursos(c, lista).catch(() => undefined);
      }
      // Primera instalación: entra ya. Si ya había otra versión, espera al «Actualizar».
      if (!self.registration.active) await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((claves) => Promise.all(claves.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const d = event.data || {};
  const responder = (r) => event.ports && event.ports[0] && event.ports[0].postMessage(r);
  // La página avisa de los recursos que ha cargado (incluido el worker de pdf.js)
  if (Array.isArray(d.precache)) {
    event.waitUntil(
      caches.open(CACHE_APP).then((c) =>
        Promise.all(d.precache.map((u) => c.match(u, OPC).then((ya) => ya || c.add(u).catch(() => undefined)))),
      ),
    );
    return;
  }
  if (d.tipo === 'version') {
    responder({ version: VERSION });
    return;
  }
  if (d.tipo === 'activar') {
    event.waitUntil(self.skipWaiting().then(() => responder({ ok: true })));
    return;
  }
  // Cambia la página guardada por la de la red (solo si llega bien: sin conexión no se toca nada)
  if (d.tipo === 'renovar-pagina') {
    event.waitUntil(
      fetch('./', { cache: 'reload' })
        .then(async (r) => {
          if (!r.ok || !(r.headers.get('content-type') || '').includes('text/html')) throw new Error(String(r.status));
          const c = await caches.open(CACHE_APP);
          // Primero los recursos nuevos; la página solo cuando ya están todos
          const lista = await recursosDeLaVersion();
          if (lista) await guardarRecursos(c, lista);
          await c.put('./', r);
          if (lista) await limpiarRecursos(c, lista);
          responder({ ok: true });
        })
        .catch((e) => responder({ ok: false, error: String(e) })),
    );
  }
});

const guardarPagina = (r) => {
  // Solo una página buena de la propia app (no errores ni portales Wi-Fi)
  if (r.ok && r.type === 'basic' && (r.headers.get('content-type') || '').includes('text/html')) {
    const copia = r.clone();
    caches.open(CACHE_APP).then((c) => c.put('./', copia));
  }
  return r;
};

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/__od/') || url.pathname.endsWith('/version.json')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      buscar('./').then((guardada) => guardada || fetch(req).then(guardarPagina)),
    );
    return;
  }

  if (url.pathname.includes('/assets/')) {
    event.respondWith(
      buscar(req).then(
        (r) =>
          r ||
          fetch(req).then((resp) => {
            if (resp.ok && !(resp.headers.get('content-type') || '').includes('text/html')) {
              const copia = resp.clone();
              caches.open(CACHE_APP).then((c) => c.put(req, copia));
            }
            return resp;
          }),
      ),
    );
    return;
  }

  event.respondWith(
    buscar(req).then((enCache) => {
      const red = fetch(req)
        .then((resp) => {
          if (resp.ok) {
            const copia = resp.clone();
            caches.open(CACHE_APP).then((c) => c.put(req, copia));
          }
          return resp;
        })
        .catch(() => enCache || Response.error());
      return enCache || red;
    }),
  );
});
