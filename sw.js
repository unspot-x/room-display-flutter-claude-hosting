'use strict';
// UnSpot Display service worker (T-4.0.3): the legacy worker's rules (product/reference/kiosk-runtime.yaml SW-*,
// fe:src/js/service-worker/service-worker.js) with the port's changes:
//   DEV-D-29  cache names carry the build (`?v=` of this script, filled by web/flutter_bootstrap.js) and the
//             registration scope path: display-shell-<v>@<scope>, display-api-<v>@<scope> (T-XR6-03, #30). Activate
//             deletes only this app's caches at this scope (other builds), its former unscoped names
//             display-(shell|api)-<digits|dev> and the legacy exact names; never another app's caches.
//   DEV-D-30  the API cache is deleted at logout by the page (lib/platform/storage, offline_cache_web.dart).
//   DEV-D-122 a 5xx answer of the shell (navigation, build files) is served from the cache when a copy exists.
//   DEV-D-123 /api/auth/* (the real-time token) is never handled, so never stored.
//   DEV-D-151 only a 200 answer is stored.
//   DEV-D-156 build files incl. assets/config/config.json are network first in the shell cache (kept at logout).
//   DEV-D-229 install stores index.html and every boot file of precache.json (written by tools/web_shell.mjs at build
//             time) with the CanvasKit pair this engine loads, so the first run is ready for an offline start once
//             this worker is active (T-XR6-03, #27). No precache.json (a plain `flutter build web`): index.html only.
// Scripts and assets share one network-first route (legacy: scripts network first, assets stale-while-revalidate).
// Not handled (browser network): non-GET, cross-origin requests outside /api/ (hub stream, LED), paths outside the scope.
(function () {
    const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
    const SCOPE_PATH = new URL(self.registration.scope).pathname;
    const SHELL_CACHE = `display-shell-${VERSION}@${SCOPE_PATH}`;
    const API_CACHE = `display-api-${VERSION}@${SCOPE_PATH}`;
    const OWN = /^display-(shell|api)-[^@]+@(.*)$/; // group 2 = the scope path of the cache
    const FORMER_UNSCOPED = /^display-(shell|api)-(\d+|dev)$/; // names before T-XR6-03
    const LEGACY = ['static-3.17.16', 'assets-3.17.16', 'api-3.17.16']; // SW-VERSION: the legacy names never changed

    const scope = () => self.registration.scope;
    const indexUrl = () => new URL('index.html', scope()).href;
    const offline = () => new Response(JSON.stringify({ error: 'offline' }), {
        status: 503, statusText: 'Service Unavailable', headers: { 'Content-Type': 'application/json' },
    });

    /** True when cache `name` is this app's at this scope but not this build's, or a former / legacy name. */
    function isStale(name) {
        if (name === SHELL_CACHE || name === API_CACHE) return false;
        const own = OWN.exec(name);
        if (own) return own[2] === SCOPE_PATH;
        return FORMER_UNSCOPED.test(name) || LEGACY.includes(name);
    }

    /** The Flutter loader's CanvasKit choice: the chromium build when the engine has both V8 break iterators. */
    const chromiumEngine = () => typeof Intl !== 'undefined' && typeof Intl.v8BreakIterator !== 'undefined'
        && typeof Intl.Segmenter !== 'undefined';
    const isList = (l) => Array.isArray(l) && l.every((x) => typeof x === 'string' && x.length > 0);

    /** Boot files of a precache.json value for this engine; [] for a malformed value. */
    function bootFiles(m) {
        if (!m || typeof m !== 'object' || !isList(m.files) || !m.renderers || typeof m.renderers !== 'object') return [];
        const pair = chromiumEngine() ? m.renderers.chromium : m.renderers.default;
        if (!isList(m.renderers.chromium) || !isList(m.renderers.default) || pair.length === 0) return [];
        return [...m.files, ...pair];
    }

    async function precacheList() {
        try {
            const r = await fetch(new Request(new URL('precache.json', scope()).href, { cache: 'no-cache' }));
            if (r.status !== 200) return [];
            return bootFiles(await r.json());
        } catch (e) { return []; } // silent: no list = the T-4.0.3 behaviour (index.html only)
    }

    self.addEventListener('install', (event) => { // precache the shell; no skipWaiting (SW-UPDATE)
        event.waitUntil((async () => {
            const cache = await caches.open(SHELL_CACHE);
            await cache.add(new Request(indexUrl(), { cache: 'reload' }));
            const files = await precacheList();
            // one failing boot file rejects the install: the worker never claims a page it cannot start offline
            await Promise.all(files.map((f) => cache.add(new Request(new URL(f, scope()).href, { cache: 'no-cache' }))));
        })());
    });

    self.addEventListener('activate', (event) => {
        event.waitUntil((async () => {
            await self.clients.claim();
            const names = await caches.keys();
            await Promise.all(names.filter(isStale).map((n) => caches.delete(n)));
        })());
    });

    self.addEventListener('message', (event) => {
        if (event.data === 'SKIP_WAITING') self.skipWaiting();
    });

    /** Route of a request: ping | api | navigate | shell, or null (not handled). */
    function routeOf(request) {
        if (request.method !== 'GET') return null;
        const url = new URL(request.url);
        if (url.pathname.includes('/ping')) return 'ping';
        if (url.pathname.startsWith('/api/auth/')) return null;
        if (url.pathname.startsWith('/api/')) return 'api';
        if (request.mode === 'navigate') return 'navigate';
        if (url.origin === self.location.origin && url.href.startsWith(scope())) return 'shell';
        return null;
    }

    async function store(cacheName, request, response) {
        if (response.status !== 200) return;
        try {
            const cache = await caches.open(cacheName);
            await cache.put(request, response.clone());
        } catch (e) { /* storage full or refused: the live answer still goes to the page */ }
    }

    async function cached(cacheName, request) {
        try {
            const cache = await caches.open(cacheName);
            return await cache.match(request);
        } catch (e) { return undefined; }
    }

    async function api(request) {
        let fresh;
        try { fresh = await fetch(request); } catch (e) { return (await cached(API_CACHE, request)) || offline(); }
        await store(API_CACHE, request, fresh);
        return fresh;
    }

    async function navigate(request) {
        let fresh;
        try { fresh = await fetch(request); } catch (e) { return (await cached(SHELL_CACHE, indexUrl())) || Response.error(); }
        if (fresh.status >= 500) return (await cached(SHELL_CACHE, indexUrl())) || fresh;
        return fresh;
    }

    async function shell(request) {
        let fresh;
        try { fresh = await fetch(request); } catch (e) {
            const copy = await cached(SHELL_CACHE, request);
            if (copy) return copy;
            throw e;
        }
        if (fresh.status >= 500) return (await cached(SHELL_CACHE, request)) || fresh;
        await store(SHELL_CACHE, request, fresh);
        return fresh;
    }

    self.addEventListener('fetch', (event) => {
        const { request } = event;
        switch (routeOf(request)) {
            case 'ping': event.respondWith(fetch(request, { cache: 'no-store' })); return;
            case 'api': event.respondWith(api(request)); return;
            case 'navigate': event.respondWith(navigate(request)); return;
            case 'shell': event.respondWith(shell(request)); return;
            default:
        }
    });
})();
