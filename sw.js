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
 */
const VERSION = 'pci-v10';
const CACHE_APP = `${VERSION}-app`;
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
        Promise.all(d.precache.map((u) => c.match(u).then((ya) => ya || c.add(u).catch(() => undefined)))),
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
          await (await caches.open(CACHE_APP)).put('./', r);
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
      caches.match('./').then((guardada) => guardada || fetch(req).then(guardarPagina)),
    );
    return;
  }

  if (url.pathname.includes('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (r) =>
          r ||
          fetch(req).then((resp) => {
            if (resp.ok) {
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
    caches.match(req).then((enCache) => {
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
