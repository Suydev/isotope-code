/* Isotope local-server PWA service worker.
   Placeholders are replaced by server.mjs when /sw.js is served. */
'use strict';

const APP_VERSION = '__ISOTOPE_APP_VERSION__';
const APP_SHA = '__ISOTOPE_APP_SHA__';
// Digest of VERSION + server.mjs mtime. Changes whenever a serve-time bundle
// patch is edited, which rotates both caches below. /assets/ is served
// cache-first, so without this a patch fix stays invisible until the user
// manually clears site data.
const BUILD_TOKEN = '__ISOTOPE_BUILD_TOKEN__';
const CACHE_PREFIX = 'isotope-local';
const CACHE_SUFFIX = APP_VERSION + '-' + APP_SHA.slice(0, 12) + '-' + BUILD_TOKEN;
const SHELL_CACHE = CACHE_PREFIX + '-shell-' + CACHE_SUFFIX;
const RUNTIME_CACHE = CACHE_PREFIX + '-runtime-' + CACHE_SUFFIX;

// CRITICAL: Only files needed for first paint. Everything else loads on demand.
const SHELL_URLS = [
  '/',
  '/index.html',
  '/offline.html',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192x192.png',
  '/icons/icon-512x512.png',
  '/icons/maskable-icon-512x512.png',
  '/auth-bridge.js',
  '/fonts/fonts.css',
  '/assets/index-LkPKl--4.css',
  '/assets/vendor-react-BWKHxYQy.js',
  '/assets/index-D1Y5F8Lk.js',
  '/assets/App-CQ9mV4wu.js',
];

// LAZY: Route-specific bundles cached on first navigation (not upfront)
const LAZY_CACHE_URLS = [
  '/assets/vendor-katex-ASjZcBK0.css',
  '/assets/vendor-katex-BSXZKQS3.js',
  '/assets/Dashboard-Dzf-IC_a.js',
  '/assets/Focus-B4gLsWoP.js',
  '/assets/Study-BXfkiHvM.js',
  '/assets/Tasks-CZU6K32u.js',
  '/assets/Community-CEnEgsrd.js',
  '/assets/communityApi-Ccw5N_9O.js',
  '/assets/vendor-router-C2sFoTjv.js',
  '/assets/vendor-query-BnZPC5Kk.js',
  '/assets/vendor-supabase-D_TSSuUW.js',
  '/assets/useAuthStore-Aw1au7RF.js',
  '/assets/useSyncStore-Di0wBMnH.js',
  '/assets/Onboarding-C0svxOgT.js',
  '/assets/Auth-D0Y8CB1f.js',
  '/assets/community-BTpNdnFf.css',
  '/boot-recovery.js',
  '/restore-and-launch.js',
  '/sync/backup-normalizer.js',
  '/sync/local-data-adapter.js',
  '/ux-setup.js',
  '/focus-bg-import.js',
  '/update-checker.js',
  '/pwa-local.js',
];

const RUNTIME_GLUE_PATHS = new Set([
  '/',
  '/index.html',
  '/auth-bridge.js',
  '/restore-and-launch.js',
  '/pwa-local.js',
  '/boot-recovery.js',
  '/ux-setup.js',
  '/focus-bg-import.js',
  '/update-checker.js',
  '/sw.js',
  '/manifest.webmanifest',
]);

const RUNTIME_PATCHED_ASSET_PATHS = new Set([
  '/assets/useAIStore-DRa7CkEN.js',
  '/assets/App-CQ9mV4wu.js',
  '/assets/Auth-D0Y8CB1f.js',
  '/assets/Focus-B4gLsWoP.js',
  '/assets/Onboarding-C0svxOgT.js',
  '/assets/SingleGroup-DU1IhoNK.js',
  '/assets/useLeaderboard-BpvH5FXA.js',
  '/assets/SettingsLayout-DkuooNHv.js',
  '/assets/useSyncStore-Di0wBMnH.js',
  '/assets/AppAccessGate-DzNuNpuU.js',
  '/assets/sessionSync-mloIEnTd.js',
  '/assets/useInvites-D9RLFwf8.js',
  '/assets/Community-CEnEgsrd.js',
  '/assets/communityApi-Ccw5N_9O.js',
  '/assets/CommunityHub-gANxZssO.js',
  '/assets/FocusStore-D5cRXSIr.js',
  '/assets/EventsCalendar-COHF8nOK.js',
  '/assets/usePWA-BOujtGOv.js',
  '/assets/Dashboard-Dzf-IC_a.js',
  '/assets/useAuthStore-Aw1au7RF.js',
  '/assets/marketing-core-DzcTqL0l.js',
  '/assets/index-D1Y5F8Lk.js',
  '/assets/Study-BXfkiHvM.js',
  '/assets/useNotificationStore-BTREori0.js',
  '/assets/CommunityVisuals-mHr4KGyg.js',
  '/assets/Analytics-B1QTymFp.js',
  '/assets/useCommunity-CBDFEeBe.js',
  '/assets/WelcomeTeaser-C6jfNmJc.js',
  '/assets/community-BTpNdnFf.css',
  '/assets/index-LkPKl--4.css',
]);

