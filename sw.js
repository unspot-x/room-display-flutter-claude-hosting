'use strict';
// UnSpot Display service worker (T-4.0.3): the legacy worker's rules (product/reference/kiosk-runtime.yaml SW-*,
// fe:src/js/service-worker/service-worker.js) with the port's changes:
//   DEV-D-29  cache names carry the build (`?v=` of this script, filled by web/flutter_bootstrap.js); activate deletes
//             the caches of other builds and the legacy static-/assets-/api-3.17.16.
//   DEV-D-30  the API cache is deleted at logout by the page (lib/platform/storage, offline_cache_web.dart).
//   DEV-D-122 a 5xx answer of the shell (navigation, build files) is served from the cache when a copy exists.
//   DEV-D-123 /api/auth/* (the real-time token) is never handled, so never stored.
//   DEV-D-151 only a 200 answer is stored.
//   DEV-D-156 build files incl. assets/config/config.json are network first in the shell cache (kept at logout).
// Scripts and assets share one network-first route (legacy: scripts network first, assets stale-while-revalidate).
// Not handled (browser network): non-GET, cross-origin requests outside /api/ (hub stream, LED), paths outside the scope.
(function () {
    const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
    const SHELL_CACHE = `display-shell-${VERSION}`;
    const API_CACHE = `display-api-${VERSION}`;
    const OWN_OR_LEGACY = /^(display-(shell|api)-|static-|assets-|api-)/;

    const scope = () => self.registration.scope;
    const indexUrl = () => new URL('index.html', scope()).href;
    const offline = () => new Response(JSON.stringify({ error: 'offline' }), {
        status: 503, statusText: 'Service Unavailable', headers: { 'Content-Type': 'application/json' },
    });

    self.addEventListener('install', (event) => { // precache the shell; no skipWaiting (SW-UPDATE)
        event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.add(new Request(indexUrl(), { cache: 'reload' }))));
    });

    self.addEventListener('activate', (event) => {
        event.waitUntil((async () => {
            await self.clients.claim();
            const names = await caches.keys();
            await Promise.all(names
                .filter((n) => OWN_OR_LEGACY.test(n) && n !== SHELL_CACHE && n !== API_CACHE)
                .map((n) => caches.delete(n)));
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