function isApiLike(url) {
  return url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/__admin/') ||
    url.pathname.startsWith('/__auth/') ||
    url.pathname.startsWith('/__supa/') ||
    url.pathname.startsWith('/__isotope/');
}

function isRuntimeGlue(url) {
  return RUNTIME_GLUE_PATHS.has(url.pathname) ||
    RUNTIME_PATCHED_ASSET_PATHS.has(url.pathname) ||
    url.pathname.startsWith('/sync/');
}

async function matchAcrossCaches(request, url) {
  for (const name of [RUNTIME_CACHE, SHELL_CACHE]) {
    let cache;
    try { cache = await caches.open(name); } catch (_) { continue; }
    try {
      const exact = await cache.match(request);
      if (exact) return exact;
    } catch (_) {}
    try {
      const pathOnly = await cache.match(new Request(url.pathname));
      if (pathOnly) return pathOnly;
    } catch (_) {}
  }
  return null;
}

async function cacheFirst(request, url) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await matchAcrossCaches(request, url);
  if (cached) return cached;
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 10000);
    const response = await fetch(request, { signal: controller.signal });
    clearTimeout(tid);
    if (response && response.ok) cache.put(request, response.clone());
    return response;
  } catch {}
  return new Response('Offline', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

async function networkFirstStatic(request, url) {
  const cache = await caches.open(RUNTIME_CACHE);
  try {
    const freshRequest = new Request(request.url, {
      method: 'GET',
      headers: request.headers,
      credentials: request.credentials,
      redirect: request.redirect,
      cache: 'no-store',
    });
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(freshRequest, { signal: controller.signal });
    clearTimeout(tid);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch {}
  const cached = await matchAcrossCaches(request, url);
  if (cached) return cached;
  return new Response('Offline', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

async function networkFirstNavigation(request) {
  const shell = await caches.open(SHELL_CACHE);
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 10000);
    const response = await fetch(request, { signal: controller.signal });
    clearTimeout(tid);
    if (response && response.ok) {
      await shell.put('/index.html', response.clone());
      return response;
    }
  } catch {}
  const cached = await shell.match('/index.html');
  if (cached) {
    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers: Object.fromEntries(
        [...cached.headers].filter(([k]) => k.toLowerCase() !== 'content-encoding')
      )
    });
  }
  // The current shell cache can be empty right after a service-worker update
  // whose precache did not land (flaky network, app backgrounded, slow cold
  // start). A previous version's shell cache is a far better fallback than
  // the emergency text: the shell it serves loads its assets network-first
  // and self-updates. Only give up when no cache anywhere has the shell.
  const anyShell = await caches.match('/index.html');
  if (anyShell) {
    return new Response(anyShell.body, {
      status: anyShell.status,
      statusText: anyShell.statusText,
      headers: Object.fromEntries(
        [...anyShell.headers].filter(([k]) => k.toLowerCase() !== 'content-encoding')
      )
    });
  }
  const offline = await caches.match('/offline.html');
  if (offline) return offline;
  return new Response('Isotope is offline and the app shell is not cached yet.', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // Precache the shell plus the lazy route list. Failures are tolerated:
    // stale hashed entries simply 404 and are skipped, while anything that
    // lands makes the app usable offline sooner.
    await Promise.allSettled(
      [...SHELL_URLS, ...LAZY_CACHE_URLS].map(async (url) => {
        try {
          const req = new Request(url, { cache: 'reload' });
          const resp = await fetch(req);
          if (resp.ok) await cache.put(url, resp);
        } catch (_) {}
      })
    );
    // Never activate a worker whose core shell did not land. If the precache
    // ran at a bad moment (offline, backgrounded, timed out), activating
    // anyway would delete the previous worker's good caches in activate()
    // and strand the user on the "app shell is not cached yet" text with no
    // way to recover offline. Failing the install keeps the old worker —
    // and its intact caches — in control; the browser retries the update
    // on a later visit.
    const coreShell = await cache.match('/index.html');
    const coreOffline = await cache.match('/offline.html');
    if (!coreShell || !coreOffline) {
      throw new Error('Isotope SW precache incomplete: core shell missing, keeping previous worker');
    }
    // Do NOT skipWaiting here. The app's update UI (Workbox client in the
    // usePWA bundle) only offers its "Update" button while a new worker sits
    // in the waiting state; activating immediately starved that flow, so the
    // button never appeared and the running app never updated. The worker
    // now waits: the button posts SKIP_WAITING (handled below), and a worker
    // nobody confirms still takes over once every tab is closed. A first
    // install has no incumbent worker, so it activates immediately anyway.
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Only retire the previous caches once this worker's shell cache is
    // proven populated. If it is somehow empty, the old caches stay as the
    // navigation fallback (networkFirstNavigation searches every cache)
    // instead of being deleted out from under the user.
    const shell = await caches.open(SHELL_CACHE);
    const shellReady = !!(await shell.match('/index.html'));
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => {
      if (shellReady && key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE && key !== RUNTIME_CACHE) {
        return caches.delete(key);
      }
      return Promise.resolve(false);
    }));
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) {
      try {
        client.postMessage({ type: 'ISOTOPE_SW_READY', version: APP_VERSION, sha: APP_SHA });
      } catch (e) {}
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'GET_VERSION') {
    event.source && event.source.postMessage({
      type: 'ISOTOPE_SW_VERSION',
      version: APP_VERSION,
      sha: APP_SHA,
      buildToken: BUILD_TOKEN,
    });
  }
  if (event.data && event.data.type === 'CLEAR_ISOTOPE_CACHES') {
    event.waitUntil((async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX)).map((key) => caches.delete(key)));
      event.source && event.source.postMessage({ type: 'ISOTOPE_CACHES_CLEARED' });
    })());
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  // Docs are static files with their own assets — the app SW must never
  // intercept them. A poisoned runtime-cache entry for /docs/assets/site.css
  // (fetched through this handler's network-first path during a deploy
  // window) left every docs page unstyled while the origin served the file
  // fine; the app's refresh modal then masked the real failure. Let the
  // browser fetch docs pages and assets natively.
  if (url.pathname === '/docs' || url.pathname.startsWith('/docs/')) return;
  if (url.pathname === '/api/version' || url.pathname === '/api/health') {
    event.respondWith((async () => {
      try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 5000);
        const fresh = await fetch(new Request(request.url, { cache: 'no-store', headers: request.headers, signal: controller.signal }));
        clearTimeout(tid);
        if (fresh && fresh.ok) {
          const cache = await caches.open(RUNTIME_CACHE);
          cache.put(request, fresh.clone());
          return fresh;
        }
      } catch (_) {}
      const cached = await matchAcrossCaches(request, url);
      if (cached) return cached;
      return new Response(JSON.stringify({ version: APP_VERSION, sha: APP_SHA, offline: true }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    })());
    return;
  }
  if (url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/__admin/') ||
      url.pathname.startsWith('/__auth/') ||
      url.pathname.startsWith('/__supa/') ||
      url.pathname.startsWith('/__isotope/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  // Versioned build output, fonts, and icons are content-addressed — cache
  // them the first time they are fetched so every previously visited route
  // keeps working offline. Do not gate on a hardcoded hash list: any chunk
  // missing from such a list would bypass the SW and fail raw-network when
  // the device is offline.
  if (url.pathname.startsWith('/assets/') ||
      url.pathname.startsWith('/fonts/') ||
      url.pathname.startsWith('/icons/')) {
    event.respondWith(cacheFirst(request, url));
    return;
  }

  // Runtime glue and any other same-origin static file: prefer fresh from the
  // local server, fall back to cache when it cannot be reached.
  event.respondWith(networkFirstStatic(request, url));
});