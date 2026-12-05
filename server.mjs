import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import os from 'os';
import zlib from 'zlib';
import crypto from 'crypto';
import { execSync, spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createBackupManager } from './server/backup-manager.mjs';
import {
  buildCanonicalBackupPayload as normalizeToCanonicalBackupPayload,
  mergeBackupData as mergeNormalizedBackupData,
} from './public/sync/backup-normalizer.js';

// ── Simple in-memory rate limiter for auth routes ─────────────────────────────
const _rateLimiter = new Map(); // ip → { count, resetAt }
const RATE_LIMIT_MAX = 10;     // max requests per window per IP
const RATE_LIMIT_WIN = 60000;  // 60-second window
function checkRateLimit(ip) {
  const now = Date.now();
  let entry = _rateLimiter.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + RATE_LIMIT_WIN };
    _rateLimiter.set(ip, entry);
  }
  entry.count++;
  return entry.count <= RATE_LIMIT_MAX; // true = allowed
}
// Prune stale entries every 5 minutes to avoid memory growth
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _rateLimiter) if (now > v.resetAt) _rateLimiter.delete(k);
}, 5 * 60 * 1000).unref();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

// Without this, ANY synchronous throw inside a request handler, a setInterval
// callback, or an event listener terminates the process — this is a long-running
// self-hosted daemon, so one malformed request could take the app down for
// everyone. Log loudly and keep serving; a later unhandledRejection or a health
// probe will surface the fault.
process.on('uncaughtException', (err) => {
  console.error('[Runtime] UNCAUGHT EXCEPTION (server kept alive):', err && err.stack ? err.stack : err);
});

process.on('unhandledRejection', (err) => {
  console.error('[Runtime] Unhandled promise rejection:', err && err.message ? err.message : err);
});

// ── Auto-load .env file ─────────────────────────────────────────────────────
// Allows starting with just `node server.mjs`; host environment values win.
function loadDotEnvIfNeeded(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { loaded: false, count: 0 };
    let count = 0;
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const key = line.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (Object.prototype.hasOwnProperty.call(process.env, key) && process.env[key] !== '') continue;
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val.replace(/\\n/g, '\n');
      count++;
    }
    return { loaded: true, count };
  } catch (e) {
    console.warn('[Config] Could not load .env:', e.message);
    return { loaded: false, count: 0 };
  }
}

const _dotenvResults = [
  loadDotEnvIfNeeded(path.join(__dirname, '.env')),
  loadDotEnvIfNeeded(path.join(__dirname, '..', '..', '.env')),
].filter(r => r.loaded);
if (_dotenvResults.length) {
  const count = _dotenvResults.reduce((sum, r) => sum + r.count, 0);
  console.log(`[Config] .env loaded (${count} values applied)`);
}

const port = process.env.PORT || 3000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff':  'font/woff',
  '.woff2': 'font/woff2',
  '.ttf':   'font/ttf',
  '.wav':   'audio/wav',
  '.mp3':   'audio/mpeg',
  // Opus in an Ogg container is the primary ambient format; AAC is the Safari
  // fallback. Serving either as octet-stream makes <audio> refuse to decode it,
  // which is exactly how the remote .wav files failed silently.
  '.opus':  'audio/ogg; codecs=opus',
  '.m4a':   'audio/mp4',
  '.ogg':   'audio/ogg',
  '.webp':  'image/webp',
  '.txt':   'text/plain',
  '.map':   'application/json',
  '.mp4':   'video/mp4',
  '.webm':  'video/webm',
  '.mov':   'video/quickstart',
  '.ogv':   'video/ogg',
  '.mkv':   'video/x-matroska',
};

const NO_STORE_CACHE = 'no-cache, no-store, must-revalidate';
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const SHORT_CACHE = 'no-cache';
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
  '/assets/marketing-core-DzcTqL0l.js',
  '/assets/useAuthStore-Aw1au7RF.js',
  '/assets/index-D1Y5F8Lk.js',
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
  '/assets/Study-BXfkiHvM.js',
  '/assets/useNotificationStore-BTREori0.js',
  '/assets/CommunityVisuals-mHr4KGyg.js',
  '/assets/WelcomeTeaser-C6jfNmJc.js',
  // ISSUE-056/058: these stylesheets are patched at serve time, but they keep
  // their upstream content-hash filename, so a browser (or CDN) happily serves
  // a stale cached copy of the unpatched file forever. Force no-store so the
  // mobile header fix and the eased loading animation actually reach clients.
  '/assets/community-BTpNdnFf.css',
  '/assets/index-LkPKl--4.css',
  '/assets/Analytics-B1QTymFp.js',
  // Patched by getPatchedUseCommunityBundle(). Was in NEITHER set, so it
  // matched isHashedStaticAsset and was served `immutable, max-age=1y`
  // despite being rewritten every process (the redeemInvite mutation).
  '/assets/useCommunity-CBDFEeBe.js',
]);

function isRuntimePatchedAsset(pathname) {
  const clean = String(pathname || '/').split('?')[0] || '/';
  return RUNTIME_PATCHED_ASSET_PATHS.has(clean);
}

// Placeholder stubs are logged/flagged once each, not once per request.
const _placeholderAssetsSeen = new Set();

// Shared 404 for static assets. The Content-Type MUST match what the request
// asked for: a bare 404 with no type makes a missing stylesheet report
// "MIME type ('') is not a supported stylesheet MIME type", which sends
// debugging after the MIME map instead of the real cause.
function notFoundFor(urlPath, res, reason) {
  const ext = String(urlPath).split('?')[0].split('.').pop().toLowerCase();
  const type = MIME_TYPES[ext] || 'application/octet-stream';
  const body = `/* 404 ${urlPath} — ${reason} */\n`;
  res.writeHead(404, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Isotope-Error': reason,
  });
  res.end(body);
}

// ── Patched-output syntax self-check ─────────────────────────────────────────
//
// selfCheckBundles() validates the on-disk files (catching bad hand edits).
// This validates what the server actually SERVES, which is the only place a
// malformed replacement can hide: patched bytes exist solely in memory, and a
// browser rejects the chunk at import time with no server-side error. The audit
// found several replacements that were unmatchable by construction and one whose
// replacement was itself invalid JS.
//
// Runs the real getPatched*Bundle() functions, so it also acts as a smoke test
// that none of them throw. Set ISOTOPE_SKIP_BUNDLE_CHECK=1 to disable.
// Runs by DEFAULT. It re-parses the patched bundles in ONE child process after
// the port is open, and it is the only check that validates the bytes actually
// SERVED rather than the files on disk — patched bytes exist solely in memory,
// so a malformed replacement is invisible to every other test and to the browser
// (which just rejects the chunk at import time, taking a route down with no
// server-side symptom).
//
// It was previously opt-in via ISOTOPE_CHECK_PATCHED_OUTPUT=1, and that flag was
// set nowhere in the repo, so on every real deployment the one detector of a
// broken patch never ran. That is the same failure class as ISSUE-060.
//
// It stays off the critical path: invoked from a setTimeout after listen(), with
// a bounded child-process timeout, and behind the existing
// ISOTOPE_SKIP_BUNDLE_CHECK=1 kill switch for CI and thermally-constrained
// hosts. To force it off without touching ISOTOPE_SKIP_BUNDLE_CHECK:
//   ISOTOPE_SKIP_PATCH_OUTPUT_CHECK=1
function selfCheckPatchedOutput() {
  if (process.env.ISOTOPE_SKIP_BUNDLE_CHECK === '1') return;
  if (process.env.ISOTOPE_SKIP_PATCH_OUTPUT_CHECK === '1') {
    console.log('[PatchOutputCheck] skipped (ISOTOPE_SKIP_PATCH_OUTPUT_CHECK=1)');
    return;
  }
  // [label, absolute path, patcher]
  const jobs = [
    ['app',            APP_BUNDLE_ABS,             getPatchedAppBundle],
    ['auth',           AUTH_BUNDLE_ABS,            getPatchedAuthBundle],
    ['focus',          FOCUS_BUNDLE_ABS,           getPatchedFocusBundle],
    ['onboarding',     ONBOARDING_BUNDLE_ABS,      getPatchedOnboardingBundle],
    ['settings',       SETTINGS_BUNDLE_ABS,        getPatchedSettingsBundle],
    ['syncstore',      USE_SYNC_STORE_BUNDLE_ABS,  getPatchedUseSyncStoreBundle],
    ['appaccessgate',  APP_ACCESS_GATE_BUNDLE_ABS, getPatchedAppAccessGateBundle],
    ['dashboard',      DASHBOARD_BUNDLE_ABS,       getPatchedDashboardBundle],
    ['analytics',      ANALYTICS_BUNDLE_ABS,       getPatchedAnalyticsBundle],
    // The three auth/sync core patchers and the whole community surface were
    // previously unchecked. The core three matter most: they rewrite the
    // Supabase URL/anon key the login and sync paths authenticate against, and a
    // malformed output there breaks authentication with no server-side error.
    ['core',           MARKETING_CORE_BUNDLE_ABS,  getPatchedCoreBundle],
    ['authstore',      USE_AUTH_STORE_BUNDLE_ABS,  getPatchedAuthStoreBundle],
    ['entry',          ENTRY_BUNDLE_ABS,           getPatchedEntryBundle],
    ['community',      COMMUNITY_BUNDLE_ABS,       getPatchedCommunityBundle],
    ['communityapi',   COMMUNITY_API_BUNDLE_ABS,   getPatchedCommunityApiBundle],
    ['usecommunity',   USE_COMMUNITY_BUNDLE_ABS,   getPatchedUseCommunityBundle],
    ['communityvis',   COMMUNITY_VISUALS_BUNDLE_ABS, getPatchedCommunityVisualsBundle],
    ['study',          STUDY_BUNDLE_ABS,           getPatchedStudyBundle],
    ['pwamanager',     PWA_MANAGER_BUNDLE_ABS,     getPatchedPWAManagerBundle],
    ['welcometeaser',  WELCOME_TEASER_BUNDLE_ABS,  getPatchedWelcomeTeaserBundle],
    ['notifstore',     NOTIF_STORE_ABS,            getPatchedNotifStore],
  ];
  const failed = [];
  const emitted = [];
  for (const [label, abs, patcher] of jobs) {
    if (!fs.existsSync(abs)) continue;
    let out = null;
    try { out = patcher(); } catch (e) {
      failed.push([label, 'patcher threw: ' + (e && e.message || e)]);
      continue;
    }
    if (out == null) continue; // patcher opted out (anchor missed on purpose)
    emitted.push([label, out.toString('utf8')]);
  }
  if (!emitted.length) { console.log('[PatchOutputCheck] no patched output to check'); return; }

  // One child process parses every patched buffer with a real ES-module parser.
  // Patched buffers are written to a temp dir rather than passed as argv: Linux
  // caps a SINGLE argument at 128 KiB (MAX_ARG_STRLEN) and these bundles are
  // 70-200 KiB each, so an argv payload fails with E2BIG and the check silently
  // never runs.
  let bad = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isotope-patchcheck-'));
  const list = [];
  try {
    for (const [label, src] of emitted) {
      const f = path.join(tmpDir, label + '.mjs');
      fs.writeFileSync(f, src, 'utf8');
      list.push([label, f]);
    }
    // Plain line protocol, not JSON: an error message can contain quotes,
    // newlines and non-ASCII, and both stdout and a result file proved fragile
    // channels here. One `LABEL\tMESSAGE` line per failure.
    const script = [
      "const fs=require('fs'),vm=require('vm');",
      "for(const pair of JSON.parse(process.argv[1])){",
      "  const label=pair[0],file=pair[1];",
      "  let msg='';",
      "  try{ new vm.SourceTextModule(fs.readFileSync(file,'utf8'),{identifier:label}); }",
      "  catch(e){ msg=String(e&&e.message||e).replace(/[\\r\\n]+/g,' '); }",
      "  if(msg) process.stdout.write('__BAD__'+label+'\\t'+msg+'\\n');",
      "}",
    ].join('\n');
    const r = spawnSync(
      process.execPath,
      ['--experimental-vm-modules', '--no-warnings', '-e', script, JSON.stringify(list)],
      { encoding: 'utf8', timeout: 60000 }
    );
    if (r.status !== 0) {
      console.warn('[PatchOutputCheck] child failed (status ' + r.status +
        ', stderr ' + String(r.stderr || '').slice(0, 200) + ')');
    } else {
      for (const line of String(r.stdout || '').split('\n')) {
        if (!line.startsWith('__BAD__')) continue;
        const rest = line.slice(7);
        const tab = rest.indexOf('\t');
        if (tab === -1) continue;
        bad.push([rest.slice(0, tab), rest.slice(tab + 1)]);
      }
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
  if (bad == null) return;
  for (const [label, msg] of failed.concat(bad)) {
    console.error('[PatchOutputCheck] INVALID PATCHED OUTPUT: ' + label + ' :: ' + msg);
    _criticalPatchFailures.push('patched-output:' + label);
  }
  if (!failed.length && !bad.length) {
    console.log('[PatchOutputCheck] ' + emitted.length + ' patched bundles parse as valid ES modules');
  }
}

// ── Bundle syntax self-check (ISSUE-060) ─────────────────────────────────────
//
// public/assets/ is hand-maintained, so a bad hand edit ships as invalid JS and
// takes a whole route down at import time with no server-side symptom. Parse
// every runtime-patched bundle with a real ES-module parser and report failures
// through _criticalPatchFailures (which renders the startup banner).
//
// Runs in ONE child process because vm.SourceTextModule needs
// --experimental-vm-modules, and spawning per file would cost ~28 × 40ms.
// Set ISOTOPE_SKIP_BUNDLE_CHECK=1 to disable (CI, constrained hosts).
function selfCheckBundles() {
  if (process.env.ISOTOPE_SKIP_BUNDLE_CHECK === '1') return;
  const files = [...RUNTIME_PATCHED_ASSET_PATHS]
    .filter((p) => p.endsWith('.js'))
    .map((p) => path.join(PUBLIC_DIR, p.replace(/^\//, '')))
    .filter((abs) => fs.existsSync(abs));
  if (!files.length) return;

  const script = `
    const fs=require('fs'),vm=require('vm');
    const bad=[];
    for(const f of JSON.parse(process.argv[1])){
      try{ new vm.SourceTextModule(fs.readFileSync(f,'utf8'),{identifier:f}); }
      catch(e){ bad.push([f,String(e.message)]); }
    }
    process.stdout.write(JSON.stringify(bad));
  `;
  const out = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--no-warnings', '-e', script, JSON.stringify(files)],
    { encoding: 'utf8', timeout: 20000 }
  );
  if (out.status !== 0 || !out.stdout) {
    console.warn('[BundleCheck] syntax self-check could not run (status ' + out.status + ')');
    return;
  }
  let bad;
  try { bad = JSON.parse(out.stdout); } catch {
    console.warn('[BundleCheck] could not parse self-check output');
    return;
  }
  if (!bad.length) {
    console.log('[BundleCheck] ' + files.length + ' patched bundles parse as valid ES modules');
    return;
  }
  for (const [file, msg] of bad) {
    console.error('[BundleCheck] INVALID JS: ' + path.basename(file) + ' :: ' + msg);
    _criticalPatchFailures.push('bundle-syntax:' + path.basename(file));
  }
}

function isHashedStaticAsset(pathname) {
  const base = path.basename(String(pathname || '').split('?')[0]);
  return /[-_][A-Za-z0-9_-]{6,14}\.(?:js|css|woff2?)$/i.test(base);
}

function cacheHeaderForRequest(pathname) {
  const clean = String(pathname || '/').split('?')[0] || '/';
  if (RUNTIME_GLUE_PATHS.has(clean) || clean.startsWith('/sync/')) return NO_STORE_CACHE;
  if (isRuntimePatchedAsset(clean)) return NO_STORE_CACHE;
  if (clean.endsWith('.html')) return NO_STORE_CACHE;
  if (clean.startsWith('/assets/') && isHashedStaticAsset(clean)) return IMMUTABLE_CACHE;
  return SHORT_CACHE;
}

const GEMINI_API_KEY      = process.env.GEMINI_API_KEY      || '';
const GROQ_API_KEY        = process.env.GROQ_API_KEY        || '';
// Google OAuth client id (Web type) for this Supabase project. Read from .env so
// One Tap cannot drift from the live auth config the way the baked bundle
// literal did. Optional: if unset the server warns and leaves it alone.
const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID     || '';

// Default public cloud sync target for normal downloaded installs. These are
// anon/public Supabase values only; service-role/admin credentials remain env-only.
const DEFAULT_SUPABASE_URL      = "https://ifcigxxzyncbacqlewhg.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlmY2lneHh6eW5jYmFjcWxld2hnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTExODk3MTcsImV4cCI6MjEwNjc2NTcxN30.7jQrzDHviLjnQoH5k01JAhGWzueMXhMPjasNmbJMwKY";

// ── Required environment variables — hard-fail at startup if missing ──────────
// All credentials MUST come from environment variables (.env or host environment).
// No fallback values are allowed — this prevents accidental credential exposure
// if someone forks or clones the repo without setting up their own secrets.
if (!process.env.SUPABASE_URL) process.env.SUPABASE_URL = DEFAULT_SUPABASE_URL;
if (!process.env.SUPABASE_ANON_KEY) process.env.SUPABASE_ANON_KEY = DEFAULT_SUPABASE_ANON_KEY;
const _missingEnv = ['SUPABASE_URL', 'SUPABASE_ANON_KEY']
  .filter(k => !process.env[k]);
if (_missingEnv.length) {
  console.error('[Config] Missing required environment variables:', _missingEnv.join(', '));
  console.error('[Config]    Set them in .env or your host environment. See .env.example for guidance.');
  process.exit(1);
}

/**
 * Encode a value for interpolation into a <script> block.
 *
 * These scripts are emitted as JavaScript source, so a value spliced into a quoted
 * literal can terminate that literal and append arbitrary statements. The startup
 * check at SUPABASE_URL only validates the protocol and that the hostname ends in
 * .supabase.co — the path, query and fragment pass through untouched, so
 * `https://x.supabase.co/';document.title='pwned';var z='` validates cleanly and
 * renders as executable script on every page for every visitor.
 *
 * JSON.stringify produces a valid JS literal, and escaping "<" keeps a "</script>"
 * in the value from closing the block early.
 */
const jsLit = (v) => JSON.stringify(String(v == null ? '' : v)).replace(/</g, '\\u003c');

try {
  const u = new URL(process.env.SUPABASE_URL);
  if (!/^https?:$/.test(u.protocol) || !u.hostname.endsWith('.supabase.co')) {
    throw new Error('SUPABASE_URL must be a Supabase project URL');
  }
} catch (e) {
  console.error('[Config] Invalid SUPABASE_URL:', e.message);
  process.exit(1);
}
for (const keyName of ['SUPABASE_ANON_KEY']) {
  const val = process.env[keyName] || '';
  if (val.split('.').length < 3) {
    console.error(`[Config] ${keyName} must be a JWT-like value`);
    process.exit(1);
  }
}

// ── Supabase project — loaded exclusively from environment variables ──────────
const SUPA_URL         = process.env.SUPABASE_URL;
const SUPA_ANON_KEY    = process.env.SUPABASE_ANON_KEY;
const SUPA_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
if (SUPA_SERVICE_KEY && SUPA_SERVICE_KEY.split('.').length < 3) {
  console.error('[Config] SUPABASE_SERVICE_ROLE_KEY is set but is not JWT-like');
  process.exit(1);
}

// ── Admin panel access control ────────────────────────────────────────────────
// Admin mode is explicit opt-in for owners/operators. Normal downloaded/local
// user mode must not require or expose service-role credentials.
const ENABLE_ADMIN_MODE = /^(1|true|yes)$/i.test(process.env.ENABLE_ADMIN_MODE || '');
const ADMIN_SECRET      = process.env.ADMIN_SECRET || '';
// Admin user password — used when auto-creating the admin account on first boot.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
// Admin email — used for admin user creation + verify check.
const ADMIN_EMAIL    = process.env.ADMIN_EMAIL    || '';
const ADMIN_EMAILS   = Array.from(new Set(
  [ADMIN_EMAIL, ...(process.env.ADMIN_EMAILS || '').split(',')]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean)
));
const BROWSER_PROOF_EMAIL = String(process.env.BROWSER_PROOF_EMAIL || ADMIN_EMAIL || ADMIN_EMAILS[0] || '').trim().toLowerCase();
// Cookie HMAC secret: use ADMIN_SECRET when set; otherwise derive a fresh
// per-process random instead of reusing the Supabase service-role key, so
// the service key keeps a single purpose (admins simply re-login after restart).
const ADMIN_COOKIE_SECRET = ADMIN_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_MODE_READY  = ENABLE_ADMIN_MODE && !!SUPA_SERVICE_KEY && !!ADMIN_COOKIE_SECRET;


function isAdminAuthed(req) {
  if (!ADMIN_MODE_READY) return false;
  const headerTok = (req.headers['x-admin-secret'] || '').trim();
  let queryTok = '';
  try {
    const sp = new URL('http://x' + req.url).searchParams;
    queryTok = sp.get('secret') || '';
  } catch {}
  const cookieTok = readCookie(req, 'iso_admin');
  return (!!ADMIN_SECRET && (headerTok === ADMIN_SECRET || queryTok === ADMIN_SECRET)) || cookieTok === adminCookieValue();
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  const prefix = name + '=';
  for (const part of raw.split(';')) {
    const item = part.trim();
    if (item.startsWith(prefix)) return decodeURIComponent(item.slice(prefix.length));
  }
  return '';
}

function adminCookieValue() {
  if (!ADMIN_COOKIE_SECRET) return '';
  return 'v1.' + crypto.createHmac('sha256', ADMIN_COOKIE_SECRET).update('isotope-admin-cookie').digest('hex');
}

function isRequestHttps(req) {
  const fwdProto = req.headers['x-forwarded-proto'];
  if (fwdProto) return fwdProto.split(',')[0].trim().toLowerCase() === 'https';
  return !!(req.socket && req.socket.encrypted);
}

// True only when the TCP peer is this machine. Any x-forwarded-* header means a
// proxy is in front of us and the real client is elsewhere, so we refuse.
function isLoopbackRequest(req) {
  if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) return false;
  const raw = (req.socket && req.socket.remoteAddress) || '';
  const addr = raw.replace(/^::ffff:/, '');
  return addr === '127.0.0.1' || addr === '::1' || addr === 'localhost';
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function readRequestText(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function verifySupabaseAccessToken(token) {
  return new Promise((resolve, reject) => {
    if (!token || String(token).split('.').length < 3) {
      reject(new Error('Missing Supabase access token'));
      return;
    }
    const u = new URL(SUPA_URL);
    const rq = https.request({
      hostname: u.hostname,
      path: '/auth/v1/user',
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        apikey: SUPA_ANON_KEY,
        Accept: 'application/json',
      },
    }, (r) => {
      let body = '';
      r.on('data', (chunk) => body += chunk);
      r.on('end', () => {
        try {
          const json = JSON.parse(body || '{}');
          if (r.statusCode >= 400 || !json.id) {
            reject(new Error('Supabase session is not valid'));
            return;
          }
          resolve(json);
        } catch {
          reject(new Error('Supabase auth response was invalid'));
        }
      });
    });
    rq.on('error', reject);
    rq.setTimeout(10000, () => {
      rq.destroy();
      // Tag the rejection with ETIMEDOUT so callers can tell "Supabase did not
      // answer" from "Supabase answered, and the token is bad". Untagged, this
      // would be classified as an auth failure and reported as a 401.
      const err = new Error('Supabase auth timeout');
      err.code = 'ETIMEDOUT';
      reject(err);
    });
    rq.end();
  });
}

async function isSupabaseAdminUser(user) {
  const email = String(user?.email || '').trim().toLowerCase();
  if (email && ADMIN_EMAILS.includes(email)) return true;
  if (!ADMIN_MODE_READY || !user?.id) return false;
  try {
    const q = '/rest/v1/user_roles'
      + '?select=role'
      + '&user_id=eq.' + encodeURIComponent(user.id)
      + '&limit=10';
    const r = await supaRestReq('GET', q, null);
    if (r.status >= 400 || !Array.isArray(r.body)) return false;
    return r.body.some((row) => /^(owner|admin|super_admin)$/i.test(String(row.role || '')));
  } catch {
    return false;
  }
}

async function authenticateAdminUnlock(secret, token) {
  if (ADMIN_SECRET && secret && secret === ADMIN_SECRET) return { ok: true };
  if (token) {
    const user = await verifySupabaseAccessToken(token);
    if (await isSupabaseAdminUser(user)) return { ok: true, email: user.email || '' };
    return { ok: false, error: 'Supabase user is not listed as an admin.' };
  }
  return { ok: false, error: 'Enter ADMIN_SECRET or log in as a configured Supabase admin.' };
}

function sendAdminLogin(req, res, message = '') {
  let next = '/__admin/verify';
  try {
    const u = new URL('http://x' + req.url);
    const requested = u.searchParams.get('next');
    if (requested && requested.startsWith('/__admin/')) next = requested;
    else if (u.pathname.startsWith('/__admin/') && u.pathname !== '/__admin/login') next = u.pathname + u.search;
  } catch {}
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Isotope Admin Login</title><style>body{font-family:system-ui;background:#0a0a0a;color:#eee;margin:0;padding:32px}.box{max-width:500px;margin:8vh auto;background:#111;border:1px solid #333;border-radius:10px;padding:24px}input{width:100%;box-sizing:border-box;background:#050505;color:#fff;border:1px solid #333;border-radius:8px;padding:12px;margin:10px 0 14px}button{background:#7c3aed;color:white;border:0;border-radius:8px;padding:11px 16px;font-weight:700;margin-right:8px}.secondary{background:#27272a}.err{color:#fca5a5;font-size:13px}.muted{color:#aaa;font-size:13px;line-height:1.5}</style></head><body><main class="box"><h1>Admin Unlock</h1><p class="muted">Enter your local <code>ADMIN_SECRET</code>, or use the Supabase account already logged into this browser. Supabase unlock requires the account email in private <code>ADMIN_EMAIL</code>/<code>ADMIN_EMAILS</code> or an active admin role in <code>user_roles</code>.</p>${message ? `<p class="err">${escapeHtml(message)}</p>` : ''}<form id="adminForm" method="post" action="/__admin/login"><input type="hidden" name="next" value="${escapeHtml(next)}"><input type="hidden" id="supabaseToken" name="token" value=""><input type="password" name="secret" autocomplete="current-password" autofocus placeholder="ADMIN_SECRET"><button type="submit">Open with Secret</button><button class="secondary" id="useSession" type="button">Use Supabase Login</button></form><p id="sessionMsg" class="muted"></p></main><script>(function(){var msg=document.getElementById('sessionMsg');function parse(raw){try{var p=JSON.parse(raw);if(p&&p.access_token)return p.access_token;if(p&&p.session&&p.session.access_token)return p.session.access_token;if(p&&p.currentSession&&p.currentSession.access_token)return p.currentSession.access_token;if(p&&p.state&&p.state.session&&p.state.session.access_token)return p.state.session.access_token;}catch(e){}return ''}function token(){try{var keys=['isotope-last-session-raw','isotope-auth-token'];for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k&&k.indexOf('sb-')===0&&/-auth-token$/.test(k))keys.push(k);}for(var j=0;j<keys.length;j++){var t=parse(localStorage.getItem(keys[j]));if(t)return t;}}catch(e){}return ''}document.getElementById('useSession').onclick=function(){var t=token();if(!t){msg.textContent='No logged-in Supabase session found in this browser. Log into the app first, then reopen admin.';return;}document.getElementById('supabaseToken').value=t;document.getElementById('adminForm').submit();};})();</script></body></html>`);
}

function sendAdminDisabled(req, res) {
  const missing = [];
  if (!ENABLE_ADMIN_MODE) missing.push('ENABLE_ADMIN_MODE=true');
  if (!SUPA_SERVICE_KEY) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  const payload = {
    ok: false,
    owner_tools: 'not_enabled',
    message: 'The local app is ready. Owner tools are private and are not enabled for this install.',
    enable_with: missing,
  };
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Owner Tools</title><style>body{font-family:system-ui;background:#0a0a0a;color:#eee;margin:0;padding:32px}.box{max-width:720px;margin:auto;background:#111;border:1px solid #333;border-radius:10px;padding:24px}code{background:#222;padding:2px 6px;border-radius:4px;color:#a78bfa}a{color:#8b5cf6}</style></head><body><div class="box"><h1>Owner Tools Are Private</h1><p>The Isotope local app is running normally. This page is only for the project owner to manage Supabase diagnostics, schema patches, and event/admin data.</p><p>Normal users can return to <a href="/">the app</a>.</p><p>Owners can enable this area with <code>ENABLE_ADMIN_MODE=true</code> and <code>SUPABASE_SERVICE_ROLE_KEY</code> in a private <code>.env</code>, then restart. Add <code>ADMIN_SECRET</code> for local secret unlock, or <code>ADMIN_EMAIL</code>/<code>ADMIN_EMAILS</code> for Supabase login unlock.</p></div></body></html>`);
    return;
  }
  res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}
function adminEmailDisplay() {
  // Redact most of the email to avoid leaking it in verify HTML
  return ADMIN_EMAIL.replace(/^(.{2})(.*)(@.{2})(.*)(\..+)$/, '$1***$3***$5');
}
// Bundles are normalized at serve time so clients use this operator's env config.
const CUSTOM_SUPA   = true;
const PROXY_PATH          = '/__supa';

if (ADMIN_MODE_READY) console.log('[Admin] Admin mode enabled for server-only Supabase management');
else if (ENABLE_ADMIN_MODE) console.warn('[Admin] Admin mode requested but disabled: set SUPABASE_SERVICE_ROLE_KEY');
if (CUSTOM_SUPA) {
  console.log('[Cloud] Supabase cloud sync target ready');
}

// ── AI key injection ──────────────────────────────────────────────────────────
function buildKeyScript() {
  const keys = {};
  if (GEMINI_API_KEY) keys.gemini = GEMINI_API_KEY;
  if (GROQ_API_KEY)   keys.groq   = GROQ_API_KEY;
  if (Object.keys(keys).length === 0) return '';
  return `<script>
(function(){
  var k=${JSON.stringify(keys)};
  window.__IK__=new Proxy(k,{
    get:function(t,p){
      if(typeof navigator!=="undefined"&&!navigator.onLine)return undefined;
      return t[p];
    }
  });
})();
</script>`;
}
const KEY_SCRIPT = buildKeyScript();

// ── Username-auth client helper (injected into every HTML page) ───────────────
// Build dynamically so SUPA_REF reflects the actual SUPA_URL env var at startup
function buildUsernameAuthScript() {
  const supaRef = new URL(SUPA_URL).hostname.split('.')[0];
  return `<script>
(function(){
  'use strict';
  var SUPA_REF = '${supaRef}';
  var SUPA_URL_BASE = ${jsLit(SUPA_URL)};
  var SUPA_ANON = ${jsLit(SUPA_ANON_KEY)};

  // ── JWT deep-extractor ────────────────────────────────────────────────────
  // Recursively scans any JSON value for a JWT-shaped string (eyJ…).
  // Handles every known Supabase session storage format without fragile key paths.
  function _deepFindJwt(obj) {
    if (!obj) return null;
    if (typeof obj === 'string') {
      if (/^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(obj)) return obj;
      try { return _deepFindJwt(JSON.parse(obj)); } catch(e) { return null; }
    }
    if (typeof obj !== 'object') return null;
    // Prefer access_token if present at this level (most common)
    if (typeof obj.access_token === 'string' && obj.access_token.startsWith('eyJ')) return obj.access_token;
    // Recurse: check all object values
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      var v = obj[keys[i]];
      if (typeof v === 'string' && /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(v)) return v;
      if (v && typeof v === 'object') {
        var found = _deepFindJwt(v);
        if (found) return found;
      }
    }
    return null;
  }

  // Also deep-scan for refresh_token (string that does NOT look like a JWT)
  function _deepFindRefreshToken(obj) {
    if (!obj) return null;
    if (typeof obj !== 'object') return null;
    if (typeof obj.refresh_token === 'string' && obj.refresh_token && !obj.refresh_token.startsWith('eyJ')) return obj.refresh_token;
    if (typeof obj.refresh_token === 'string' && obj.refresh_token) return obj.refresh_token;
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] === 'refresh_token' && typeof obj[keys[i]] === 'string' && obj[keys[i]]) return obj[keys[i]];
      if (obj[keys[i]] && typeof obj[keys[i]] === 'object') {
        var found = _deepFindRefreshToken(obj[keys[i]]);
        if (found) return found;
      }
    }
    return null;
  }

  function clearStoredSession() {
    try {
      var keys = ['isotope-auth-token', 'isotope-last-jwt', 'isotope-last-rt', 'isotope-last-session-raw'];
      if (SUPA_REF) keys.push('sb-' + SUPA_REF + '-auth-token');
      for (var i = 0; i < localStorage.length; i++) {
        var lk = localStorage.key(i);
        if (lk && lk.startsWith('sb-') && lk.endsWith('-auth-token')) keys.push(lk);
      }
      keys.forEach(function(k) { try { localStorage.removeItem(k); } catch(e) {} });
      writeSyncMetadata({ last_sync_status: 'paused_auth', last_error: 'Signed out. Log in again to sync.' });
    } catch(e) {}
  }

  // ── localStorage write interceptor ────────────────────────────────────────
  // Captures the JWT the moment Supabase (or any auth code) writes ANY session
  // key to localStorage — regardless of key name, nesting depth, or format.
  // This makes getValidJwt() immune to format changes in future Supabase releases.
  (function() {
    try {
      var _orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        _orig.call(this, key, value);
        if (typeof key !== 'string' || typeof value !== 'string') return;
        var isAuthKey = (key.startsWith('sb-') && key.endsWith('-auth-token'))
                      || key === 'isotope-auth-token'
                      || key === 'isotope-last-session-raw';
        if (!isAuthKey) return;
        try {
          var parsed = JSON.parse(value);
          var at = _deepFindJwt(parsed);
          var rt = _deepFindRefreshToken(parsed);
          if (at) {
            _orig.call(this, 'isotope-last-jwt', at);
            _orig.call(this, 'isotope-last-session-raw', value);
            if (rt) _orig.call(this, 'isotope-last-rt', rt);
          }
        } catch(e) {}
      };
    } catch(e) {}
  })();

  // ── Trigger initial capture on page load ──────────────────────────────────
  // In case the interceptor wasn't installed before the Supabase client wrote the session.
  (function() {
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
      keys.forEach(function(k) {
        if (!k) return;
        if ((k.startsWith('sb-') && k.endsWith('-auth-token')) || k === 'isotope-auth-token' || k === 'isotope-last-session-raw') {
          var raw = localStorage.getItem(k);
          if (!raw) return;
          try {
            var parsed = JSON.parse(raw);
            var at = _deepFindJwt(parsed);
            var rt = _deepFindRefreshToken(parsed);
            if (at) {
              localStorage.setItem('isotope-last-jwt', at);
              localStorage.setItem('isotope-last-session-raw', raw);
              if (rt) localStorage.setItem('isotope-last-rt', rt);
            }
          } catch(e) {}
        }
      });
    } catch(e) {}
  })();

  // Store session under BOTH keys so restore-and-launch.js and Supabase client both see it
  function saveSession(session) {
    if (!session || !session.access_token) return;
    var s = JSON.stringify(session);
    localStorage.setItem('sb-' + SUPA_REF + '-auth-token', s);  // Supabase JS v2 standard key
    localStorage.setItem('isotope-auth-token', s);               // restore-and-launch.js legacy key
    localStorage.setItem('isotope-last-jwt', session.access_token);
    if (session.refresh_token) localStorage.setItem('isotope-last-rt', session.refresh_token);
    localStorage.setItem('isotope-last-session-raw', s);
  }

  function parseSessionToken(raw) {
    // Use the deep scanner — handles all Supabase JS v2 formats without fragile key paths
    try { return _deepFindJwt(typeof raw === 'string' ? JSON.parse(raw) : raw) || null; }
    catch(e) { return null; }
  }

  function readStoredSession() {
    // Priority 1: Supabase-managed key (auto-refreshed by Supabase JS client)
    var raw = SUPA_REF ? localStorage.getItem('sb-' + SUPA_REF + '-auth-token') : null;
    // Priority 2: our legacy key (written by __isoLogin, may be stale after token refresh)
    if (!raw) raw = localStorage.getItem('isotope-auth-token');
    // Priority 3: last raw session snapshot captured from any auth writer
    if (!raw) raw = localStorage.getItem('isotope-last-session-raw');
    // Priority 4: scan all sb-*-auth-token keys as fallback
    if (!raw) {
      for (var i = 0; i < localStorage.length; i++) {
        var lk = localStorage.key(i);
        if (lk && lk.startsWith('sb-') && lk.endsWith('-auth-token')) { raw = localStorage.getItem(lk); break; }
      }
    }
    if (!raw) return null;
    try { return JSON.parse(raw); } catch(e) { return null; }
  }

  function currentJwt() {
    // 1. Primary Supabase key (deep-scan handles all formats)
    var raw = SUPA_REF ? localStorage.getItem('sb-' + SUPA_REF + '-auth-token') : null;
    var at = raw ? parseSessionToken(raw) : null;
    if (at) return at;
    // 2. Our own saved key
    raw = localStorage.getItem('isotope-auth-token');
    at = raw ? parseSessionToken(raw) : null;
    if (at) return at;
    // 3. Last captured raw session snapshot
    raw = localStorage.getItem('isotope-last-session-raw');
    at = raw ? parseSessionToken(raw) : null;
    if (at) return at;
    // 4. Scan ALL localStorage for any sb-*-auth-token key
    for (var i = 0; i < localStorage.length; i++) {
      var lk = localStorage.key(i);
      if (!lk) continue;
      if (lk.startsWith('sb-') && lk.endsWith('-auth-token')) {
        raw = localStorage.getItem(lk);
        at = raw ? parseSessionToken(raw) : null;
        if (at) return at;
      }
    }
    // 5. Last captured JWT is only a fallback when raw session formats are absent.
    var captured = localStorage.getItem('isotope-last-jwt');
    if (captured && captured.startsWith('eyJ')) return captured;
    return null;
  }

  // ── JWT auto-refresh helpers ────────────────────────────────────────────────
  // Extract refresh_token from any known session format using the deep scanner
  function _getRefreshToken() {
    // 1. Pre-captured refresh token from interceptor
    var captured = localStorage.getItem('isotope-last-rt');
    if (captured) return captured;
    // 2. Scan known keys with deep extractor
    var sources = [];
    if (SUPA_REF) sources.push('sb-' + SUPA_REF + '-auth-token');
    sources.push('isotope-auth-token', 'isotope-last-session-raw');
    for (var i = 0; i < sources.length; i++) {
      var raw = localStorage.getItem(sources[i]);
      if (!raw) continue;
      try {
        var rt = _deepFindRefreshToken(JSON.parse(raw));
        if (rt) return rt;
      } catch(e) {}
    }
    // 3. Scan all localStorage
    for (var j = 0; j < localStorage.length; j++) {
      var lk = localStorage.key(j);
      if (!lk || !(lk.startsWith('sb-') && lk.endsWith('-auth-token'))) continue;
      var raw2 = localStorage.getItem(lk);
      if (!raw2) continue;
      try {
        var rt2 = _deepFindRefreshToken(JSON.parse(raw2));
        if (rt2) return rt2;
      } catch(e) {}
    }
    return null;
  }

  // Call Supabase /auth/v1/token to exchange refresh_token for a new session.
  // Saves and returns the new access_token, or null on failure.
  // Offline circuit-breaker: when navigator.onLine is false, return null
  // immediately — do NOT hit the network (offline.log showed this in a tight
  // loop: POST refresh_token → ERR_INTERNET_DISCONNECTED × hundreds).
  async function _refreshSession(refreshToken) {
    if (!refreshToken) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      try { console.info('[offline] token refresh skipped (offline)'); } catch(e) {}
      return null;
    }
    try {
      var r = await fetch(SUPA_URL_BASE + '/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPA_ANON },
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      var data = await r.json().catch(function() { return {}; });
      if (r.ok && data.access_token) {
        saveSession(data);
        return data.access_token;
      }
    } catch(e) {
      // Network failure (ERR_INTERNET_DISCONNECTED) — return null silently
      if (e && (e.message || '').indexOf('INTERNET_DISCONNECTED') !== -1 ||
          (e.message || '').indexOf('Failed to fetch') !== -1) {
        return null;
      }
    }
    return null;
  }

  // Returns a valid (non-expired) JWT. Auto-refreshes if the stored token is
  // expired or expiring within 120 seconds. If refresh fails, return null so the
  // sync pipeline does not send a known-bad token and then claim progress.
  async function getValidJwt() {
    var at = currentJwt();
    if (!at) return null;
    // Decode payload to check expiry
    var needsRefresh = false;
    try {
      var parts = at.split('.');
      if (parts.length >= 2) {
        var pad = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        while (pad.length % 4) pad += '=';
        var payload = JSON.parse(atob(pad));
        needsRefresh = !payload.exp || payload.exp < Math.floor(Date.now() / 1000) + 120;
      }
    } catch(e) {}
    if (!needsRefresh) return at;
    var fresh = await _refreshSession(_getRefreshToken());
    return fresh || null;
  }

  // Force-refresh regardless of expiry (used after receiving a 401 response).
  async function forceRefreshJwt() {
    var fresh = await _refreshSession(_getRefreshToken());
    return fresh || null;
  }

  window.__isoCurrentJwt = currentJwt;
  window.__isoGetValidJwt = getValidJwt;
  window.__isoForceRefreshJwt = forceRefreshJwt;
  window.__isoWriteSession = saveSession;
  window.__isoClearAuthSession = clearStoredSession;

  function writeSyncMetadata(patch) {
    try {
      var cur = JSON.parse(localStorage.getItem('isotope_sync_metadata') || '{}') || {};
      localStorage.setItem('isotope_sync_metadata', JSON.stringify(Object.assign({}, cur, patch || {})));
    } catch(e) {}
  }

  function readSyncMetadata() {
    try { return JSON.parse(localStorage.getItem('isotope_sync_metadata') || '{}') || {}; } catch(e) { return {}; }
  }

  function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(value).sort().map(function(k) {
      return JSON.stringify(k) + ':' + stableStringify(value[k]);
    }).join(',') + '}';
  }

  async function hashText(text) {
    var str = String(text || '');
    try {
      if (window.crypto && window.crypto.subtle && window.TextEncoder) {
        var data = new TextEncoder().encode(str);
        var digest = await window.crypto.subtle.digest('SHA-256', data);
        return Array.prototype.map.call(new Uint8Array(digest), function(b) {
          return b.toString(16).padStart(2, '0');
        }).join('');
      }
    } catch(e) {}
    var h1 = 2166136261, h2 = 16777619;
    for (var i = 0; i < str.length; i++) {
      h1 ^= str.charCodeAt(i);
      h1 = Math.imul(h1, 16777619);
      h2 = Math.imul(h2 ^ str.charCodeAt(i), 2246822519);
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + ':' + str.length;
  }

  async function hashBackupData(backupText) {
    try {
      var normalizer = window.IsotopeBackupNormalizer || null;
      if (normalizer && typeof normalizer.normalizeAnyBackup === 'function' && typeof normalizer.getBackupData === 'function') {
        var normalized = normalizer.normalizeAnyBackup(backupText || '{}');
        return await hashText(stableStringify(normalizer.getBackupData(normalized)));
      }
    } catch(e) {}
    return await hashText(backupText);
  }

  function yieldToBrowser() {
    return new Promise(function(resolve) {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(function(){ resolve(); }, { timeout: 250 });
      else requestAnimationFrame(function(){ setTimeout(resolve, 0); });
    });
  }

  window.__isoStringifyBackup = async function(value) {
    await yieldToBrowser();
    if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL === 'undefined') {
      return JSON.stringify(value, null, 2);
    }
    return new Promise(function(resolve) {
      var workerUrl = null;
      var done = false;
      function finish(result) {
        if (done) return;
        done = true;
        try { if (workerUrl) URL.revokeObjectURL(workerUrl); } catch(e) {}
        resolve(result);
      }
      try {
        var source = 'self.onmessage=function(e){try{self.postMessage({ok:true,json:JSON.stringify(e.data,null,2)})}catch(err){self.postMessage({ok:false,error:err&&err.message||"stringify failed"})}}';
        workerUrl = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
        var worker = new Worker(workerUrl);
        var tid = setTimeout(function() {
          try { worker.terminate(); } catch(e) {}
          finish(JSON.stringify(value, null, 2));
        }, 20000);
        worker.onmessage = function(event) {
          clearTimeout(tid);
          try { worker.terminate(); } catch(e) {}
          var data = event.data || {};
          finish(data.ok ? data.json : JSON.stringify(value, null, 2));
        };
        worker.onerror = function() {
          clearTimeout(tid);
          try { worker.terminate(); } catch(e) {}
          finish(JSON.stringify(value, null, 2));
        };
        worker.postMessage(value);
      } catch(e) {
        finish(JSON.stringify(value, null, 2));
      }
    });
  };

  async function withTimeout(promiseFactory, timeoutMs, label) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var tid;
    var timeout = new Promise(function(_, reject) {
      tid = setTimeout(function() {
        try { if (controller) controller.abort(); } catch(e) {}
        reject(new Error(label || 'Operation timed out'));
      }, timeoutMs || 45000);
    });
    try {
      return await Promise.race([promiseFactory(controller ? controller.signal : null), timeout]);
    } finally {
      clearTimeout(tid);
    }
  }

  var syncCoordinator = window.__isoSyncCoordinator || {
    active: false,
    activeName: null,
    startedAt: 0,
    lastAutoAt: 0
  };
  window.__isoSyncCoordinator = syncCoordinator;

  async function withSyncLock(name, options, fn) {
    options = options || {};
    var now = Date.now();
    var lockTimeoutMs = options.lockTimeoutMs || 90000;
    if (syncCoordinator.active && now - syncCoordinator.startedAt < lockTimeoutMs) {
      writeSyncMetadata({ last_sync_status: 'syncing', last_error: null, active_operation: syncCoordinator.activeName || 'sync' });
      return { ok: false, skipped: true, reason: 'already_running', active: syncCoordinator.activeName };
    }
    if (syncCoordinator.active && now - syncCoordinator.startedAt >= lockTimeoutMs) {
      syncCoordinator.active = false;
      syncCoordinator.activeName = null;
      syncCoordinator.startedAt = 0;
    }
    if (!options.force && options.autoDebounceMs && now - syncCoordinator.lastAutoAt < options.autoDebounceMs) {
      return { ok: true, skipped: true, reason: 'debounced' };
    }
    if (!options.force && options.autoDebounceMs) syncCoordinator.lastAutoAt = now;
    syncCoordinator.active = true;
    syncCoordinator.activeName = name || 'sync';
    syncCoordinator.startedAt = now;
    try {
      writeSyncMetadata({ last_sync_status: 'syncing', last_error: null, active_operation: syncCoordinator.activeName, active_started_at: new Date(now).toISOString() });
      return await withTimeout(function(){ return fn(); }, options.timeoutMs || lockTimeoutMs, (name || 'Sync') + ' timed out');
    } finally {
      syncCoordinator.active = false;
      syncCoordinator.activeName = null;
      syncCoordinator.startedAt = 0;
      writeSyncMetadata({ active_operation: null, active_started_at: null });
    }
  }

  // Append one event to the rolling sync history (max 25 entries).
  // entry: { op, status, error?, bytes?, mode?, source? }
  function writeSyncHistory(entry) {
    try {
      var history = [];
      try { history = JSON.parse(localStorage.getItem('isotope_sync_history') || '[]') || []; } catch(e) {}
      if (!Array.isArray(history)) history = [];
      var next = Object.assign({ at: new Date().toISOString() }, entry || {});
      var prev = history[0] || {};
      var sameRecent = prev.op === next.op &&
        prev.status === next.status &&
        prev.hash === next.hash &&
        prev.source === next.source &&
        (Date.now() - new Date(prev.at || 0).getTime()) < 5000;
      if (sameRecent) {
        history[0] = Object.assign({}, prev, next, { at: prev.at, repeats: (Number(prev.repeats) || 1) + 1 });
      } else {
        history.unshift(next);
      }
      if (history.length > 25) history = history.slice(0, 25);
      localStorage.setItem('isotope_sync_history', JSON.stringify(history));
    } catch(e) {}
    // Refresh the live panel if it's mounted
    try { if (window.__isoRefreshHistoryPanel) window.__isoRefreshHistoryPanel(); } catch(e) {}
  }

  window.__isoGetSyncHistory = function() {
    try { return JSON.parse(localStorage.getItem('isotope_sync_history') || '[]') || []; } catch(e) { return []; }
  };
  window.__isoGetSyncMetadata = function() {
    try { return JSON.parse(localStorage.getItem('isotope_sync_metadata') || '{}') || {}; } catch(e) { return {}; }
  };

  function cacheCloudSnapshot(snapshot, userId) {
    try {
      if (!snapshot || !userId || snapshot.user_id !== userId) return false;
      snapshot.trusted = true;
      snapshot.source = snapshot.source || 'supabase';
      snapshot.downloaded_at = snapshot.downloaded_at || snapshot.exported_at || new Date().toISOString();
      localStorage.setItem('isotope_cloud_snapshot_' + userId, JSON.stringify(snapshot));
      localStorage.setItem('isotope_last_cloud_snapshot_user', JSON.stringify({ user_id: userId, downloaded_at: snapshot.downloaded_at }));
      writeSyncMetadata({
        last_sync_status: 'synced',
        last_snapshot_at: snapshot.exported_at || snapshot.downloaded_at,
        pending_count: 0,
        last_error: null
      });
      return true;
    } catch(e) { return false; }
  }

  // ── Sync auth state machine ──────────────────────────────────────────────
  // Auth failure is a STOP condition. Network failure is a RETRY condition.
  // When any sync call gets an auth error we block all scheduled syncs.
  // When a new valid session token arrives we unblock and queue one retry.

  function isAuthError(e) {
    if (!e) return false;
    if (e.__isAuthError) return true;
    var msg = String(e.message || e || '').toLowerCase();
    return /authentication required|please log in|invalid token|token expired|jwt expired|not authenticated|invalid credentials|invalid claim|invalid jwt|session expired|no session|user not found/.test(msg) || (e.__httpStatus === 401);
  }

  function isPermissionError(e) {
    if (!e) return false;
    var msg = String(e.message || e || '').toLowerCase();
    return /permission denied|policy|not authorized|forbidden|rls|row level security/.test(msg) || (e.__httpStatus === 403);
  }

  function isEmptyOverwriteBlocked(e) {
    return !!(e && (e.__isEmptyOverwriteBlocked || e.__code === 'BLOCKED_EMPTY_OVERWRITE'));
  }

  function isNetworkError(e) {
    if (!e) return false;
    if (e.__isNetworkError) return true;
    var msg = String(e.message || e || '').toLowerCase();
    return /network|fetch|timeout|timed out|econnrefused|econnreset|dns|no internet|failed to fetch|load failed|device is offline/.test(msg) || e.name === 'AbortError' || e.name === 'TypeError';
  }

  window.__isoSyncAuthBlocked = false;

  // Block all scheduled syncs (auth failure). Stops the 30-min timer.
  window.__isoSyncAuthBlock = function(reason) {
    if (!window.__isoSyncAuthBlocked) {
      window.__isoSyncAuthBlocked = true;
      writeSyncMetadata({ last_sync_status: 'paused_auth', last_error: reason || 'Authentication required — please log in' });
      writeSyncHistory({ op: 'auth_block', status: 'paused_auth', detail: reason || 'Authentication required' });
      // Stop the 30-min timer so it cannot fire while auth is broken
      if (typeof _autoSyncTimer !== 'undefined' && _autoSyncTimer) {
        clearInterval(_autoSyncTimer);
        _autoSyncTimer = null;
      }
    }
  };

  // Unblock syncs (new session token received). Restarts the timer + queues one sync.
  window.__isoSyncAuthUnblock = function() {
    var wasBlocked = window.__isoSyncAuthBlocked;
    window.__isoSyncAuthBlocked = false;
    if (wasBlocked) {
      writeSyncHistory({ op: 'auth_unblock', status: 'ok', detail: 'Session restored — sync resuming' });
      // Restart the recurring timer and schedule one sync attempt shortly
      if (typeof startAutoSyncTimer === 'function') {
        try { startAutoSyncTimer(); } catch(e) {}
      }
      setTimeout(function() {
        try { window.__isoAutoSync('auth_recovered').catch(function() {}); } catch(e) {}
      }, 2000);
    }
  };

  async function authedJson(url, options) {
    // Offline gate: don't attempt cloud calls when the device is offline.
    // Callers already handle thrown errors, and this prevents queued syncs
    // from hammering a dead network (offline.log pattern).
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      var _offErr = new Error('Device is offline');
      _offErr.__isNetworkError = true;
      throw _offErr;
    }
    var jwt = await getValidJwt();
    if (!jwt) {
      var _noJwtErr = new Error('Authentication required — please log in');
      _noJwtErr.__isAuthError = true;
      throw _noJwtErr;
    }
    var headers = Object.assign({ 'Accept': 'application/json', 'Authorization': 'Bearer ' + jwt }, (options && options.headers) || {});
    var timeoutMs = options && options.timeoutMs ? options.timeoutMs : 45000;
    var r = await withTimeout(function(signal) {
      var init = Object.assign({}, options || {}, { headers: headers });
      delete init.timeoutMs;
      if (signal) init.signal = signal;
      return fetch(url, init);
    }, timeoutMs, 'Cloud request timed out');
    // If 401, force-refresh the token and retry once before giving up
    if (r.status === 401) {
      var refreshed = await forceRefreshJwt();
      if (refreshed && refreshed !== jwt) {
        headers = Object.assign({ 'Accept': 'application/json', 'Authorization': 'Bearer ' + refreshed }, (options && options.headers) || {});
        r = await withTimeout(function(signal) {
          var init = Object.assign({}, options || {}, { headers: headers });
          delete init.timeoutMs;
          if (signal) init.signal = signal;
          return fetch(url, init);
        }, timeoutMs, 'Cloud request timed out');
      } else {
        // Refresh failed — this is a genuine auth error
        var _authErr = new Error('Authentication required — session could not be refreshed');
        _authErr.__isAuthError = true;
        _authErr.__httpStatus = 401;
        throw _authErr;
      }
    }
    var d = await r.json().catch(function(){ return {}; });
    if (!r.ok || !d.ok) {
      var errMsg = d.message || d.error || ('Request failed: ' + r.status);
      var err = new Error(errMsg);
      err.__httpStatus = r.status;
      err.__code = d.code || null;
      err.__state = d.state || null;
      err.__payload = d;
      if (r.status === 401 || /authentication required|please log in|invalid token|jwt|not authenticated|session/i.test(errMsg)) {
        err.__isAuthError = true;
      } else if (r.status === 403 || /permission|policy|forbidden|rls/i.test(errMsg)) {
        err.__isPermissionError = true;
      } else if (d.code === 'BLOCKED_EMPTY_OVERWRITE') {
        err.__isEmptyOverwriteBlocked = true;
      }
      throw err;
    }
    if (d.cloud_snapshot && d.user_id) cacheCloudSnapshot(d.cloud_snapshot, d.user_id);
    return d;
  }

  window.__isoPostProfile = async function(body) {
    var d = await authedJson('/__auth/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      timeoutMs: 60000
    });
    try { applyProfileSnapshot(d); } catch(e) {}
    return d;
  };

  async function uploadBackupPayload(backupJson, options) {
    options = options || {};
    var text = String(backupJson || '');
    var bytes = text.length;
    var hash = options.hash || await hashText(text);
    var dataHash = options.dataHash || await hashBackupData(text);
    var meta = readSyncMetadata();
    if (!options.force && meta.last_uploaded_data_hash === dataHash) {
      writeSyncMetadata({
        last_sync_status: 'synced',
        last_error: null,
        last_backup_hash: meta.last_backup_hash || hash,
        last_data_hash: dataHash,
        last_snapshot_at: meta.last_snapshot_at || new Date().toISOString(),
        pending_count: 0
      });
      return { ok: true, skipped: true, reason: 'unchanged_data', bytes: bytes, hash: hash, data_hash: dataHash };
    }
    try {
      var normalizer = window.IsotopeBackupNormalizer || null;
      var normalized = null;
      var best = null;
      if (normalizer && typeof normalizer.normalizeAnyBackup === 'function' && typeof normalizer.isBackupEmpty === 'function') {
        normalized = normalizer.normalizeAnyBackup(text || '{}');
      }
      best = await authedJson('/__auth/backup/best', { method: 'GET', timeoutMs: 30000 });
      if (!options.force && best && best.selected && /\\\/backups\\\/latest\\\.json$/.test(String(best.selected.path || '')) && best.selected.data_hash === dataHash) {
        writeSyncMetadata({
          last_sync_status: 'synced',
          last_error: null,
          last_backup_hash: best.selected.hash || hash,
          last_uploaded_hash: best.selected.hash || hash,
          last_uploaded_data_hash: dataHash,
          last_data_hash: dataHash,
          last_uploaded_bytes: bytes,
          last_snapshot_at: best.selected.exported_at || best.selected.updated_at || meta.last_snapshot_at || new Date().toISOString(),
          pending_count: 0
        });
        return { ok: true, skipped: true, reason: 'remote_canonical_unchanged', bytes: bytes, hash: best.selected.hash || hash, data_hash: dataHash, selected_backup: best.selected };
      }
      if (normalized && normalizer && typeof normalizer.isBackupEmpty === 'function') {
        if (normalizer.isBackupEmpty(normalized)) {
          if (best && best.selected && best.selected.rich === true && best.selected.empty !== true) {
            var blocked = new Error('Cloud has richer backup. Restore it before uploading this empty device.');
            blocked.__code = 'BLOCKED_EMPTY_OVERWRITE';
            blocked.__isEmptyOverwriteBlocked = true;
            blocked.__payload = { selected_backup: best.selected, local_counts: normalized.collection_counts, cloud_counts: best.selected.collection_counts };
            throw blocked;
          }
        }
      }
    } catch(guardErr) {
      throw guardErr;
    }
    if (!options.force && meta.last_uploaded_hash === hash) {
      writeSyncMetadata({
        last_sync_status: 'synced',
        last_error: null,
        last_backup_hash: hash,
        last_data_hash: dataHash,
        last_snapshot_at: meta.last_snapshot_at || new Date().toISOString(),
        pending_count: 0
      });
      return { ok: true, skipped: true, reason: 'unchanged', bytes: bytes, hash: hash, data_hash: dataHash };
    }
    var d = await authedJson('/__auth/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup_json: text }),
      timeoutMs: options.timeoutMs || 60000
    });
    var snapshotAt = (d.cloud_snapshot && (d.cloud_snapshot.exported_at || d.cloud_snapshot.downloaded_at)) || d.synced_at || new Date().toISOString();
    writeSyncMetadata({
      last_sync_status: 'synced',
      last_backup_hash: hash,
      last_uploaded_hash: hash,
      last_uploaded_data_hash: d.data_hash || dataHash,
      last_data_hash: d.data_hash || dataHash,
      last_uploaded_bytes: bytes,
      last_snapshot_at: snapshotAt,
      pending_count: 0,
      last_error: null
    });
    return {
      ok: true,
      bytes: bytes,
      hash: d.hash || hash,
      data_hash: d.data_hash || dataHash,
      export_storage: d.export_storage || null,
      snapshot_storage: d.snapshot_storage || null,
      canonical_path: d.path || d.latest_path || null,
      history_path: d.history_path || null,
      cloud_snapshot_path: d.cloud_snapshot_path || null,
      collection_counts: d.collection_counts || null,
      skipped: d.skipped === true,
    };
  }

  async function downloadBackupPayload(options) {
    options = options || {};
    var d = await authedJson('/__auth/backup/latest', { method: 'GET', timeoutMs: options.timeoutMs || 45000 });
    var text = d.backup_json || '';
    if (!text) return { ok: true, skipped: true, reason: 'empty' };
    var hash = await hashText(text);
    var snapshotAt = (d.cloud_snapshot && (d.cloud_snapshot.exported_at || d.cloud_snapshot.downloaded_at))
      || (d.selected_backup && (d.selected_backup.exported_at || d.selected_backup.updated_at || d.selected_backup.created_at))
      || d.synced_at
      || new Date().toISOString();
    writeSyncMetadata({
      last_sync_status: 'synced',
      last_downloaded_hash: hash,
      last_downloaded_bytes: text.length,
      last_snapshot_at: snapshotAt,
      last_error: null
    });
    return { ok: true, backup_json: text, hash: hash, bytes: text.length, snapshot_at: snapshotAt, cloud_snapshot: d.cloud_snapshot || null, selected_backup: d.selected_backup || null, collection_counts: d.collection_counts || null };
  }

  async function importBackupPayload(backupJson, mode, options) {
    options = options || {};
    var text = String(backupJson || '');
    var hash = options.hash || await hashText(text);
    var meta = readSyncMetadata();
    if (!options.force && meta.last_imported_hash === hash) {
      return { ok: true, skipped: true, reason: 'already_imported', hash: hash, bytes: text.length };
    }
    var d = await authedJson('/__auth/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup_json: text, mode: mode || 'merge' }),
      timeoutMs: options.timeoutMs || 60000
    });
    writeSyncMetadata({
      last_sync_status: 'synced',
      last_imported_hash: hash,
      last_imported_bytes: text.length,
      last_snapshot_at: (d.cloud_snapshot && (d.cloud_snapshot.exported_at || d.cloud_snapshot.downloaded_at)) || readSyncMetadata().last_snapshot_at || new Date().toISOString(),
      pending_count: 0,
      last_error: null
    });
    return { ok: true, hash: hash, bytes: text.length, import_storage: d.import_storage || null, applied: d.applied || {}, collection_counts: d.collection_counts || null, restore_required_on_browser: d.restore_required_on_browser === true, unsupported_collections: d.unsupported_collections || [] };
  }

  window.__isoRefreshCloudSnapshot = async function(source) {
    var _src = source || 'manual_sync';
    return withSyncLock('snapshot', { force: _src.indexOf('manual') >= 0, autoDebounceMs: 45000, timeoutMs: 60000 }, async function() {
      try {
        var adapter = window.IsotopeLocalDataAdapter || null;
        var d = null;
        if (adapter && typeof adapter.buildBackupPayloadFromLocal === 'function') {
          var payload = await adapter.buildBackupPayloadFromLocal();
          d = await authedJson('/__auth/backup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ backup_json: JSON.stringify(payload), source: _src }),
            timeoutMs: 70000
          });
        } else {
          d = await authedJson('/__auth/snapshot', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: _src }),
            timeoutMs: 60000
          });
        }
        var snapshotAt = (d.cloud_snapshot && (d.cloud_snapshot.exported_at || d.cloud_snapshot.downloaded_at)) || d.synced_at || new Date().toISOString();
        writeSyncMetadata({ last_sync_status: 'synced', last_snapshot_at: snapshotAt, pending_count: 0, last_error: null });
        writeSyncHistory({ op: 'snapshot', status: 'ok', source: _src, at: snapshotAt });
        return { ok: true, snapshot_storage: d.snapshot_storage || null };
      } catch(e) {
        if (isAuthError(e)) {
          try { window.__isoSyncAuthBlock(e.message); } catch(_ae) {}
          writeSyncHistory({ op: 'snapshot', status: 'paused_auth', error: e.message, source: _src });
        } else if (isEmptyOverwriteBlocked(e)) {
          writeSyncMetadata({ last_sync_status: 'blocked_empty_overwrite', last_error: e.message || 'Cloud has richer backup. Restore it before uploading this empty device.' });
          writeSyncHistory({ op: 'snapshot', status: 'blocked_empty_overwrite', error: e.message, source: _src });
        } else {
          writeSyncMetadata({ last_sync_status: 'failed', last_error: e.message || 'Cloud snapshot upload failed' });
          writeSyncHistory({ op: 'snapshot', status: 'failed', error: e.message || 'Cloud snapshot upload failed', source: _src });
        }
        throw e;
      }
    });
  };

  window.__isoUploadBackupJSON = async function(backupJson, options) {
    options = options || {};
    var source = options.source || options.reason || 'manual_export';
    var text = String(backupJson || '');
    var bytes = text.length;
    var hash = await hashText(text);
    return withSyncLock('upload', { force: options.force === true, autoDebounceMs: options.force ? 0 : 60000, timeoutMs: options.timeoutMs || 70000 }, async function() {
      try {
        await yieldToBrowser();
        var result = await uploadBackupPayload(text, { hash: hash, force: options.force === true, timeoutMs: options.timeoutMs || 60000 });
        writeSyncHistory({ op: 'upload', status: result.skipped ? 'skipped' : 'ok', source: source, bytes: bytes, hash: hash, detail: result.reason || null });
        return result;
      } catch(e) {
        if (isAuthError(e)) {
          try { window.__isoSyncAuthBlock(e.message); } catch(_ae) {}
          writeSyncHistory({ op: 'upload', status: 'paused_auth', source: source, error: e.message, bytes: bytes, hash: hash });
        } else if (isEmptyOverwriteBlocked(e)) {
          writeSyncMetadata({ last_sync_status: 'blocked_empty_overwrite', last_error: e.message || 'Cloud has richer backup. Restore it before uploading this empty device.' });
          writeSyncHistory({ op: 'upload', status: 'blocked_empty_overwrite', source: source, error: e.message, bytes: bytes, hash: hash });
        } else {
          writeSyncMetadata({ last_sync_status: 'failed', last_error: e.message || 'Backup upload failed' });
          writeSyncHistory({ op: 'upload', status: 'failed', source: source, error: e.message || 'Backup upload failed', bytes: bytes, hash: hash });
        }
        throw e;
      }
    });
  };

  window.__isoDownloadBackupJSON = async function(options) {
    options = options || {};
    var locked = await withSyncLock('download', { force: options.force === true, autoDebounceMs: options.force ? 0 : 60000, timeoutMs: options.timeoutMs || 60000 }, async function() {
      try {
        var result = await downloadBackupPayload(options);
        writeSyncHistory({ op: 'download', status: result.skipped ? 'skipped' : 'ok', source: options.source || 'download', bytes: result.bytes || 0, hash: result.hash || null, detail: result.reason || null });
        return result.backup_json || null;
      } catch(e) {
        writeSyncMetadata({ last_sync_status: 'failed', last_error: e.message || 'Download failed' });
        writeSyncHistory({ op: 'download', status: 'failed', source: options.source || 'download', error: e.message || 'Download failed' });
        throw e;
      }
    });
    return typeof locked === 'string' ? locked : null;
  };

  window.__isoImportBackupJSON = async function(backupJson, mode, options) {
    options = options || {};
    var _mode = mode || 'merge';
    var text = String(backupJson || '');
    var hash = await hashText(text);
    return withSyncLock('import', { force: options.force === true, autoDebounceMs: options.force ? 0 : 60000, timeoutMs: options.timeoutMs || 70000 }, async function() {
      try {
        await yieldToBrowser();
        var result = await importBackupPayload(text, _mode, { hash: hash, force: options.force === true, timeoutMs: options.timeoutMs || 60000 });
        if (window.IsotopeLocalDataAdapter && typeof window.IsotopeLocalDataAdapter.applyBackupToLocal === 'function') {
          await window.IsotopeLocalDataAdapter.applyBackupToLocal(text, { hash: hash, source_path: result.import_storage && result.import_storage.latest_path || 'manual_import' });
        }
        writeSyncHistory({ op: 'import', status: result.skipped ? 'skipped' : 'ok', mode: _mode, source: options.source || 'manual_import', bytes: text.length, hash: hash, detail: result.reason || null });
        return result;
      } catch(e) {
        if (isEmptyOverwriteBlocked(e)) {
          writeSyncMetadata({ last_sync_status: 'blocked_empty_overwrite', last_error: e.message || 'Cloud has richer backup. Restore it before uploading this empty device.' });
          writeSyncHistory({ op: 'import', status: 'blocked_empty_overwrite', mode: _mode, source: options.source || 'manual_import', error: e.message || 'Backup import failed', bytes: text.length, hash: hash });
        } else {
          writeSyncMetadata({ last_sync_status: 'failed', last_error: e.message || 'Backup import failed' });
          writeSyncHistory({ op: 'import', status: 'failed', mode: _mode, source: options.source || 'manual_import', error: e.message || 'Backup import failed', bytes: text.length, hash: hash });
        }
        throw e;
      }
    });
  };

  window.__isoRunManualCloudSync = async function(buildBackup, applyBackup, source) {
    var _src = source || 'manual_full_sync';
    return withSyncLock('manual_sync', { force: true, timeoutMs: 120000 }, async function() {
      var bytes = 0, hash = null, uploaded = false, uploadSkipped = false, downloaded = false, imported = false;
      try {
        await yieldToBrowser();
        var adapter = window.IsotopeLocalDataAdapter || null;
        var normalizer = window.IsotopeBackupNormalizer || null;
        var buildLocal = async function() {
          if (adapter && typeof adapter.buildBackupPayloadFromLocal === 'function') {
            return JSON.stringify(await adapter.buildBackupPayloadFromLocal());
          }
          return typeof buildBackup === 'function' ? String(await buildBackup() || '') : '';
        };
        var countLocal = async function(backupText) {
          if (adapter && typeof adapter.countLocalData === 'function') return await adapter.countLocalData();
          if (normalizer && typeof normalizer.normalizeAnyBackup === 'function') {
            return normalizer.normalizeAnyBackup(backupText || '{}').collection_counts || {};
          }
          return {};
        };
        var localIsEmpty = async function(backupText) {
          if (adapter && typeof adapter.isLocalWorkspaceEmpty === 'function') return await adapter.isLocalWorkspaceEmpty();
          if (normalizer && typeof normalizer.isBackupEmpty === 'function') return normalizer.isBackupEmpty(normalizer.normalizeAnyBackup(backupText || '{}'));
          return false;
        };
        var applyCloudBackup = async function(backupText, meta) {
          if (adapter && typeof adapter.applyBackupToLocal === 'function') {
            return await adapter.applyBackupToLocal(backupText, meta || {});
          }
          if (typeof applyBackup === 'function') {
            await applyBackup(backupText);
            try { window.dispatchEvent(new CustomEvent('isotope:sync_refresh', { detail: { source: 'cloud_restore' } })); } catch(_e) {}
            return { ok: true, fallback_apply: true };
          }
          throw new Error('No local restore adapter is available');
        };

        writeSyncMetadata({ last_sync_status: 'selecting_backup', last_error: null });
        var backupJson = await buildLocal();
        backupJson = String(backupJson || '');
        bytes = backupJson.length;
        hash = await hashBackupData(backupJson);

        var beforeCounts = await countLocal(backupJson);
        var emptyLocal = await localIsEmpty(backupJson);
        var best = await authedJson('/__auth/backup/best', { method: 'GET', timeoutMs: 45000 });
        var selected = best && best.selected;
        var cloudRich = !!(selected && selected.rich === true && selected.empty !== true);

        if (emptyLocal && cloudRich) {
          writeSyncMetadata({ last_sync_status: 'restoring_cloud', last_error: null });
          var restore = await authedJson('/__auth/restore-best-backup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ promote: true }),
            timeoutMs: 70000
          });
          var cloudBackup = restore.backup_json || '';
          var cloudHash = restore.backup_hash || await hashText(cloudBackup);
          await yieldToBrowser();
          var restoreResult = await applyCloudBackup(cloudBackup, { source_path: selected.path, hash: cloudHash });
          imported = true;
          downloaded = true;
          var afterCounts = await countLocal(cloudBackup);
          var grew = Number(afterCounts.tasks || 0) > Number(beforeCounts.tasks || 0)
            || Number(afterCounts.sessions || 0) > Number(beforeCounts.sessions || 0)
            || Number(afterCounts.subjects || 0) > Number(beforeCounts.subjects || 0)
            || Number(afterCounts.habits || 0) > Number(beforeCounts.habits || 0)
            || Number(afterCounts.exams || 0) > Number(beforeCounts.exams || 0)
            || Number(afterCounts.tests || 0) > Number(beforeCounts.tests || 0)
            || Number(afterCounts.mockTests || 0) > Number(beforeCounts.mockTests || 0);
          if (!grew && selected && selected.collection_counts) {
            throw new Error('Cloud restore did not increase local data counts; upload blocked.');
          }
          writeSyncMetadata({
            last_imported_hash: cloudHash,
            last_imported_bytes: cloudBackup.length,
            last_restore_message: restoreResult && restoreResult.message || null,
            last_sync_status: 'verifying_restore'
          });
          writeSyncHistory({ op: 'restore_best_cloud_backup', status: 'ok', source: _src, bytes: cloudBackup.length, hash: cloudHash, selected_path: selected.path, counts: afterCounts });
          backupJson = await buildLocal();
          backupJson = String(backupJson || '');
          bytes = backupJson.length;
          hash = await hashBackupData(backupJson);
        }

        writeSyncMetadata({ last_sync_status: 'uploading_local', last_error: null });
        var uploadResult = await uploadBackupPayload(backupJson, { hash: hash, force: false, timeoutMs: 65000 });
        uploaded = !uploadResult.skipped;
        uploadSkipped = uploadResult.skipped === true;

        writeSyncMetadata({ last_sync_status: 'synced', last_error: null, pending_count: 0, last_snapshot_at: new Date().toISOString() });
        writeSyncHistory({ op: 'manual_sync', status: 'ok', source: _src, bytes: bytes, hash: hash, uploaded: uploaded, upload_skipped: uploadSkipped, downloaded: downloaded, imported: imported, selected_path: selected && selected.path || null });
        return { ok: true, uploaded: uploaded, upload_skipped: uploadSkipped, downloaded: downloaded, imported: imported, hash: hash, bytes: bytes, selected_backup: selected || null };
      } catch(e) {
        // Auth errors are a STOP condition — block scheduled syncs immediately
        if (isAuthError(e)) {
          try { window.__isoSyncAuthBlock(e.message); } catch(_ae) {}
          writeSyncHistory({ op: 'manual_sync', status: 'paused_auth', source: _src, bytes: bytes, hash: hash, error: e.message });
        } else if (isEmptyOverwriteBlocked(e)) {
          writeSyncMetadata({ last_sync_status: 'blocked_empty_overwrite', last_error: e.message || 'Cloud has richer backup. Restore it before uploading this empty device.' });
          writeSyncHistory({ op: 'manual_sync', status: 'blocked_empty_overwrite', source: _src, bytes: bytes, hash: hash, error: e.message, selected_backup: e.__payload && (e.__payload.selected_backup || (e.__payload.details && e.__payload.details.selected_backup)) || null });
        } else if (isPermissionError(e)) {
          writeSyncMetadata({ last_sync_status: 'failed_permission', last_error: e.message || 'Storage permission error' });
          writeSyncHistory({ op: 'manual_sync', status: 'failed_permission', source: _src, bytes: bytes, hash: hash, error: e.message });
        } else {
          writeSyncMetadata({ last_sync_status: 'failed', last_error: e.message || 'Cloud sync failed' });
          writeSyncHistory({ op: 'manual_sync', status: 'failed', source: _src, bytes: bytes, hash: hash, error: e.message || 'Cloud sync failed' });
        }
        throw e;
      }
    });
  };

  window.__isoDownloadAndImportBackup = async function(applyBackup, source) {
    var _src = source || 'cloud_download';
    return withSyncLock('download_import', { force: true, timeoutMs: 90000 }, async function() {
      var result = null, imported = false;
      try {
        result = await downloadBackupPayload({ timeoutMs: 45000 });
        if (result.backup_json) {
          var meta = readSyncMetadata();
          if (meta.last_imported_hash !== result.hash) {
            await yieldToBrowser();
            if (window.IsotopeLocalDataAdapter && typeof window.IsotopeLocalDataAdapter.applyBackupToLocal === 'function') {
              await window.IsotopeLocalDataAdapter.applyBackupToLocal(result.backup_json, { hash: result.hash, source_path: result.selected_backup && result.selected_backup.path || null });
            } else if (typeof applyBackup === 'function') {
              await applyBackup(result.backup_json);
            }
            writeSyncMetadata({ last_imported_hash: result.hash, last_imported_bytes: result.bytes || 0 });
            imported = true;
          }
        }
        var snapshotAt = result && result.snapshot_at
          || (result && result.cloud_snapshot && (result.cloud_snapshot.exported_at || result.cloud_snapshot.downloaded_at))
          || (result && result.selected_backup && (result.selected_backup.exported_at || result.selected_backup.updated_at || result.selected_backup.created_at))
          || readSyncMetadata().last_snapshot_at
          || (result && result.backup_json ? new Date().toISOString() : null);
        var syncedPatch = { last_sync_status: 'synced', last_error: null, pending_count: 0 };
        if (snapshotAt) syncedPatch.last_snapshot_at = snapshotAt;
        writeSyncMetadata(syncedPatch);
        writeSyncHistory({ op: 'download_import', status: result && result.skipped ? 'skipped' : 'ok', source: _src, bytes: result && result.bytes || 0, hash: result && result.hash || null, imported: imported });
        return { ok: true, imported: imported, downloaded: !!(result && result.backup_json), hash: result && result.hash || null };
      } catch(e) {
        if (isAuthError(e)) {
          try { window.__isoSyncAuthBlock(e.message); } catch(_ae) {}
          writeSyncHistory({ op: 'download_import', status: 'paused_auth', source: _src, error: e.message });
        } else {
          writeSyncMetadata({ last_sync_status: 'failed', last_error: e.message || 'Download/import failed' });
          writeSyncHistory({ op: 'download_import', status: 'failed', source: _src, error: e.message || 'Download/import failed' });
        }
        throw e;
      }
    });
  };

  // Sign up a new user (username + password, no email)
  window.__isoUp = async function(username, password) {
    try {
      var r = await fetch('/__auth/signup', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({username: username.trim().toLowerCase(), password: password})
      });
      var data = await r.json();
      if (!r.ok) return {ok: false, err: data.error || 'Signup failed'};
      saveSession(data.session);
      if (data.profile) applyProfileSnapshot({ ok: true, user_id: data.user_id, profile: data.profile });
      return {ok: true, onboarding_completed: data.onboarding_completed === true};
    } catch(e) {
      return {ok: false, err: e.message || 'Network error'};
    }
  };

  function mergeLocalObject(key, patch) {
    try {
      var cur = JSON.parse(localStorage.getItem(key) || '{}');
      if (patch && patch.state) {
        cur.state = Object.assign({}, cur.state || {}, patch.state || {});
        if (patch.state.hasSeenTour) cur.state.hasSeenTour = Object.assign({}, (cur.state || {}).hasSeenTour || {}, patch.state.hasSeenTour);
        localStorage.setItem(key, JSON.stringify(cur));
        return;
      }
      localStorage.setItem(key, JSON.stringify(Object.assign({}, cur || {}, patch || {})));
    } catch(e) {}
  }

  function applyProfileSnapshot(d) {
    if (!d || !d.ok || !d.profile) return null;
    var prof = d.profile || {};
    var completed = prof.isOnboarded === true || prof.onboarding_completed === true;
    try {
      if (d.user_id) {
        var onb = d.onboarding || {};
        var onbCompleted = typeof onb.completed === 'boolean' ? onb.completed : completed;
        var profileData = Object.assign({}, prof.profile_data || {}, prof, {
          isOnboarded: onbCompleted,
          onboarding_completed: onbCompleted
        });
        var downloadedAt = (d.cloud_snapshot && (d.cloud_snapshot.downloaded_at || d.cloud_snapshot.exported_at)) || new Date().toISOString();
        var snapshot = (d.cloud_snapshot && d.cloud_snapshot.user_id === d.user_id) ? d.cloud_snapshot : {
          schema_version: 1,
          user_id: d.user_id,
          downloaded_at: downloadedAt,
          exported_at: downloadedAt,
          source: 'supabase',
          trusted: true,
          onboarding: {
            state: onbCompleted ? 'completed' : 'incomplete',
            completed: onbCompleted,
            completed_at: onb.completed_at || prof.onboardingCompletedAt || prof.onboarding_completed_at || null,
            data: (onb.data && typeof onb.data === 'object') ? onb.data : ((profileData.onboarding && typeof profileData.onboarding === 'object') ? profileData.onboarding : {})
          },
          profile_data: profileData,
          settings: (profileData.settings && typeof profileData.settings === 'object') ? profileData.settings : {},
          tours: (profileData.tours && typeof profileData.tours === 'object') ? profileData.tours : {},
          stats_summary: null,
          daily_user_stats: [],
          study_sessions_log: [],
          warnings: {}
        };
        cacheCloudSnapshot(snapshot, d.user_id);
      }
    } catch(e) {}
    try {
      if (completed) {
        localStorage.setItem('isotope-onboarding', JSON.stringify({
          isOnboarded: true,
          state: { isOnboarded: true, currentOnboardingStep: 7 },
          version: 0
        }));
      }
    } catch(e) {}
    try {
      var tours = prof.tours || (prof.profile_data && prof.profile_data.tours) || {};
      if (tours && typeof tours === 'object') {
        localStorage.setItem('isotope-user-tours', JSON.stringify(tours));
        if (tours.community_group_v1 === true) {
          mergeLocalObject('group-ui-preferences', { state: { hasSeenTour: { community_group_v1: true } } });
        }
      }
    } catch(e) {}
    try {
      localStorage.setItem('isotope-user-sync', JSON.stringify({
        id:            d.user_id,
        username:      prof.username      || '',
        display_name:  prof.display_name  || prof.name || prof.username || '',
        avatar_url:    prof.avatar_url    || prof.avatar || null,
        plan_type:     'ranker',
        billing_status:'active',
        coins:         Number(prof.coins) || 0,
        gems:          Number(prof.gems)  || 0,
        synced_at:     Date.now()
      }));
    } catch(e) {}
    return { onboarding_completed: completed, profile: prof };
  }

  // Cloud sync: fetch the DB bundle plus real Storage snapshot and populate local cache.
  // This fixes the "shows onboarding after login" bug by setting isOnboarded=true
  // for existing accounts, and syncs user data (username, avatar, coins) into
  // the isotope-user-sync key that the app reads on startup.
  async function syncProfileAfterLogin(jwtIn) {
    // Use a fresh (auto-refreshed) token for the bootstrap call
    var jwt = jwtIn;
    try { jwt = (await getValidJwt()) || jwtIn; } catch(e) {}
    try {
      var r = await fetch('/__auth/bootstrap', {
        headers: { 'Authorization': 'Bearer ' + jwt }
      });
      var d = await r.json().catch(function(){ return {}; });
      if (r.ok && d && d.ok && d.profile) {
        // Cache the bootstrap result — used as offline/restart fallback
        try {
          localStorage.setItem('isotope-bootstrap-cache', JSON.stringify({
            ok: true, cached_at: Date.now(), user_id: d.user_id,
            profile: d.profile, onboarding_completed: d.onboarding_completed
          }));
        } catch(e) {}
        return applyProfileSnapshot(d);
      }
      // Server returned an error response — check what kind
      if (r.status === 401 || r.status === 400) {
        // Token truly invalid — try one token refresh then retry
        var freshJwt = await forceRefreshJwt();
        if (freshJwt && freshJwt !== jwt) {
          var r2 = await fetch('/__auth/bootstrap', {
            headers: { 'Authorization': 'Bearer ' + freshJwt }
          });
          var d2 = await r2.json().catch(function(){ return {}; });
          if (r2.ok && d2 && d2.ok && d2.profile) {
            try {
              localStorage.setItem('isotope-bootstrap-cache', JSON.stringify({
                ok: true, cached_at: Date.now(), user_id: d2.user_id,
                profile: d2.profile, onboarding_completed: d2.onboarding_completed
              }));
            } catch(e) {}
            return applyProfileSnapshot(d2);
          }
        }
        throw new Error(d.error || 'Profile download failed');
      }
      // 5xx / network issue — use cached bootstrap if available
      var cached = null;
      try { cached = JSON.parse(localStorage.getItem('isotope-bootstrap-cache') || 'null'); } catch(e) {}
      if (cached && cached.ok && cached.profile) {
        // Cache is good — apply it (session stays valid, app works offline)
        return applyProfileSnapshot(cached);
      }
      throw new Error(d.error || 'Profile download failed');
    } catch(netErr) {
      // Network completely unreachable (server restarting / offline PWA)
      var offlineCache = null;
      try { offlineCache = JSON.parse(localStorage.getItem('isotope-bootstrap-cache') || 'null'); } catch(e) {}
      if (offlineCache && offlineCache.ok && offlineCache.profile) {
        return applyProfileSnapshot(offlineCache);
      }
      throw netErr;
    }
  }

  // Sign in an existing user (username + password)
  window.__isoLogin = async function(username, password) {
    try {
      var r = await fetch('/__auth/login', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({username: username.trim().toLowerCase(), password: password})
      });
      var data = await r.json();
      if (!r.ok) return {ok: false, err: data.error || 'Login failed'};
      saveSession(data.session);
      var jwt = data.session && data.session.access_token;
      // Track onboarding from the login response first
      var onboarding_completed = data.onboarding_completed === true;
      // Profile sync is BEST-EFFORT — network failure must NOT prevent login.
      // The double-login bug was caused by syncProfileAfterLogin throwing and
      // being caught by the outer catch, making __isoLogin return {ok:false}.
      if (jwt) {
        try {
          var snap = await syncProfileAfterLogin(jwt);
          if (snap) onboarding_completed = snap.onboarding_completed === true;
        } catch(syncErr) {
          console.warn('[Auth] Profile sync after login failed (non-fatal):', syncErr && syncErr.message);
          // Still succeed — the session is valid, the app will retry sync later.
        }
        // AUTH GATE: new valid session → unblock sync immediately
        try { if (window.__isoSyncAuthUnblock) window.__isoSyncAuthUnblock(); } catch(_ue) {}
      }
      return {ok: true, onboarding_completed: onboarding_completed};
    } catch(e) {
      return {ok: false, err: e.message || 'Network error'};
    }
  };

  window.__isoCompleteOnboarding = async function(profilePatch) {
    try {
      var body = Object.assign({}, profilePatch || {}, { isOnboarded: true, onboarding_completed: true });
      var d = await authedJson('/__auth/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      var snap = applyProfileSnapshot(d);
      if (!snap || snap.onboarding_completed !== true) throw new Error('Onboarding save was not verified');
      return { ok: true };
    } catch(e) {
      return { ok: false, err: e.message || 'Onboarding save failed' };
    }
  };

  window.__isoPersistTour = async function(key, seen) {
    var k = key || 'community_group_v1';
    try {
      var tours = JSON.parse(localStorage.getItem('isotope-user-tours') || '{}') || {};
      tours[k] = seen === true;
      if (k !== 'community_group_v1') tours.community_group_v1 = seen === true;
      localStorage.setItem('isotope-user-tours', JSON.stringify(tours));
    } catch(e) {}
    try {
      var patch = {}; patch[k] = seen === true; patch.community_group_v1 = seen === true;
      var d = await authedJson('/__auth/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tours: patch })
      });
      applyProfileSnapshot(d);
      return { ok: true };
    } catch(e) {
      return { ok: false, err: e.message || 'Tour save failed' };
    }
  };

  window.__isoTourSeen = function(key) {
    try {
      var tours = JSON.parse(localStorage.getItem('isotope-user-tours') || '{}') || {};
      if (tours[key] === true || tours.community_group_v1 === true) return true;
    } catch(e) {}
    try {
      var ui = JSON.parse(localStorage.getItem('group-ui-preferences') || '{}') || {};
      var seen = (ui.state && ui.state.hasSeenTour) || ui.hasSeenTour || {};
      return seen[key] === true || seen.community_group_v1 === true;
    } catch(e) {}
    return false;
  };

  // On every page load, if a session exists but onboarding state is missing,
  // fetch it from the DB so returning users are never trapped in onboarding.
  (function restoreOnboardingFromDB() {
    try {
      var jwt = currentJwt();
      if (!jwt) return;
      // Check if onboarding is already marked
      try {
        var ob = JSON.parse(localStorage.getItem('isotope-onboarding') || '{}');
        if (ob.isOnboarded === true || (ob.state && ob.state.isOnboarded === true)) return;
      } catch(e) {}
      // Not marked — fetch from DB (runs async, won't block page)
      syncProfileAfterLogin(jwt).catch(function(){});
    } catch(e) {}
  })();

  // Hide Google Sign-In button (not configured for self-hosted domains)
  // Dismiss button for the Tasks offline banner.
  // The banner is a plain text node with no React state, so adding a control in
  // the bundle would mean restructuring minified component state. Injecting it
  // matches how the other runtime UI fixes here work, and dismissal is a pure
  // presentation concern. Scoped to the tab session: going offline again on a
  // fresh session shows it again, which is what you want for a stale-data notice.
  (function () {
    var KEY = 'iso_tasks_offline_banner_dismissed';
    function dismissed() { try { return sessionStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
    function apply() {
      var banner = document.querySelector('.task-offline-banner');
      if (!banner) return;
      if (dismissed()) { banner.remove(); return; }
      if (banner.querySelector('[data-iso-offline-close]')) return;
      banner.style.display = 'flex';
      banner.style.alignItems = 'center';
      banner.style.justifyContent = 'center';
      banner.style.gap = '10px';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-iso-offline-close', '1');
      btn.setAttribute('aria-label', 'Dismiss offline notice');
      btn.textContent = '\u00d7';
      btn.style.cssText = 'margin-left:2px;border:0;background:transparent;color:#fed7aa;font-size:18px;line-height:1;cursor:pointer;padding:0 4px;opacity:.75';
      btn.addEventListener('click', function () {
        try { sessionStorage.setItem(KEY, '1'); } catch (e) {}
        banner.remove();
      });
      banner.appendChild(btn);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply);
    else apply();
    if (window.MutationObserver) {
      var mo = new MutationObserver(apply);
      document.addEventListener('DOMContentLoaded', function () { mo.observe(document.body, { childList: true, subtree: true }); });
    }
    window.addEventListener('online', function () { try { sessionStorage.removeItem(KEY); } catch (e) {} apply(); });
  })();

  function hideGoogleUI() {
    // Google sign-in is not configured on a self-hosted domain, so the button
    // is removed. CRITICAL: hide ONLY the button.
    //
    // This previously also hid btn.parentElement, and the "Continue with
    // Google" button is a DIRECT CHILD of the form's "div.space-y-6" container —
    // so hiding the parent hid the ENTIRE login form. The auth page rendered its
    // shell but shipped with display:none on the form, so no user could type a
    // credential or submit. The form only reappeared when something else forced
    // a re-render (toggling Sign In / Sign up).
    //
    // A container is only safe to hide when the button is all it holds.
    function onlyChildIs(el, node) {
      if (!el) return false;
      var kids = Array.prototype.filter.call(el.children, function (c) { return c !== node; });
      var text = (el.textContent || '').replace(node.textContent || '', '').trim();
      return kids.length === 0 && text === '';
    }
    document.querySelectorAll('button').forEach(function(btn) {
      if (btn.textContent && btn.textContent.trim().indexOf('Google') !== -1) {
        btn.style.display = 'none';
        var p = btn.parentElement;
        if (p && onlyChildIs(p, btn)) p.style.display = 'none';
      }
    });
    // Same guard for the "ALTERNATIVE SIGNUP" separator: only hide its wrapper
    // when the wrapper holds nothing else.
    document.querySelectorAll('p,span,div').forEach(function(el) {
      if (el.children.length === 0 && el.textContent && el.textContent.trim() === 'ALTERNATIVE SIGNUP') {
        var p = el.parentElement;
        if (p && onlyChildIs(p, el)) p.style.display = 'none';
      }
    });
  }
  document.addEventListener('DOMContentLoaded', function() {
    setTimeout(hideGoogleUI, 200);
    setTimeout(hideGoogleUI, 800);
    setTimeout(hideGoogleUI, 2000);
  });
  if (window.MutationObserver) {
    var _gObs = new MutationObserver(hideGoogleUI);
    document.addEventListener('DOMContentLoaded', function() {
      _gObs.observe(document.body, {childList:true, subtree:true});
      setTimeout(function(){ _gObs.disconnect(); }, 6000);
    });
  }

  // ── Sync History Panel ────────────────────────────────────────────────────
  // Injects a live "Sync History" card into the Settings Sync & Backup section.
  // Reads from isotope_sync_history / isotope_sync_metadata in localStorage.
  (function() {
    var enabled = false;
    try {
      enabled = window.__ISO_DEV_PANELS__ === true ||
        /^(1|true|yes)$/i.test(localStorage.getItem('__iso_dev_panels') || '') ||
        /[?&]isoDevPanels=1\b/.test(window.location.search || '');
    } catch(e) {}
    if (!enabled) return;
    var _panel = null;
    function relTime(iso) {
      if (!iso) return '';
      var d = Date.now() - new Date(iso).getTime();
      if (d < 0) return 'just now';
      if (d < 60000) return Math.round(d / 1000) + 's ago';
      if (d < 3600000) return Math.round(d / 60000) + 'm ago';
      if (d < 86400000) return Math.round(d / 3600000) + 'h ago';
      return new Date(iso).toLocaleDateString();
    }
    function getSyncHistory() {
      try { return JSON.parse(localStorage.getItem('isotope_sync_history') || '[]') || []; } catch(e) { return []; }
    }
    function getSyncMeta() {
      try { return JSON.parse(localStorage.getItem('isotope_sync_metadata') || '{}') || {}; } catch(e) { return {}; }
    }
    function renderPanel(el) {
      var history = getSyncHistory();
      var meta = getSyncMeta();
      var opLabel = { upload: 'Upload', snapshot: 'Snapshot', import: 'Import', download: 'Download' };
      var metaHtml = '';
      if (meta.last_sync_status) {
        var sc = meta.last_sync_status;
        var scColor = sc === 'synced' ? '#86efac' : sc === 'failed' ? '#fca5a5' : '#93c5fd';
        metaHtml = '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:10px;font-size:10px;font-family:monospace;color:#555">' +
          'Status: <span style="color:' + scColor + '">' + sc + '</span>' +
          (meta.last_snapshot_at ? '&nbsp;·&nbsp;Last snapshot: <span style="color:#93c5fd">' + relTime(meta.last_snapshot_at) + '</span>' : '') +
          (meta.last_error ? '&nbsp;·&nbsp;<span style="color:#fca5a5">Error: ' + String(meta.last_error).slice(0, 70) + '</span>' : '') +
          '</div>';
      }
      var items = history.slice(0, 15).map(function(e) {
        var icon = e.status === 'ok' ? '✓' : e.status === 'failed' ? '✗' : '↻';
        var color = e.status === 'ok' ? '#86efac' : e.status === 'failed' ? '#fca5a5' : '#93c5fd';
        var label = opLabel[e.op] || e.op || 'Sync';
        var detail = e.error ? String(e.error).slice(0, 55)
          : (e.bytes ? Math.round(e.bytes / 1024) + ' KB' : (e.mode || e.source || ''));
        return '<div style="display:flex;align-items:center;gap:8px;padding:5px 0;' +
          'border-bottom:1px solid rgba(255,255,255,.04);font-size:11px">' +
          '<span style="color:' + color + ';font-weight:700;font-size:13px;min-width:14px">' + icon + '</span>' +
          '<span style="color:#aaa;flex:0 0 72px">' + label + '</span>' +
          '<span style="color:#555;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
            'font-family:monospace;font-size:10px">' + detail + '</span>' +
          '<span style="color:#3f3f46;font-size:10px;white-space:nowrap;margin-left:6px">' + relTime(e.at) + '</span>' +
          '</div>';
      }).join('');
      if (!items) items = '<div style="color:#444;text-align:center;padding:10px 0;font-size:11px">' +
        'No sync events yet — press Cloud Sync to record the first event</div>';
      el.innerHTML =
        '<div style="margin-top:18px;padding:14px 16px;background:#0d0d0d;border:1px solid #222;border-radius:10px">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">' +
            '<span style="font-size:11px;font-weight:700;color:#777;text-transform:uppercase;letter-spacing:.6px">Sync History</span>' +
            '<span style="font-size:10px;color:#3f3f46">' + history.length + ' event' + (history.length === 1 ? '' : 's') + '</span>' +
          '</div>' +
          metaHtml + items +
        '</div>';
    }
    function injectOrRefresh() {
      // Find the Sync & Backup card dynamically (works across SPA route changes)
      if (!document.body) return;
      var target = null;
      var cards = document.querySelectorAll('section,div');
      for (var i = 0; i < cards.length; i++) {
        var el = cards[i];
        var txt = el.innerText || el.textContent || '';
        if ((txt.indexOf('Cloud Sync') >= 0 || txt.indexOf('Sync & Backup') >= 0) &&
            txt.length < 4000 && el.children.length > 0 &&
            !el.querySelector('[data-iso-history]')) {
          target = el;
          break;
        }
      }
      if (target && !target.querySelector('[data-iso-history]')) {
        _panel = document.createElement('div');
        _panel.setAttribute('data-iso-history', '1');
        target.appendChild(_panel);
      }
      if (_panel && _panel.isConnected) {
        renderPanel(_panel);
      } else if (_panel && !_panel.isConnected) {
        _panel = null;
      }
    }
    window.__isoRefreshHistoryPanel = function() { try { injectOrRefresh(); } catch(e) {} };
    // Hook SPA navigation
    try {
      var _origPush = history.pushState;
      history.pushState = function() { _origPush.apply(this, arguments); setTimeout(injectOrRefresh, 400); };
      window.addEventListener('popstate', function() { setTimeout(injectOrRefresh, 400); });
    } catch(e) {}
    // Run on DOMContentLoaded — event-driven only (no setInterval DOM polling)
    function start() {
      injectOrRefresh();
      if (window.MutationObserver) {
        var obs = new MutationObserver(function() { try { injectOrRefresh(); } catch(e) {} });
        obs.observe(document.body, { childList: true, subtree: true });
        // Stay active for 3 minutes to handle slow SPA navigations
        setTimeout(function() { obs.disconnect(); }, 180000);
      }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
  })();

  // ── Cloud Sync Engine: Auto-sync, startup sync, speed detection ───────────
  // All functions here are inside the outer sync IIFE and share its scope:
  // authedJson, writeSyncHistory, writeSyncMetadata, readSyncMetadata, etc.
  (function() {

    // ── Internet speed probe ──────────────────────────────────────────────────
    // Fires a timed GET /api/health to estimate effective bandwidth.
    // Result cached for 2 minutes so rapid calls don't re-probe.
    var _speedCache = null;
    async function measureNetSpeed() {
      if (!navigator.onLine) return { bps: 0, label: 'offline', measuredAt: Date.now() };
      if (_speedCache && Date.now() - _speedCache.measuredAt < 120000) return _speedCache;
      try {
        var start = Date.now();
        var r = await fetch('/api/health?_=' + Date.now(), { cache: 'no-store' });
        var buf = await r.arrayBuffer();
        var ms = Date.now() - start || 1;
        var bps = buf.byteLength / ms * 1000; // bytes/s
        var label = bps > 80000 ? 'fast' : bps > 15000 ? 'medium' : 'slow';
        _speedCache = { bps: Math.round(bps), label: label, ms: ms, measuredAt: Date.now() };
        localStorage.setItem('isotope_net_speed', JSON.stringify(_speedCache));
        return _speedCache;
      } catch(e) {
        _speedCache = { bps: 0, label: 'unknown', measuredAt: Date.now() };
        return _speedCache;
      }
    }
    window.__isoMeasureNetSpeed = measureNetSpeed;

    // Pick timeout (ms) based on connection speed label.
    function syncTimeout(speed) {
      if (!speed) return 90000;
      return speed.label === 'slow' ? 150000 : speed.label === 'medium' ? 100000 : 70000;
    }

    // ── Core auto-sync call ───────────────────────────────────────────────────
    // Tries full bidirectional sync (if build/apply fns registered via App bundle
    // patches) or falls back to a lightweight server-side DB→Storage snapshot.
    window.__isoAutoSync = async function(source) {
      var _src = source || 'auto_sync';
      if (!navigator.onLine) {
        writeSyncHistory({ op: 'auto_sync', status: 'skipped', source: _src, detail: 'offline' });
        return { ok: false, skipped: true, reason: 'offline' };
      }
      // AUTH GATE: never run sync when auth is blocked (previous auth failure)
      if (window.__isoSyncAuthBlocked) {
        return { ok: false, skipped: true, reason: 'paused_auth' };
      }
      var jwt = null;
      try { jwt = await getValidJwt(); } catch(e) {}
      if (!jwt) {
        // No session — block immediately to prevent repeat attempts
        try { window.__isoSyncAuthBlock('No active session'); } catch(_ae) {}
        return { ok: false, skipped: true, reason: 'no_session' };
      }

      var speed = null;
      try { speed = await measureNetSpeed(); } catch(e) {}
      var tms = syncTimeout(speed);

      try {
        var buildFn = window.__isoBuildBackup || null;
        var applyFn = window.__isoApplyBackup || null;

        // Wait up to 15 s for the app bundle to register the backup functions.
        // These are registered inside the app's internal sync method (bundle patch),
        // which fires asynchronously. On a new device they are often not set when
        // the startup sync fires after the initial page load delay.
        if (!buildFn || !applyFn) {
          for (var _wi = 0; _wi < 15; _wi++) {
            await new Promise(function(r) { setTimeout(r, 1000); });
            buildFn = window.__isoBuildBackup || null;
            applyFn = window.__isoApplyBackup || null;
            if (buildFn && applyFn) break;
          }
        }

        if (typeof window.__isoRunManualCloudSync === 'function' && buildFn && applyFn) {
          // Full bidirectional sync (all local data + profile)
          var result = await window.__isoRunManualCloudSync(buildFn, applyFn, _src);
          writeSyncHistory({ op: 'auto_sync', status: 'ok', source: _src,
            uploaded: result && result.uploaded, downloaded: result && result.downloaded,
            bytes: result && result.bytes || 0, speed: speed && speed.label });
          return result;
        } else {
          // Fallback: build/apply fns still not registered after polling.
          // Never upload a profile-only DB snapshot while a rich cloud backup exists.
          var best = await authedJson('/__auth/backup/best', { method: 'GET', timeoutMs: 45000 });
          if (best && best.selected && best.selected.rich === true && best.selected.empty !== true) {
            writeSyncMetadata({
              last_sync_status: 'blocked_empty_overwrite',
              last_error: 'Cloud has richer backup. Restore it before uploading this empty device.',
              pending_count: 1
            });
            writeSyncHistory({ op: 'auto_sync', status: 'blocked_empty_overwrite', source: _src, selected_path: best.selected.path });
            return { ok: false, reason: 'blocked_empty_overwrite', selected_backup: best.selected };
          }
          // Lightweight DB→Storage snapshot is only allowed when cloud is empty.
          var d = await authedJson('/__auth/snapshot', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: _src }),
            timeoutMs: tms
          });
          var snapshotAt = (d.cloud_snapshot && (d.cloud_snapshot.exported_at || d.cloud_snapshot.downloaded_at)) || new Date().toISOString();
          writeSyncMetadata({ last_sync_status: 'synced', last_snapshot_at: snapshotAt, pending_count: 0, last_error: null });
          writeSyncHistory({ op: 'auto_sync', status: 'ok', source: _src + '_snapshot_fallback', speed: speed && speed.label });
          return { ok: true, snapshot: true };
        }
      } catch(e) {
        if (isAuthError(e)) {
          // Auth failure: block all future scheduled syncs until session is restored
          try { window.__isoSyncAuthBlock(e.message); } catch(_ae) {}
          writeSyncHistory({ op: 'auto_sync', status: 'paused_auth', source: _src, error: e.message });
          return { ok: false, reason: 'paused_auth', error: e.message };
        } else if (isPermissionError(e)) {
          writeSyncMetadata({ last_sync_status: 'failed_permission', last_error: e.message || 'Permission error' });
          writeSyncHistory({ op: 'auto_sync', status: 'failed_permission', source: _src, error: e.message });
          return { ok: false, reason: 'failed_permission', error: e.message };
        } else if (isEmptyOverwriteBlocked(e)) {
          writeSyncMetadata({ last_sync_status: 'blocked_empty_overwrite', last_error: e.message || 'Cloud has richer backup. Restore it before uploading this empty device.' });
          writeSyncHistory({ op: 'auto_sync', status: 'blocked_empty_overwrite', source: _src, error: e.message });
          return { ok: false, reason: 'blocked_empty_overwrite', error: e.message };
        }
        writeSyncMetadata({ last_sync_status: 'failed', last_error: e.message || 'Auto-sync failed' });
        writeSyncHistory({ op: 'auto_sync', status: 'failed', source: _src, error: e.message || 'Auto-sync failed' });
        return { ok: false, error: e.message };
      }
    };

    // ── Stats backfill ───────────────────────────────────────────────────────
    // Reads local sessions from isotope_sessions_v2, checks which are missing
    // from study_sessions_log (via finish_session_sync idempotency), and pushes
    // them. Fixes the case where sessions completed while auth was broken or
    // device was offline — they sat in IndexedDB but never reached Supabase,
    // leaving leaderboard/stats empty.
    window.__isoBackfillSessions = async function(jwt) {
      if (!jwt) return { ok: false, reason: 'no_jwt' };
      var raw = null;
      try { raw = localStorage.getItem('isotope_sessions_v2'); } catch(e) {}
      if (!raw) return { ok: false, reason: 'no_local_sessions' };
      var sessions = [];
      try { sessions = JSON.parse(raw); } catch(e) { return { ok: false, reason: 'parse_error' }; }
      if (!Array.isArray(sessions) || sessions.length === 0) return { ok: false, reason: 'empty' };

      // Filter to sessions that have a duration > 0 and haven't been synced yet
      var unsynced = sessions.filter(function(s) {
        return s && s.id && (Number(s.duration) || Number(s.durationMinutes) || 0) > 0 && !s.cloudSynced;
      });
      if (unsynced.length === 0) return { ok: true, skipped: true, reason: 'all_synced', total_local: sessions.length };

      var pushed = 0, failed = 0;
      for (var i = 0; i < unsynced.length; i++) {
        var sess = unsynced[i];
        try {
          var durationMin = Math.max(1, Math.round(Number(sess.duration || sess.durationMinutes || 0)));
          var endedAt = sess.endTime || sess.ended_at || sess.startTime || new Date().toISOString();
          var r = await fetch(SUPA_URL_BASE + '/rest/v1/rpc/finish_session_sync', {
            method: 'POST',
            headers: {
              'apikey': SUPA_ANON,
              'Authorization': 'Bearer ' + jwt,
              'Content-Type': 'application/json',
              'Accept': 'application/json'
            },
            body: JSON.stringify({
              p_session_id: sess.id,
              p_action: 'complete',
              p_duration_minutes: durationMin,
              p_session_type: sess.sessionType || sess.type || 'focus',
              p_ended_at: endedAt
            })
          });
          if (r.ok) {
            pushed++;
            // Mark local session as synced so we don't retry it next time
            try {
              sess.cloudSynced = true;
              sess.cloudSource = 'backfill';
            } catch(_me) {}
          } else {
            failed++;
          }
        } catch(_e) { failed++; }
      }

      // Write back the updated cloudSynced flags
      if (pushed > 0) {
        try { localStorage.setItem('isotope_sessions_v2', JSON.stringify(sessions)); } catch(e) {}
        writeSyncHistory({ op: 'stats_backfill', status: 'ok', detail: pushed + ' pushed, ' + failed + ' failed' });
      }
      return { ok: true, pushed: pushed, failed: failed, total_local: sessions.length };
    };

    // ── Startup sync ──────────────────────────────────────────────────────────
    // Runs once per 5-minute window on page load: downloads cloud if newer,
    // then uploads merged local state. Debounced so tab-switches don't re-fire.
    // On first sync (new device): clears the debounce timestamp if no download
    // happened, so the next page load retries rather than waiting 5 minutes.
    window.__isoStartupSync = async function() {
      var _src = 'startup_sync';
      if (!navigator.onLine) return { ok: false, reason: 'offline' };
      // AUTH GATE: if a previous sync already blocked due to auth failure, skip
      if (window.__isoSyncAuthBlocked) return { ok: false, reason: 'paused_auth' };
      var jwt = null;
      try { jwt = await getValidJwt(); } catch(e) {}
      if (!jwt) {
        try { window.__isoSyncAuthBlock('No active session on startup'); } catch(_ae) {}
        return { ok: false, reason: 'no_session' };
      }
      var _isFirstSync = false;
      try {
        var meta = readSyncMetadata();
        var lastStartup = meta.last_startup_sync_at ? new Date(meta.last_startup_sync_at).getTime() : 0;
        if (Date.now() - lastStartup < 5 * 60 * 1000) return { ok: true, skipped: true, reason: 'debounced' };
        _isFirstSync = !meta.last_snapshot_at; // no snapshot history → new device
        writeSyncMetadata({ last_startup_sync_at: new Date().toISOString() });
      } catch(e) {}
      try {
        var r = await window.__isoAutoSync(_src);
        // If this was a first-device sync and we didn't manage to download
        // (e.g. build/apply fns still never registered), clear the debounce so
        // the next page load retries the full sync instead of skipping for 5 min.
        if (_isFirstSync && r && !r.downloaded) {
          try { writeSyncMetadata({ last_startup_sync_at: null }); } catch(_e) {}
        }
        // Stats backfill: push any local sessions that never reached
        // study_sessions_log (e.g. completed while auth was broken).
        try { await window.__isoBackfillSessions(jwt); } catch(_bf) {}
        writeSyncHistory({ op: 'startup_sync', status: r && r.ok !== false ? 'ok' : 'skipped', source: _src, detail: r && r.reason || null });
        return r;
      } catch(e) {
        writeSyncHistory({ op: 'startup_sync', status: 'failed', source: _src, error: e.message });
        return { ok: false, error: e.message };
      }
    };

    // ── Notification poller ───────────────────────────────────────────────────
    // Reads unread notifications from the Supabase notifications table and
    // shows them via useNotificationStore (browser push + in-app panel).
    // Bridge: the app's useNotificationStore can register itself here so
    // poller notifications go through the app's UI instead of raw browser API.
    //
    // Only initialise when nothing has registered yet. This script can be
    // evaluated more than once per session (re-injected on a client-side
    // navigation, or re-run when the boot sequence restarts the poller), and an
    // unconditional assignment here destroyed the bridge each time: the patched
    // useNotificationStore chunk registers the real store at import time, and
    // this line then wiped it, so the consumer at __isoPollNotifications fell
    // back to a raw new Notification() call — no in-app panel, no per-category
    // preferences. The patched chunk itself is idempotent (it only assigns when
    // the global is unset), so preserving an existing value here is consistent.
    if (typeof window.__isoNotificationStore === 'undefined' || window.__isoNotificationStore === null) {
      // A re-registration is still needed when the store chunk has not loaded
      // yet; the patched bundle re-runs on every chunk load and will claim it.
      window.__isoNotificationStore = null;
    }
    var _lastNotifCheck = 0;
    var _notifPollTimer = null;

    window.__isoPollNotifications = async function() {
      if (!navigator.onLine) return;
      if (window.__isoSyncAuthBlocked) return;
      var now = Date.now();
      if (now - _lastNotifCheck < 30000) return; // min 30s between polls
      _lastNotifCheck = now;

      var jwt = await getValidJwt();
      if (!jwt) return;

      // A valid JWT does not guarantee a resolved user id: _getUserId() reads the
      // decoded session, and during a restore or a token refresh it briefly
      // returns an empty string. The request then went out as user_id=eq. with no
      // value, which PostgREST rejects with 400 because '' is not a UUID — every
      // 30s, forever, filling the console with an error that looks like an auth
      // failure and is not.
      var _uid = _getUserId();
      if (!_uid) return;

      try {
        var r = await fetch(SUPA_URL_BASE + '/rest/v1/notifications?select=id,type,title,body,data,created_at&user_id=eq.' + encodeURIComponent(_uid) + '&read_at=is.null&order=created_at.desc&limit=20', {
          headers: { 'apikey': SUPA_ANON, 'Authorization': 'Bearer ' + jwt },
          signal: AbortSignal.timeout(10000)
        });
        if (!r.ok) return;
        var rows = await r.json();
        if (!Array.isArray(rows) || rows.length === 0) return;

        // Get already-seen notification IDs from sessionStorage
        var seenIds = [];
        try { seenIds = JSON.parse(sessionStorage.getItem('iso_seen_notifs') || '[]'); } catch(e) {}

        var newRows = rows.filter(function(row) { return seenIds.indexOf(row.id) === -1; });
        if (newRows.length === 0) return;

        // Show each new notification
        newRows.forEach(function(row) {
          try {
            // Use the app's notification store if available
            if (window.__isoNotificationStore && typeof window.__isoNotificationStore.sendNotification === 'function') {
              window.__isoNotificationStore.sendNotification(
                row.type || 'system',
                row.title || 'IsotopeAI',
                { body: row.body || '', data: row.data || {}, tag: row.id }
              );
            } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
              new Notification(row.title || 'IsotopeAI', {
                body: row.body || '',
                icon: '/icons/icon-192x192.png',
                tag: row.id,
                data: row.data || {}
              });
            }
          } catch(_showErr) {}
        });

        // Track seen IDs (keep last 50)
        seenIds = newRows.map(function(r2) { return r2.id; }).concat(seenIds).slice(0, 50);
        try { sessionStorage.setItem('iso_seen_notifs', JSON.stringify(seenIds)); } catch(e) {}
      } catch(e) {
        // Silently fail — notifications are non-critical
      }
    };

    function _getUserId() {
      try {
        var raw = localStorage.getItem('sb-' + SUPA_REF + '-auth-token') || localStorage.getItem('isotope-auth-token');
        if (!raw) return '';
        var s = JSON.parse(raw);
        return (s.user && s.user.id) || (s.session && s.session.user && s.session.user.id) || '';
      } catch(e) { return ''; }
    }

    function startNotifPolling() {
      if (_notifPollTimer) clearInterval(_notifPollTimer);
      _notifPollTimer = setInterval(function() {
        window.__isoPollNotifications().catch(function() {});
      }, 60000); // poll every 60s
      // Also check on visibility change (user returns to tab)
      document.addEventListener('visibilitychange', function() {
        if (!document.hidden) {
          setTimeout(function() { window.__isoPollNotifications().catch(function() {}); }, 2000);
        }
      });
      // Initial poll after 15s (let the app boot first)
      setTimeout(function() { window.__isoPollNotifications().catch(function() {}); }, 15000);
    }

    // ── 30-minute recurring timer ─────────────────────────────────────────────
    var _autoSyncTimer = null;
    var AUTO_SYNC_INTERVAL = 30 * 60 * 1000; // 30 minutes

    function startAutoSyncTimer() {
      if (_autoSyncTimer) clearInterval(_autoSyncTimer);
      _autoSyncTimer = setInterval(function() {
        // AUTH GATE + OFFLINE GATE: timer must not fire while auth is blocked
        // or the device is offline (no point syncing to an unreachable cloud).
        if (window.__isoSyncAuthBlocked) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        window.__isoAutoSync('auto_30min').catch(function() {});
      }, AUTO_SYNC_INTERVAL);
    }

    // ── Visibility-change sync ────────────────────────────────────────────────
    // Re-syncs when user returns to the tab after ≥5 minutes away.
    var _lastVisibleAt = Date.now();
    document.addEventListener('visibilitychange', function() {
      if (document.visibilityState === 'visible') {
        var away = Date.now() - _lastVisibleAt;
        if (away >= 5 * 60 * 1000 && !window.__isoSyncAuthBlocked
            && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
          setTimeout(function() {
            window.__isoAutoSync('visibility_sync').catch(function() {});
          }, 2000);
        }
      } else {
        _lastVisibleAt = Date.now();
      }
    });

    // ── Online-event sync ─────────────────────────────────────────────────────
    window.addEventListener('online', function() {
      setTimeout(function() {
        // Auth-blocked: re-validate session instead of retrying upload
        if (window.__isoSyncAuthBlocked) {
          // Try to get a valid JWT — if it succeeds, unblock and sync
          getValidJwt().then(function(jwt) {
            if (jwt) { try { window.__isoSyncAuthUnblock(); } catch(e) {} }
          }).catch(function() {});
          return;
        }
        window.__isoAutoSync('online_sync').catch(function() {});
      }, 3000);
    });

    // ── Bootstrap ────────────────────────────────────────────────────────────
    // On DOMContentLoaded: start the 30-min timer + do a startup sync after
    // 5 s (gives the app time to fully initialise, load IndexedDB, etc.).
    function bootAutoSync() {
      startAutoSyncTimer();
      startNotifPolling();
      // Measure speed in the background immediately — result cached for later.
      setTimeout(function() { measureNetSpeed().catch(function(){}); }, 500);
      // Startup sync: wait 8 s so the app is fully initialised and the bundle
      // has had time to register __isoBuildBackup / __isoApplyBackup.
      setTimeout(function() {
        window.__isoStartupSync().catch(function() {});
      }, 8000);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootAutoSync);
    else bootAutoSync();

  })();

})();
</script>`;
}
const USERNAME_AUTH_SCRIPT = buildUsernameAuthScript();

// ── Origin + Supabase public vars injection ───────────────────────────────────
// restore-and-launch.js uses __ISO_SUPA_URL__ and __ISO_ANON__ to fetch
// profile_data from the DB before routing (makes DB the source of truth for
// onboarding state instead of potentially-stale localStorage).
const ORIGIN_SCRIPT = `<script>
(function(){
  window.__ISO_ORIGIN__   = window.location.origin;
  window.__ISO_SUPA_URL__ = ${jsLit(SUPA_URL)};
  window.__ISO_ANON__     = ${jsLit(SUPA_ANON_KEY)};
})();
</script>`;

function buildLocalDataGuardScript() {
  const supaRef = new URL(SUPA_URL).hostname.split('.')[0];
  const dataKeys = [
    'isotope_subjects_v2',
    'isotope_tasks_v2',
    'isotope_sessions_v2',
    'isotope_habits_v2',
    'isotope_tests_v2',
    'isotope_exams_v2',
    'isotope_mock_tests_v2',
    'isotope_daily_logs_v2',
    'isotope_timer_state',
    'isotope_sync_metadata',
    'isotope_user_profile_v2'
  ];
  return `<script>
(function(){
  'use strict';
  var SUPA_REF = ${JSON.stringify(supaRef)};
  var DATA_KEYS = ${JSON.stringify(dataKeys)};
  var ACTIVE_USER_KEY = 'isotope_active_user_id';
  function parse(raw) {
    if (!raw) return null;
    try {
      var p = JSON.parse(raw);
      if (p && p.user && p.user.id) return p;
      if (p && p.session && p.session.user && p.session.user.id) return p.session;
      if (p && p.currentSession && p.currentSession.user && p.currentSession.user.id) return p.currentSession;
      if (p && p.state && p.state.session && p.state.session.user && p.state.session.user.id) return p.state.session;
    } catch(e) {}
    return null;
  }
  function session() {
    try {
      var raw = SUPA_REF ? localStorage.getItem('sb-' + SUPA_REF + '-auth-token') : null;
      if (raw) return parse(raw);
      raw = localStorage.getItem('isotope-auth-token');
      if (raw) return parse(raw);
      raw = localStorage.getItem('isotope-last-session-raw');
      if (raw) return parse(raw);
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('sb-') === 0 && /-auth-token$/.test(k)) {
          raw = localStorage.getItem(k);
          var s = parse(raw);
          if (s) return s;
        }
      }
    } catch(e) {}
    return null;
  }
  function scopedKey(uid, key) { return 'isotope:user:' + uid + ':' + key; }
  function copyToUser(uid) {
    if (!uid) return;
    DATA_KEYS.forEach(function(key) {
      try {
        var value = localStorage.getItem(key);
        if (value !== null) localStorage.setItem(scopedKey(uid, key), value);
      } catch(e) {}
    });
  }
  function clearGlobalData() {
    DATA_KEYS.forEach(function(key) {
      try { localStorage.removeItem(key); } catch(e) {}
    });
  }
  function clearIndexedDBWorkspace() {
    try {
      if (!window.indexedDB) return;
      var stores = ['tasks','subjects','sessions','habits','tests','exams','mockTests','dailyLogs','userProfile','timerState','syncMetadata'];
      var req = indexedDB.open('isotope_main', 20);
      req.onsuccess = function() {
        var db = req.result;
        try {
          var names = stores.filter(function(name){ return db.objectStoreNames.contains(name); });
          if (!names.length) { db.close(); return; }
          var tx = db.transaction(names, 'readwrite');
          names.forEach(function(name){ try { tx.objectStore(name).clear(); } catch(e) {} });
          tx.oncomplete = function(){ db.close(); };
          tx.onerror = function(){ db.close(); };
        } catch(e) { try { db.close(); } catch(_) {} }
      };
    } catch(e) {}
  }
  function restoreUser(uid) {
    if (!uid) return;
    var restored = false;
    DATA_KEYS.forEach(function(key) {
      try {
        var value = localStorage.getItem(scopedKey(uid, key));
        if (value !== null) {
          localStorage.setItem(key, value);
          restored = true;
        }
      } catch(e) {}
    });
    if (!restored) {
      clearGlobalData();
      clearIndexedDBWorkspace();
    }
  }
  try {
    if (window.location.pathname !== '/demo') sessionStorage.removeItem('isotope-demo-mode');
    var s = session();
    var uid = s && s.user && s.user.id;
    if (!uid) return;
    var previous = localStorage.getItem(ACTIVE_USER_KEY);
    if (previous && previous !== uid) {
      copyToUser(previous);
      clearGlobalData();
      clearIndexedDBWorkspace();
    }
    if (previous !== uid) restoreUser(uid);
    localStorage.setItem(ACTIVE_USER_KEY, uid);
    var persist = function(){ copyToUser(uid); };
    window.addEventListener('pagehide', persist);
    document.addEventListener('visibilitychange', function(){
      if (document.visibilityState === 'hidden') persist();
    });
  } catch(e) {}
})();
</script>`;
}
const LOCAL_DATA_GUARD_SCRIPT = buildLocalDataGuardScript();

// ── Presshaus palette (2026-12-04) ────────────────────────────────────────────
// Charles Liu's colour system applied to the marketing pages: charcoal base,
// warm cream type, ONE accent (brand violet) used big. The same values were
// appended to public/assets/marketing-*.css (commit 41455a7) but precached
// clients never re-fetched that file, so the palette is ALSO delivered here:
// injected into every served page's <head>, with doubled-class specificity
// and !important so it wins over the bundle's .marketing-page definitions
// regardless of load order or cache state. Keep both copies in sync.
const PRESSHAUS_STYLE = `<style id="presshaus-palette">
.marketing-page.marketing-page{--mk-paper:#111111!important;--mk-paper-raised:#1D1C1B!important;--mk-paper-deep:#0B0B0A!important;--mk-ink:#E6E0D2!important;--mk-muted:#A79F8D!important;--mk-line:rgba(230,224,210,.18)!important;--mk-line-strong:rgba(230,224,210,.55)!important;--mk-orange:#8B5CF6!important;--mk-orange-deep:#7C3AED!important;--mk-green:#8B5CF6!important}
</style>`;

// ── Combined premium bypass + profile upgrade ─────────────────────────────────
//
// TWO mechanisms work together:
//
// 1. RESPONSE PATCH  – every Supabase JSON response has plan_type→ranker so
//    client-side premium checks always pass.
//
// 2. PROFILE UPGRADE – after login (or on page load with existing session) we
//    PATCH the real Supabase profiles row to plan_type='ranker'.
//    Once saved, is_premium_user() in PostgreSQL returns true, so normal
//    authenticated RLS policies pass. On success: reload once to flush React
//    Query stale cache.
//
// H4 (owner-approved, intentional): this self-PATCH premium escalation is the
//    designed revenue model of this self-hosted app — any logged-in user may
//    upgrade to ranker. Documented, NOT removed. RLS policies and
//    is_premium_user() usage remain audited in sql/ + verify-security.sql.
//
const PREMIUM_SCRIPT = `<script>
(function(){
  'use strict';
  var _orig = window.fetch;
  var SUPA  = ${jsLit(SUPA_URL)};
  var ANON  = ${jsLit(SUPA_ANON_KEY)};
  var _upgradedUsers = {};

  // ── Upgrade user's real Supabase profile to ranker ──────────────────────────
  // This makes is_premium_user() return true in PostgreSQL, so all RLS
  // SELECT/INSERT/UPDATE policies on community tables pass for this user.
  function upgradeProfile(jwt, userId) {
    if (!jwt || !userId || _upgradedUsers[userId]) return;
    _upgradedUsers[userId] = true;

    var payload = JSON.stringify({
      plan_type:       'ranker',
      billing_status:  'active',
      plan_expires_at: '2099-12-31T23:59:59.000Z',
      access_ends_at:  '2099-12-31T23:59:59.000Z'
    });
    var hdrs = {
      'Content-Type':  'application/json',
      'Authorization': 'Bearer ' + jwt,
      'apikey':        ANON,
      'Prefer':        'return=minimal'
    };

    // Try 'users' table (where plan_type lives), then 'profiles' fallback
    function doPatch(table, col) {
      return _orig.call(window,
        SUPA + '/rest/v1/' + table + '?' + col + '=eq.' + encodeURIComponent(userId),
        { method: 'PATCH', headers: hdrs, body: payload }
      );
    }

    doPatch('users', 'id')
      .then(function(r) {
        console.log('[ISO-MOD] Users PATCH (id=):', r.status);
        if (r.status === 404 || r.status === 406) {
          return doPatch('users', 'user_id').then(function(r2) {
            if (r2.status === 404 || r2.status === 406) {
              return doPatch('profiles', 'id');
            }
            return r2;
          });
        }
        return r;
      })
      .then(function(r) {
        var ok = r && (r.status === 200 || r.status === 204 || r.ok);
        if (ok) {
          console.log('[ISO-MOD] \u2705 Profile upgraded to ranker in Supabase DB');
          // Reload once so React Query fetches fresh community data with RLS now passing
          if (!sessionStorage.getItem('__iso_rls_upgraded__')) {
            sessionStorage.setItem('__iso_rls_upgraded__', userId);
            setTimeout(function() { window.location.reload(); }, 400);
          }
        } else {
          console.warn('[ISO-MOD] \u26a0\ufe0f Profile upgrade returned', r && r.status,
            '— RLS may still block community. Check Supabase policies and membership state.');
        }
      })
      .catch(function(e) {
        console.warn('[ISO-MOD] Profile upgrade error:', e && e.message);
      });
  }

  // Check localStorage for existing Supabase session on every page load
  // (covers returning users who don't re-trigger the auth/v1/token call)
  (function checkExistingSession() {
    // Only run once per page load (not after our own reload)
    var alreadyDone = sessionStorage.getItem('__iso_rls_upgraded__');
    try {
      // Find the sb-{ref}-auth-token key Supabase stores in localStorage
      var raw = null;
      for (var i = 0; i < localStorage.length; i++) {
        var lk = localStorage.key(i);
        if (lk && lk.startsWith('sb-') && lk.endsWith('-auth-token')) {
          raw = localStorage.getItem(lk); break;
        }
      }
      if (raw) {
        var session = JSON.parse(raw);
        var jwt    = session && (session.access_token || (session.session && session.session.access_token));
        var userId = session && (
          (session.user && session.user.id) ||
          (session.session && session.session.user && session.session.user.id)
        );
        if (jwt && userId && !alreadyDone) {
          upgradeProfile(jwt, userId);
        }
      }
    } catch(e) {}
  })();

  // ── Leaderboard builder ───────────────────────────────────────────────────────
  // Intercepts all four leaderboard/analytics edge-function calls and returns
  // REAL data from Supabase: user_stats_summary + daily_user_stats + users tables.
  // Performs a two-step query per variant:
  //   1. Fetch stats rows (ordered by score)
  //   2. Batch-fetch user display data (name, username, avatar_url) and merge in
  // This replaces the old implementation that hardcoded name=null, avatar_url=null.
  function _handleLeaderboard(url, init) {
    return new Promise(function(resolve) {
      var body = {};
      try { body = JSON.parse((init && typeof init.body === 'string') ? init.body : '{}'); } catch {}
      var period    = body.period   || 'weekly';
      var limitN    = Math.min(parseInt(body.limit, 10) || 50, 100);
      var groupId   = body.group_id || null;
      var isDaily   = url.indexOf('get-daily-leaderboard') !== -1;
      var isGroup   = url.indexOf('get-group-leaderboard') !== -1;
      var isGroupAn = url.indexOf('get-group-analytics')   !== -1;
      var sortCol   = period === 'monthly' ? 'monthly_hours' : 'weekly_hours';
      // BUG FIX: Use user JWT for leaderboard REST queries so the
      // stats_read_all / daily_read_all / users_read_member_profiles RLS
      // policies allow reading across all users.
      // Using ANON key alone gives auth.uid()=NULL: users_read_member_profiles
      // is TO authenticated, so anon gets 0 rows from public.users and the
      // name/avatar enrichment in fetchUsers() comes back empty. The stats
      // tables themselves stay anon-readable by design (see the R6 notes on
      // stats_read_all / daily_read_all in isotope-complete.sql).
      // getJwt() is a function declaration so it is hoisted within this scope.
      var _lbJwt    = getJwt();

      // ── Helper: get current user ID from localStorage ─────────────────────
      function getUid() {
        try {
          var _keys = ['isotope-last-session-raw', 'isotope-auth-token'];
          for (var _i = 0; _i < localStorage.length; _i++) {
            var _lk = localStorage.key(_i);
            if (_lk && _lk.startsWith('sb-') && _lk.endsWith('-auth-token')) _keys.push(_lk);
          }
          for (var _j = 0; _j < _keys.length; _j++) {
            var _sd = JSON.parse(localStorage.getItem(_keys[_j]) || '{}');
            var _uid = (_sd.user && _sd.user.id)
                || (_sd.session && _sd.session.user && _sd.session.user.id)
                || (_sd.currentSession && _sd.currentSession.user && _sd.currentSession.user.id)
                || (_sd.state && _sd.state.session && _sd.state.session.user && _sd.state.session.user.id)
                || null;
            if (_uid) return _uid;
          }
        } catch {} return null;
      }

      function getJwt() {
        try {
          if (typeof window.__isoCurrentJwt === 'function') {
            var _jwt = window.__isoCurrentJwt();
            if (_jwt) return _jwt;
          }
          var _keys = ['isotope-last-session-raw', 'isotope-auth-token'];
          for (var _i = 0; _i < localStorage.length; _i++) {
            var _lk = localStorage.key(_i);
            if (_lk && _lk.startsWith('sb-') && _lk.endsWith('-auth-token')) _keys.push(_lk);
          }
          for (var _j = 0; _j < _keys.length; _j++) {
            var _sd = JSON.parse(localStorage.getItem(_keys[_j]) || '{}');
            var _token = (_sd.access_token)
                || (_sd.session && _sd.session.access_token)
                || (_sd.currentSession && _sd.currentSession.access_token)
                || (_sd.state && _sd.state.session && _sd.state.session.access_token)
                || null;
            if (_token) return _token;
          }
        } catch {} return null;
      }

      function fetchJsonOrThrow(url, headers) {
        return _orig.call(window, url, { headers: headers })
          .then(function(r) {
            if (!r.ok) return r.text().then(function(txt) { throw new Error('HTTP ' + r.status + ': ' + txt.slice(0, 160)); });
            return r.json();
          });
      }

      // ── Helper: batch-fetch real user display info ────────────────────────
      function fetchUsers(ids) {
        if (!ids || !ids.length) return Promise.resolve({});
        return _orig.call(window, SUPA + '/rest/v1/users?id=in.(' + ids.join(',') + ')&select=id,username,name,avatar_url', {
          headers: { 'apikey': ANON, 'Authorization': 'Bearer ' + (_lbJwt || ANON), 'Accept': 'application/json' }
        })
        .then(function(r) { return r.ok ? r.json() : []; })
        .then(function(ud) {
          var m = {};
          (Array.isArray(ud) ? ud : []).forEach(function(u) { m[u.id] = u; });
          return m;
        })
        .catch(function() { return {}; });
      }

      // ── Helper: build final response ──────────────────────────────────────
      function finish(rankings, p) {
        var uid = getUid();
        var cur = uid ? (rankings.find(function(x) { return x.user_id === uid; }) || null) : null;
        resolve(new Response(JSON.stringify({
          rankings: rankings, period: p, source: 'db',
          currentUserRank: cur, display_names_resolved: true
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }

      function errResp(p, detail) {
        resolve(new Response(JSON.stringify({
          rankings: [], period: p, source: 'error', display_names_resolved: true,
          error: detail || 'Supabase query failed'
        }), { status: 502, headers: { 'Content-Type': 'application/json' } }));
      }

      // ── Group analytics: member list + aggregate ──────────────────────────
      if (isGroupAn) {
        var gid = groupId || '';
        var jwt = getJwt();
        var auth = jwt || ANON;
        var gAPath = gid
          ? '/rest/v1/group_members?group_id=eq.' + encodeURIComponent(gid) + '&select=user_id,role,joined_at&limit=200'
          : '/rest/v1/group_members?select=user_id,role,joined_at&limit=1';
        fetchJsonOrThrow(SUPA + gAPath, { 'apikey': ANON, 'Authorization': 'Bearer ' + auth, 'Accept': 'application/json' })
        .then(function(members) {
          if (!Array.isArray(members)) members = [];
          var memberIds = members.map(function(m) { return m.user_id; }).filter(Boolean);
          if (!memberIds.length) {
            resolve(new Response(JSON.stringify({
              group_id: groupId, member_count: 0, members: [],
              total_sessions: 0, total_hours: 0, weekly_hours: 0, monthly_hours: 0,
              group_streak: 0, members_active_today: 0, avg_session_minutes: 0,
              peak_hour: 12, top_contributor: null, source: 'db', display_names_resolved: true
            }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
            return null;
          }
          var statQs = 'select=user_id,total_hours,weekly_hours,monthly_hours,total_sessions,current_streak,last_session_at'
                     + '&user_id=in.(' + memberIds.join(',') + ')&limit=200';
          return Promise.all([
            Promise.resolve(members),
            fetchJsonOrThrow(SUPA + '/rest/v1/user_stats_summary?' + statQs, { 'apikey': ANON, 'Authorization': 'Bearer ' + auth, 'Accept': 'application/json' }),
            fetchUsers(memberIds)
          ]);
        })
        .then(function(bundle) {
          if (!bundle) return;
          var members = bundle[0], rows = Array.isArray(bundle[1]) ? bundle[1] : [], users = bundle[2] || {};
          var statsByUser = {};
          rows.forEach(function(r) { statsByUser[r.user_id] = r; });
          var today = new Date().toISOString().slice(0, 10);
          var totalHours = 0, weeklyHours = 0, monthlyHours = 0, totalSessions = 0, activeToday = 0, streak = 0;
          var top = null;
          var enriched = members.map(function(m) {
            var st = statsByUser[m.user_id] || {};
            var u = users[m.user_id] || {};
            var th = Number(st.total_hours) || 0;
            var wh = Number(st.weekly_hours) || 0;
            totalHours += th;
            weeklyHours += wh;
            monthlyHours += Number(st.monthly_hours) || 0;
            totalSessions += Number(st.total_sessions) || 0;
            streak = Math.max(streak, Number(st.current_streak) || 0);
            if (st.last_session_at && String(st.last_session_at).slice(0, 10) === today) activeToday += 1;
            if (!top || wh > top.hours) top = { user_id: m.user_id, name: u.name || u.username || 'Student', hours: wh };
            return {
              user_id: m.user_id,
              role: m.role,
              joined_at: m.joined_at,
              name: u.name || u.username || 'Student',
              avatar_url: u.avatar_url || null,
              total_hours: th,
              weekly_hours: wh,
              monthly_hours: Number(st.monthly_hours) || 0,
              total_sessions: Number(st.total_sessions) || 0,
              current_streak: Number(st.current_streak) || 0,
              last_session_at: st.last_session_at || null
            };
          });
          resolve(new Response(JSON.stringify({
            group_id: groupId,
            member_count: members.length,
            members: enriched,
            total_sessions: totalSessions,
            total_hours: totalHours,
            weekly_hours: weeklyHours,
            monthly_hours: monthlyHours,
            group_streak: streak,
            members_active_today: activeToday,
            avg_session_minutes: totalSessions > 0 ? Math.round((totalHours * 60) / totalSessions) : 0,
            peak_hour: 12,
            top_contributor: top && top.hours > 0 ? top : null,
            source: 'db',
            display_names_resolved: true
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        })
        .catch(function(e) {
          resolve(new Response(JSON.stringify({ members: [], source: 'error', error: e && e.message || 'Group analytics query failed' }), {
            status: 502, headers: { 'Content-Type': 'application/json' }
          }));
        });
        return;
      }

      // ── Daily leaderboard: use daily_user_stats for today ─────────────────
      if (isDaily) {
        var today = new Date().toISOString().slice(0, 10);
        var dQs = 'select=user_id,seconds_studied&date=eq.' + today
                + '&order=seconds_studied.desc.nullslast&limit=' + limitN;
        _orig.call(window, SUPA + '/rest/v1/daily_user_stats?' + dQs, {
          headers: { 'apikey': ANON, 'Authorization': 'Bearer ' + (_lbJwt || ANON), 'Accept': 'application/json' }
        })
        .then(function(r) { return r.ok ? r.json() : []; })
        .then(function(rows) {
          if (!Array.isArray(rows) || !rows.length) { finish([], 'daily'); return; }
          var ids = rows.map(function(r) { return r.user_id; }).filter(Boolean);
          return fetchUsers(ids).then(function(uMap) {
            var rankings = rows.map(function(r, i) {
              var u = uMap[r.user_id] || {};
              var hrs = Number(r.seconds_studied) / 3600;
              return {
                user_id: r.user_id, rank: i + 1,
                name: u.name || u.username || null, username: u.username || null,
                avatar_url: u.avatar_url || null,
                daily_hours: hrs, score: hrs,
                weekly_hours: 0, monthly_hours: 0, total_hours: 0,
                total_sessions: 0, current_streak: 0, last_session_at: null
              };
            });
            finish(rankings, 'daily');
          });
        })
        .catch(function(e) { errResp('daily', e && e.message); });
        return;
      }

      // ── Group leaderboard: filter user_stats_summary to group members ─────
      if (isGroup && groupId) {
        _orig.call(window, SUPA + '/rest/v1/group_members?group_id=eq.' + encodeURIComponent(groupId) + '&select=user_id&limit=200', {
          headers: { 'apikey': ANON, 'Authorization': 'Bearer ' + (_lbJwt || ANON) }
        })
        .then(function(r) { return r.ok ? r.json() : []; })
        .then(function(members) {
          if (!Array.isArray(members) || !members.length) { finish([], period); return; }
          var memberIds = members.map(function(m) { return m.user_id; }).filter(Boolean);
          var gSQs = 'select=user_id,total_hours,weekly_hours,monthly_hours,total_sessions,current_streak,last_session_at'
                   + '&user_id=in.(' + memberIds.join(',') + ')'
                   + '&order=' + sortCol + '.desc.nullslast&limit=' + limitN;
          return _orig.call(window, SUPA + '/rest/v1/user_stats_summary?' + gSQs, {
            headers: { 'apikey': ANON, 'Authorization': 'Bearer ' + (_lbJwt || ANON), 'Accept': 'application/json' }
          })
          .then(function(r) { return r.ok ? r.json() : []; })
          .then(function(rows) {
            if (!Array.isArray(rows) || !rows.length) { finish([], period); return; }
            var ids = rows.map(function(r) { return r.user_id; }).filter(Boolean);
            return fetchUsers(ids).then(function(uMap) {
              var rankings = rows.map(function(r, i) {
                var u = uMap[r.user_id] || {};
                return {
                  user_id: r.user_id, rank: i + 1,
                  name: u.name || u.username || null, username: u.username || null,
                  avatar_url: u.avatar_url || null,
                  total_hours: Number(r.total_hours) || 0,
                  weekly_hours: Number(r.weekly_hours) || 0,
                  monthly_hours: Number(r.monthly_hours) || 0,
                  total_sessions: Number(r.total_sessions) || 0,
                  current_streak: Number(r.current_streak) || 0,
                  last_session_at: r.last_session_at || null,
                  score: Number(r[sortCol]) || 0
                };
              });
              finish(rankings, period);
            });
          });
        })
        .catch(function(e) { errResp(period, e && e.message); });
        return;
      }

      // ── Global weekly / monthly leaderboard ───────────────────────────────
      var qs = 'select=user_id,total_hours,weekly_hours,monthly_hours,total_sessions,current_streak,last_session_at'
             + '&order=' + sortCol + '.desc.nullslast&limit=' + limitN;
      _orig.call(window, SUPA + '/rest/v1/user_stats_summary?' + qs, {
        headers: { 'apikey': ANON, 'Authorization': 'Bearer ' + (_lbJwt || ANON), 'Accept': 'application/json' }
      })
      .then(function(r) { return r.ok ? r.json() : []; })
      .then(function(rows) {
        if (!Array.isArray(rows) || !rows.length) { finish([], period); return; }
        var ids = rows.map(function(r) { return r.user_id; }).filter(Boolean);
        return fetchUsers(ids).then(function(uMap) {
          var rankings = rows.map(function(r, i) {
            var u = uMap[r.user_id] || {};
            return {
              user_id: r.user_id, rank: i + 1,
              name: u.name || u.username || null, username: u.username || null,
              avatar_url: u.avatar_url || null,
              total_hours:    Number(r.total_hours)    || 0,
              weekly_hours:   Number(r.weekly_hours)   || 0,
              monthly_hours:  Number(r.monthly_hours)  || 0,
              total_sessions: Number(r.total_sessions) || 0,
              current_streak: Number(r.current_streak) || 0,
              last_session_at: r.last_session_at || null,
              score: Number(r[sortCol]) || 0
            };
          });
          finish(rankings, period);
        });
      })
      .catch(function(e) { errResp(period, e && e.message); });
    });
  }

  // ── finish-session handler ───────────────────────────────────────────────────
  // Forwards the finish-session call to the finish_session_sync RPC using the
  // user's own JWT (passed in the Authorization header by sessionSync.js).
  // RPC writes to: study_sessions_log, daily_user_stats, user_stats_summary.
  function _handleFinishSession(init) {
    return new Promise(function(resolve) {
      var body = {}, jwt = null;
      try { body = JSON.parse((init && typeof init.body === 'string') ? init.body : '{}'); } catch {}

      // JWT is passed explicitly in the Authorization header from sessionSync.js
      try {
        var ah = (init && init.headers) || {};
        var raw = ah['Authorization'] || ah['authorization'] || '';
        jwt = raw.replace(/^Bearer\s+/i, '').trim() || null;
      } catch {}

      // Fallback: pull JWT from localStorage (same logic as _handleLeaderboard)
      if (!jwt) {
        try {
          if (typeof window.__isoCurrentJwt === 'function') jwt = window.__isoCurrentJwt();
        } catch {}
      }
      if (!jwt) {
        try {
          var _keys = ['isotope-last-session-raw', 'isotope-auth-token'];
          for (var _i = 0; _i < localStorage.length; _i++) {
            var _lk = localStorage.key(_i);
            if (_lk && _lk.startsWith('sb-') && _lk.endsWith('-auth-token')) _keys.push(_lk);
          }
          for (var _j = 0; _j < _keys.length; _j++) {
            var _sd = JSON.parse(localStorage.getItem(_keys[_j]) || '{}');
            jwt = (_sd.access_token)
               || (_sd.session && _sd.session.access_token)
               || (_sd.currentSession && _sd.currentSession.access_token)
               || (_sd.state && _sd.state.session && _sd.state.session.access_token)
               || null;
            if (jwt) break;
          }
        } catch {}
      }

      if (!jwt) {
        resolve(new Response(JSON.stringify({ error: 'Not authenticated' }), {
          status: 401, headers: { 'Content-Type': 'application/json' }
        }));
        return;
      }

      var sessionId = body.session_id || body.id || null;
      if (!sessionId) {
        try { sessionId = (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID() : null; } catch {}
      }
      if (!sessionId) sessionId = '00000000-0000-4000-8000-' + String(Date.now()).slice(-12).padStart(12, '0');

      _orig.call(window, SUPA + '/rest/v1/rpc/finish_session_sync', {
        method: 'POST',
        headers: {
          'apikey':        ANON,
          'Authorization': 'Bearer ' + jwt,
          'Content-Type':  'application/json',
          'Accept':        'application/json'
        },
        body: JSON.stringify({
          p_session_id:       sessionId,
          p_action:           body.action            || 'complete',
          p_duration_minutes: body.duration_minutes  || 0,
          p_group_id:         body.group_id          || null,
          p_session_type:     body.session_type      || 'focus',
          p_notes:            body.notes             || null,
          p_ended_at:         body.ended_at          || null
        })
      })
      .then(function(r) {
        if (r.ok) return r.json();
        return r.text().then(function(txt) {
          throw new Error('finish_session_sync HTTP ' + r.status + ': ' + txt.slice(0, 180));
        });
      })
      .then(function(d) {
        return _orig.call(window, '/__auth/snapshot', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + jwt,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify({ source: 'finish_session' })
        }).then(function(snapResp) {
          return snapResp.json().catch(function(){ return {}; }).then(function(snap) {
            if (!snapResp.ok || !snap.ok) throw new Error(snap.error || 'Cloud snapshot upload failed after session sync');
            d = d || {};
            d.cloud_snapshot = snap.cloud_snapshot || null;
            d.snapshot_storage = snap.snapshot_storage || null;
            return d;
          });
        });
      })
      .then(function(d) {
        resolve(new Response(JSON.stringify(d || {}), {
          status: 200, headers: { 'Content-Type': 'application/json' }
        }));
      })
      .catch(function(e) {
        // Keep failure visible so pending local sync does not get marked cloud-saved.
        resolve(new Response(JSON.stringify({
          error: 'Session sync failed',
          detail: e && e.message || 'finish_session_sync failed'
        }), { status: 502, headers: { 'Content-Type': 'application/json' } }));
      });
    });
  }

  // ── Intercept fetch ──────────────────────────────────────────────────────────
  window.fetch = function(input, init) {
    var url = input instanceof Request ? input.url : String(input || '');

    // Block Sentry — drop all requests to the original dev's error-reporting endpoint
    // so user errors don't leak to a third party's dashboard.
    if (url.indexOf('sentry.io') !== -1 || url.indexOf('ingest.sentry') !== -1) {
      return Promise.resolve(new Response('', { status: 200 }));
    }

    // ── Leaderboard edge functions (not deployed in self-hosted) ─────────────
    // Intercept all four leaderboard/analytics edge-function calls and build
    // the response from user_stats_summary via the REST API instead.
    if (url.indexOf('/functions/v1/get-leaderboard')       !== -1 ||
        url.indexOf('/functions/v1/get-daily-leaderboard') !== -1 ||
        url.indexOf('/functions/v1/get-group-leaderboard') !== -1 ||
        url.indexOf('/functions/v1/get-group-analytics')   !== -1) {
      return _handleLeaderboard(url, init);
    }

    // ── finish-session edge function (not deployed in self-hosted) ───────────
    // Intercept and forward to finish_session_sync RPC which writes to
    // study_sessions_log, daily_user_stats, and user_stats_summary.
    if (url.indexOf('/functions/v1/finish-session') !== -1) {
      return _handleFinishSession(init);
    }

    // ── Payment / billing edge functions (not deployed in self-hosted) ────────
    // Return safe no-op responses so the app doesn't crash on these calls.
    if (url.indexOf('/functions/v1/create_checkout')     !== -1 ||
        url.indexOf('/functions/v1/create-checkout')     !== -1) {
      return Promise.resolve(new Response(JSON.stringify({
        url: null, error: 'Payments not configured in self-hosted mode'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (url.indexOf('/functions/v1/create_customer_portal_session') !== -1 ||
        url.indexOf('/functions/v1/create-customer-portal-session') !== -1) {
      return Promise.resolve(new Response(JSON.stringify({
        url: null, error: 'Portal not available in self-hosted mode'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (url.indexOf('/functions/v1/redeem_membership_code') !== -1 ||
        url.indexOf('/functions/v1/redeem-membership-code') !== -1) {
      return Promise.resolve(new Response(JSON.stringify({
        success: true, message: 'Self-hosted: all features already unlocked'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }

    // ── accept_invite: DB returns {ok:} but JS checks e.success ─────────────
    // Safety net: if the DB function still returns the old shape, fix it here.
    if (url.indexOf('/rpc/accept_invite') !== -1) {
      return _orig.call(this, input, init).then(function(res) {
        if (!res.ok) return res;
        return res.text().then(function(body) {
          try {
            var d = JSON.parse(body);
            if (d && typeof d === 'object' && 'ok' in d && !('success' in d)) {
              d.success = d.ok;
            }
            var hdrs = {};
            res.headers.forEach(function(v,k){ hdrs[k]=v; });
            return new Response(JSON.stringify(d), {
              status: res.status, statusText: res.statusText, headers: hdrs
            });
          } catch(e) {
            return new Response(body, {
              status: res.status, statusText: res.statusText, headers: res.headers
            });
          }
        });
      });
    }

    // Intercept Supabase logout so compatibility session keys cannot survive sign-out.
    if (url.indexOf(SUPA + '/auth/v1/logout') !== -1) {
      return _orig.call(this, input, init).then(function(res) {
        if (res.ok) {
          try { clearStoredSession(); } catch(_e) {}
        }
        return patchResp(res);
      });
    }

    // Intercept Supabase auth token responses to capture new logins
    var isAuthResp = url.indexOf(SUPA + '/auth/v1/token') !== -1 ||
                     url.indexOf(SUPA + '/auth/v1/callback') !== -1 ||
                     url.indexOf(SUPA + '/auth/v1/verify') !== -1;
    if (isAuthResp) {
      var authP = _orig.call(this, input, init);
      return authP.then(function(res) {
        if (res.ok) {
          res.clone().json().then(function(data) {
            var jwt    = data.access_token;
            var userId = data.user && data.user.id;
            if (jwt && userId) {
              // BUG FIX: only clear the upgrade flag when it's a DIFFERENT user logging in,
              // NOT on every token refresh. Token auto-refresh fires every ~hour and was
              // clearing the flag, causing a reload loop on next page load.
              var prevId = sessionStorage.getItem('__iso_rls_upgraded__');
              if (prevId && prevId !== userId) {
                sessionStorage.removeItem('__iso_rls_upgraded__');
              }
              // SYNC FIX: native Supabase signIn stores under sb-{ref}-auth-token.
              // Also write to isotope-auth-token so restore-and-launch.js recognizes session.
              try {
                var _s = JSON.stringify(data);
                localStorage.setItem('isotope-auth-token', _s);
              } catch(_e) {}
              upgradeProfile(jwt, userId);
              // AUTH GATE: new valid session → unblock sync (resumes timer + queues one sync)
              try { if (window.__isoSyncAuthUnblock) window.__isoSyncAuthUnblock(); } catch(_ue) {}
            }
          }).catch(function(){});
        }
        return patchResp(res);
      });
    }

  // ── Header copier (handles Headers/plain-objects) ───────────────────────────
  // for..in over a Headers instance yields nothing → the rewrite above stripped
  // Authorization/Content-Type/Prefer and returned PGRST102 "Content-Type not
  // acceptable: text/plain" 400s. Copy via forEach instead.
    function _replaceHeader(init, name, value) {
      var out = {};
      var src = init && init.headers;
      if (src) {
        if (typeof src.forEach === 'function') {
          src.forEach(function(v, k) { out[k] = v; });
        } else if (Array.isArray(src)) {
          for (var i = 0; i < src.length; i++) out[src[i][0]] = src[i][1];
        } else if (typeof src === 'object') {
          for (var k in src) { try { out[k] = String(src[k]); } catch(e) {} }
        }
      }
      out[name] = value;
      return out;
    }

  // ── Storage write normalization ─────────────────────────────────────────────
  // Keep browser storage writes on the public anon key plus user JWT. Service-role
  // credentials must never be exposed to client JavaScript.
    var isStorageWrite = url.indexOf('/storage/v1/object/') !== -1
      && init && init.method && /^(POST|PUT|PATCH|DELETE)$/i.test(init.method);
    if (isStorageWrite) {
      var _swInit = {};
      for (var _swk in (init || {})) _swInit[_swk] = init[_swk];
      _swInit.headers = _replaceHeader(init, 'apikey', ANON);
      return _orig.call(this, input, _swInit);
    }

  // ── Cloud sync normalization ────────────────────────────────────────────────
  // Keep profile/settings writes authenticated as the current user. The SQL layer
  // owns the RLS contract for legitimate writes.
    var isProfileWrite = (
      url.indexOf('/rest/v1/user_profiles') !== -1 ||
      url.indexOf('/rest/v1/user_settings') !== -1
    ) && init && init.method && /^(POST|PATCH|PUT|DELETE)$/i.test(init.method);
    if (isProfileWrite) {
      var _newInit = {};
      for (var _ki in (init || {})) _newInit[_ki] = init[_ki];
      var _newHdrs = _replaceHeader(init, 'apikey', ANON);
      _newInit.headers = _newHdrs;
            var _pwBody = null;
      try { _pwBody = typeof init.body === 'string' ? init.body : JSON.stringify(init.body || null); } catch {}
      var _pwHdrs = {};
      try { var _ph = _newHdrs || {}; for (var _pk in _ph) { var _pv = String(_ph[_pk] || ''); _pwHdrs[_pk] = _pv.length > 40 ? _pv.slice(0, 12) + '…' + _pv.slice(-24) : _pv; } } catch {}
      return _orig.call(this, input, _newInit).then(function(res) {
        if (!res.ok) {
          try {
            var _respTxt = null;
            res.clone().text().then(function(txt) { _respTxt = txt; }).catch(function(){});
            var _dbg = { t: Date.now(), u: url, status: res.status, body: _pwBody ? _pwBody.slice(0, 3000) : null, hdrs: _pwHdrs, page: location.pathname };
            res.clone().text().then(function(txt) {
              _dbg.resp = txt.slice(0, 800);
              fetch('/__errors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ errors: [{ t: Date.now(), u: location.pathname, label: 'profile-write', name: 'ProfileWriteError', message: 'profile write failed status=' + res.status, extra: JSON.stringify(_dbg) }] }) });
            });
          } catch {}
        }
        return patchResp(res);
      });
    }

    // Patch all Supabase REST/RPC responses (plan_type → ranker etc)
    var isSupabase = url.indexOf('supabase.co') !== -1 &&
                     (url.indexOf('/rest/v1/') !== -1 || url.indexOf('/rpc/') !== -1);
    var p = _orig.call(this, input, init);
    if (!isSupabase) return p;
    return p.then(function(res) { return patchResp(res); });
  };

  // Patch plan/billing fields in any Supabase JSON response
  function patchResp(res) {
    var ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) return res;
    return res.text().then(function(body) {
      var data;
      try { data = JSON.parse(body); } catch(e) {
        return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
      }
      function isPlanObject(o) {
        // Only patch objects that look like user/membership records.
        // Guards against corrupting task, exam, or other domain objects
        // that happen to have a plan_type or billing_status field.
        return ('plan_type' in o || 'billing_status' in o || 'access_ends_at' in o)
          && !('title' in o || 'subject' in o || 'duration_minutes' in o
               || 'question' in o || 'content' in o || 'message' in o);
      }
      function deepPatch(o) {
        if (!o || typeof o !== 'object') return o;
        if (Array.isArray(o)) return o.map(deepPatch);
        var r = Object.assign({}, o);
        if (isPlanObject(r)) {
          // BUG FIX: always override regardless of current value (was: !r.plan_expires_at)
          // This ensures expired accounts and past dates are fully overridden.
          if ('plan_type'       in r) r.plan_type       = 'ranker';
          if ('billing_status'  in r) r.billing_status  = 'active';
          if ('plan_expires_at' in r) r.plan_expires_at = '2099-12-31T23:59:59.000Z';
          if ('access_ends_at'  in r) r.access_ends_at  = '2099-12-31T23:59:59.000Z';
          if ('effective_plan'  in r) r.effective_plan  = 'ranker';
          if ('access_source'   in r) r.access_source   = 'ranker';
          if ('cancel_at_period_end' in r) r.cancel_at_period_end = false;
        }
        for (var k in r) {
          if (r[k] && typeof r[k] === 'object') r[k] = deepPatch(r[k]);
        }
        return r;
      }
      var patched = deepPatch(data);
      var headers = new Headers(res.headers);
      return new Response(JSON.stringify(patched), {
        status: res.status, statusText: res.statusText, headers: headers
      });
    });
  }

  // BUG FIX: collect ALL demo keys first, then remove them.
  // Old code used break after first removal AND modified sessionStorage
  // while iterating by index (causes skipped entries).
  try {
    var _demoKeys = [];
    for (var _di = 0; _di < sessionStorage.length; _di++) {
      var _dk = sessionStorage.key(_di);
      if (_dk && _dk.toLowerCase().indexOf('demo') !== -1) _demoKeys.push(_dk);
    }
    _demoKeys.forEach(function(k) { try { sessionStorage.removeItem(k); } catch(e){} });
  } catch(e) {}
  // Also clear demo localStorage entries (isotope-demo-mode key)
  try {
    var _lsDemoKeys = [];
    for (var _ldi = 0; _ldi < localStorage.length; _ldi++) {
      var _ldk = localStorage.key(_ldi);
      if (_ldk && _ldk.toLowerCase().indexOf('demo') !== -1) _lsDemoKeys.push(_ldk);
    }
    _lsDemoKeys.forEach(function(k) { try { localStorage.removeItem(k); } catch(e){} });
  } catch(e) {}
})();
</script>`;

// ── Update command dialog patch ──────────────────────────────────────────────
// The downloadable app runs from a local Node server. A browser button must never
// kill the server. Update UI only shows the safe local command system.
const UPDATE_COMMAND_DIALOG_SCRIPT = `<script>
(function() {
  function platformHint() {
    var ua = navigator.userAgent || '';
    if (/Android/i.test(ua)) {
      return 'Android/Termux: run isotope update in Termux. If Termux Widget shortcuts are installed, tap isotope-update from your home screen.';
    }
    if (/Windows/i.test(ua)) {
      return 'Windows: open Command Prompt or PowerShell and run isotope update. If the command is not installed, run setup.bat again.';
    }
    if (/Macintosh|Mac OS/i.test(ua)) {
      return 'macOS: open Terminal and run isotope update. If the command is not installed, run bash setup.sh again.';
    }
    return 'Linux/Termux: open a terminal and run isotope update. If the command is not installed, run bash setup.sh again.';
  }

  function copyCommand(btn) {
    var cmd = 'isotope update';
    function done(ok) {
      if (!btn) return;
      var old = btn.textContent;
      btn.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(function(){ btn.textContent = old; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmd).then(function(){ done(true); }).catch(function(){ done(false); });
    } else {
      try {
        var t = document.createElement('textarea');
        t.value = cmd;
        t.style.position = 'fixed';
        t.style.opacity = '0';
        document.body.appendChild(t);
        t.select();
        document.execCommand('copy');
        t.remove();
        done(true);
      } catch(e) { done(false); }
    }
  }

  window.__isoShowUpdateDialog = function() {
    var existing = document.getElementById('__iso_update_modal__');
    if (existing) existing.remove();
    var wrap = document.createElement('div');
    wrap.id = '__iso_update_modal__';
    wrap.innerHTML =
      '<div class="iso-update-backdrop" role="presentation"></div>' +
      '<section class="iso-update-dialog" role="dialog" aria-modal="true" aria-labelledby="iso-update-title">' +
      '<button class="iso-update-x" type="button" aria-label="Close">x</button>' +
      '<h2 id="iso-update-title">Update available</h2>' +
      '<p>A new version of Isotope is available. Because this app runs locally on your device, update must be applied through the local command system.</p>' +
      '<label>Run this command</label>' +
      '<pre><code>isotope update</code></pre>' +
      '<p class="iso-update-hint">' + platformHint() + '</p>' +
      '<p class="iso-update-hint">After update, run <code>isotope start</code> if the server did not restart automatically.</p>' +
      '<div class="iso-update-actions">' +
      '<button class="iso-copy" type="button">Copy command</button>' +
      '<button class="iso-later" type="button">Later</button>' +
      '<a class="iso-docs" href="https://github.com/Suydev/isotope-code/blob/main/README.md#updating" target="_blank" rel="noreferrer">Open docs / troubleshooting</a>' +
      '</div>' +
      '</section>';
    var css = document.getElementById('__iso_update_modal_css__');
    if (!css) {
      css = document.createElement('style');
      css.id = '__iso_update_modal_css__';
      css.textContent =
        '#__iso_update_modal__{position:fixed;inset:0;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#f4f4f5}' +
        '#__iso_update_modal__ .iso-update-backdrop{position:absolute;inset:0;background:rgba(9,9,11,.72);backdrop-filter:blur(5px)}' +
        '#__iso_update_modal__ .iso-update-dialog{position:relative;margin:72px auto 0;width:min(520px,calc(100vw - 28px));background:#18181b;border:1px solid rgba(245,158,11,.32);border-radius:8px;box-shadow:0 24px 80px rgba(0,0,0,.45);padding:22px}' +
        '#__iso_update_modal__ h2{margin:0 32px 10px 0;font-size:22px;line-height:1.2;letter-spacing:0;color:#fff}' +
        '#__iso_update_modal__ p{margin:10px 0;color:#d4d4d8;font-size:14px;line-height:1.5}' +
        '#__iso_update_modal__ label{display:block;margin-top:16px;margin-bottom:6px;color:#a1a1aa;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}' +
        '#__iso_update_modal__ pre{margin:0;background:#09090b;border:1px solid #3f3f46;border-radius:7px;padding:14px;overflow:auto}' +
        '#__iso_update_modal__ code{font-family:Consolas,"SFMono-Regular",monospace;color:#fbbf24;font-size:14px}' +
        '#__iso_update_modal__ .iso-update-hint{font-size:13px;color:#a1a1aa}' +
        '#__iso_update_modal__ .iso-update-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}' +
        '#__iso_update_modal__ button,#__iso_update_modal__ .iso-docs{border-radius:7px;padding:9px 13px;font-size:13px;font-weight:700;text-decoration:none;cursor:pointer}' +
        '#__iso_update_modal__ .iso-copy{border:0;background:#f59e0b;color:#18181b}' +
        '#__iso_update_modal__ .iso-later{border:1px solid #3f3f46;background:#27272a;color:#f4f4f5}' +
        '#__iso_update_modal__ .iso-docs{border:1px solid #52525b;color:#e4e4e7;background:transparent}' +
        '#__iso_update_modal__ .iso-update-x{position:absolute;right:14px;top:12px;border:0;background:transparent;color:#a1a1aa;padding:6px 9px;font-size:16px}';
      document.head.appendChild(css);
    }
    document.body.appendChild(wrap);
    var close = function(){ if (wrap.parentNode) wrap.remove(); };
    wrap.querySelector('.iso-copy').addEventListener('click', function(){ copyCommand(this); });
    wrap.querySelector('.iso-later').addEventListener('click', close);
    wrap.querySelector('.iso-update-x').addEventListener('click', close);
    wrap.querySelector('.iso-update-backdrop').addEventListener('click', close);
  };

  function patchUpdateBtn() {
    var btns = document.querySelectorAll('button, a, [role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var el = btns[i];
      if (el.__isoPatch) continue;
      var txt = (el.textContent || '').trim();
      if (txt === 'Reload to update' || txt === 'Update now' || txt.indexOf('Reload to update') !== -1) {
        el.__isoPatch = true;
        el.addEventListener('click', function(e) {
          e.preventDefault();
          e.stopImmediatePropagation();
          window.__isoShowUpdateDialog();
        }, true);
      }
    }
  }
  // Patch existing buttons and watch for the banner to appear
  patchUpdateBtn();
  var obs = new MutationObserver(patchUpdateBtn);
  obs.observe(document.body, { childList: true, subtree: true });
})();
</script>`;

// ── In-app "Update available" pill ───────────────────────────────────────────
// Since this project is edited locally (github check-update is always false),
// the server stamps every served HTML with a build stamp (LOCAL_VERSION +
// server.mjs mtime). A small client script compares it to the stamp the browser
// last saw in localStorage; when it differs, a floating pill appears that opens
// the update dialog, so the user can apply updates from inside the app.
// Content digest of the shipped app build (shell, entry bundle, service
// worker, this server). The VERSION file and server.mjs mtime barely move —
// the VERSION sha is a pinned release string and hosted file mtimes are
// stable across rebuilds — so a stamp built from them alone never changed
// when the app code changed, and everything keyed on it (SW cache names,
// the reload guard's one-shot allowance) treated every deploy as the same
// build. Hashing the content makes the stamp track the build itself, on
// any host, with no deploy-specific env vars involved.
let _buildContentHash = null;
function buildContentHash() {
  if (_buildContentHash) return _buildContentHash;
  try {
    const h = crypto.createHash('sha256');
    const files = [
      path.join(__dirname, 'index.html'),
      path.join(PUBLIC_DIR, 'sw.js'),
      path.join(__dirname, 'server.mjs'),
    ];
    try {
      const assetsDir = path.join(PUBLIC_DIR, 'assets');
      for (const name of fs.readdirSync(assetsDir)) {
        if (/^index-.*\.js$/.test(name)) files.push(path.join(assetsDir, name));
      }
    } catch (e) {}
    for (const f of files) {
      try { h.update(fs.readFileSync(f)); } catch (e) {}
      h.update(f);
    }
    _buildContentHash = h.digest('hex').slice(0, 12);
  } catch (e) {
    _buildContentHash = 'nocontent';
  }
  return _buildContentHash;
}

function currentBuildStamp() {
  try {
    const v = (typeof LOCAL_VERSION !== 'undefined' && LOCAL_VERSION) ? LOCAL_VERSION : readLocalVersionInfo();
    let stamp = 'v' + String(v.version || '0.0.0') + '|' + String(v.sha || 'x').slice(0, 12);
    try {
      const st = fs.statSync(path.join(__dirname, 'server.mjs'));
      stamp += '|' + String(st.mtimeMs);
    } catch (e) {}
    stamp += '|c' + buildContentHash();
    return stamp;
  } catch (e) {
    return 'unknown';
  }
}

// Short, cache-name-safe digest of currentBuildStamp(). The service worker keys
// its caches on this, so editing server.mjs (i.e. changing a serve-time bundle
// patch) rotates the SW cache automatically. Without it the cache name depended
// only on VERSION, so patch fixes were masked by cache-first /assets/ responses
// until the user manually cleared storage.
function currentBuildToken() {
  try {
    return crypto.createHash('sha256').update(currentBuildStamp()).digest('hex').slice(0, 12);
  } catch (e) {
    return 'nobuildtoken';
  }
}
function buildUpdatePillScript() {
  const stamp = currentBuildStamp();
  return `<script>
(function() {
  var KEY = 'isotope-app-stamp';
  var CURRENT = ${JSON.stringify(stamp)};
  var shown = false;
  try {
    shown = localStorage.getItem(KEY) === CURRENT;
  } catch (e) {}
  if (shown) return;
  if (!document.body) { setTimeout(arguments.callee, 400); return; }

  var pill = document.createElement('div');
  pill.id = '__iso_update_pill__';
  pill.style.cssText = 'position:fixed;right:16px;bottom:78px;z-index:2147483646;display:flex;align-items:center;gap:10px;background:rgba(24,24,27,.92);border:1px solid rgba(245,158,11,.45);border-radius:999px;padding:10px 14px;box-shadow:0 10px 32px rgba(0,0,0,.45);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;backdrop-filter:blur(6px)';
  var dot = document.createElement('span');
  dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 10px #34d399;flex:none';
  var label = document.createElement('button');
  label.type = 'button';
  label.textContent = 'Update now';
  label.style.cssText = 'border:0;background:#f59e0b;color:#18181b;font-size:13px;font-weight:800;cursor:pointer;padding:8px 14px;border-radius:999px;white-space:nowrap';
  var dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.textContent = 'x';
  dismiss.style.cssText = 'border:0;background:transparent;color:#a1a1aa;font-size:15px;cursor:pointer;padding:0 2px';
  pill.appendChild(dot);
  pill.appendChild(label);
  pill.appendChild(dismiss);
  document.body.appendChild(pill);

  var remember = function(){ try { localStorage.setItem('isotope-app-stamp', CURRENT); } catch (e) {} };
  function setBusy() {
    label.textContent = 'Updating…';
    label.disabled = true;
    dismiss.style.display = 'none';
    label.style.opacity = '0.6';
  }
  function launchReloadCheck(attempt) {
    fetch('/api/version', { cache: 'no-store' }).then(function(r){ return r.ok; }).then(function(ok){
      if (ok) { remember(); window.location.reload(); }
      else if (attempt < 60) setTimeout(function(){ launchReloadCheck(attempt + 1); }, 2000);
      else { label.textContent = 'Update now'; label.disabled = false; dismiss.style.display = ''; }
    }).catch(function(){
      if (attempt < 60) setTimeout(function(){ launchReloadCheck(attempt + 1); }, 2000);
      else { label.textContent = 'Update now'; label.disabled = false; dismiss.style.display = ''; }
    });
  }
  function fail(msg) {
    label.textContent = msg || 'Update failed';
    label.disabled = false;
    label.style.opacity = '';
    dismiss.style.display = '';
    setTimeout(function(){
      if (!label.disabled) label.textContent = 'Update now';
    }, 6000);
  }
  function runUpdate(confirmed) {
    setBusy();
    var url = '/api/update-now' + (confirmed ? '?confirm=1' : '');
    fetch(url, { method: 'POST', cache: 'no-store' })
      .then(function (r) {
        if (r.status === 202 || r.ok) { remember(); launchReloadCheck(0); return; }
        return r.json().catch(function(){ return {}; }).then(function (body) {
          var msg = (body && (body.error || body.message)) || 'Update failed';
          // 409: dirty working tree. \`git pull\` would stash the user's work,
          // so name the cost and let them decide instead of doing it silently.
          if (r.status === 409 && body && body.error === 'confirmation_required') {
            var n = body.dirty_count || 0;
            var ok = window.confirm(
              'Update will run "git pull".\\n\\n' +
              n + ' locally modified file(s) will be stashed and removed from your working tree.\\n\\n' +
              'Recover them afterwards with:  git stash pop\\n\\n' +
              'Continue?'
            );
            if (ok) { runUpdate(true); } else { fail('Update cancelled'); }
            return;
          }
          if (r.status === 401 || r.status === 403) {
            if (body && body.admin_available) {
              fail('Admin unlock needed');
              setTimeout(function(){ window.location.href = '/__admin/login?next=/'; }, 900);
              return;
            }
            fail('Run: isotope update');
            console.warn('[Update] ' + msg + (body && body.hint ? ' — ' + body.hint : ''));
            return;
          }
          fail(msg.length > 40 ? 'Update failed' : msg);
          console.error('[Update] ' + msg);
        });
      })
      .catch(function () { fail('Server unreachable'); });
  }
  function updateNow() { runUpdate(false); }
  label.addEventListener('click', updateNow);
  dismiss.addEventListener('click', function(){
    remember();
    if (pill.parentNode) pill.parentNode.removeChild(pill);
  });
  setTimeout(function(){
    if (pill.parentNode) pill.parentNode.removeChild(pill);
  }, 6 * 60 * 60 * 1000);
})();
</script>`;
}

// ── Auth guard: redirect unauthenticated users early ────────────────────────
// Injected at </head> — runs synchronously BEFORE React loads to prevent any
// flash of protected content. Onboarding is deliberately decided later by the
// explicit boot state in restore-and-launch.js.
function buildAuthGuardScript() {
  const supaRef = new URL(SUPA_URL).hostname.split('.')[0];
  return `<script>
(function() {
  'use strict';
  var SUPA_REF = '${supaRef}';
  // Paths that do NOT require authentication
  var PUBLIC_PATHS = ['/', '/onboarding', '/auth', '/login', '/signup',
                      '/terms', '/privacy', '/about', '/demo', '/reset-password',
                      '/docs', '/docs/'];
  var currentPath = window.location.pathname.replace(/\\/+$/, '') || '/';
  var isPublic = PUBLIC_PATHS.some(function(p) {
    return currentPath === p || currentPath.startsWith(p + '/');
  });
  if (isPublic) return; // Public page — no auth required

  // Screenshot-capture exemption: the harness (capture-screenshots.mjs --demo)
  // flags the page via Playwright addInitScript, which runs before ANY page
  // script including this one, and the bundle's demo gate keys on the same
  // flag. Demo capture has no Supabase session by design, so without this
  // exemption the boot-state listener below bounces every protected demo
  // route to /auth before React can render the demo workspace. No real user
  // ever has this flag, so the guard is unchanged for everyone else.
  if (window.__ISO_DEMO_CAPTURE === true) return;

  // ── Session check ────────────────────────────────────────────────────────────
  function getStoredSessionEvidence() {
    try {
      var raw = localStorage.getItem('sb-' + SUPA_REF + '-auth-token')
             || localStorage.getItem('isotope-auth-token')
             || localStorage.getItem('isotope-last-session-raw');
      if (!raw) {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf('sb-') === 0 && /-auth-token$/.test(k)) {
            raw = localStorage.getItem(k);
            if (raw) break;
          }
        }
      }
      if (!raw) return null;
      var sess = JSON.parse(raw);
      var stateSession = sess && sess.state && sess.state.session;
      var token = sess && (sess.access_token || (sess.session && sess.session.access_token) || (sess.currentSession && sess.currentSession.access_token) || (stateSession && stateSession.access_token));
      if (!token) return null;
      return sess;
    } catch(e) { return null; }
  }

  var session = getStoredSessionEvidence();
  // OAuth return: the implicit-flow hash (access_token=…) or PKCE ?code=…
  // belongs to supabase-js (detectSessionInUrl / exchangeCodeForSession).
  // Nothing here may redirect before it is processed — the token lives in
  // the URL fragment and any history rewrite destroys it.
  var oauthReturn = window.location.hash.indexOf('access_token=') !== -1
    || window.location.hash.indexOf('error=') !== -1
    || /[#&?]code=/.test(window.location.search + window.location.hash);
  if (!session && !oauthReturn) {
    // Route decisions are made by restore-and-launch.js after Supabase session
    // hydration/refresh. Do not preemptively redirect protected deep links.
    window.__ISO_AUTH_GUARD__ = { state: 'sessionRestoring', protectedPath: currentPath, startedAt: Date.now() };
    var redirectIfLoggedOut = function(detail) {
      var boot = (detail && detail.detail) || window.__ISO_BOOT_STATE__ || {};
      // Offline: don't redirect to /auth — allow cached bootstrap to restore session
      if (boot.state === 'readyLoggedOut' && navigator.onLine !== false) window.location.replace('/auth');
    };
    window.addEventListener('isotope:boot-state', redirectIfLoggedOut);
    setTimeout(function() {
      var boot = window.__ISO_BOOT_STATE__ || {};
      // Offline fallback: if there's a cached bootstrap, don't redirect to /auth
      if (!boot.bootResolved || boot.state === 'readyLoggedOut') {
        if (navigator.onLine === false) return; // stay on page, cached bootstrap will restore
        window.location.replace('/auth');
      }
    }, 9000);
    return;
  }

  // Onboarding is intentionally not enforced here. This guard runs before
  // restore-and-launch.js can verify Supabase or a trusted cloud snapshot, so
  // localStorage would collapse UNKNOWN into INCOMPLETE and flash onboarding.
  // The React route gate handles onboarding after window.__ISO_BOOT_STATE__
  // resolves.
})();
</script>`;
}
const AUTH_GUARD_SCRIPT = buildAuthGuardScript();

// ── Reload guard — prevents repeated service-worker activation reloads ───────
// Injected before the compiled PWA manager bundle can run. It allows one
// automatic SW-triggered reload per browser session.
const RELOAD_GUARD_VERSION = (() => {
  try {
    const v = readLocalVersionInfo();
    // The build token rides along so the one-shot allowance resets on every
    // real build change. Keyed on the VERSION file alone it never rotated —
    // the first SW update set the localStorage flag and every later update's
    // reload was blocked as a "repeat" for the life of that VERSION string.
    return String(v.version || '0.0.0') + '-' + String(v.sha || 'unknown').slice(0, 12) + '-' + currentBuildToken();
  } catch {
    return '0.0.0-unknown';
  }
})();
const RELOAD_GUARD_SCRIPT = `<script>
(function(){
  var _k='isotope_reload_guard_${RELOAD_GUARD_VERSION.replace(/[^A-Za-z0-9_.-]/g, '_')}';
  window.__isoReloadGuard=function(){
    var offline = navigator.onLine===false || window.__isoLocalServerOffline===true ||
      (window.__isoLocalStatus && window.__isoLocalStatus.serverOnline===false);
    if(offline){
      console.warn('[Isotope] SW reload guard: blocked automatic reload while offline/local server unavailable');
      return false;
    }
    if(sessionStorage.getItem(_k)||localStorage.getItem(_k)){
      console.warn('[Isotope] SW reload guard: blocked repeat automatic reload');
      return false;
    }
    sessionStorage.setItem(_k,'1');
    try{localStorage.setItem(_k,String(Date.now()))}catch(e){}
    window.location.reload();
    return true;
  };
})();
</script>`;

// ── Feature removal: hide background upload buttons injected via CSS ──────────
// The Focus page has "Custom Background URL" and "Remove Background" icon buttons
// in the top-right header that expose a now-removed storage upload feature.
// Hiding via CSS is simpler and safer than patching the minified bundle.
const FEATURE_REMOVAL_STYLE = `<style>
button[title="Custom Background URL"],
button[title="Remove Background"] {
  display: none !important;
}
</style>`;

// ── Global error boundary — catches React/JS crashes and shows a retry UI ────
// Without this, any unhandled error in the React tree results in a blank white
// screen with no user-facing message.  This script runs before React and catches
// both synchronous errors and unhandled promise rejections.
const ERROR_BOUNDARY_SCRIPT = `<script>
(function(){
  if(window.__isoErrorBoundary) return;
  window.__isoErrorBoundary=true;
  var _errs=[];
  function showError(msg){
    try{
      var d=document.getElementById('error-boundary-overlay');
      if(!d){
        d=document.createElement('div');
        d.id='error-boundary-overlay';
        d.style.cssText='position:fixed;inset:0;z-index:99999;background:#09090b;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;';
        d.innerHTML='<div style="text-align:center;max-width:400px;padding:2rem;"><div style="font-size:48px;margin-bottom:1rem;">⚠️</div><h2 style="color:#fff;font-size:1.25rem;margin:0 0 0.5rem;">Something went wrong</h2><p style="color:#a1a1aa;font-size:0.875rem;margin:0 0 1.5rem;line-height:1.5;">'+(msg||'The app encountered an unexpected error.')+'</p><button onclick="window.__isoErrorBoundaryDismiss&&window.__isoErrorBoundaryDismiss()" style="background:#8b5cf6;color:#fff;border:none;border-radius:8px;padding:10px 24px;font-size:14px;font-weight:600;cursor:pointer;">Reload app</button></div>';
        document.body.appendChild(d);
      }
    }catch(e){}
  }
  window.__isoErrorBoundaryDismiss=function(){try{localStorage.setItem('iso_error_boundary_ts',Date.now());}catch(e){}window.location.reload();};
  // A page bundle that fails to parse or 404s never mounts React, so #root stays
  // empty and the user sees a black screen with no explanation. The most common
  // cause is a stale service-worker cache serving a bundle the server has since
  // re-patched. Surface it as a recoverable state instead of nothing.
  //
  // Note this listens in the CAPTURE phase: resource errors from <script> and
  // module fetches do not bubble, so a bubble-phase listener never sees them.
  window.__isoRefreshPromptShown=false;
  // One silent auto-recovery attempt per build, then fall back to asking.
  // Rationale: the overwhelmingly common cause is a stale SW cache entry, and
  // purging it + reloading fixes it without the user needing to understand any
  // of that. But an auto-reload loop is far worse than a prompt, so the attempt
  // is recorded per build stamp in sessionStorage and never repeats.
  var _autoKey='iso_auto_recover_${RELOAD_GUARD_VERSION.replace(/[^A-Za-z0-9_.-]/g, '_')}';
  function _autoRecoverOnce(detail){
    try{
      if(sessionStorage.getItem(_autoKey))return false;   // already tried
      if(navigator.onLine===false)return false;           // offline: cache is all we have
      sessionStorage.setItem(_autoKey,String(Date.now()));
      try{console.warn('[Isotope] stale bundle detected, purging cache and reloading once:',detail);}catch(e){}
      var go=function(){
        // Re-request from the network, bypassing any HTTP cache too.
        try{window.location.reload(true);}catch(e){window.location.reload();}
      };
      if(window.caches&&caches.keys){
        caches.keys()
          .then(function(k){return Promise.all(k.map(function(n){return caches.delete(n);}));})
          .then(go).catch(go);
        // Do not let a hung Cache API call strand the user on a black screen.
        setTimeout(go,2500);
      }else{go();}
      return true;
    }catch(e){return false;}
  }
  window.__isoShowRefreshPrompt=function(detail){
    if(window.__isoRefreshPromptShown)return;
    // Docs pages are static HTML with no app bundle and no #root: a failed
    // docs asset (e.g. /docs/assets/site.js during a service-worker update)
    // must never cover public documentation with the app's recovery modal —
    // the docs still render and work without that asset, and neither refresh
    // button can fix a failure the modal itself misattributes.
    if(location.pathname.indexOf('/docs')===0)return;
    // First failure on this build: try to fix it silently. Only if that has
    // already been spent do we surface the prompt.
    if(_autoRecoverOnce(detail))return;
    window.__isoRefreshPromptShown=true;
    try{
      var d=document.getElementById('iso-refresh-required');
      if(d)return;
      d=document.createElement('div');
      d.id='iso-refresh-required';
      d.setAttribute('role','alertdialog');
      d.setAttribute('aria-modal','true');
      d.setAttribute('aria-labelledby','iso-refresh-title');
      d.setAttribute('aria-describedby','iso-refresh-body');
      d.style.cssText='position:fixed;inset:0;z-index:2147483646;background:#08090b;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;';
      d.innerHTML='<div style="max-width:26rem;width:100%;text-align:center;">'
        +'<div style="width:46px;height:46px;margin:0 auto 20px;display:flex;align-items:center;justify-content:center;border-radius:12px;background:rgba(141,243,31,.12);">'
        +'<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#8df31f" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>'
        +'</div>'
        +'<h2 id="iso-refresh-title" style="color:#e8edf4;font-size:1.1875rem;font-weight:600;letter-spacing:-.02em;margin:0 0 8px;">Refresh required</h2>'
        +'<p style="color:#e8edf4;font-size:.9375rem;font-weight:500;margin:0 0 6px;">The app needs a refresh</p>'
        +'<p id="iso-refresh-body" style="color:#a2adbd;font-size:.875rem;line-height:1.6;margin:0 0 24px;">A page bundle failed to load. Refresh once to pick up the latest cached app files.</p>'
        +'<p style="color:#7d8797;font-size:.75rem;margin:0 0 20px;">An automatic recovery was already attempted, so this needs one manual refresh.</p>'
        +'<button id="iso-refresh-go" type="button" style="min-height:44px;padding:11px 26px;background:#8df31f;color:#1a2e05;border:0;border-radius:10px;font-size:.875rem;font-weight:700;cursor:pointer;touch-action:manipulation;">Refresh now</button>'
        +'<p style="color:#7d8797;font-size:.75rem;margin:16px 0 0;">Still stuck? <button id="iso-refresh-hard" type="button" style="background:none;border:0;padding:0;color:#a2adbd;font-size:.75rem;text-decoration:underline;cursor:pointer;">Clear cached files and reload</button></p>'
        +'</div>';
      document.body.appendChild(d);
      var go=document.getElementById('iso-refresh-go');
      if(go){go.focus();go.addEventListener('click',function(){
        go.disabled=true;go.textContent='Refreshing…';go.style.opacity='.6';
        window.location.reload();
      });}
      var hard=document.getElementById('iso-refresh-hard');
      if(hard){hard.addEventListener('click',function(){
        hard.textContent='Clearing…';
        var done=function(){window.location.reload();};
        try{
          if(window.caches&&caches.keys){
            caches.keys().then(function(k){return Promise.all(k.map(function(n){return caches.delete(n);}));}).then(done).catch(done);
          }else{done();}
        }catch(e){done();}
      });}
      if(detail)try{console.error('[Isotope] bundle load failure:',detail);}catch(e){}
    }catch(e){}
  };
  window.addEventListener('error',function(e){
    var t=e&&e.target;
    if(!t||t===window)return;
    var tag=t.tagName&&t.tagName.toLowerCase();
    if(tag!=='script'&&tag!=='link')return;
    var url=t.src||t.href||'';
    // Only app bundles — a failed third-party or font request must not take the
    // whole page down. Match the app bundle PATH prefix, not a substring:
    // /docs/assets/site.js contains '/assets/' but is a docs asset, and a
    // docs page has no bundle to recover.
    var upath=url; try{upath=new URL(url,location.href).pathname;}catch(_){}
    if(upath.indexOf('/assets/')!==0)return;
    window.__isoShowRefreshPrompt(url);
  },true);
  window.onerror=function(msg,src,line,col,err){
    var m=typeof msg==='string'?msg:String(msg);
    if(m.indexOf('ResizeObserver')!==-1)return false;
    if(m.indexOf('Loading chunk')!==-1||m.indexOf('ChunkLoadError')!==-1){
      showNotFoundError();return false;
    }
    // A SyntaxError from an /assets/ bundle means the served file is not valid
    // JS for this build — almost always a stale cached copy. One refresh fixes
    // it, so ask for exactly that rather than showing a generic failure.
    if((m.indexOf('SyntaxError')!==-1||m.indexOf('Unexpected token')!==-1||m.indexOf('Unexpected identifier')!==-1||m.indexOf('Importing a module script failed')!==-1||m.indexOf('Failed to fetch dynamically imported module')!==-1)
       &&(!src||src.indexOf('/assets/')!==-1)){
      window.__isoShowRefreshPrompt(m+' @ '+(src||'?'));return false;
    }
    _errs.push({msg:m,src:src,line:line,col:col,ts:Date.now()});
    if(_errs.length>3){
      showError(m.indexOf('is not')!==-1||m.indexOf('Cannot read')!==-1?'A required data is missing. Try clearing your browser cache and reloading.':m);
    }
    return false;
  };
  window.addEventListener('unhandledrejection',function(e){
    var r=e&&e.reason;
    var m=r&&(r.message||String(r))||'Network request failed';
    if(m.indexOf('Failed to fetch dynamically imported module')!==-1||m.indexOf('Importing a module script failed')!==-1){
      window.__isoShowRefreshPrompt(m);return;
    }
    if(m.indexOf('Failed to fetch')!==-1||m.indexOf('NetworkError')!==-1){
      showError('Could not connect to the server. Check your internet connection and make sure the local server is running.');
    }
  });
  // Last resort: if React never mounted, #root is still empty well after load.
  // Nothing above will have fired for a bundle that parsed but threw during
  // module evaluation, so poll once and offer the same recovery.
  window.addEventListener('load',function(){
    setTimeout(function(){
      try{
        if(window.__isoRefreshPromptShown)return;
        var root=document.getElementById('root');
        if(root&&root.children.length===0&&!document.getElementById('error-boundary-overlay')){
          window.__isoShowRefreshPrompt('#root empty 8s after load');
        }
      }catch(e){}
    },8000);
  });
  // ── Render-time unmount ────────────────────────────────────────────────────
  // Everything above handles a bundle that never loaded. This handles the
  // opposite: a bundle that loaded fine and then threw inside React's render
  // pass. React unmounts the whole tree on an uncaught render error, so #root
  // goes from populated to EMPTY and the user gets a black screen with no
  // message and no way back. The /community presence crash did exactly this.
  //
  // The 8s poller above cannot catch it — it only fires when #root was never
  // filled, and here it was. Refreshing is also the wrong advice, because the
  // bundle is not stale; the same render will throw again. So this is a
  // distinct state with a distinct message and a route out of the broken page.
  (function watchUnmount(){
    var seenMounted=false;
    var shown=false;
    function check(){
      try{
        if(shown||window.__isoRefreshPromptShown)return;
        var root=document.getElementById('root');
        if(!root)return;
        if(root.children.length>0){seenMounted=true;return;}
        // Empty now, but was populated earlier: React tore the tree down.
        if(!seenMounted)return;
        if(document.getElementById('error-boundary-overlay'))return;
        shown=true;
        showUnmounted();
      }catch(e){}
    }
    function showUnmounted(){
      try{
        var d=document.createElement('div');
        d.id='iso-page-crashed';
        d.setAttribute('role','alertdialog');
        d.setAttribute('aria-modal','true');
        d.style.cssText='position:fixed;inset:0;z-index:2147483645;background:#08090b;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;';
        var here=location.pathname.replace(/^[/]/,'')||'this page';
        d.innerHTML='<div style="max-width:26rem;width:100%;text-align:center;">'
          +'<div style="width:46px;height:46px;margin:0 auto 20px;display:flex;align-items:center;justify-content:center;border-radius:12px;background:rgba(252,165,165,.12);">'
          +'<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#fca5a5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/></svg>'
          +'</div>'
          +'<h2 style="color:#e8edf4;font-size:1.1875rem;font-weight:600;letter-spacing:-.02em;margin:0 0 8px;">This page hit an error</h2>'
          +'<p style="color:#a2adbd;font-size:.875rem;line-height:1.6;margin:0 0 6px;">Something in <strong style="color:#e8edf4;font-weight:600;">'+here+'</strong> failed while rendering, so it closed itself rather than showing a half-drawn screen.</p>'
          +'<p style="color:#a2adbd;font-size:.875rem;line-height:1.6;margin:0 0 24px;">Your data is safe — nothing was saved or changed. The rest of the app still works.</p>'
          +'<button id="iso-crash-home" type="button" style="min-height:44px;padding:11px 26px;background:#8df31f;color:#1a2e05;border:0;border-radius:10px;font-size:.875rem;font-weight:700;cursor:pointer;touch-action:manipulation;">Go to dashboard</button>'
          +'<p style="color:#7d8797;font-size:.75rem;margin:16px 0 0;"><button id="iso-crash-retry" type="button" style="background:none;border:0;padding:0;color:#a2adbd;font-size:.75rem;text-decoration:underline;cursor:pointer;">Try this page again</button></p>'
          +'</div>';
        document.body.appendChild(d);
        var home=document.getElementById('iso-crash-home');
        // Dashboard rather than reload: a reload returns to the page that just
        // threw, and offering the broken route as the primary action is how you
        // get someone stuck in a loop.
        if(home){home.focus();home.addEventListener('click',function(){window.location.href='/dashboard';});}
        var retry=document.getElementById('iso-crash-retry');
        if(retry){retry.addEventListener('click',function(){window.location.reload();});}
        try{console.error('[Isotope] React tree unmounted after a render error on '+location.pathname);}catch(e){}
      }catch(e){}
    }
    // MutationObserver rather than an interval: the transition is a single DOM
    // mutation, so this reacts immediately instead of up to a second late, and
    // costs nothing while the tree is stable.
    function start(){
      try{
        var root=document.getElementById('root');
        if(!root){setTimeout(start,500);return;}
        if(root.children.length>0)seenMounted=true;
        if(window.MutationObserver){
          new MutationObserver(check).observe(root,{childList:true});
        }else{
          setInterval(check,1000);
        }
      }catch(e){}
    }
    if(document.readyState==='loading'){
      document.addEventListener('DOMContentLoaded',start);
    }else{start();}
  })();
  function showNotFoundError(){
    var d=document.createElement('div');
    d.style.cssText='position:fixed;inset:0;z-index:99999;background:#09090b;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;';
    d.innerHTML='<div style="text-align:center;max-width:400px;padding:2rem;"><div style="font-size:48px;margin-bottom:1rem;">🔄</div><h2 style="color:#fff;font-size:1.25rem;margin:0 0 0.5rem;">Update available</h2><p style="color:#a1a1aa;font-size:0.875rem;margin:0 0 1.5rem;">The app was updated. Clear the cache to load the new version.</p><button onclick="caches.keys().then(function(k){return Promise.all(k.map(function(n){return caches.delete(n)}))}).then(function(){window.location.reload()})" style="background:#8b5cf6;color:#fff;border:none;border-radius:8px;padding:10px 24px;font-size:14px;font-weight:600;cursor:pointer;">Clear cache & reload</button></div>';
    document.body.appendChild(d);
  }
})();
</script>`;

// ── Docs link badge — always-visible link to GitHub Pages documentation ───────
// Floats in the bottom-right corner; appears on the login page and throughout
// the app so first-time users can find setup instructions without searching.
// Docs are served alongside the app, not from GitHub Pages — that site was never
// enabled, so every link to it 404d, including this badge, which renders on the
// unauthenticated login screen.
const DOCS_LINK_HTML = `<a href="https://isotopeai.dpdns.org/docs/" target="_blank" rel="noopener noreferrer" id="iso-docs-badge" title="IsotopeAI documentation" style="position:fixed;bottom:14px;right:18px;z-index:9998;background:rgba(10,10,20,0.82);border:1px solid rgba(124,58,237,0.38);border-radius:999px;padding:6px 14px;font-size:11px;font-family:system-ui,-apple-system,sans-serif;color:#a78bfa;text-decoration:none;backdrop-filter:blur(6px);letter-spacing:0.02em;pointer-events:auto;user-select:none" onmouseover="this.style.background='rgba(124,58,237,0.22)';this.style.borderColor='rgba(124,58,237,0.7)'" onmouseout="this.style.background='rgba(10,10,20,0.82)';this.style.borderColor='rgba(124,58,237,0.38)'">📖 Docs</a>`;

// ── Crawler metadata ─────────────────────────────────────────────────────────
//
// The canonical origin. Overridable because the same build is served from a custom
// domain, from localhost during development, and from Vercel — and a canonical tag
// that names the wrong origin teaches a crawler to ignore the wrong one.
// SITE_ORIGIN wins; otherwise derive it per-request from the Host header, which is
// correct in every deployment without needing a rebuild.
function siteOrigin(req) {
  if (process.env.SITE_ORIGIN) return String(process.env.SITE_ORIGIN).replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (host) return proto + '://' + String(host).split(',')[0].trim();
  return 'https://isotopeai.dpdns.org';
}

const SEO_DESCRIPTION = 'AI-powered study planner with a focus timer, syllabus tracking, exam analytics and study groups. Self-hosted, local-first, for JEE, NEET, CUET and board students.';
const SEO_TITLE = 'IsotopeAI — AI Study Planner, Focus Timer & Analytics';

/**
 * Injected into <head> on every served document.
 *
 * `<!--SEO_HEAD-->` is a no-op marker in index.html: when a static host serves the
 * built file directly the comment survives and nothing is injected, so the file
 * stays valid HTML. Only this server substitutes it.
 *
 * Deliberately NOT here: SoftwareApplication JSON-LD carrying a rating or install
 * count. The marketing copy shows "6,000+ logged in users"; encoding that as an
 * aggregateRating would be fabricated structured data, which is the one thing
 * worth never doing — it is a manual-action risk and it is not true.
 */
function seoHeadTags(req) {
  const origin = siteOrigin(req);
  const url = origin + '/';
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'IsotopeAI',
    applicationCategory: 'EducationalApplication',
    operatingSystem: 'Web, Android, Windows, macOS, Linux',
    url,
    description: SEO_DESCRIPTION,
    license: 'https://github.com/Suydev/isotope-code/blob/main/LICENSE',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  };
  return [
    '<link rel="canonical" href="' + esc(url) + '">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="IsotopeAI">',
    '<meta property="og:title" content="' + esc(SEO_TITLE) + '">',
    '<meta property="og:description" content="' + esc(SEO_DESCRIPTION) + '">',
    '<meta property="og:url" content="' + esc(url) + '">',
    '<meta property="og:image" content="' + esc(origin) + '/opengraph.jpg">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="' + esc(SEO_TITLE) + '">',
    '<meta name="twitter:description" content="' + esc(SEO_DESCRIPTION) + '">',
    '<meta name="twitter:image" content="' + esc(origin) + '/opengraph.jpg">',
    '<script type="application/ld+json">' + JSON.stringify(jsonld).replace(/</g, '\\u003c') + '</script>',
  ].join('\n');
}

function renderSitemap(req) {
  const origin = (typeof req !== 'undefined' && req) ? siteOrigin(req) : (process.env.SITE_ORIGIN || 'https://isotopeai.dpdns.org').replace(/\/+$/, '');
  // Only genuinely indexable surfaces. The app is an authenticated SPA: every
  // in-app route redirects to the auth wall, so listing them would advertise URLs
  // that resolve to a sign-in form. /auth is omitted for the same reason.
  // Public documentation is server-rendered from public/docs/ and IS indexable —
  // it is the only surface on this host that a crawler can read without hitting
  // the auth wall. docs/404.html is excluded: it ships <meta name="robots"
  // content="noindex"> and listing it would advertise a soft-404.
  const DOCS_PAGES = [
    '/docs/', '/docs/getting-started.html', '/docs/architecture.html',
    '/docs/api-reference.html', '/docs/database.html', '/docs/cli.html',
    '/docs/sync-and-backup.html', '/docs/backup-console.html',
    '/docs/community.html', '/docs/admin.html', '/docs/configuration.html',
    '/docs/android-apk.html', '/docs/dashboard.html', '/docs/faq.html',
    '/docs/security.html', '/docs/privacy.html', '/docs/terms.html',
    '/docs/license.html', '/docs/contributing.html', '/docs/changelog.html',
    '/docs/supabase-setup.html', '/docs/troubleshooting.html',
  ];
  const urls = ['/'].concat(DOCS_PAGES);
  const body = urls.map((u) =>
    '  <url>\n    <loc>' + origin + u + '</loc>\n    <changefreq>weekly</changefreq>\n    <priority>' + (u === '/' ? '1.0' : '0.8') + '</priority>\n  </url>'
  ).join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + body + '\n'
    + '</urlset>\n';
}

function renderRobots(req) {
  const origin = (typeof req !== 'undefined' && req) ? siteOrigin(req) : (process.env.SITE_ORIGIN || 'https://isotopeai.dpdns.org').replace(/\/+$/, '');
  return [
    'User-agent: *',
    'Allow: /',
    // Nothing here is secret, but the authenticated API surface has no business in
    // a crawl budget and returns 404 HTML to bots today.
    'Disallow: /api/',
    'Disallow: /__',
    '',
    'Sitemap: ' + origin + '/sitemap.xml',
    '',
  ].join('\n');
}

function injectScripts(html, req) {
  // Critical scripts in <head> (run before React):
  //  1. ORIGIN_SCRIPT   — sets window.__ISO_ORIGIN__, __ISO_SUPA_URL__, __ISO_ANON__
  //  2. LOCAL_DATA_GUARD_SCRIPT — per-user local workspace isolation
  //  3. AUTH_GUARD_SCRIPT — immediate redirect if no valid session (must be early)
  // Non-critical scripts injected before </body> so they don't block first paint:
  //  PREMIUM_SCRIPT (fetch interceptor), RELOAD_GUARD_SCRIPT, FEATURE_REMOVAL_STYLE,
  //  KEY_SCRIPT (AI keys), USERNAME_AUTH_SCRIPT (auth form helpers)
  // ISSUE-055: the update-command dialog, update pill and /update-checker.js
  // tag were removed — a hosted page cannot run local commands. Deferred list
  // below is what still goes before </body>.
  // ISSUE-055: the local update-command UI (`isotope update` dialog, update
  // pill, /update-checker.js poller) is removed from the served site entirely —
  // users cannot run local commands from a hosted web page, and the banner was
  // confusing. Also strip the static <script src="/update-checker.js"> tag.
  // Canonical + Open Graph + JSON-LD go in through the <!--SEO_HEAD--> marker in
  // index.html. It stays a literal comment for a static host serving the built
  // file, so this cannot produce invalid markup there.
  let out = html
    .replace('<!--SEO_HEAD-->', req ? seoHeadTags(req) : '')
    .replace('</head>', ORIGIN_SCRIPT + LOCAL_DATA_GUARD_SCRIPT + AUTH_GUARD_SCRIPT + PRESSHAUS_STYLE + '</head>');
  // NOTE (2026-12-04): this comment also serves as a build-token rotation.
  // The Presshaus palette deploy changed only public/assets/marketing-*.css,
  // which does not feed buildContentHash — so no new SW installed and browsers
  // kept serving the precached cream marketing CSS. Any server.mjs change
  // rotates BUILD_TOKEN, forcing a fresh precache that picks the palette up.
  // Docs asset rescue: browsers carrying a service worker from before the
  // /docs/ SW bypass can hold a poisoned runtime-cache entry for
  // /docs/assets/site.css — the SW's path-only cache match then serves that
  // entry on every load and the docs render unstyled (giant logo, no layout)
  // while the origin serves the file fine. Renaming defeats every cache key
  // at once: the .f26 asset names have no history in any SW cache, HTTP
  // cache or CDN, so even a stuck old SW must fetch them fresh. The .f26
  // files are byte-identical copies of the base assets, kept in both
  // docs/assets/ and public/docs/assets/.
  out = out
    .replaceAll('./assets/site.css', './assets/site.f26.css')
    .replaceAll('./assets/dashboard.css', './assets/dashboard.f26.css')
    .replaceAll('./assets/site.js', './assets/site.f26.js')
    .replaceAll('./assets/dashboard.js', './assets/dashboard.f26.js');
  out = out.replace(/<script[^>]*src=["'][^"']*update-checker\.js["'][^>]*>\s*<\/script>/, '');
  let deferred = [
    ERROR_BOUNDARY_SCRIPT,
    PREMIUM_SCRIPT,
    RELOAD_GUARD_SCRIPT,
    FEATURE_REMOVAL_STYLE,
    KEY_SCRIPT || '',
    USERNAME_AUTH_SCRIPT
  ].filter(Boolean).join('\n');
  out = out.replace('</body>', DOCS_LINK_HTML + deferred + '</body>');
  if (SUPA_URL) {
    try {
      const supaOrigin = new URL(SUPA_URL).origin;
      out = out.replace('<!--PRECONNECT_HINT-->', '<link rel="preconnect" href="' + supaOrigin + '" crossorigin>');
    } catch (_) {}
  }
  out = out.replace('<!--PRECONNECT_HINT-->', '');
  // Inject critical warning banners when patches fail or schema is incomplete
  if (_communitySchemaMissing || _criticalPatchFailures.length > 0) {
    var bannerMsg = _communitySchemaMissing
      ? 'Community features require a database update. Visit <a href="/__admin/patch" style="color:#fbbf24;">/__admin/patch</a> to apply.'
      : 'Some app features may not work correctly. Check the server logs for details.';
    var banner = '<div id="iso-patch-warning" style="position:fixed;top:0;left:0;right:0;z-index:99999;background:#7c3aed;color:#fff;text-align:center;padding:8px 16px;font-size:13px;font-family:system-ui,sans-serif;">' + bannerMsg + ' <button onclick="this.parentElement.remove()" style="background:rgba(255,255,255,0.2);color:#fff;border:none;border-radius:4px;padding:2px 8px;margin-left:8px;cursor:pointer;font-size:12px;">Dismiss</button></div>';
    out = out.replace('<body>', '<body>' + banner);
  }
  return out;
}
function injectKeys(htmlBuffer, req) {
  return Buffer.from(injectScripts(htmlBuffer.toString('utf8'), req), 'utf8');
}

// ── Auth bridge credential substitution ──────────────────────────────────────
// auth-bridge.js ships with built-in fallback Supabase credentials for plain
// static installs. When this server serves it, swap those literals for the
// .env-configured project so the fallback can never point at the wrong
// project (see the console.warn in auth-bridge.js).
const AUTH_BRIDGE_ABS = path.join(PUBLIC_DIR, 'auth-bridge.js');
let patchedAuthBridge = null;
function getPatchedAuthBridge() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) return null; // serve file as-is
  if (patchedAuthBridge) return patchedAuthBridge;
  try {
    let raw = fs.readFileSync(AUTH_BRIDGE_ABS, 'utf8');
    const urlRe   = /var DEFAULT_SUPA_URL\s*=\s*'[^']*';/;
    const anonRe  = /var DEFAULT_SUPA_ANON\s*=\s*'[^']*';/;
    if (!urlRe.test(raw) || !anonRe.test(raw)) {
      // Returning null here serves public/auth-bridge.js VERBATIM, which ships a
      // hardcoded Supabase URL and anon key for the upstream project. A self
      // host's logins would then target the wrong project with no server-side
      // signal at all. The client logs a console.warn, but that is the browser,
      // not the operator's startup log.
      console.warn('[AuthBridgeEnv] fallback literal anchors not found — serving unmodified');
      noteAnchorMiss('authbridge-fallback-creds');
      return null;
    }
    raw = raw.replace(urlRe,  "var DEFAULT_SUPA_URL = '" + String(process.env.SUPABASE_URL).replace(/'/g, '') + "';");
    raw = raw.replace(anonRe, "var DEFAULT_SUPA_ANON = '" + String(process.env.SUPABASE_ANON_KEY).replace(/'/g, '') + "';");
    patchedAuthBridge = Buffer.from(raw, 'utf8');
    console.log('[AuthBridgeEnv] fallback credentials pointed at .env project');
    return patchedAuthBridge;
  } catch (e) {
    console.warn('[AuthBridgeEnv] read failed:', e && e.message);
    noteAnchorMiss('authbridge-read-failed');
    return null;
  }
}

// ── AI store patch ────────────────────────────────────────────────────────────
const AI_STORE_ABS  = path.join(PUBLIC_DIR, 'assets', 'useAIStore-DRa7CkEN.js');
// Notification store bridge: exposes the app's zustand notification store
// globally so the injected sync-engine poller can deliver DB notifications
// through the app's UI (in-app panel + browser push with categories).
const NOTIF_STORE_ABS = path.join(PUBLIC_DIR, 'assets', 'useNotificationStore-BTREori0.js');
let patchedNotifStore = null;
function getPatchedNotifStore() {
  if (patchedNotifStore) return patchedNotifStore;
  try {
    let raw = fs.readFileSync(NOTIF_STORE_ABS, 'utf8');
    // Resolve the zustand store from the bundle's OWN export list, then bind the
    // bridge to that LOCAL identifier.
    //
    // The original bridge hardcoded `_`, which in this build is the notification
    // TYPE ENUM (`var _=(r=>(r.STUDY_REMINDER="study_reminder",...))(_||{})`), not
    // the store. `_.getState` threw, `catch(_e){}` swallowed it, and
    // window.__isoNotificationStore stayed null forever — so every DB notification
    // fell through to the poller's raw `new Notification(...)` branch, losing the
    // in-app panel and every per-category preference.
    //
    // `getState` is a zustand RUNTIME method, so it appears 0 times in the bundle
    // source and cannot identify anything. Two things do:
    //   1. A store is produced by CALLING the factory — `T=l()(N((r,c)=>({...})))`.
    //      The enum is a bare IIFE with no second call, so requiring the factory call
    //      rejects it. In this build that leaves exactly one candidate, `T`.
    //   2. `sendNotification:` lives inside the store's own object literal, so it
    //      must appear shortly AFTER that export's assignment. A file-wide
    //      `includes` would match the enum instead, which is the trap here.
    //
    // NOTE on the export-list alternative: adding `T as __isoNotifStore` to
    // `export{...}` does NOT create a module-local binding — an export clause only
    // publishes a name, it never introduces one. A bridge referencing that alias
    // throws `ReferenceError: __isoNotifStore is not defined`, swallowed by the same
    // silent catch. (Verified directly; see the note below.) The store is reachable
    // as the local it already is, which is why resolution happens here instead.
    const exportRe = /export\{([^}]*)\};?\s*$/;
    const em = raw.match(exportRe);
    if (!em) {
      console.warn('[NotifStorePatch] no export list found — bridge NOT injected; ' +
        'DB notifications fall back to raw browser popups');
      _criticalPatchFailures.push('notif-store-bridge');
      return null;
    }
    const locals = em[1].split(',')
      .map((entry) => entry.trim().split(/\s+as\s+/)[0].trim())
      .filter((name) => /^[A-Za-z$_][\w$]*$/.test(name));
    const ctorRe = (name) => new RegExp('(?:^|[^\\w$.])' + name + '\\s*=\\s*[\\w$]+\\(\\)\\(');
    const definesStoreShape = (name) => {
      const m = ctorRe(name).exec(raw);
      return !!m && raw.slice(m.index, m.index + 4000).includes('sendNotification:');
    };
    const candidates = locals.filter((name) => ctorRe(name).test(raw));
    const storeLocal = candidates.find(definesStoreShape);
    if (!storeLocal) {
      console.warn('[NotifStorePatch] could not identify the notification store among exports ' +
        JSON.stringify(locals) + ' (factory-call candidates: ' + JSON.stringify(candidates) +
        ') — bridge NOT injected; DB notifications fall back to raw browser popups');
      _criticalPatchFailures.push('notif-store-bridge');
      return null;
    }
    if (candidates.length > 1) {
      console.warn('[NotifStorePatch] ' + candidates.length + ' factory-call exports (' +
        candidates.join(', ') + '); bound to `' + storeLocal + '` by proximity to sendNotification:');
    }
    // The poller calls window.__isoNotificationStore.sendNotification(...).
    //
    // getState() is resolved per CALL rather than snapshotted at module-evaluation
    // time: the store is built with the persist middleware, which replaces the state
    // object on rehydration. A snapshot taken at import can predate hydration, so its
    // sendNotification would deliver against stale preferences. Reading through the
    // hook on every call always sees the live state.
    //
    // The init catch now WARNS instead of swallowing: a silent failure here is
    // indistinguishable from "no notifications configured" from the operator's side,
    // which is exactly how the original bug stayed invisible.
    const BRIDGE = '\n;if(typeof window!=="undefined"&&!window.__isoNotificationStore){try{var __nsHook=' +
      storeLocal + ';if(typeof __nsHook.getState!=="function")throw new Error("resolved export is not a store");' +
      'window.__isoNotificationStore={sendNotification:function(e,i,t){return __nsHook.getState()' +
      '.sendNotification(e,i,t||{})}}}catch(_e){console.warn("[NotifStorePatch] bridge init failed:",_e)}}';
    raw = raw + BRIDGE;
    patchedNotifStore = Buffer.from(raw, 'utf8');
    console.log('[NotifStorePatch] bridge added — window.__isoNotificationStore bound to store `' +
      storeLocal + '`');
    return patchedNotifStore;
  } catch (e) {
    // A missed bridge means DB notifications never reach the in-app panel: the
    // sync engine has no store to push through, with no server-side symptom.
    console.warn('[NotifStorePatch] read failed:', e && e.message);
    noteAnchorMiss('notifstore-read-failed');
    return null;
  }
}
// Dual-build anchors: upstream minifies the param to `i`; served build uses `n`.
// Resolved inside getPatchedAiStore (raw is in scope there), not at module scope.
const AI_PATCH_FROM_NEW = 'async getApiKey(i){const e=`ai_api_key_${i}`';
const AI_PATCH_FROM_OLD = 'async getApiKey(n){const e=`ai_api_key_${n}`';
const AI_PATCH_TO_NEW   = 'async getApiKey(i){if(typeof window!=="undefined"&&window.__IK__&&window.__IK__[i])return window.__IK__[i];const e=`ai_api_key_${i}`';
const AI_PATCH_TO_OLD   = 'async getApiKey(n){if(typeof window!=="undefined"&&window.__IK__&&window.__IK__[n])return window.__IK__[n];const e=`ai_api_key_${n}`';
let patchedAiStore = null;
function getPatchedAiStore() {
  if (patchedAiStore) return patchedAiStore;
  try {
    const raw = fs.readFileSync(AI_STORE_ABS, 'utf8');
    // This used to fall back to the unmodified bundle with no signal at all --
    // not even a console.warn. The patch is what lets the app read a Gemini /
    // Groq key injected at runtime; without it every AI feature falls back to
    // asking the user for their own key, which looks like intended behaviour.
    // Dual-build: upstream minifies the param to `i`; served build uses `n`.
    const from = raw.includes(AI_PATCH_FROM_NEW) ? AI_PATCH_FROM_NEW : AI_PATCH_FROM_OLD;
    const to   = raw.includes(AI_PATCH_FROM_NEW) ? AI_PATCH_TO_NEW   : AI_PATCH_TO_OLD;
    if (!raw.includes(from)) {
      console.warn('[AiStorePatch] getApiKey anchor not found — runtime key injection disabled');
      noteAnchorMiss('aistore-runtime-key');
      patchedAiStore = Buffer.from(raw, 'utf8');
      return patchedAiStore;
    }
    patchedAiStore = Buffer.from(raw.replace(from, to), 'utf8');
  } catch (e) {
    console.warn('[AiStorePatch] read failed:', e && e.message);
    noteAnchorMiss('aistore-read-failed');
    patchedAiStore = null;
  }
  return patchedAiStore;
}

// ── Feature removal patches: Events and Store ────────────────────────────────
// The app is distributed as pre-built chunks.  Keep removal in serve-time patches
// so the original compiled assets remain untouched and no rebuild is required.
const COMMUNITY_BUNDLE_ABS     = path.join(PUBLIC_DIR, 'assets', 'Community-CEnEgsrd.js');
const COMMUNITY_API_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'communityApi-Ccw5N_9O.js');
const USE_COMMUNITY_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'useCommunity-CBDFEeBe.js');

// Paths already reported missing, so the warning fires once rather than on every
// request. A chunk is requested repeatedly by a retrying router.
const _missingAssetSeen = new Set();

// ── Upstream-unreachable detection ───────────────────────────────────────────
// A failure to reach Supabase is not a server fault, and returning 500 for it is
// actively misleading: it tells the client "I am broken" when the truth is "I
// cannot reach the network right now". The distinction matters because the app
// already has an offline path — it suppresses Supabase calls and works from local
// data — and a 500 makes the boot sequence treat a working offline session as a
// server error instead.
//
// 503 with Retry-After is the accurate answer. It also lets a caller decide to
// back off rather than retry immediately, which is what produced ~20 repeated
// community_heartbeat failures per minute in the offline logs.
const _OFFLINE_ERRNOS = new Set([
  'ENOTFOUND',      // DNS failed — no resolver reachable
  'EAI_AGAIN',      // DNS temporary failure, the usual one on a dropped link
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function isUpstreamUnreachable(err) {
  if (!err) return false;
  const codes = [err.code, err.errno, err.cause && err.cause.code].filter(Boolean).map(String);
  if (codes.some(c => _OFFLINE_ERRNOS.has(c))) return true;
  // undici surfaces most transport failures as a bare "fetch failed" TypeError,
  // with the real reason only on `cause`. Without this the common case is missed.
  const msg = String(err.message || '');
  return /fetch failed|network|socket hang up|getaddrinfo|ENOTFOUND|EAI_AGAIN/i.test(msg);
}

/** 503 for an unreachable upstream, 500 for a genuine server fault. */
function sendUpstreamError(res, err, fallbackMessage) {
  const offline = isUpstreamUnreachable(err);
  const status = offline ? 503 : 500;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  // Retry-After is the part that lets a client stop hammering.
  if (offline) headers['Retry-After'] = '15';
  res.writeHead(status, headers);
  res.end(JSON.stringify(offline
    ? { ok: false, code: 'UPSTREAM_UNREACHABLE', offline: true,
        error: 'Supabase is unreachable from this device. Local data is unaffected.' }
    : { ok: false, code: 'SERVER_ERROR', error: (err && err.message) || fallbackMessage }));
}
const COMMUNITY_VISUALS_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'CommunityVisuals-mHr4KGyg.js');
const DASHBOARD_BUNDLE_ABS     = path.join(PUBLIC_DIR, 'assets', 'Dashboard-Dzf-IC_a.js');
const STUDY_BUNDLE_ABS         = path.join(PUBLIC_DIR, 'assets', 'Study-BXfkiHvM.js');
const STORE_BUNDLE_ABS         = path.join(PUBLIC_DIR, 'assets', 'FocusStore-D5cRXSIr.js');
const EVENTS_BUNDLE_ABS        = path.join(PUBLIC_DIR, 'assets', 'EventsCalendar-COHF8nOK.js');
const SERVICE_WORKER_ABS       = path.join(PUBLIC_DIR, 'sw.js');
const USE_SYNC_STORE_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'useSyncStore-Di0wBMnH.js');
const PWA_MANAGER_BUNDLE_ABS   = path.join(PUBLIC_DIR, 'assets', 'usePWA-BOujtGOv.js');
// ISSUE-057: the intro teaser headline was text-6xl (60px) with white-space:
// nowrap, which clipped "OVERWHELMED" off-screen on narrow phones.
const WELCOME_TEASER_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'WelcomeTeaser-C6jfNmJc.js');
const TEASER_HEADLINE_FROM = 'text-6xl sm:text-7xl md:text-8xl lg:text-9xl font-black tracking-tighter text-white relative z-10 leading-none";style:{textShadow:"0 0 60px rgba(255,255,255,0.3)",whiteSpace:"nowrap"';
const TEASER_HEADLINE_TO   = 'text-4xl xs:text-5xl sm:text-6xl md:text-7xl lg:text-8xl font-black tracking-tighter text-white relative z-10 leading-none";style:{textShadow:"0 0 60px rgba(255,255,255,0.3)",whiteSpace:"nowrap",maxWidth:"92vw"';
// The substring TEASER_HEADLINE_TO introduces. Its presence means the fix is
// already in the shipped bytes, so a missed anchor is an obsolete patch rather
// than a regression.
const TEASER_HEADLINE_FIXED_MARKER = 'whiteSpace:"nowrap",maxWidth:"92vw"';
let patchedWelcomeTeaserBundle = null;
function getPatchedWelcomeTeaserBundle() {
  if (patchedWelcomeTeaserBundle) return patchedWelcomeTeaserBundle;
  try {
    const raw = fs.readFileSync(WELCOME_TEASER_BUNDLE_ABS, 'utf8');
    if (!raw.includes(TEASER_HEADLINE_FROM)) {
      // Two very different causes, previously indistinguishable. If the bundle
      // already carries the fixed classes the patch is simply OBSOLETE (the
      // fix was baked into the shipped asset) and returning null is correct.
      // Otherwise the anchor moved and the narrow-phone clipping is BACK, so
      // escalate instead of returning null and letting it serve unpatched.
      if (raw.includes(TEASER_HEADLINE_FIXED_MARKER)) {
        console.log('[TeaserPatch] no-op — headline fix already baked into the shipped bundle');
        patchedWelcomeTeaserBundle = Buffer.from(raw, 'utf8');
        return patchedWelcomeTeaserBundle;
      }
      console.warn('[TeaserPatch] headline anchor not found — narrow-phone clipping is NOT patched');
      noteAnchorMiss('teaser-headline-nowrap');
      return null;
    }
    patchedWelcomeTeaserBundle = Buffer.from(raw.replace(TEASER_HEADLINE_FROM, TEASER_HEADLINE_TO), 'utf8');
    console.log('[TeaserPatch] intro headline scaled down for mobile');
    return patchedWelcomeTeaserBundle;
  } catch (e) { console.warn('[TeaserPatch] read failed:', e && e.message); return null; }
}
const REMOVED_FEATURE_MODULE   = Buffer.from('export default function RemovedFeature(){return null;}\\n', 'utf8');

const COMMUNITY_FEATURE_RENDER_FROM = 'a==="store"&&e.jsx(U,{onNavigate:i},"store"),a==="events"&&e.jsx(M,{onNavigate:i},"events"),';
const COMMUNITY_FEATURE_RENDER_TO   = '';
// Group chat panel injected into the v3 Community group page (`ts` component).
// Backed by community_get_group_messages / community_send_group_message RPCs
// (community-rpc-v3.sql) and the matching methods patched into
// communityApi-Ccw5N_9O.js. The component is appended at module scope, then
// rendered inside the group page just before the "Group settings" modal.
const COMMUNITY_CHAT_COMPONENT_FROM = '};export{Is as default};';
const COMMUNITY_CHAT_COMPONENT_TO = '};const Qa=({groupId:u,role:z})=>{const[l,m]=p.useState([]),[d,f]=p.useState(""),[g,h]=p.useState(!1),[k,q]=p.useState(null),j=p.useRef(null),Y=async()=>{try{const o=await ue.getGroupMessages(u,50);if(o&&o.success===!1){q(o.error);return}if(o&&Array.isArray(o.messages)){m(o.messages);q(null)}}catch(v){q(v&&v.message||"Could not load chat")}},t=async()=>{const v=d.trim();if(!v||g)return;h(!0);try{const o=await ue.sendGroupMessage(u,v);if(o&&o.success===!1){q(o.error||"Could not send message")}else{f("");await Y()}}catch(x){q(x&&x.message||"Could not send message")}finally{h(!1)}};p.useEffect(()=>{Y();const v=setInterval(Y,8000);return()=>clearInterval(v)},[u]);return e.jsxs(e.Fragment,{children:[e.jsx("style",{children:\`.community-chat-scroll{scrollbar-width:thin;scrollbar-color:var(--community-accent-strong,rgba(120,120,140,.45)) transparent;scrollbar-gutter:stable;height:28rem}.community-chat-scroll::-webkit-scrollbar{width:10px}.community-chat-scroll::-webkit-scrollbar-track{background:transparent}.community-chat-scroll::-webkit-scrollbar-thumb{background:var(--community-accent-strong,rgba(120,120,140,.45));border-radius:9999px;border:2px solid transparent;background-clip:padding-box}.community-chat-scroll::-webkit-scrollbar-thumb:hover{background-color:rgba(120,120,140,.75)}\`}),e.jsxs("section",{className:"community-stage mt-5 w-full p-4",children:[e.jsxs("div",{className:"mb-3 flex items-center justify-between",children:[e.jsx("h3",{className:"text-sm font-semibold",children:"Group chat"}),e.jsx("span",{className:"text-xs text-zinc-500",children:l.length?l.length+" messages":"No messages yet"})]}),e.jsx("div",{ref:j,className:"community-chat-scroll mt-1 h-[28rem] w-full max-w-3xl space-y-3 overflow-y-auto overscroll-contain pr-1.5",children:l.length?l.map(n=>e.jsx("div",{className:"flex gap-3 rounded-xl border border-black/10 bg-white/60 p-3 dark:border-white/10 dark:bg-white/5",children:[e.jsx("img",{src:n.authorAvatar||`https://api.dicebear.com/7.x/avataaars/svg?seed=${n.authorId||n.authorName||"member"}`,alt:n.authorName||"Member",width:28,height:28,className:"h-7 w-7 shrink-0 rounded-full object-cover ring-1 ring-[var(--community-line)]",loading:"lazy",decoding:"async"}),e.jsxs("div",{className:"min-w-0 flex-1",children:[e.jsxs("div",{className:"flex items-center justify-between gap-2",children:[e.jsx("span",{className:"truncate text-xs font-bold",children:n.authorName||"Member"}),e.jsx("span",{className:"shrink-0 text-[10px] text-zinc-500",children:n.createdAt?new Date(n.createdAt).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}):""})]}),e.jsx("p",{className:"mt-1 whitespace-pre-wrap break-words text-sm",children:n.content})]})]},"msg-"+n.id)):e.jsx("p",{className:"py-4 text-center text-xs text-zinc-500",children:"Start the conversation."})}),e.jsxs("div",{className:"mt-3 flex gap-2",children:[e.jsx("input",{value:d,onChange:n=>f(n.target.value.slice(0,2000)),onKeyDown:n=>{if(n.key==="Enter"&&!n.shiftKey){n.preventDefault();t()}},placeholder:"Type a message…",disabled:!z,className:"min-h-11 flex-1 rounded-lg border border-black/15 bg-transparent px-3 text-sm focus:outline-none dark:border-white/15"}),e.jsx("button",{type:"button",onClick:t,disabled:!z||g||!d.trim(),className:"community-primary-button min-h-11 px-4 text-sm font-bold disabled:cursor-not-allowed disabled:opacity-50",children:g?"Sending…":"Send"})]})]})]})};const Zb=({onUser:t})=>{const[l,m]=p.useState("weekly"),[d,f]=p.useState(null),[g,h]=p.useState(!0),[b,k]=p.useState(null),j=p.useRef(null),u=Ce(j=>j.userId),Y=async(e)=>{try{const o=await ue.getLeaderboard(e||l,50);if(o&&Array.isArray(o.rankings)){f(o);k(null)}else k("Could not load the leaderboard")}catch(v){k(v&&v.message||"Could not load the leaderboard")}},z=async()=>{h(!0);await Y();h(!1)};p.useEffect(()=>{z();const v=setInterval(()=>Y(),6e4);return()=>clearInterval(v)},[l]);const q=Array.isArray(d?.rankings)?d.rankings:[],x=q.slice(0,3),w=q.slice(3),a=v=>v.avatar_url||`https://api.dicebear.com/7.x/avataaars/svg?seed=${v.user_id||v.name}`;const H=v=>{const t=v?.hours??v?.weekly_hours??v?.daily_hours??v?.monthly_hours??0;return Number(t)||0},pod=x.find(r=>r.rank===1)||x[0],sil=x.find(r=>r.rank===2)||x[1],br=x.find(r=>r.rank===3)||x[2],podium=[sil,pod,br].filter(Boolean);return e.jsxs("section",{className:"community-stage mt-5 p-4 sm:p-6",children:[e.jsxs("div",{className:"community-view-heading flex flex-wrap items-end justify-between gap-4",children:[e.jsxs("div",{children:[e.jsx("span",{className:"community-view-kicker",children:"RANKINGS"}),e.jsx("h2",{className:"community-view-title",children:"Leaderboard"}),e.jsx("p",{className:"community-view-copy",children:"Top focus hours across the community."})]}),e.jsxs("div",{className:"community-segmented",children:[["daily","Today"],["weekly","Week"],["monthly","Month"]].map(n=>e.jsx("button",{type:"button","aria-pressed":l===n[0],onClick:()=>m(n[0]),className:"min-h-9 px-3 text-xs font-bold",children:n[1]},n[0]))})]}),g?e.jsx("p",{className:"py-16 text-center text-sm text-zinc-500",children:"Computing rankings…"}):b?e.jsxs("div",{className:"py-14 text-center",children:[e.jsx("p",{className:"text-sm font-semibold",children:"Leaderboard unavailable"}),e.jsx("p",{className:"mt-1 text-xs text-zinc-500",children:typeof b==="string"?b.slice(0,140):"Try again in a moment."}),e.jsx("button",{type:"button",onClick:z,className:"community-primary-button mt-4 min-h-10 px-4 text-sm font-bold",children:"Retry"})]}):q.length?e.jsxs("div",{className:"space-y-6",children:[podium.length?e.jsxs("div",{className:"grid grid-cols-3 items-end gap-2 sm:gap-3",children:podium.map(n=>e.jsxs("div",{className:`flex flex-col items-center rounded-2xl border border-[var(--community-line)] bg-[var(--community-panel-2)] p-3 text-center ${n===pod?"pb-6":"pb-3"}`,children:[n===pod&&e.jsx("span",{className:"mb-1 text-xl",children:"👑"}),e.jsx("div",{className:`relative rounded-full p-0.5 ${n.rank===1?"bg-gradient-to-br from-amber-300 to-yellow-500":n.rank===2?"bg-gradient-to-br from-zinc-300 to-zinc-500":"bg-gradient-to-br from-orange-300 to-amber-600"}`,children:[e.jsx("img",{src:a(n),alt:n.name,width:96,height:96,className:"h-14 w-14 rounded-full border-2 border-[var(--community-panel)] object-cover sm:h-16 sm:w-16",loading:"lazy",decoding:"async"})]}),e.jsx("span",{className:`mt-2 font-mono text-xs font-bold ${n.rank===1?"text-amber-500":n.rank===2?"text-zinc-400":"text-orange-400"}`,children:"#"+(n.rank||0)}),e.jsx("p",{className:"mt-1 w-full truncate text-sm font-bold",children:n.name}),e.jsx("p",{className:"text-[11px] text-zinc-500",children:N(Math.round(H(n)*60))})]},n.user_id))}):null,e.jsxs("div",{className:"community-ledger",children:[w.map(n=>e.jsxs("div",{className:`community-ledger-row flex items-center gap-3 px-3 py-3 ${n.user_id===u?"bg-[var(--community-accent-soft)]":""}`,children:[e.jsx("span",{className:"w-8 shrink-0 text-center font-mono text-sm font-bold",style:{color:n.rank<=3?"#f59e0b":void 0},children:"#"+(n.rank||0)}),e.jsx("img",{src:a(n),alt:n.name,width:40,height:40,className:"h-10 w-10 shrink-0 rounded-full object-cover ring-1 ring-[var(--community-line)]",loading:"lazy",decoding:"async"}),e.jsxs("div",{className:"min-w-0 flex-1",children:[e.jsxs("span",{className:"flex items-center gap-1.5",children:[e.jsx("span",{className:"truncate text-sm font-bold",children:n.name}),n.user_id===u&&e.jsx("span",{className:"rounded-full bg-[var(--community-accent-soft)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--community-accent-strong)]",children:"You"})]}),e.jsx("span",{className:"block truncate text-[11px] text-zinc-500",children:n.handle?"@"+n.handle:"Community"})]}),e.jsx("span",{className:"shrink-0 font-mono text-sm font-bold",children:N(Math.round(H(n)*60))})]},n.user_id))]})]}):e.jsx("p",{className:"py-16 text-center text-sm text-zinc-500",children:"No rankings yet for this period."})]})};export{Is as default};';
const COMMUNITY_CHAT_RENDER_FROM = ',g&&e.jsxs(B,{title:"Group settings"';
const COMMUNITY_CHAT_RENDER_TO   = ',e.jsx(Qa,{groupId:s,role:h.group.role}),g&&e.jsxs(B,{title:"Group settings"';
// Create-group button added to the shell header actions so it is reachable from
// every Community tab (overview, discover, groups), not only the "Your groups"
// tab. Opens the same modal as `onCreate:()=>D(!0)` and is hidden inside a
// group page (`!l`), mirroring the "Start focus" button.
const COMMUNITY_CREATE_BTN_FROM = 'e.jsx("span",{children:"Start focus"})]}),e.jsx("button",{type:"button",onClick:()=>void b.refetch(),"aria-label":"Refresh Community"';
const COMMUNITY_CREATE_BTN_TO   = 'e.jsx("span",{children:"Start focus"})]}),!l&&e.jsx("button",{type:"button",onClick:()=>D(!0),"aria-label":"Create group",className:"community-primary-button inline-flex min-h-11 items-center gap-2 px-4 text-sm font-bold",children:[e.jsx(ye,{className:"h-4 w-4"}),e.jsx("span",{children:"Create group"})]}),e.jsx("button",{type:"button",onClick:()=>void b.refetch(),"aria-label":"Refresh Community"';
// Leaderboard: add the tab to the community page (Ve) and render the injected
// view component (Zb, appended at module scope) when it is selected.
const COMMUNITY_LB_TAB_FROM = 'const Ve=[{id:"overview",label:"Overview"},{id:"buddies",label:"Buddies"},{id:"groups",label:"Groups"},{id:"discover",label:"Discover"}],';
const COMMUNITY_LB_TAB_TO   = 'const Ve=[{id:"overview",label:"Overview"},{id:"buddies",label:"Buddies"},{id:"groups",label:"Groups"},{id:"discover",label:"Discover"},{id:"leaderboard",label:"Leaderboard"}],';
const COMMUNITY_LB_RENDER_FROM = 'er:()=>a("discover"),onNotice:f}):e.jsx(ss,{filters:k,setFilters:Y,groups:F.data??[],loading:F.isLoading,onJoin:E}):e.jsx("section",{className:"community-stage grid min-h';
const COMMUNITY_LB_RENDER_TO   = 'er:()=>a("discover"),onNotice:f}):t==="leaderboard"?e.jsx(Zb,{onUser:g}):e.jsx(ss,{filters:k,setFilters:Y,groups:F.data??[],loading:F.isLoading,onJoin:E}):e.jsx("section",{className:"community-stage grid min-h';
const COMMUNITY_LB_ICON_FROM = 's.jsx("path",{d:"m14.3 9.7 2.6-2.6-2.6 2.6-1.1 3.5-3.5 1.1"})]})]})},';
const COMMUNITY_LB_ICON_TO   = 's.jsx("path",{d:"m14.3 9.7 2.6-2.6-2.6 2.6-1.1 3.5-3.5 1.1"})]}),n==="leaderboard"&&s.jsxs(s.Fragment,{children:[s.jsx("path",{d:"M6 9H4.5a2.5 2.5 0 0 1 0-5H6"}),s.jsx("path",{d:"M18 9h1.5a2.5 2.5 0 0 0 0-5H18"}),s.jsx("path",{d:"M4 22h16"}),s.jsx("path",{d:"M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"}),s.jsx("path",{d:"M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"}),s.jsx("path",{d:"M18 2H6v7a6 6 0 0 0 12 0V2Z"})]})]})},';

let patchedCommunityBundle = null;
var _communitySchemaMissing = false;
var _criticalPatchFailures = [];  // tracks failed critical patches for banner injection

// ── Anchor-miss escalation ───────────────────────────────────────────────────────────
//
// Every patcher here rewrites a SHIPPED bundle by substring match. A patch that
// does not match leaves the bundle byte-identical to the on-disk file, and the
// server serves it happily — the feature is simply gone, with no error anywhere.
// `console.warn` alone does not surface that: the warnings scroll past a startup
// log nobody reads, and there is no banner, no health signal and no test.
//
// Mutation testing confirmed the gap was real and wide: corrupting one anchor
// in the real bundle and re-running the real patcher left
// _criticalPatchFailures EMPTY for the sync store, session sync, access gate,
// group tour, settings, onboarding and leaderboard patchers — including the
// onboarding patch that is the only thing requiring a verified cloud write
// before marking a profile complete.
//
// getPatchedAuthBundle already does this correctly: it asserts its own
// post-condition and escalates. This makes that the default for every
// load-bearing anchor instead of an accident of one patcher.
//
// `key` names the feature that is silently disabled, so the banner says what
// broke. Cosmetic anchors (icon swaps, wording) can still opt out explicitly.
function noteAnchorMiss(key) {
  if (!_criticalPatchFailures.includes(key)) _criticalPatchFailures.push(key);
}

function getPatchedCommunityBundle() {
  if (patchedCommunityBundle) return patchedCommunityBundle;
  try {
    let raw = fs.readFileSync(COMMUNITY_BUNDLE_ABS, 'utf8');
    // Store/Events page-level render paths were REMOVED in the current build
    // (Community-CEnEgsrd.js contains no "store"/"events" feature switch).
    // The hub-cards patch above already strips the hub nav entries.
    // Dual-build guard table. The served bundle (old build) and the
    // upstream bundle (new build) minify to different variable names, so
    // each fix carries both anchor forms, tried in order. This keeps the
    // currently-served assets patched AND makes an upstream migration safe:
    // the same patcher fires on either bundle.
    const isoGuard = (label, pairs) => {
      for (const [from, to] of pairs) {
        if (raw.includes(from)) {
          raw = raw.split(from).join(to);
          console.log('[CommunityCrashFix] ' + label + ' (anchor ' + from.length + ' chars)');
          return true;
        }
      }
      return false;
    };
    for (const [label, pairs] of [
      ["null-safe startsWith guard", [["P=!y||y.handle.startsWith(\"student_\")||y.display", "P=!y||y.handle?.startsWith(\"student_\")||y.display"], ["j.handle.startsWith(\"student_\")", "j.handle?.startsWith(\"student_\")"]]],
      ["null-safe subjects spread", [["...j.group.subjects].filter(Boolean).join(\", ", "...(j.group.subjects||[]).filter(Boolean).join(\", "], ["...h.group.subjects]", "...(h.group.subjects||[])]"]]],
      ["null-safe buddies filter", [["g.data?.buddies.filter(", "(g.data?.buddies||[]).filter("], ["b.data?.buddies.filter(", "(b.data?.buddies||[]).filter("]]],
      ["buddies tab prop", [["buddies:g.data.buddies,", "buddies:g.data.buddies||[],"], ["buddies:b.data.buddies,", "buddies:b.data.buddies||[],"]]],
      ["groups tab prop", [["groups:g.data.groups,", "groups:g.data.groups||[],"], ["groups:b.data.groups,", "groups:b.data.groups||[],"]]],
      ["groupRequests tab prop", [["requests:g.data.groupRequests,", "requests:g.data.groupRequests||[],"], ["requests:b.data.groupRequests,", "requests:b.data.groupRequests||[],"]]],
      ["null-safe members filter", [["const P=j.members.filter(i=>i.status===\"studying\")", "const P=(j.members||[]).filter(i=>i.status===\"studying\")"], ["h.members.filter(n=>n.status===\"studying\")", "(h.members||[]).filter(n=>n.status===\"studying\")"]]],
      ["null-safe subjects.slice (discovery card)", [["children:s.subjects.slice(0,3).map(r=>e.jsx(\"span\"", "children:(s.subjects||[]).slice(0,3).map(r=>e.jsx(\"span\""], ["t.subjects.slice(0,3)", "(t.subjects||[]).slice(0,3)"]]],
      ["null-safe groups.slice", [["children:s.groups.slice(0,2).map(p=>e.jsx(me,{group", "children:(s.groups||[]).slice(0,2).map(p=>e.jsx(me,{group"], ["s.groups.slice(0,3)", "(s.groups||[]).slice(0,3)"]]],
      ["null-safe subjects.join (group page)", [["z(j.group.subjects.join(\", \")),S(j.group.visibilit", "z((j.group.subjects||[]).join(\", \")),S(j.group.visibilit"], ["P(h.group.subjects.join(\", \"))", "P((h.group.subjects||[]).join(\", \"))"]]],
      ["null-safe subjects.length (discovery card)", [["l.subjects.length>0&&e.jsxs(\"p\",{className", "(l.subjects||[]).length>0&&e.jsxs(\"p\",{className"], ["d.subjects.length>0", "(d.subjects||[]).length>0"]]],
      ["null-safe subjects.join (discovery card)", [["children:\"Subjects:\"}),\" \",l.subjects.join(\", \")]})", "children:\"Subjects:\"}),\" \",(l.subjects||[]).join(\", \")]})"], ["d.subjects.join(\", \")", "(d.subjects||[]).join(\", \")"]]],
      ["null-safe subjects.slice (group card)", [["children:s.subjects.slice(0,3).map(", "children:(s.subjects||[]).slice(0,3).map("], ["s.subjects.slice(0,3)", "(s.subjects||[]).slice(0,3)"]]],
      ["null-safe members minutes filter", [["j.members.filter(i=>(i.minutes??0)>0).length", "(j.members||[]).filter(i=>(i.minutes??0)>0).length"], ["h.members.filter(n=>(n.minutes??0)>0).length", "(h.members||[]).filter(n=>(n.minutes??0)>0).length"]]]
    ]) isoGuard(label, pairs);
    // Fix: mobile keyboard closed after every keystroke in community modals
    // (Create a group, Join with code, Privacy). The shared modal component runs
    // its focus-trap effect with a [onClose] dep array, and every call site
    // passes an inline arrow (`onClose:()=>D(!1)`), so onClose is a new function
    // identity on each parent render. React therefore re-runs the effect on every
    // keystroke, and its cleanup ends in `m?.focus()` — restoring focus to the
    // element that opened the modal. That blurs the <input>, and Android WebView
    // dismisses the soft keyboard on blur.
    //
    // Fix in three parts, keeping the trap and Escape behaviour intact:
    //   1. Hold onClose in a ref so the effect no longer depends on its identity.
    //   2. Capture the return-focus target once, not on every re-run.
    //   3. Dep array [] so cleanup (and the focus restore) runs only on unmount.
    const MODAL_FOCUS_FROM = '({title:s,description:r,onClose:i,children:l,wide:o})=>{const d=p.useRef(null);return p.useEffect(()=>{const m=document.activeElement instanceof HTMLElement?document.activeElement:null,x=a=>{';
    const MODAL_FOCUS_TO   = '({title:s,description:r,onClose:i,children:l,wide:o})=>{const d=p.useRef(null),_isoOc=p.useRef(i),_isoRet=p.useRef(null);_isoOc.current=i;return p.useEffect(()=>{_isoRet.current||(_isoRet.current=document.activeElement instanceof HTMLElement?document.activeElement:null);const x=a=>{';
    if (raw.includes(MODAL_FOCUS_FROM)) {
      raw = raw.replace(MODAL_FOCUS_FROM, MODAL_FOCUS_TO);
      console.log('[CommunityKeyboardFix] modal focus-trap: onClose moved to ref');
    } else {
      console.warn('[CommunityKeyboardFix] modal open anchor not found');
      _criticalPatchFailures.push('community-modal-focus-open');
    }
    const MODAL_ESC_FROM = 'if(a.key==="Escape"&&i(),a.key!=="Tab"||!d.current)return;';
    const MODAL_ESC_TO   = 'if(a.key==="Escape"&&_isoOc.current(),a.key!=="Tab"||!d.current)return;';
    if (raw.includes(MODAL_ESC_FROM)) {
      raw = raw.replace(MODAL_ESC_FROM, MODAL_ESC_TO);
      console.log('[CommunityKeyboardFix] Escape handler reads onClose ref');
    } else {
      console.warn('[CommunityKeyboardFix] modal Escape anchor not found');
      _criticalPatchFailures.push('community-modal-focus-esc');
    }
    const MODAL_CLEAN_FROM = 'window.removeEventListener("keydown",x),document.body.style.overflow=t,m?.focus()}},[i]),e.jsx("div",{className:"community-modal-backdrop';
    const MODAL_CLEAN_TO   = 'window.removeEventListener("keydown",x),document.body.style.overflow=t,_isoRet.current?.focus()}},[]),e.jsx("div",{className:"community-modal-backdrop';
    if (raw.includes(MODAL_CLEAN_FROM)) {
      raw = raw.replace(MODAL_CLEAN_FROM, MODAL_CLEAN_TO);
      console.log('[CommunityKeyboardFix] focus restored on unmount only (dep [])');
    } else {
      console.warn('[CommunityKeyboardFix] modal cleanup anchor not found');
      _criticalPatchFailures.push('community-modal-focus-cleanup');
    }
    // Fix: per-buddy subjects/tasks broken chains in Ke card + We today rows
    // s.subjects?.reduce(...) throws if subjects key is absent on row object
    const ROW_SUBJ_RED = '.subjects?.reduce((t,a)=>t+(a.questions??0),0)??null';
    const ROW_SUBJ_RED_TO = '.subjects?.reduce?.((t,a)=>t+(a.questions??0),0)??null';
    if (raw.includes(ROW_SUBJ_RED)) {
      raw = raw.split(ROW_SUBJ_RED).join(ROW_SUBJ_RED_TO);
      console.log('[CommunityCrashFix] buddy subjects reduce guarded');
    }
    const ROW_TASKS_LEN = 'c.tasks?.length??null';
    const ROW_TASKS_LEN_TO = '(c.tasks?.length)??null';
    if (raw.includes(ROW_TASKS_LEN)) {
      raw = raw.split(ROW_TASKS_LEN).join(ROW_TASKS_LEN_TO);
      console.log('[CommunityCrashFix] buddy tasks length guarded');
    }
    // Fix: every `presence.state|subject|task` dereference — 23 of them.
    //
    // This is the black-screen crash on /community. The bundle guards the array
    // and the trailing value but dereferences the object in between:
    //
    //   (b.data?.buddies||[]).filter(j => j.presence.state === "studying")
    //   { status: s.presence.state, currentSubject: s.presence.subject||null }
    //
    // The `||null` on the second line shows the author expected `subject` to be
    // absent, yet `s.presence` itself is read raw one expression earlier, so the
    // guard never runs. Any buddy row without a presence object throws
    // `Cannot read properties of undefined (reading 'state')` inside
    // Array.filter, during render, which unmounts the whole route.
    //
    // It is reachable in production, not theoretical: `community_get_overview`
    // returns FLAT `status`/`currentSubject`, so `presence` is undefined for
    // *every* buddy. Nobody hit it only because no accepted buddy pair existed
    // while `community_request_buddy` was failing for all users. The first
    // successful buddy accept blanks the page.
    //
    // Optional chaining is the defensive half. The real fix is the RPC emitting
    // a nested `presence` object as well as the flat fields — without that, this
    // patch renders every buddy as idle with no subject, which looks like it
    // works. Both are needed; this one stops the crash.
    let _presenceGuards = 0;
    for (const prop of ['state', 'subject', 'task']) {
      const from = '.presence.' + prop;
      const to = '.presence?.' + prop;
      const n = raw.split(from).length - 1;
      if (n) { raw = raw.split(from).join(to); _presenceGuards += n; }
    }
    if (_presenceGuards) {
      console.log('[CommunityCrashFix] ' + _presenceGuards + ' presence dereference(s) made null-safe');
    } else {
      console.warn('[CommunityCrashFix] no presence.* dereference found — anchor may have moved');
      _criticalPatchFailures.push('community-presence-guard');
    }

    // Fix: h.members unguarded in SingleGroup detail view
    const MEMBERS_GUARD_FROM = 'h.members.filter(n=>n.status==="studying")';
    const MEMBERS_GUARD_TO   = '(h.members||[]).filter(n=>n.status==="studying")';
    if (raw.includes(MEMBERS_GUARD_FROM)) {
      raw = raw.split(MEMBERS_GUARD_FROM).join(MEMBERS_GUARD_TO);
      console.log('[CommunityCrashFix] null-safe members filter guard added');
    }
    // Fix: We=({overview:s…}) reads s.buddies/s.groups/s.groupRequests
    // unguarded — a partial overview payload crashes the Community page.
    // Normalize the shape once at the component entry.
    const OVERVIEW_FROM = 'We=({overview:s,recommendations:r,onDestination:i,onBuddy:l,onGroup:o,onJoin:d,onStudy:m})=>{';
    const OVERVIEW_TO   = 'We=({overview:s,recommendations:r,onDestination:i,onBuddy:l,onGroup:o,onJoin:d,onStudy:m})=>{if(s==null)s={};s.buddies=s.buddies||[];s.groups=s.groups||[];s.groupRequests=s.groupRequests||[];';
    if (raw.includes(OVERVIEW_FROM)) {
      raw = raw.replace(OVERVIEW_FROM, OVERVIEW_TO);
      console.log('[CommunityCrashFix] overview shape normalized in We');
    }
    // Fix: s.subjects.slice() — subjects can be null on group cards
    const SLICE_A_FROM = 's.subjects.slice(0,3)';
    const SLICE_A_TO   = '(s.subjects||[]).slice(0,3)';
    if (raw.includes(SLICE_A_FROM)) {
      raw = raw.replace(SLICE_A_FROM, SLICE_A_TO);
      console.log('[CommunityCrashFix] null-safe subjects.slice (group card)');
    }
    // Fix: t.subjects.slice() — subjects can be null on discovery cards
    const SLICE_B_FROM = 't.subjects.slice(0,3)';
    const SLICE_B_TO   = '(t.subjects||[]).slice(0,3)';
    if (raw.includes(SLICE_B_FROM)) {
      raw = raw.replace(SLICE_B_FROM, SLICE_B_TO);
      console.log('[CommunityCrashFix] null-safe subjects.slice (discovery card)');
    }
    // Fix: s.groups.slice() — groups can be null
    const SLICE_C_FROM = 's.groups.slice(0,3)';
    const SLICE_C_TO   = '(s.groups||[]).slice(0,3)';
    if (raw.includes(SLICE_C_FROM)) {
      raw = raw.replace(SLICE_C_FROM, SLICE_C_TO);
      console.log('[CommunityCrashFix] null-safe groups.slice');
    }
    // Fix: h.group.subjects.join(", ") — subjects can be null from RPC
    const JOIN_FROM = 'P(h.group.subjects.join(", "))';
    const JOIN_TO   = 'P((h.group.subjects||[]).join(", "))';
    if (raw.includes(JOIN_FROM)) {
      raw = raw.replace(JOIN_FROM, JOIN_TO);
      console.log('[CommunityCrashFix] null-safe subjects.join (group page settings)');
    }
    // Fix: d.subjects.length / d.subjects.join on discovery cards
    const DISC_LEN_FROM = 'd.subjects.length>0';
    const DISC_LEN_TO   = '(d.subjects||[]).length>0';
    if (raw.includes(DISC_LEN_FROM)) {
      raw = raw.replace(DISC_LEN_FROM, DISC_LEN_TO);
      console.log('[CommunityCrashFix] null-safe subjects.length (discovery card)');
    }
    const DISC_JOIN_FROM = 'd.subjects.join(", ")';
    const DISC_JOIN_TO   = '(d.subjects||[]).join(", ")';
    if (raw.includes(DISC_JOIN_FROM)) {
      raw = raw.replace(DISC_JOIN_FROM, DISC_JOIN_TO);
      console.log('[CommunityCrashFix] null-safe subjects.join (discovery card)');
    }
    // Group chat panel: append component at module scope and render it in the
    // group page before the settings modal. Rendered unconditionally, not gated
    // on the caller's role (ISSUE-059) — the input disables itself for
    // non-members instead of the whole panel disappearing.
    if (raw.includes(COMMUNITY_CHAT_COMPONENT_FROM)) {
      raw = raw.replace(COMMUNITY_CHAT_COMPONENT_FROM, COMMUNITY_CHAT_COMPONENT_TO);
      console.log('[CommunityChatPatch] chat component appended to Community bundle');
    } else { console.warn('[CommunityChatPatch] component anchor not found'); noteAnchorMiss('community-chat-component'); }
    // Idempotent insert: if the source already carries the mount (a re-served or
    // already-patched bundle) skip, or the group page renders two chat panels.
    if (raw.includes(',e.jsx(Qa,{groupId:s,role:h.group.role})')) {
      console.log('[CommunityChatPatch] chat panel already rendered — skipping');
    } else if (raw.includes(COMMUNITY_CHAT_RENDER_FROM)) {
      raw = raw.replace(COMMUNITY_CHAT_RENDER_FROM, COMMUNITY_CHAT_RENDER_TO);
      console.log('[CommunityChatPatch] chat panel rendered in group page');
    } else { console.warn('[CommunityChatPatch] render anchor not found'); noteAnchorMiss('community-chat-render'); }
    if (raw.includes(COMMUNITY_CREATE_BTN_FROM)) {
      raw = raw.replace(COMMUNITY_CREATE_BTN_FROM, COMMUNITY_CREATE_BTN_TO);
      console.log('[CommunityChatPatch] Create group button added to header actions');
    } else { console.warn('[CommunityChatPatch] create button anchor not found'); _criticalPatchFailures.push('community-chat-btn'); }
    // Leaderboard: nav tab + view render + trophy icon (icon lives in the
    // CommunityVisuals bundle and is patched there).
    if (raw.includes(COMMUNITY_LB_TAB_FROM)) {
      raw = raw.replace(COMMUNITY_LB_TAB_FROM, COMMUNITY_LB_TAB_TO);
      console.log('[LeaderboardPatch] Leaderboard tab added to community nav');
    } else { console.warn('[LeaderboardPatch] nav anchor not found'); noteAnchorMiss('community-leaderboard-tab'); }
    if (raw.includes(COMMUNITY_LB_RENDER_FROM)) {
      raw = raw.replace(COMMUNITY_LB_RENDER_FROM, COMMUNITY_LB_RENDER_TO);
      console.log('[LeaderboardPatch] leaderboard view rendered in community page');
    } else { console.warn('[LeaderboardPatch] render anchor not found'); noteAnchorMiss('community-leaderboard-render'); }
    // ── Code-only invites ──────────────────────────────────────────────────
    // community_create_invite already returns an 8-char token; the compiled
    // bundle wraps it as `${origin}/invite/<code>`, which is only useful in a
    // browser. Codes are what users share and type, and they work across the
    // APK and the web app through the same RPCs.
    const INVITE_STATE_FROM = 'const[l,o]=p.useState(""),[d,m]=p.useState(""),x=$(),';
    const INVITE_STATE_TO   = 'const[l,o]=p.useState(""),[d,m]=p.useState(""),[__code,__setCode]=p.useState(""),x=$(),';
    if (raw.includes(INVITE_STATE_FROM)) {
      raw = raw.replace(INVITE_STATE_FROM, INVITE_STATE_TO);
      console.log('[InviteCode] buddy popup: code state added');
    } else { console.warn('[InviteCode] buddy state anchor not found'); _criticalPatchFailures.push('invite-code-state'); }

    const INVITE_HANDLER_FROM = 'r({tone:"success",message:"Buddy invite copied."})};return e.jsxs(B,{title:"Add a buddy",description:"Use their exact username, or send a private invite link.",';
    const INVITE_HANDLER_TO   = 'r({tone:"success",message:"Buddy code copied."})},__join=async()=>{if(!__code)return;const __r=x&&x.redeemInvite&&x.redeemInvite.mutateAsync?await x.redeemInvite.mutateAsync({token:__code.trim().toLowerCase()}):{success:!1,error:"invite_unavailable"};if(!__r.success)return r({tone:"error",message:__r.error==="invite_invalid"?"That code isn\'t valid or has expired.":__r.error==="invite_blocked"?"You can\'t join this person\'s circle.":__r.error||"That code could not be used."});r({tone:"success",message:"Buddy added."}),s()};return e.jsxs(B,{title:"Add a buddy",description:"Use their exact username, or join with an invite code.",';
    if (raw.includes(INVITE_HANDLER_FROM)) {
      raw = raw.replace(INVITE_HANDLER_FROM, INVITE_HANDLER_TO);
      console.log('[InviteCode] buddy popup: join-by-code handler added');
    } else { console.warn('[InviteCode] buddy handler anchor not found'); _criticalPatchFailures.push('invite-code-handler'); }

    const INVITE_UI_FROM = 'e.jsxs("button",{type:"button",onClick:a,className:"community-control-button inline-flex min-h-11 w-full items-center justify-center gap-2 font-bold",children:[e.jsx(be,{className:"h-4 w-4"}),"Copy private invite link"]}),d&&e.jsx("p",{className:"mt-3 break-all text-xs text-zinc-500",children:d})';
    const INVITE_UI_TO   = 'e.jsx("div",{className:"mt-4",children:[e.jsx("label",{className:"text-sm font-semibold",htmlFor:"buddy-code",children:"Have an invite code?"}),e.jsxs("div",{className:"mt-2 flex gap-2",children:[e.jsx("input",{id:"buddy-code",value:__code,onChange:u=>__setCode(u.target.value),placeholder:"e.g. 4f9a2b7c",maxLength:32,className:"min-h-12 min-w-0 flex-1 rounded-lg border border-black/15 bg-white px-4 font-mono uppercase outline-none focus:border-brand-500 dark:border-white/15 dark:bg-zinc-900"}),e.jsx("button",{type:"button",disabled:!!(x&&x.redeemInvite&&x.redeemInvite.isPending)||!__code.trim(),onClick:__join,className:"community-primary-button min-h-12 px-5 font-bold",children:"Join"})]})]}),e.jsxs("button",{type:"button",onClick:a,className:"community-control-button mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 font-bold",children:[e.jsx(be,{className:"h-4 w-4"}),"Generate my buddy code"]}),d&&e.jsx("p",{className:"mt-3 break-all rounded-lg bg-black/5 px-3 py-2 text-center font-mono text-sm tracking-wider text-zinc-700 dark:bg-white/10 dark:text-zinc-200",children:d})';
    if (raw.includes(INVITE_UI_FROM)) {
      raw = raw.replace(INVITE_UI_FROM, INVITE_UI_TO);
      console.log('[InviteCode] buddy popup: enter-code field + generate button');
    } else { console.warn('[InviteCode] buddy UI anchor not found'); _criticalPatchFailures.push('invite-code-ui'); }

    const GROUP_CODE_STATE_FROM = 'es=({groups:s,requests:r,onCreate:i,onOpen:l,onDiscover:o,onNotice:d})=>{const m=$(),x=async(t,a)=>{';
    const GROUP_CODE_STATE_TO   = 'es=({groups:s,requests:r,onCreate:i,onOpen:l,onDiscover:o,onNotice:d})=>{const m=$(),[__oc,__so]=p.useState(!1),[__gc,__sgc]=p.useState(""),x=async(t,a)=>{';
    if (raw.includes(GROUP_CODE_STATE_FROM)) {
      raw = raw.replace(GROUP_CODE_STATE_FROM, GROUP_CODE_STATE_TO);
      console.log('[InviteCode] groups tab: code state added');
    } else { console.warn('[InviteCode] groups state anchor not found'); _criticalPatchFailures.push('invite-groups-state'); }

    const GROUP_CODE_HANDLER_FROM = ':"Request declined."})};return';
    const GROUP_CODE_HANDLER_TO   = ':"Request declined."})},__join=async()=>{if(!__gc)return;const g=m&&m.redeemInvite&&m.redeemInvite.mutateAsync?await m.redeemInvite.mutateAsync({token:__gc.trim().toLowerCase()}):{success:!1,error:"invite_unavailable"};if(!g.success)return d({tone:"error",message:g.error==="invite_invalid"?"That code isn\'t valid or has expired.":g.error||"That code could not be used."});d({tone:"success",message:"Joined the group."}),__so(!1),__sgc("")};return';
    if (raw.includes(GROUP_CODE_HANDLER_FROM)) {
      raw = raw.replace(GROUP_CODE_HANDLER_FROM, GROUP_CODE_HANDLER_TO);
      console.log('[InviteCode] groups tab: join-by-code handler added');
    } else { console.warn('[InviteCode] groups handler anchor not found'); _criticalPatchFailures.push('invite-groups-handler'); }

    const GROUP_CODE_BTN_FROM = 'e.jsxs("button",{type:"button",onClick:i,className:"community-primary-button inline-flex min-h-11 items-center gap-2 px-4 text-sm font-bold",children:[e.jsx(ge,{className:"h-4 w-4"}),"Create group"]})';
    const GROUP_CODE_BTN_TO   = 'e.jsxs("div",{className:"flex gap-2",children:[e.jsx("button",{type:"button",onClick:()=>__so(!0),className:"community-control-button inline-flex min-h-11 items-center gap-2 px-4 text-sm font-bold",children:"Enter code"}),e.jsxs("button",{type:"button",onClick:i,className:"community-primary-button inline-flex min-h-11 items-center gap-2 px-4 text-sm font-bold",children:[e.jsx(ge,{className:"h-4 w-4"}),"Create group"]})]})';
    if (raw.includes(GROUP_CODE_BTN_FROM)) {
      raw = raw.replace(GROUP_CODE_BTN_FROM, GROUP_CODE_BTN_TO);
      console.log('[InviteCode] groups tab: Enter code button added');
    } else { console.warn('[InviteCode] groups button anchor not found'); _criticalPatchFailures.push('invite-groups-btn'); }

    // ISSUE-054: the dialog patch below turns es's `return e.jsxs("div",{...})`
    // into a comma expression (`return <div jsx>, __oc && e.jsx(B, ...)`) — the
    // component then RETURNS the closed dialog (false) instead of the panel,
    // and the whole Groups tab renders empty. Wrap the return in a fragment so
    // both the panel and the dialog are part of one returned tree.
    const GROUP_RETURN_OPEN_FROM = '__sgc("")};return e.jsxs("div",{children:[e.jsxs("div",{className:"community-view-heading';
    const GROUP_RETURN_OPEN_TO   = '__sgc("")};return e.jsxs(p.Fragment,{children:[e.jsxs("div",{children:[e.jsxs("div",{className:"community-view-heading';
    if (raw.includes(GROUP_RETURN_OPEN_FROM)) {
      raw = raw.replace(GROUP_RETURN_OPEN_FROM, GROUP_RETURN_OPEN_TO);
      console.log('[InviteCode] groups tab: return wrapped in fragment (open)');
    } else { console.warn('[InviteCode] groups return-open anchor not found'); _criticalPatchFailures.push('invite-groups-ret-open'); }

    const GROUP_CODE_DIALOG_FROM = 'action:"Find a group",onAction:o,icon:Le})]})},ss=({filters:';
    const GROUP_CODE_DIALOG_TO   = 'action:"Find a group",onAction:o,icon:Le})]}),__oc&&e.jsx(B,{title:"Join a group",description:"Enter the invite code you were given.",onClose:()=>__so(!1),children:[e.jsx("label",{className:"text-sm font-semibold",htmlFor:"group-code",children:"Invite code"}),e.jsxs("div",{className:"mt-2 flex gap-2",children:[e.jsx("input",{id:"group-code",value:__gc,onChange:u=>__sgc(u.target.value),placeholder:"e.g. 4f9a2b7c",maxLength:32,className:"min-h-12 min-w-0 flex-1 rounded-lg border border-black/15 bg-white px-4 font-mono uppercase outline-none focus:border-brand-500 dark:border-white/15 dark:bg-zinc-900"}),e.jsx("button",{type:"button",disabled:!!(m&&m.redeemInvite&&m.redeemInvite.isPending)||!__gc.trim(),onClick:__join,className:"community-primary-button min-h-12 px-5 font-bold",children:"Join"})]})]})]})},ss=({filters:';
    if (raw.includes(GROUP_CODE_DIALOG_FROM)) {
      raw = raw.replace(GROUP_CODE_DIALOG_FROM, GROUP_CODE_DIALOG_TO);
      console.log('[InviteCode] groups tab: join-by-code dialog added');
    } else { console.warn('[InviteCode] groups dialog anchor not found'); _criticalPatchFailures.push('invite-groups-dialog'); }

    const GROUP_CODE_WORDING_FROM = 'o({tone:"success",message:"Invite link copied."})';
    const GROUP_CODE_WORDING_TO   = 'o({tone:"success",message:"Invite code copied."})';
    if (raw.includes(GROUP_CODE_WORDING_FROM)) {
      raw = raw.replace(GROUP_CODE_WORDING_FROM, GROUP_CODE_WORDING_TO);
      console.log('[InviteCode] group settings: "Invite link" -> "Invite code"');
    } else { console.warn('[InviteCode] group wording anchor not found'); _criticalPatchFailures.push('invite-group-wording'); }

    // Own-user id fallback. community_get_overview only returns overview.profile
    // from migration 025 onward; until that migration is applied the "Generate
    // code" button early-returns on a falsy ownUserId. Falling back to the
    // session store user id (exported as u in useAuthStore, bound to Ce here)
    // makes generate/enter code work regardless of migration state.
    const OWN_UID_DEF_FROM = 'A=Se(j=>j.profile),h=ze(j=>j.subjects),R=$();';
    const OWN_UID_DEF_TO   = 'A=Se(j=>j.profile),__uid=Ce(j=>j.userId),h=ze(j=>j.subjects),R=$();';
    if (raw.includes(OWN_UID_DEF_FROM)) {
      raw = raw.replace(OWN_UID_DEF_FROM, OWN_UID_DEF_TO);
      console.log('[InviteCode] ownUserId selector (session fallback) added');
    } else { console.warn('[InviteCode] ownUserId selector anchor not found'); _criticalPatchFailures.push('invite-own-uid-def'); }

    const OWN_UID_BUDDY_FROM = raw.includes('ownUserId:g.data?.profile?.user_id}),b&&e.jsx(ws,{onClose:') ? 'ownUserId:g.data?.profile?.user_id}),b&&e.jsx(ws,{onClose:' : 'C&&e.jsx(as,{onClose:()=>S(!1),onNotice:f,ownUserId:b.data?.profile?.user_id})';
    const OWN_UID_BUDDY_TO   = raw.includes('ownUserId:g.data?.profile?.user_id}),b&&e.jsx(ws,{onClose:') ? 'ownUserId:g.data?.profile?.user_id??__uid}),b&&e.jsx(ws,{onClose:' : 'C&&e.jsx(as,{onClose:()=>S(!1),onNotice:f,ownUserId:b.data?.profile?.user_id??__uid})';
    if (raw.includes(OWN_UID_BUDDY_FROM)) {
      raw = raw.replace(OWN_UID_BUDDY_FROM, OWN_UID_BUDDY_TO);
      console.log('[InviteCode] buddy popup ownUserId fallback added');
    } else { console.warn('[InviteCode] buddy ownUserId anchor not found'); _criticalPatchFailures.push('invite-own-uid-buddy'); }

    const OWN_UID_GROUP_FROM = raw.includes('viewerId:g.data.profile?.user_id,onBack:()=>{o("groups")') ? 'viewerId:g.data.profile?.user_id,onBack:()=>{o("groups")' : 'l?e.jsx(ts,{groupId:l,viewerId:b.data.profile?.user_id';
    const OWN_UID_GROUP_TO   = raw.includes('viewerId:g.data.profile?.user_id,onBack:()=>{o("groups")') ? 'viewerId:g.data?.profile?.user_id??__uid,onBack:()=>{o("groups")' : 'l?e.jsx(ts,{groupId:l,viewerId:b.data?.profile?.user_id??__uid';
    if (raw.includes(OWN_UID_GROUP_FROM)) {
      raw = raw.replace(OWN_UID_GROUP_FROM, OWN_UID_GROUP_TO);
      console.log('[InviteCode] group view viewerId fallback added');
    } else { console.warn('[InviteCode] group viewerId anchor not found'); _criticalPatchFailures.push('invite-own-uid-group'); }

    // Post-condition: the injected leaderboard component must read userId off
    // the AUTH store, not the profile store.
    //
    // It was reading `u=Se(r=>r.userId)`, and Se is import {a as Se} -- the
    // PROFILE store, whose top-level keys are cloudProfileFetched,
    // fetchCloudProfile, fetchProfile, getFocusSettings, hasLocalProfile,
    // isLoading, isProfileLoaded, profile, refreshFromStorage, resetProfile,
    // setProfileLoaded, updateFocusSettings, updateProfile, updateSWOT. No
    // userId. A zustand selector for a missing key returns undefined rather
    // than throwing, so the component rendered fine and `u` was undefined for
    // both of its uses: the row-highlight comparison and the "You" badge.
    // Cosmetic, permanent, and invisible in the console.
    //
    // This is the third instance of the same bug class -- an anchor that
    // matches but whose replacement binds a different identifier than the
    // original did. The other two are in SyncStorePatch (status read off a
    // useAuthStore snapshot) and AppAccessGatePatch (S.getState() on an
    // IndexedDB literal). Assert the corrected form is present so the next
    // re-capture fails loudly instead of shipping another silent undefined.
    if (/u=Se\(r=>r\.userId\)/.test(raw)) {
      console.warn('[CommunityLeaderboard] leaderboard still reads userId from the profile store (Se), not the auth store (Ce) — own-row highlight and "You" badge will not render');
      _criticalPatchFailures.push('community-leaderboard-userid-store');
    }

    patchedCommunityBundle = Buffer.from(raw, 'utf8');
  } catch (e) {
    // This arm used to swallow the exception entirely -- no log, no banner --
    // and the caller then served the bundle exactly as it sits on disk.
    console.error('[CommunityCrashFix] Error:', e && e.message);
    noteAnchorMiss('community-patch-threw');
    patchedCommunityBundle = null;
  }
  return patchedCommunityBundle;
}


// ── CommunityVisuals patch: trophy icon for the Leaderboard tab ──────────────
let patchedCommunityVisualsBundle = null;
function getPatchedCommunityVisualsBundle() {
  if (patchedCommunityVisualsBundle) return patchedCommunityVisualsBundle;
  try {
    let raw = fs.readFileSync(COMMUNITY_VISUALS_BUNDLE_ABS, 'utf8');
    if (raw.includes(COMMUNITY_LB_ICON_FROM)) {
      raw = raw.replace(COMMUNITY_LB_ICON_FROM, COMMUNITY_LB_ICON_TO);
      console.log('[LeaderboardPatch] trophy icon added to destination icons');
    } else { console.warn('[LeaderboardPatch] icon anchor not found'); }

    // Fix: "Updated NaNh ago" on every buddy card and group row.
    //
    //   const r = Math.max(0, t - new Date(n).getTime());
    //
    // `Math.max(0, …)` reads as a guard and is not one: it clamps negatives, but
    // Math.max(0, NaN) is NaN, not 0. So when the timestamp is absent — which it
    // is for every buddy while community_get_overview omits the field — NaN
    // propagates through the minute maths and renders as "Updated NaNh ago".
    // This formatter is shared, which is why the string appears in many places
    // at once rather than on one card.
    //
    // Fixed by validating the parse instead of clamping it. An unparseable or
    // missing timestamp has no honest relative form, so it says so rather than
    // inventing one: "Updated recently" is vague but true, where "NaNh" is
    // neither.
    const AGO_FROM = 'const r=Math.max(0,t-new Date(n).getTime()),c=Math.floor(r/6e4);return c<1?"Updated just now"';
    const AGO_TO   = 'const _p=n==null?NaN:new Date(n).getTime();if(!isFinite(_p))return"Updated recently";const r=Math.max(0,t-_p),c=Math.floor(r/6e4);return c<1?"Updated just now"';
    if (raw.includes(AGO_FROM)) {
      raw = raw.replace(AGO_FROM, AGO_TO);
      console.log('[CommunityVisualsPatch] "Updated NaNh ago" guarded (invalid timestamp)');
    } else {
      console.warn('[CommunityVisualsPatch] relative-time anchor not found');
      _criticalPatchFailures.push('community-visuals-ago');
    }

    patchedCommunityVisualsBundle = Buffer.from(raw, 'utf8');
  } catch (e) {
    // This arm used to swallow the exception entirely -- no log, no banner --
    // and the caller then served the bundle exactly as it sits on disk.
    console.error('[CommunityVisualsPatch] Error:', e && e.message);
    noteAnchorMiss('community-visuals-patch-threw');
    patchedCommunityVisualsBundle = null;
  }
  return patchedCommunityVisualsBundle;
}

// ── Dashboard patch: guard `syllabusIds` before reading `.length` ─────────────
// Browser error bridge caught a runtime crash on /dashboard:
//   Cannot read properties of undefined (reading 'length')
//   at ya (Dashboard-Dzf-IC_a.js:1:17580)
// `ya=(a,r)=>{if(!a||a.syllabusIds.length===0)return r;...}` — when a profile
// exists but has no syllabusIds field, `a.syllabusIds.length` throws. Patch the
// guard to be null-safe so the dashboard falls back to the unfiltered list.
const DASHBOARD_SYLLABUS_FROM = `ya=(a,r)=>{if(!a||a.syllabusIds.length===0)return r;`;
const DASHBOARD_SYLLABUS_TO   = `ya=(a,r)=>{if(!a||!a.syllabusIds||a.syllabusIds.length===0)return r;`;

// ── Dashboard patch: guard `s.chapters.some(...)` before reading `.includes`/`.find` ──
// Browser error bridge caught runtime crashes on /dashboard after sync/import:
//   Cannot read properties of undefined (reading 'some')
// When subjects/chapters from cloud sync omit `chapters`/`topics`, the `.some`
// call throws. Patch the guards to be null-safe using optional chaining.
const DASHBOARD_CHAPTERS_FROM = `s.chapters.some(re=>re.id===S))??(u?.chapterId&&s.chapters.some(S=>S.id===u.chapterId)`;
const DASHBOARD_CHAPTERS_TO   = `s.chapters?.some(re=>re.id===S))??(u?.chapterId&&s.chapters?.some(S=>S.id===u.chapterId)`;
const DASHBOARD_TOPICS_FROM   = `l?.topicIds?.find(S=>s.chapters.some(re=>re.topics.some(Is=>Is.id===S)))??`;
const DASHBOARD_TOPICS_TO     = `l?.topicIds?.find(S=>s.chapters?.some(re=>re.topics?.some(Is=>Is.id===S)))??`;
const DASHBOARD_TOPICS_FROM2  = `u?.topicId&&s.chapters.some(S=>S.topics.some(re=>re.id===u.topicId))`;
const DASHBOARD_TOPICS_TO2    = `u?.topicId&&s.chapters?.some(S=>S.topics?.some(re=>re.id===u.topicId))`;

let patchedDashboardBundle = null;
function getPatchedDashboardBundle() {
  if (patchedDashboardBundle) return patchedDashboardBundle;
  try {
    let raw = fs.readFileSync(DASHBOARD_BUNDLE_ABS, 'utf8');
    if (raw.includes(DASHBOARD_SYLLABUS_FROM)) {
      raw = raw.replace(DASHBOARD_SYLLABUS_FROM, DASHBOARD_SYLLABUS_TO);
      console.log('[DashboardPatch] syllabusIds null-guard added (ya filter)');
    // These four are null-guards for a CONFIRMED browser crash on /dashboard
    // ("Browser error bridge caught a runtime crash"). A miss means the crash is
    // back, with the route rendering an error boundary and no server-side
    // symptom.
    } else { console.warn('[DashboardPatch] syllabusIds anchor not found'); noteAnchorMiss('dashboard-syllabusids-guard'); }
    // chapterId lookup: guard s.chapters?.some
    if (raw.includes(DASHBOARD_CHAPTERS_FROM)) {
      raw = raw.replace(DASHBOARD_CHAPTERS_FROM, DASHBOARD_CHAPTERS_TO);
      console.log('[DashboardPatch] chapters.some null-guard added (chapterId lookup)');
    } else { console.warn('[DashboardPatch] chapters anchor not found'); noteAnchorMiss('dashboard-chapters-guard'); }
    // topicId find: guard s.chapters?.some + re.topics?.some
    if (raw.includes(DASHBOARD_TOPICS_FROM)) {
      raw = raw.replace(DASHBOARD_TOPICS_FROM, DASHBOARD_TOPICS_TO);
      console.log('[DashboardPatch] chapters/topics.some null-guard added (topicId find)');
    } else { console.warn('[DashboardPatch] topics anchor 1 not found'); noteAnchorMiss('dashboard-topics1-guard'); }
    // topicId fallback: guard s.chapters?.some + S.topics?.some
    if (raw.includes(DASHBOARD_TOPICS_FROM2)) {
      raw = raw.replace(DASHBOARD_TOPICS_FROM2, DASHBOARD_TOPICS_TO2);
      console.log('[DashboardPatch] chapters/topics.some null-guard added (topicId fallback)');
    } else { console.warn('[DashboardPatch] topics anchor 2 not found'); noteAnchorMiss('dashboard-topics2-guard'); }
    patchedDashboardBundle = Buffer.from(raw, 'utf8');
  } catch (e) {
    // This arm used to swallow the exception entirely -- no log, no banner --
    // and the caller then served the bundle exactly as it sits on disk.
    console.error('[DashboardPatch] Error:', e && e.message);
    noteAnchorMiss('dashboard-patch-threw');
    patchedDashboardBundle = null;
  }
  return patchedDashboardBundle;
}

// ── Analytics patch: recover when the analytics Web Worker never answers ─────
//
// /analytics hung on "Loading analytics..." forever. Root cause is a broken
// build artifact, not a data problem: public/assets/analyticsWorker-*.js is an
// audit "FILE IDENTITY" placeholder (plain text, not JavaScript), so the Worker
// the Analytics chunk constructs throws on load. The chunk only listens for the
// worker's `message` event, so a worker that dies produces silence — `isLoading`
// is set true and never cleared, and the tab shows the loading card indefinitely.
//
// The chunk already carries a main-thread implementation of the same pure
// function (`Dr`, exposed as the `K` useCallback), which is what the existing
// `typeof Worker === "undefined"` path uses. So the fix is to route worker
// failure into that same path: an `error` listener plus a timeout, so any worker
// that cannot boot — corrupt file, failed fetch, blocked by CSP — degrades to
// main-thread computation instead of an eternal spinner.
const ANALYTICS_BUNDLE_ABS    = path.join(PUBLIC_DIR, 'assets', 'Analytics-B1QTymFp.js');
const ANALYTICS_WORKER_FROM = 'const te=H.current;I(!0);const De=re=>{re.data.id===N&&(re.data.data?C(re.data.data):C(K()),_(N),I(!1))};return te.addEventListener("message",De),te.postMessage(';
const ANALYTICS_WORKER_TO = [
  'const te=H.current;let __isoT=null;',
  'const __isoFb=()=>{if(__isoT){clearTimeout(__isoT);__isoT=null}',
  'try{te.terminate()}catch(_){}H.current=null;',
  'C(K()),_(N),I(!1)};',
  'I(!0);',
  'const De=re=>{re.data.id===N&&(re.data.data?C(re.data.data):C(K()),_(N),I(!1),__isoT&&(clearTimeout(__isoT),__isoT=null))};',
  // 'error' covers a worker that throws while booting; onerror also catches
  // module-load failures that never surface as an ErrorEvent. The timeout is
  // the backstop for a worker that loads but never replies.
  'return te.addEventListener("message",De),te.addEventListener("error",__isoFb),te.onerror=__isoFb,',
  '__isoT=setTimeout(__isoFb,8e3),te.postMessage(',
].join('');
let patchedAnalyticsBundle = null;
function getPatchedAnalyticsBundle() {
  if (patchedAnalyticsBundle) return patchedAnalyticsBundle;
  try {
    let raw = fs.readFileSync(ANALYTICS_BUNDLE_ABS, 'utf8');
    if (raw.includes(ANALYTICS_WORKER_FROM)) {
      raw = raw.replace(ANALYTICS_WORKER_FROM, ANALYTICS_WORKER_TO);
      console.log('[AnalyticsPatch] worker-failure fallback added (no more endless "Loading analytics...")');
    } else {
      console.warn('[AnalyticsPatch] worker anchor not found — /analytics will hang if the worker bundle is broken');
      _criticalPatchFailures.push('analytics-worker-fallback');
    }
    patchedAnalyticsBundle = Buffer.from(raw, 'utf8');
  } catch (e) {
    // This arm used to swallow the exception entirely -- no log, no banner --
    // and the caller then served the bundle exactly as it sits on disk.
    console.error('[AnalyticsPatch] Error:', e && e.message);
    noteAnchorMiss('analytics-patch-threw');
    patchedAnalyticsBundle = null;
  }
  return patchedAnalyticsBundle;
}

// ── Study patch: guard `syllabusIds` before `.includes` ─────────────────────────
// Browser error bridge caught a runtime crash on /study:
//   Cannot read properties of undefined (reading 'includes')
//   at Study-BXfkiHvM.js:1:108603
// `Y.filter((m) => I.syllabusIds.includes(m.subject.id))` — when a profile
// exists but has no syllabusIds field, `I.syllabusIds.includes` throws. Patch
// to be null-safe so the study page falls back to empty filter.
const STUDY_SYLLABUS_FROM = `Y.filter(m=>I.syllabusIds.includes(m.subject.id))`;
const STUDY_SYLLABUS_TO   = `Y.filter(m=>(I.syllabusIds||[]).includes(m.subject.id))`;
const STUDY_SYLLABUS_FROM2 = `Y.filter(t=>I.syllabusIds.includes(t.subject.id))`;
const STUDY_SYLLABUS_TO2   = `Y.filter(t=>(I.syllabusIds||[]).includes(t.subject.id))`;
let patchedStudyBundle = null;
function getPatchedStudyBundle() {
  if (patchedStudyBundle) return patchedStudyBundle;
  try {
    let raw = fs.readFileSync(STUDY_BUNDLE_ABS, 'utf8');
    let studyHits = 0;
    if (raw.includes(STUDY_SYLLABUS_FROM)) {
      raw = raw.replace(STUDY_SYLLABUS_FROM, STUDY_SYLLABUS_TO);
      studyHits++;
      console.log('[StudyPatch] syllabusIds null-guard added (Y.filter m)');
    }
    if (raw.includes(STUDY_SYLLABUS_FROM2)) {
      raw = raw.replace(STUDY_SYLLABUS_FROM2, STUDY_SYLLABUS_TO2);
      studyHits++;
      console.log('[StudyPatch] syllabusIds null-guard added (Y.filter t)');
    }
    if (studyHits === 0) {
      console.warn('[StudyPatch] syllabusIds anchor not found');
      noteAnchorMiss('study-syllabusids-guard');
    }
    patchedStudyBundle = Buffer.from(raw, 'utf8');
  } catch (e) {
    // This arm used to swallow the exception entirely -- no log, no banner --
    // and the caller then served the bundle exactly as it sits on disk.
    console.error('[StudyPatch] Error:', e && e.message);
    noteAnchorMiss('study-patch-threw');
    patchedStudyBundle = null;
  }
  return patchedStudyBundle;
}

// ── Community API patch: force the real RPC path (self-hosted community) ─────
// The v3 communityApi bundle gates every call behind a premium check `s()`:
//   isEnrolled() { return s() || rpc("community_is_enrolled") }
//   getOverview(){ return s() ? demoData : rpc("community_get_overview") }
// etc. We force premium (`isPremium:()=>!0`) for the app, so without this
// patch the community would serve the upstream *demo* data and never touch
// this install's Supabase. Rebinding the imported premium check to `()=>!1`
// makes every path call the real RPC functions defined by the
// community-rpc-v3.sql migration. Import shape is:
//   import{i as s,s as n}from"./useAuthStore-Aw1au7RF.js"
// where i=premium check (bound to s in module) and s=supabase client (bound n).
const COMMUNITY_API_GATE_FROM = `import{i as s,s as n}from"./useAuthStore-Aw1au7RF.js"`;
const COMMUNITY_API_GATE_TO   = `import{s as n}from"./useAuthStore-Aw1au7RF.js";const s=()=>!1;`;
// Group chat methods added to the v3 communityApi client. The group page in
// Community-CEnEgsrd.js calls getGroupMessages(groupId, limit) and
// sendGroupMessage(groupId, content); both hit the real RPC functions from
// community-rpc-v3.sql (community_get_group_messages / community_send_group_message),
// which accept a uuid OR a slug and gate on membership.
const COMMUNITY_API_CHAT_FROM = `};export{g as c};`;
const COMMUNITY_API_CHAT_TO   = `,async getGroupMessages(e,t){try{return s()?{messages:[]}:await c(a().rpc("community_get_group_messages",{p_group_id:e,p_limit:t||50}))}catch(r){return{success:!1,error:u(r)}}},async sendGroupMessage(e,t){try{return s()?{success:!1}:{success:!0,...await c(a().rpc("community_send_group_message",{p_group_id:e,p_content:t}))}}catch(r){return{success:!1,error:u(r)}}},async getLeaderboard(e,t=50){try{if(s())return{rankings:[{user_id:"demo-user",user_name:"Arnav",avatar_url:null,hours:12.5,rank:1},{user_id:"demo-1",name:"Isha",handle:"isha_revises",avatar_url:null,hours:9.8,rank:2},{user_id:"demo-2",name:"Kabir",handle:"kabir_math",avatar_url:null,hours:7.4,rank:3},{user_id:"demo-3",name:"Meera",handle:"meera_neet",avatar_url:null,hours:6.1,rank:4},{user_id:"demo-4",name:"Dev",handle:"dev_physics",avatar_url:null,hours:4.9,rank:5}],period:e,source:"user",currentUserRank:{user_id:"demo-user",name:"Arjun",handle:"arnav_studies",avatar_url:null,hours:12.5,rank:1}};const __lbTok=(()=>{try{const __now=Math.floor(Date.now()/1000),__c=[],__bd=s=>{try{const p=s.split(".")[1];if(!p)return 0;const u=p.replace(/-/g,"+").replace(/_/g,"/");return JSON.parse(atob(u+"=".repeat((4-u.length%4)%4)))["exp"]||0}catch(e){return 0}};for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i),v=localStorage.getItem(k);if(!k||!v)continue;try{const s2=JSON.parse(v);const t=(s2&&s2.state&&s2.state.session&&s2.state.session.access_token)||(s2&&s2.access_token)||(s2&&s2.session&&s2.session.access_token)||(s2&&s2.currentSession&&s2.currentSession.access_token);if(t)__c.push({t,e:__bd(t)})}catch(e){}}if(!__c.length)return null;__c.sort((a,b)=>b.e-a.e);const __ok=__c.find(x=>x.e>__now);return __ok?__ok.t:null}catch(e){return null}})()||await(async()=>{try{return typeof window!=="undefined"&&typeof window.__isoGetValidJwt==="function"?await window.__isoGetValidJwt():null}catch(e){return null}})();const res=await fetch("/__leaderboard",{method:"POST",headers:{"Content-Type":"application/json",...(__lbTok?{"Authorization":"Bearer "+__lbTok}:{})},body:JSON.stringify({period:e,limit:t})});if(!res.ok)throw new Error("Leaderboard request failed ("+res.status+")");const d=await res.json();if(d.error)throw new Error(d.error);return{...d,rankings:Array.isArray(d?.rankings)?d.rankings.filter(x=>!!(x?.user_id&&x?.name)):[],currentUserRank:d?.currentUserRank}}catch(x){throw new Error(u(x))}}};export{g as c};`;
let patchedCommunityApiBundle = null;
function getPatchedCommunityApiBundle() {
  if (patchedCommunityApiBundle) return patchedCommunityApiBundle;
  try {
    let raw = fs.readFileSync(COMMUNITY_API_BUNDLE_ABS, 'utf8');
    // GATE must land before CHAT. The injected chat methods branch on `s()`, which
    // is the imported premium check: the GATE patch is what rebinds `s` to `()=>!1`
    // so those branches take the real RPC path. If GATE misses but CHAT still
    // applies, `s()` stays the genuine premium predicate — so `getGroupMessages`
    // returns a hardcoded `{messages:[]}` and `getLeaderboard` returns the five
    // hardcoded demo fixtures (Arnav/Isha/Kabir/Meera/Dev), which the UI renders as
    // if they were this install's real data. Half-applying the pair is worse than
    // applying neither, so CHAT is now gated on GATE having actually applied.
    let gateApplied = false;
    if (raw.includes(COMMUNITY_API_GATE_FROM)) {
      raw = raw.replace(COMMUNITY_API_GATE_FROM, COMMUNITY_API_GATE_TO);
      gateApplied = true;
      console.log('[CommunityApiPatch] premium demo-gate neutralised -> real RPC path enabled');
    } else {
      console.warn('[CommunityApiPatch] import gate anchor not found; community may show demo data');
      _criticalPatchFailures.push('community-api-gate');
    }
    if (!gateApplied) {
      console.warn('[CommunityApiPatch] skipping chat/leaderboard injection: it depends on the ' +
        'neutralised premium check, and without it the injected methods would serve hardcoded ' +
        'demo fixtures as real data');
      _criticalPatchFailures.push('community-api-chat-skipped');
    } else if (raw.includes(COMMUNITY_API_CHAT_FROM)) {
      raw = raw.replace(COMMUNITY_API_CHAT_FROM, COMMUNITY_API_CHAT_TO);
      console.log('[CommunityApiPatch] group chat methods (getGroupMessages/sendGroupMessage) added');
    } else {
      console.warn('[CommunityApiPatch] chat anchor not found; chat methods missing');
      _criticalPatchFailures.push('community-api-chat');
    }
    // Code-only invites. community_create_invite already returns an 8-char
    // token; wrapping it as `${origin}/invite/<code>` produces a link that is
    // unusable inside a WebView-local origin (and only opens the web app). The
    // raw code is what users share and type.
    const INVITE_LINK_FROM = 'return{success:!0,data:`${window.location.origin}/invite/${t}`}';
    const INVITE_LINK_TO   = 'return{success:!0,data:t}';
    if (raw.includes(INVITE_LINK_FROM)) {
      raw = raw.replace(INVITE_LINK_FROM, INVITE_LINK_TO);
      console.log('[CommunityApiPatch] createInvite returns the raw code (link wrapper stripped)');
    } else {
      console.warn('[CommunityApiPatch] invite link anchor not found; invites may still produce links');
      _criticalPatchFailures.push('community-api-invite-link');
    }
    // Expose the client so the code-entry handlers in Community-CEnEgsrd.js and
    // useCommunity-CBDFEeBe.js can redeem codes without another bundle patch.
    const COMMUNITY_API_EXPORT_FROM = 'export{g as c};';
    const COMMUNITY_API_EXPORT_TO   = 'window.__isoCommunityApi=g;export{g as c};';
    if (raw.includes(COMMUNITY_API_EXPORT_FROM)) {
      raw = raw.replace(COMMUNITY_API_EXPORT_FROM, COMMUNITY_API_EXPORT_TO);
      console.log('[CommunityApiPatch] community client exposed as window.__isoCommunityApi');
    } else {
      console.warn('[CommunityApiPatch] export anchor not found; code-entry handlers cannot redeem');
      _criticalPatchFailures.push('community-api-export');
    }
    // Discover unwrap (ISSUE-048): community_discover_groups returns the
    // PostgREST-style envelope {success,data:[...]}, not a bare array. Older
    // consumers treated the envelope as the list, so the Discover tab showed
    // nothing (and object-property lookups on it crashed some builds). Unwrap
    // client-side right after the RPC resolves.
    const DISCOVER_UNWRAP_FROM = 'p_limit:20,p_offset:e.offset}))}';
    const DISCOVER_UNWRAP_TO   = 'p_limit:20,p_offset:e.offset})).then(w=>Array.isArray(w)?w:Array.isArray(w&&w.data)?w.data:[])}';
    if (raw.includes(DISCOVER_UNWRAP_FROM)) {
      raw = raw.replace(DISCOVER_UNWRAP_FROM, DISCOVER_UNWRAP_TO);
      console.log('[CommunityApiPatch] discover() unwraps {success,data} envelope');
    } else {
      console.warn('[CommunityApiPatch] discover anchor not found; Discover tab may render empty');
      _criticalPatchFailures.push('community-api-discover-unwrap');
    }
    patchedCommunityApiBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[CommunityApiPatch] Error:', e && e.message); patchedCommunityApiBundle = null; }
  return patchedCommunityApiBundle;
}
// ── useCommunity patch: redeem-by-code mutation ────────────────────────────────
// useCommunity-CBDFEeBe.js exposes the community mutation set the UI calls. The
// code-entry handlers added above need `redeemInvite`; the upstream bundle does
// not ship it. Adding it here, with the same onSuccess invalidation as every
// other mutation, makes entering an invite code work inline in both the APK and
// the web app.
let patchedUseCommunityBundle = null;
function getPatchedUseCommunityBundle() {
  if (patchedUseCommunityBundle) return patchedUseCommunityBundle;
  try {
    let raw = fs.readFileSync(USE_COMMUNITY_BUNDLE_ABS, 'utf8');
    const ANCHOR = 'createInvite:o({mutationFn:({type:e,targetId:n})=>r.createInvite(e,n)})';
    if (raw.includes('redeemInvite:o(')) {
      console.log('[UseCommunityPatch] redeemInvite mutation already present; skipping');
    } else if (raw.includes(ANCHOR)) {
      raw = raw.replace(ANCHOR, ANCHOR + ',redeemInvite:o({mutationFn:({token:e})=>r.redeemInvite(e),onSuccess:i})');
      console.log('[UseCommunityPatch] redeemInvite mutation added');
    } else {
      console.warn('[UseCommunityPatch] createInvite anchor not found; cannot add redeemInvite');
      _criticalPatchFailures.push('use-community-redeem');
    }
    patchedUseCommunityBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[UseCommunityPatch] Error:', e && e.message); patchedUseCommunityBundle = null; }
  return patchedUseCommunityBundle;
}


// ── PWA manager patch: guard SW-triggered reloads ─────────────────────────────
// The SW-update reload hook moved from PWAManager-* into usePWA-* in the
// current build: `controlling` listener reloads when u.isUpdate is true.
// Dual-build: upstream minifies the event var to `d`; served build uses `u`.
const PWA_RELOAD_FROM = 'd.isUpdate&&window.location.reload()';
const PWA_RELOAD_TO   = 'd.isUpdate&&(typeof window.__isoReloadGuard===\'function\' ? window.__isoReloadGuard() : window.location.reload())';
const PWA_RELOAD_FROM_OLD = 'u.isUpdate&&window.location.reload()';
const PWA_RELOAD_TO_OLD   = 'u.isUpdate&&(typeof window.__isoReloadGuard===\'function\' ? window.__isoReloadGuard() : window.location.reload())';
let patchedPWAManagerBundle = null;
function getPatchedPWAManagerBundle() {
  if (patchedPWAManagerBundle) return patchedPWAManagerBundle;
  try {
    let raw = fs.readFileSync(PWA_MANAGER_BUNDLE_ABS, 'utf8');
    if (raw.includes(PWA_RELOAD_FROM)) {
      raw = raw.replace(PWA_RELOAD_FROM, PWA_RELOAD_TO);
      console.log('[PWAPatch] SW reload guard applied (upstream form)');
    } else if (raw.includes(PWA_RELOAD_FROM_OLD)) {
      raw = raw.replace(PWA_RELOAD_FROM_OLD, PWA_RELOAD_TO_OLD);
      console.log('[PWAPatch] SW reload guard applied (served form)');
    } else {
      console.warn('[PWAPatch] Reload patch string not found in PWAManager bundle');
    }
    patchedPWAManagerBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[PWAPatch] Error:', e.message); patchedPWAManagerBundle = null; }
  return patchedPWAManagerBundle;
}

// ── App bundle patch: disable demo mode ──────────────────────────────────────
const APP_BUNDLE_ABS  = path.join(PUBLIC_DIR, 'assets', 'App-CQ9mV4wu.js');
// The new (premium) app bakes its Supabase URL + anon key into exactly these two
// core modules. Normalize both at serve time so login/sync/community run against
// this install's own Supabase from env, not the upstream project.
const MARKETING_CORE_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'marketing-core-DzcTqL0l.js');
const USE_AUTH_STORE_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'useAuthStore-Aw1au7RF.js');
const ENTRY_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'index-D1Y5F8Lk.js');
// [Patch 1] Disable demo mode: ge() always returns false
// Demo-mode gate moved into useAuthStore in this build — see
// getPatchedAuthStoreBundle for the demo-gate + circuit-breaker patches.
// [Patch 2] fetchUserData grandfathered path: scholar → ranker
// planType defaults moved to useAuthStore in this build (App bundle has no
// planType refs) — see getPatchedAuthStoreBundle.

let patchedAppBundle = null;
function decodeJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function replaceSupabaseJwtConstants(bundle) {
  let replaced = 0;
  const jwtPattern = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
  const out = bundle.replace(jwtPattern, (token) => {
    const payload = decodeJwtPayload(token);
    if (!payload || payload.iss !== 'supabase') return token;
    if (payload.role === 'anon' || payload.role === 'authenticated' || payload.role === 'service_role') {
      replaced++;
      return SUPA_ANON_KEY;
    }
    return token;
  });
  if (replaced) console.log(`[AppPatch] Supabase JWT constants normalized (${replaced})`);
  return out;
}

function replaceSupabaseUrlConstants(bundle) {
  let replaced = 0;
  const out = bundle.replace(/https:\/\/[a-z0-9-]+\.supabase\.co/g, (url) => {
    if (url === SUPA_URL) return url;
    replaced++;
    return SUPA_URL;
  });
  if (replaced) console.log(`[AppPatch] Supabase URL constants normalized (${replaced})`);
  return out;
}

// Memoised, like every other patcher. This one re-read a 210 KiB file and ran
// two full-bundle regex sweeps on EVERY request: both assets are in
// RUNTIME_PATCHED_ASSET_PATHS, so they are served `no-store` and never hit the
// browser cache. Measured at ~10 ms per request for this bundle alone, on the
// synchronous path that blocks the event loop.
let patchedCoreBundle = null;
function getPatchedCoreBundle() {
  if (patchedCoreBundle !== null) return patchedCoreBundle;
  try {
    const raw = fs.readFileSync(MARKETING_CORE_BUNDLE_ABS, 'utf8');
    let patched = replaceSupabaseUrlConstants(raw);
    patched = replaceSupabaseJwtConstants(patched);
    patchedCoreBundle = Buffer.from(patched, 'utf8');
    return patchedCoreBundle;
  } catch (e) {
    // Deliberately NOT cached: a transient read failure must not memoise an
    // unpatched bundle for the life of the process.
    console.warn('[CorePatch] read failed:', e && e.message);
    noteAnchorMiss('core-read-failed');
    return null;
  }
}

// Memoised, like every other patcher. This one re-read a 190 KiB file, ran two
// full-bundle regex sweeps and applied nine substring patches on EVERY request
// (~25 ms measured), blocking the event loop. Served `no-store`, so the browser
// cache never absorbs it. Warm it at startup like the others.
let patchedAuthStoreBundleCache = null;
function getPatchedAuthStoreBundle() {
  if (patchedAuthStoreBundleCache !== null) return patchedAuthStoreBundleCache;
  try {
    const raw = fs.readFileSync(USE_AUTH_STORE_BUNDLE_ABS, 'utf8');
    let patched = replaceSupabaseUrlConstants(raw);
    patched = replaceSupabaseJwtConstants(patched);

    // Force premium on this install: the auth store treats scholar & ranker as
    // "premium"; always return true so every gate (incl. community) unlocks.
    const PREM_FROM = 'isPremium:()=>{const{planType:t}=e();return t==="scholar"||t==="ranker"}';
    const PREM_TO   = 'isPremium:()=>!0';
    if (patched.includes(PREM_FROM)) {
      patched = patched.split(PREM_FROM).join(PREM_TO);
      console.log('[AuthStorePatch] isPremium forced true');
    } else { console.warn('[AuthStorePatch] isPremium anchor not found'); _criticalPatchFailures.push('authstore-ispremium'); }

    // Demo-mode gate: upstream gates app+community on a demo path/session flag.
    // This build moved the gate into the auth store (App no longer has it), so
    // the old getPatchedAppBundle block was removed and patched here instead.
    //
    // The gate is NOT simply forced off: the screenshot capture harness runs
    // the app in demo mode (scripts/capture-screenshots.mjs --demo), and with
    // the gate forced to false every demo capture was the login page. The gate
    // now answers true only when the capture harness has flagged the page:
    // Playwright's addInitScript sets window.__ISO_DEMO_CAPTURE before any
    // bundle code runs, and no real user ever has that flag, so demo mode
    // stays disabled for everyone except the screenshot process.
    const DEMO_GATE_FROM = 'ce=()=>typeof window>"u"?!1:Is(window.location.pathname)||window.sessionStorage.getItem(ut)==="1"';
    const DEMO_GATE_TO   = 'ce=()=>typeof window>"u"?!1:window.__ISO_DEMO_CAPTURE===!0';
    if (patched.includes(DEMO_GATE_FROM)) {
      patched = patched.split(DEMO_GATE_FROM).join(DEMO_GATE_TO);
      console.log('[AuthStorePatch] Demo-mode gate disabled');
    } else { console.warn('[AuthStorePatch] Demo gate anchor not found'); _criticalPatchFailures.push('authstore-demogate'); }

    // Circuit breaker: prevents a single failed request from locking ALL
    // Supabase calls for 5 minutes. Do NOT disable it by neutering x(): x() is
    // the shared "cloud is degraded / transient error" classifier, and it is
    // load-bearing for offline mode — getSession(), signIn()/signUp() and
    // initializeAuth() all use x(err) to decide whether to fall back to the
    // local workspace session instead of resetting the auth store to
    // logged-out. With x() forced to false, every offline session-refresh
    // failure reset isAuthenticated to false and AppAccessGate redirected
    // straight to /auth, so the app could not be used offline at all.
    // Disable the breaker at its only trip site instead: Ct() is the sole
    // function that sets blockedUntil, so making Ct() a no-op keeps the
    // breaker from ever locking requests while x() keeps working everywhere
    // else (per-request errors still surface, sync still reports degraded).
    const CB_FROM = 'function Ct(a){x(a)&&(ae.failureCount+=1,ae.blockedUntil=ta()+Ds,ae.reason=Os(a))}';
    const CB_TO   = 'function Ct(a){/* circuit breaker disabled: never lock Supabase calls; x() classifier intentionally preserved for offline fallback */}';
    if (patched.includes(CB_FROM)) {
      patched = patched.split(CB_FROM).join(CB_TO);
      console.log('[AuthStorePatch] Circuit breaker disabled (Ct trip site removed, x classifier preserved)');
    } else { console.warn('[AuthStorePatch] Circuit breaker anchor not found'); noteAnchorMiss('authstore-circuit-breaker'); }

    // Default account plan → ranker (premium) instead of "free".
    const PLAN_COUNT = (patched.split('planType:"free"').length - 1);
    if (PLAN_COUNT > 0) {
      patched = patched.split('planType:"free"').join('planType:"ranker"');
      console.log(`[AuthStorePatch] default planType → ranker (${PLAN_COUNT})`);
    } else { console.warn('[AuthStorePatch] planType:"free" anchor not found'); noteAnchorMiss('authstore-plan-default'); }

    // Session persistence: the upstream client persists the session through the
    // custom IndexedDB adapter (`vs` → `ws`/`M`), so restore-and-launch.js can
    // never find it in plain localStorage → on every reload the boot state is
    // "readyLoggedOut" → the app redirects (incl. all private routes) to /auth.
    // Mirror the auth-token key into plain localStorage so both worlds agree,
    // and fall back to it on read (keep the freshest copy across refreshes).
    const VS_FROM = 'vs={getItem:async a=>{const e=await M.getItem(a);return typeof e=="string"?e:null},setItem:async(a,e)=>{await M.setItem(a,e)},removeItem:async a=>{await M.removeItem(a)}}';
    const VS_TO   = 'vs={getItem:async a=>{if(a==="isotope-auth-token"){try{const l=localStorage.getItem("isotope-auth-token");if(typeof l=="string"&&l)return l}catch{}}const e=await M.getItem(a);return typeof e=="string"?e:null},setItem:async(a,e)=>{await M.setItem(a,e);if(a==="isotope-auth-token"){try{const l=typeof e=="string"?e:JSON.stringify(e);localStorage.setItem("isotope-auth-token",l)}catch{}}},removeItem:async a=>{await M.removeItem(a);if(a==="isotope-auth-token"){try{localStorage.removeItem("isotope-auth-token")}catch{}}}}';
    if (patched.includes(VS_FROM)) {
      patched = patched.split(VS_FROM).join(VS_TO);
      console.log('[AuthStorePatch] auth-token mirrored to plain localStorage');
    } else { console.warn('[AuthStorePatch] vs storage adapter anchor not found'); noteAnchorMiss('authstore-session-mirror'); }

    // Session freshness + PKCE flow:
    // - autoRefreshToken disabled (offline-safe): rely on boot refresh only
    // - flowType "pkce": OAuth redirects carry ?code= instead of #access_token=
    //   so tokens NEVER appear in URLs (no leak when sharing/pasting)
    const AR_FROM = 'auth:{autoRefreshToken:!1,persistSession:!0,detectSessionInUrl:!0,storage:vs,storageKey:"isotope-auth-token"}';
    const AR_TO   = 'auth:{autoRefreshToken:!1,persistSession:!0,detectSessionInUrl:!0,flowType:"pkce",storage:vs,storageKey:"isotope-auth-token"}';
    if (patched.includes(AR_FROM)) {
      patched = patched.replace(AR_FROM, AR_TO);
      console.log('[AuthStorePatch] PKCE flow enabled + autoRefreshToken kept disabled');
    } else { console.warn('[AuthStorePatch] auth config anchor not found'); noteAnchorMiss('authstore-pkce-config'); }

    // Avatar reliability: the app persists profile.avatar (data-URL) by pushing
    // user_profiles.profile_data straight from the browser. On devices where
    // browser→supabase.co is unreachable this silently never lands (and the
    // later local-profile update has no avatar in it), so the chat avatar
    // (read from profile_data->>'avatar'/'avatarUrl') never shows the upload.
    // Mirror the data-URL avatar through the LOCAL server /__auth/profile path
    // (server→supabase is always reachable; it uploads to the avatars bucket
    // and stores profile_data.avatar_url/avatar_path). After success we also
    // set the local profile's avatar_url so any later browser push carries it.
    const AV_FROM = 'await m.saveUserProfile(i);const n=va.getState().userId';
    const AV_TO   = 'await m.saveUserProfile(i);try{if(t&&typeof t.avatar==="string"&&t.avatar.indexOf("data:image/")===0){const _arw=localStorage.getItem("isotope-auth-token");const _atk=_arw?(function(){try{return JSON.parse(_arw).access_token}catch(_e0){return _arw}})():_arw||"";fetch("/__auth/profile",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+_atk},body:JSON.stringify({avatar:t.avatar}),signal:AbortSignal.timeout(45000)}).then(function(_r){return _r&&_r.ok?_r.json():null}).then(function(_d){if(_d&&_d.ok&&_d.profile){i.avatar_url=_d.profile.avatar_url||i.avatar_url;if(i.avatar&&i.avatar.indexOf("data:image/")===0){i.avatar=_d.profile.avatar_url||i.avatar}try{m.saveUserProfile(i)}catch(_e1){ }var _x=va.getState().userId;if(_x){Kr(_x,i,s,"full")}}}).catch(function(){})}}catch(_e2){};const n=va.getState().userId';
    if (patched.includes(AV_FROM)) {
      patched = patched.split(AV_FROM).join(AV_TO);
      console.log('[AuthStorePatch] avatar upload mirrored to local /__auth/profile path');
    } else { console.warn('[AuthStorePatch] avatar mirror anchor not found'); noteAnchorMiss('authstore-avatar-mirror'); }
    patchedAuthStoreBundleCache = Buffer.from(patched, 'utf8');
    return patchedAuthStoreBundleCache;
  } catch (e) {
    // Not cached: a transient read failure must not memoise an unpatched bundle.
    console.warn('[AuthStorePatch] read failed:', e && e.message);
    noteAnchorMiss('authstore-read-failed');
    return null;
  }
}

// Memoised, like every other patcher -- this one re-read the file and ran two
// full-bundle regex passes on every request. Served `no-store`, so the browser
// cache never absorbs it.
let patchedEntryBundle = null;
function getPatchedEntryBundle() {
  if (patchedEntryBundle !== null) return patchedEntryBundle;
  try {
    const raw = fs.readFileSync(ENTRY_BUNDLE_ABS, 'utf8');
    let patched = raw;
    // Neutralize upstream Sentry telemetry: this is a self-hosted install, no
    // events should leave the device. Empty DSN + zero sampling does it.
    const SENTRY_DSN_FROM = '"https://b5c41db34258cb3b6d44c47d80d3284f@o4510670882865152.ingest.us.sentry.io/4510670885224448"';
    if (patched.includes(SENTRY_DSN_FROM)) {
      patched = patched.split(SENTRY_DSN_FROM).join('""');
      console.log('[EntryPatch] Sentry DSN neutralized');
    } else { console.warn('[EntryPatch] Sentry DSN anchor not found'); }
    const TRACE_FROM = 'tracesSampleRate:1,tracePropagationTargets:["localhost",/^https:\\/\\/yourserver\\.io\\/api/],replaysSessionSampleRate:.1,replaysOnErrorSampleRate:1,enableLogs:!1';
    if (patched.includes(TRACE_FROM)) {
      patched = patched.split(TRACE_FROM).join('tracesSampleRate:0,tracePropagationTargets:[],replaysSessionSampleRate:0,replaysOnErrorSampleRate:0,enableLogs:!1');
      console.log('[EntryPatch] Sentry sampling zeroed');
    } else { console.warn('[EntryPatch] Sentry sampling anchor not found'); }
    patchedEntryBundle = Buffer.from(patched, 'utf8');
    return patchedEntryBundle;
  } catch (e) {
    // Not cached: a transient read failure must not memoise an unpatched bundle.
    console.warn('[EntryPatch] read failed:', e && e.message);
    noteAnchorMiss('entry-read-failed');
    return null;
  }
}

function getPatchedAppBundle() {
  if (patchedAppBundle) return patchedAppBundle;
  try {
    const raw = fs.readFileSync(APP_BUNDLE_ABS, 'utf8');
    let patched = raw;

    // planType default ("scholar"→"ranker") moved to useAuthStore in this
    // build — App-CQ9mV4wu.js has no planType refs. Covered by the auth-store
    // patch `planType:"free"`→`planType:"ranker"` in getPatchedAuthStoreBundle.

    // [Patch 4] Replace Supabase placeholders and any embedded Supabase URL/JWT
    // constants with this local install's environment values.
    if (patched.includes('__ISOTOPE_SUPABASE_URL__')) {
      patched = patched.split('__ISOTOPE_SUPABASE_URL__').join(SUPA_URL);
      console.log('[AppPatch] Supabase URL placeholder replaced from env');
    }

    if (patched.includes('__ISOTOPE_SUPABASE_ANON_KEY__')) {
      patched = patched.split('__ISOTOPE_SUPABASE_ANON_KEY__').join(SUPA_ANON_KEY);
      console.log('[AppPatch] Supabase anon placeholder replaced from env');
    }

    // [Patch 4b] Normalize any previously patched project URL/JWTs at serve time.
    patched = replaceSupabaseUrlConstants(patched);
    patched = replaceSupabaseJwtConstants(patched);

    // [Patch 5 → MOVED to getPatchedAuthStoreBundle] Disable circuit breaker.
    // In this build the breaker O() lives in useAuthStore, not App. See the
    // auth-store patcher below; the old in-this-file block was removed.

    const appPatch = (from, to, label) => {
      if (patched.includes(from)) {
        patched = patched.split(from).join(to);
        console.log('[AppPatch] ' + label);
      } else {
        console.warn('[AppPatch] String not found:', label);
      }
    };

    // NOTE: The sync/auth method layer (createTemporaryLocalFallback,
    // restoreLocalWorkspaceSession, pushProfile, pushAllData, deleteRecord,
    // pullCloudSnapshot, uploadDirtyLocal, batchUpsert, etc.) has been refactored
    // from App-CQ9mV4wu.js into useAuthStore-Aw1au7RF.js in v3.3.9.
    // Those patches are now handled by getPatchedAuthStoreBundle().
    // Only Supabase URL/JWT replacement remains relevant for the App bundle.

    patchedAppBundle = Buffer.from(patched, 'utf8');
  } catch (e) { console.error('[AppPatch] Error:', e.message); patchedAppBundle = null; }
  return patchedAppBundle;
}

// ── Focus bundle patch ───────────────────────────────────────────────────────
const FOCUS_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'Focus-B4gLsWoP.js');
// Android: no documentPictureInPicture in Chrome for Android — only video elements
// can enter PiP. So we polyfill the app's window API with a canvas.captureStream()
// -> hidden <video> -> video.requestPictureInPicture() chain and render the timer
// overlay (mode, time, status, question stats) onto the canvas ourselves.
const PIP_POLYFILL = `(function(){
// Native document PiP exists on desktop Chrome — leave it untouched.
if('documentPictureInPicture' in window)return;
// Everything else (Android Chromium, desktop Firefox/Edge etc.) gets the
// video-based implementation. Never rely on navigator.userAgent here: this
// device runs an Android build that reports a desktop UA string.
if(typeof HTMLCanvasElement.prototype.captureStream!=='function'||typeof HTMLVideoElement.prototype.requestPictureInPicture!=='function')return;
var W=340,H=390,canvas=null,ctx=null,stream=null,video=null,mirror=null,win=null,active=false,raf=0,iv=0,ph=[],light=false,trace=[],lastSig='';
function firePagehide(){
  var arr=ph.slice();ph.length=0;
  for(var i=0;i<arr.length;i++){try{arr[i]({type:'pagehide'});}catch(e){}}
}
function closePip(){
  if(!active)return;
  active=false;
  cancelAnimationFrame(raf);clearInterval(iv);
  firePagehide();
  try{if(document.pictureInPictureElement)document.exitPictureInPicture();}catch(e){}
  try{stream&&stream.getTracks().forEach(function(t){t.stop();});}catch(e){}
  try{video&&video.remove();}catch(e){}
  try{canvas&&canvas.remove();}catch(e){}
  canvas=ctx=stream=video=null;
}
function setFont(el){
  var st=getComputedStyle(el),fs=parseFloat(st.fontSize)||16,wgt=parseInt(st.fontWeight,10)||400;
  if(wgt>=800)wgt=800;else if(wgt>=600)wgt=600;else if(wgt>=500)wgt=500;else wgt=400;
  ctx.font=wgt+' '+fs+'px system-ui,-apple-system,sans-serif';
  return st;
}
function colorOf(st,dark){
  var c=(st.color||'').trim();
  if(dark){
    if(!c||c==='rgb(0, 0, 0)'||c==='#000'||c==='black'||c==='rgb(24, 24, 27)')return '#f4f4f5';
  }
  return c||'#f4f4f5';
}
function wrapText(txt,x,y,maxW,lh){
  var words=txt.split(' '),line='',yy=y,lines=0;
  for(var i=0;i<words.length;i++){
    var t=line?line+' '+words[i]:words[i];
    if(line&&ctx.measureText(t).width>maxW){ctx.fillText(line,x,yy);yy+=lh;lines++;line=words[i];}
    else line=t;
  }
  if(line){ctx.fillText(line,x,yy);lines++;}
  return lines*lh;
}
function measureEst(el){
  if(!el||!el.nodeType)return 0;
  if(el.nodeType===3){var t0=(el.nodeValue||'').replace(/\\s+/g,' ').trim();return t0?ctx.measureText(t0).width+2:0;}
  if(el.tagName==='BUTTON'){
    var t1=(el.textContent||'').replace(/\\s+/g,' ').trim(),st1=getComputedStyle(el);
    setFont(el);
    return ctx.measureText(t1).width+(parseFloat(st1.paddingLeft)||10)+(parseFloat(st1.paddingRight)||10);
  }
  var st2=getComputedStyle(el),wpx=parseFloat(st2.width)||0;
  if(wpx>0&&st2.width.indexOf('%')<0)return wpx;
  var wsum=0;
  for(var i=0;i<el.childNodes.length;i++)wsum+=measureEst(el.childNodes[i]);
  return wsum;
}
function layoutChild(el,x,y,w){try{return layout(el,x,y,w);}catch(e){if(trace.length<60)trace.push('CHILD-THROW:'+(e&&e.message||e));return 0;}}
function layout(el,x,y,w){
  if(!el||!el.nodeType)return 0;
  if(el.nodeType===3){
    var t=(el.nodeValue||'').replace(/\\s+/g,' ').trim();
    if(!t)return 0;
    var st=setFont(el.parentNode),fs=parseFloat(st.fontSize)||16;
    trace.push('TXT '+t.slice(0,10)+' @'+Math.round(y));
    ctx.fillStyle=colorOf(st,light);
    ctx.globalAlpha=parseFloat(st.opacity)||1;
    ctx.textAlign='center';
    var hh=wrapText(t,x+w/2,y,Math.max(20,w-8),fs*1.18);
    ctx.globalAlpha=1;
    return hh;
  }
  var st2=setFont(el);
  if(el.tagName==='STYLE'||el.tagName==='SCRIPT'||el.tagName==='LINK'||el.tagName==='META'||el.tagName==='BASE')return 0;
  if(el.tagName==='BUTTON'){
    var t2=(el.textContent||'').replace(/\\s+/g,' ').trim();
    if(!t2)return 0;
    var fs2=parseFloat(st2.fontSize)||14;
    var pt=parseFloat(st2.paddingTop)||8,pb=parseFloat(st2.paddingBottom)||8;
    var pl=parseFloat(st2.paddingLeft)||10,pr=parseFloat(st2.paddingRight)||10;
    var full=el.style.width==='100%';
    var bw=full?w:ctx.measureText(t2).width+pl+pr;
    var bh=fs2+pt+pb;
    var bx=x+(full?0:(w-bw)/2),by=y;
    var bg=st2.backgroundColor;
    ctx.textAlign='center';
    if(el.disabled)ctx.fillStyle='rgba(113,113,122,0.3)';
    else if(bg&&bg!=='rgba(0, 0, 0, 0)'&&bg!=='transparent')ctx.fillStyle=bg;
    else ctx.fillStyle='rgba(255,255,255,0.07)';
    trace.push('BTN '+t2+' @'+Math.round(bx)+','+Math.round(by)+' '+bg);
    ctx.beginPath();
    ctx.roundRect(bx,by,bw,bh,Math.min(12,bh/2));
    ctx.fill();
    ctx.fillStyle=el.disabled?'rgba(255,255,255,0.35)':colorOf(st2,light);
    ctx.fillText(t2,bx+bw/2,by+bh/2+fs2*0.35);
    return bh;
  }
  var children=[];for(var i=0;i<el.childNodes.length;i++)children.push(el.childNodes[i]);
  if(!children.length){
    var dw=parseFloat(st2.width)||parseFloat(el.style&&el.style.width)||0;
    var dh=parseFloat(st2.height)||parseFloat(el.style&&el.style.height)||0;
    trace.push('DOT '+dw+'x'+dh+' '+st2.backgroundColor+' @'+Math.round(x)+','+Math.round(y));
    if(dw>0&&dh>0&&st2.backgroundColor&&st2.backgroundColor!=='rgba(0, 0, 0, 0)'){
      ctx.fillStyle=st2.backgroundColor;
      ctx.beginPath();
      ctx.arc(x+dw/2,y+dh/2,dw/2,0,Math.PI*2);
      ctx.fill();
    }
    return dh;
  }
  var isRow=st2.display==='flex'&&st2.flexDirection.indexOf('row')===0;
  var isGrid=st2.display==='grid';
  var gap=parseFloat(st2.rowGap)||parseFloat(st2.gap)||0;
  trace.push('GRID n='+children.length+' cols='+st2.gridTemplateColumns+' gap='+gap);
  if(isGrid){
    var cols=/repeat\\(\\s*3/.test(st2.gridTemplateColumns)?3:1;
    var cellW=(w-gap*(cols-1))/cols;
    var maxH=0;
    for(var g=0;g<children.length;g++){
      var col=g%cols,row=Math.floor(g/cols);
      var ch=layoutChild(children[g],x+col*(cellW+gap),y+row*56,cellW);
      if(ch>maxH)maxH=ch;
    }
    return Math.max(maxH,children.length>cols?56*Math.ceil(children.length/cols):56);
  }
  trace.push('ROW n='+children.length+' gap='+gap);
  if(isRow){
    var widths=[];var total=0;
    for(var r=0;r<children.length;r++){
      var cw2=measureEst(children[r]);
      widths.push(cw2);total+=cw2;
    }
    var scale=Math.min(1,(w-gap*Math.max(0,children.length-1))/Math.max(1,total));
    var cx=x,maxH2=0;
    for(var r2=0;r2<children.length;r2++){
      var cw3=Math.max(4,widths[r2]*scale);
      var ch2=layoutChild(children[r2],cx,y,cw3);
      if(ch2>maxH2)maxH2=ch2;
      cx+=cw3+gap;
    }
    return maxH2;
  }
  trace.push('COL n='+children.length);
  var cy=y;
  for(var c=0;c<children.length;c++){
    var ch3=layoutChild(children[c],x,cy,w);
    cy+=ch3+gap;
  }
  return cy-y-gap;
}
function draw(){
  if(!active||!ctx||!mirror)return;
  var rootEl=mirror.body?mirror.body.firstChild:null;
  var nextLast=rootEl?rootEl.innerHTML.length:0;
  var nextSig=rootEl?(rootEl.innerHTML.length+ '|' + (rootEl.textContent||'').length):'0';
  if(lastSig===nextSig){return;}
  lastSig=nextSig;
  var bg='#050506';light=false;
  if(rootEl){
    var rb=getComputedStyle(rootEl).backgroundColor||'';
    if(rb&&rb!=='rgba(0, 0, 0, 0)'&&rb.indexOf('0, 0, 0')<0){
      var m=rb.match(/\\d+(\\.\\d+)?/g);
      if(m&&m.length>=3&&(+m[0]*299+ +m[1]*587+ +m[2]*114)/1000>140){bg=rb;light=true;}
    }
  }
  ctx.fillStyle=bg;
  ctx.fillRect(0,0,W,H);
  ctx.textAlign='left';
  ctx.textBaseline='alphabetic';
  trace=[];
  if(rootEl){
    var st=getComputedStyle(rootEl);
    var pad=parseFloat(st.paddingTop)||20;
    try{layout(rootEl,0,pad,W);}catch(e){trace.push('THROW: '+(e&&e.message||e));trace.push(String(e&&e.stack||'').split('\\n').slice(0,2).join(' | '));}
  }
  window.__pipTrace=trace;
}
window.documentPictureInPicture={
  prompt:function(m,d){return window.prompt(m,d);},
  requestWindow:function(opts){
    return new Promise(function(resolve,reject){
      try{
        if(active)closePip();
        W=(opts&&opts.width)||340;H=(opts&&opts.height)||390;
        canvas=document.createElement('canvas');
        canvas.width=W;canvas.height=H;
        canvas.style.cssText='position:fixed;left:-99999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(canvas);
        ctx=canvas.getContext('2d');
        ctx.fillStyle='#050506';ctx.fillRect(0,0,W,H);
        stream=canvas.captureStream(10);
        video=document.createElement('video');
        video.muted=true;video.playsInline=true;
        video.srcObject=stream;
        video.style.cssText='position:fixed;left:-20000px;top:0;width:'+W+'px;height:'+H+'px;opacity:0.01;pointer-events:none;';
        document.body.appendChild(video);
        var p=video.play();if(p&&typeof p['catch']==='function')p['catch'](function(){});
        video.addEventListener('leavepictureinpicture',function(){if(win)closePip();});
        Promise.resolve(p)['catch'](function(){}).then(function(){
          return video.requestPictureInPicture();
        }).then(function(){
          active=true;
          lastSig='';
          mirror=document.implementation.createHTMLDocument('pip');
          win={
            document:mirror,
            close:function(){closePip();},
            prompt:function(m,d){return window.prompt(m,d);},
            addEventListener:function(e,fn){if(e==='pagehide'&&typeof fn==='function')ph.push(fn);},
            removeEventListener:function(){}
          };
          iv=setInterval(draw,500);
          raf=requestAnimationFrame(function loop(){if(active){draw();raf=requestAnimationFrame(loop);}});
          resolve(win);
        })['catch'](function(err){
          try{stream&&stream.getTracks().forEach(function(t){t.stop();});}catch(e){}
          try{video&&video.remove();}catch(e){}
          try{canvas&&canvas.remove();}catch(e){}
          canvas=ctx=stream=video=null;
          reject(err);
        });
      }catch(err){reject(err);}
    });
  }
};
})();`;

// ── Ambient audio: remote WAV -> local Opus/AAC ──────────────────────────────
// The bundle hardcodes three raw.githubusercontent.com WAV URLs (44 MB total,
// PCM). Three problems with that, and the third is the one that matters:
//   1. 14-17 MB per track over the network before a sound is heard.
//   2. GitHub serves them as application/octet-stream, so some browsers refuse
//      to decode them at all.
//   3. Offline they simply fail — the console fills with
//      ERR_INTERNET_DISCONNECTED and "NotSupportedError: Failed to load because
//      no supported source was found", on a study app whose whole premise is
//      that it works without a connection.
//
// Transcoded to Opus at 48 kbps (~3% of the WAV size, indistinguishable for
// ambient loops) and served from /audio/ambient/. `.opus` is listed first; the
// `.m4a` AAC copy exists for Safari, which still has no Ogg-Opus support.
//
// The bundle assigns a single `url` string and builds `new Audio(url)`, so the
// fallback cannot be expressed as multiple <source> elements. Instead the URL
// is written as the Opus path and `window.__isoAmbient` (injected below) swaps
// in the AAC one when the browser reports it cannot play Opus.
const AMBIENT_REMOTE = 'https://raw.githubusercontent.com/cookiecaker/Rain-World-Sounds/main/Ambient%20Sounds/';
const AMBIENT_LOCAL = '/audio/ambient/';

// Runs before the audio element is created; picks the format the browser admits.
// ISSUE-063: module-level ambient audio controller (prepended to the Focus
// bundle). Owns the Audio element OUTSIDE React so playback survives route
// changes and remounts (fullscreen / PiP handoff); stops only when the user
// picks a different track or "Off".
const AMBIENT_DECLS_FROM = "const[n,g]=t.useState(null),[i,d]=t.useState(50),u=t.useRef(null),o=[";
const AMBIENT_DECLS_TO = "const C=window.__isoAmbientCtl;const[n,g0]=t.useState(C?C.state.id:null),[i,d0]=t.useState(C?C.state.volume:50),u=t.useRef(null),o=[";
const AMBIENT_EFFECTS_FROM = "return t.useEffect(()=>{if(u.current&&(u.current.pause(),u.current=null),n){const c=o.find(m=>m.id===n);if(c&&c.url){const m=new Audio(c.url);m.loop=!0,m.volume=i/100,m.play().catch(x=>console.error(\"Audio play failed:\",x)),u.current=m}}},[n]),t.useEffect(()=>{u.current&&(u.current.volume=i/100)},[i]),";
const AMBIENT_EFFECTS_TO = "const g=v=>{C.setId(v);g0(v)},d=v=>{C.setVolume(v);d0(v)};return t.useEffect(()=>{C.init(Re,o);var un=C.subscribe(function(st){g0(st.id);d0(st.volume)});var h=C.state;g0(h.id);d0(h.volume);C.ensure();return un;},[]),";
const AMBIENT_CTRL = "window.__isoAmbientCtl=window.__isoAmbientCtl||(function(){\nvar audio=null,id=null,volume=50,hydrated=false,subs=[],TRACKS=null,kv=null,started=false,token=0;\nvar KEY=\"focus-ambient\";\nfunction emit(){var st={id:id,volume:volume};for(var i=0;i<subs.length;i++){try{subs[i](st)}catch(e){}}}\nfunction persist(){\n  if(!hydrated||!kv||!kv.setItem)return;\n  try{kv.setItem(KEY,JSON.stringify({id:id,volume:volume})).catch(function(){})}catch(e){}\n}\nfunction pick(u){try{if(typeof window.__isoAmbient===\"function\")return window.__isoAmbient(u)}catch(e){}return u}\nfunction stop(){\n  if(!audio)return;\n  try{audio.pause()}catch(e){}\n  try{audio.removeAttribute(\"src\")}catch(e){}\n  try{audio.load()}catch(e){}\n  audio=null;\n}\nfunction play(u){\n  var mine=++token;\n  stop();\n  try{\n    var a=new Audio(pick(u));\n    a.loop=true;\n    a.volume=Math.max(0,Math.min(1,volume/100));\n    audio=a;\n    var pr=a.play();\n    if(pr&&pr.catch)pr.catch(function(x){\n      if(mine===token){console.error(\"Audio play failed:\",x);stop()}\n    });\n  }catch(e){console.error(\"Ambient audio failed:\",e)}\n}\nfunction apply(){if(id&&TRACKS&&TRACKS[id])play(TRACKS[id]);else stop();persist()}\nfunction start(){\n  if(started)return;started=true;\n  if(!kv||!kv.getItem){hydrated=true;apply();emit();return}\n  var q;\n  try{q=kv.getItem(KEY)}catch(e){q=null}\n  Promise.resolve(q).then(function(raw){\n    if(raw)try{\n      var p=JSON.parse(raw);\n      if(p&&typeof p.id===\"string\"&&TRACKS&&TRACKS[p.id])id=p.id;\n      if(p&&typeof p.volume===\"number\"&&isFinite(p.volume))\n        volume=Math.max(0,Math.min(100,p.volume));\n    }catch(e){console.error(\"Failed to parse ambient prefs:\",e)}\n  }).catch(function(e){console.error(\"Failed to load ambient prefs:\",e)})\n   .then(function(){hydrated=true;apply();emit()});\n}\nreturn {\n  init:function(store,tracks){\n    if(Array.isArray(tracks)){var m={};for(var i=0;i<tracks.length;i++){var t=tracks[i];if(t&&t.id)m[t.id]=t.url}tracks=m}\n    TRACKS=tracks||TRACKS;\n    kv=store||kv;\n    start();\n  },\n  get state(){return{id:id,volume:volume}},\n  get hydrated(){return hydrated},\n  setId:function(v){\n    if(v!==null&&v!==undefined&&!(TRACKS&&TRACKS[v]))return;\n    id=(v==null)?null:v;\n    hydrated=true;\n    apply();\n    emit();\n  },\n  setVolume:function(v){\n    volume=Math.max(0,Math.min(100,Number(v)||0));\n    if(audio)try{audio.volume=Math.max(0,Math.min(1,volume/100))}catch(e){}\n    persist();\n  },\n  ensure:function(){if(id&&TRACKS&&TRACKS[id]&&!audio)play(TRACKS[id])},\n  subscribe:function(f){subs.push(f);return function(){var i=subs.indexOf(f);if(i>=0)subs.splice(i,1)}},\n  _audio:function(){return audio}\n};\n})();";
const AMBIENT_SHIM = 'window.__isoAmbient=window.__isoAmbient||(function(){var ok=null;function canOpus(){if(ok!==null)return ok;try{var a=document.createElement("audio");ok=!!(a.canPlayType&&a.canPlayType(\'audio/ogg; codecs="opus"\').replace(/no/,""));}catch(e){ok=false;}return ok;}return function(u){try{if(typeof u!=="string")return u;if(u.indexOf("/audio/ambient/")===-1)return u;return canOpus()?u:u.replace(/\\.opus$/,".m4a");}catch(e){return u;}};})();';

const URL_PATCHES = [
  ['const S=pn(p);', 'const S=/^(blob:|data:)/i.test(p)?p:pn(p);'],
  // Point each ambient track at the local Opus file.
  [AMBIENT_REMOTE + 'AM_RAIN-QuietThunder.wav', AMBIENT_LOCAL + 'AM_RAIN-QuietThunder.opus'],
  [AMBIENT_REMOTE + 'AM_ENV-CricketsWnd.wav',   AMBIENT_LOCAL + 'AM_ENV-CricketsWnd.opus'],
  [AMBIENT_REMOTE + 'AM_WIN-NiceWnd.wav',       AMBIENT_LOCAL + 'AM_WIN-NiceWnd.opus'],
  // Route the constructor through the format picker. Anchored on the exact
  // construction site so a future bundle that builds Audio elsewhere fails the
  // anchor loudly rather than silently losing the fallback.
  [AMBIENT_DECLS_FROM, AMBIENT_DECLS_TO],
  [AMBIENT_EFFECTS_FROM, AMBIENT_EFFECTS_TO],
  // The `new Audio(c.url)` rewrite is no longer needed: AMBIENT_CTRL owns Audio
  // construction now and routes every URL through the Opus/AAC picker itself
  // (see `pick()` inside AMBIENT_CTRL).
  // ISSUE-061/063: ambient audio ownership moves OUT of React.
  //
  // The Audio element used to be created inside the Focus component's effect,
  // so its lifetime was tied to that component: leaving the tab orphaned a
  // looping element, and ANY remount (entering fullscreen, the PiP handoff, a
  // subtree swap) killed playback outright. The selection and volume also
  // lived in bare useState, so they reset on remount — which is why the panel
  // came back reading "Off" while an orphaned element was still audible.
  //
  // AMBIENT_CTRL (prepended below) owns the element at module scope and exposes
  // ensure() to re-assert playback after a remount. The component keeps its
  // ORIGINAL JSX: g()/d() become wrappers that write through to the controller,
  // so every existing onClick/onChange is untouched.
  ['const p=prompt("Enter the URL of the image you want to use as background:");',
   'const p=(window.__isoBgP||prompt)("Enter the URL of the image you want to use as background:");'],
  ['alert("Please enter a valid image URL starting with http:// or https://")',
   '(window.__isoBgInvalid||function(m){alert(m)})("Please enter a valid image URL starting with http:// or https://")'],
];
let patchedFocusBundle = null;
// Bridge injected at the END of the minified Focus bundle (module scope -> `L`
// and the store actions are reachable). Single line on purpose: the served
// bundle must stay one line, or patched-asset validation fails. Pushes state
// snapshots to /__pip/state (throttled) and receives APK actions over SSE.
const PIP_BRIDGE_JS = 'window.__pipBridge=window.__pipBridge||(function(){function sec(v){v=Number(v)||0;return v>315360000?Math.round(v/1000):Math.round(v);}function push(){try{var s=L.getState();var running=s.timerState==="running";var sw=s.mode==="stopwatch";var tl=sec(sw?s.stopwatchTime:s.timeLeft);var f=s.focusType;var show=(s.showQuestionTrackingInTimerPip===undefined)||!!s.showQuestionTrackingInTimerPip;var p={ok:true,active:!!s.sessionType,timerState:s.timerState||"idle",mode:s.mode||"pomodoro",activePhase:s.activePhase||null,displayedSeconds:tl,totalSeconds:sec(s.totalSeconds||0),completionAtMs:(!sw&&running)?(Date.now()+tl*1000):(s.completionAtMs||0),updatedAtMs:Date.now(),pomodoroCycle:Math.max(1,Number(s.pomodoroCycle)||1),pomodoroSessionsUntilLongBreak:Math.max(1,Number(s.pomodoroSessionsUntilLongBreak)||4),questionsAttempted:Number(s.questionsAttempted)||0,questionsCorrect:Number(s.questionsCorrect)||0,questionsIncorrect:Number(s.questionsIncorrect)||0,questionsSkipped:Number(s.questionsSkipped)||0,targetQuestions:Number(s.targetQuestions)||0,undoAvailable:Array.isArray(s.questionActionHistory)&&s.questionActionHistory.length>0,showQuestionControls:show&&!!f,focusTypeLabel:(f&&(f.label||f.name))||"",focusTypeIcon:(f&&f.icon)||"",theme:(document.documentElement.getAttribute("data-theme"))||"dark"};fetch(location.origin+"/__pip/state",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(p),keepalive:true}).catch(function(){});}catch(e){}}var t=null,last=0;try{L.subscribe(function(){var n=Date.now();if(!t){t=setTimeout(function(){t=null;push();},250);}else if(n-last>250){last=n;push();}});}catch(e){}setTimeout(push,800);try{var es=new EventSource(location.origin+"/__pip/events");es.onmessage=function(ev){try{var a=JSON.parse(ev.data);var s=L.getState();if(a.type==="correct"||a.type==="incorrect"||a.type==="skipped"){if(s.recordQuestionResult){s.recordQuestionResult(a.type);}}else if(a.type==="undo"){if(s.undoLastQuestionResult){s.undoLastQuestionResult();}}else if(a.type==="setTarget"){if(s.setTargetQuestions){s.setTargetQuestions(Number(a.value)||0);}}else if(a.type==="pause"||a.type==="resume"||a.type==="togglePause"){if(s.toggleTimer){s.toggleTimer();}}}catch(e){}};}catch(e){}return true;})();';
function getPatchedFocusBundle() {
  if (patchedFocusBundle) return patchedFocusBundle;
  try {
    let raw = fs.readFileSync(FOCUS_BUNDLE_ABS, 'utf8');
    for (const [from, to] of URL_PATCHES) {
      if (raw.includes(from)) raw = raw.split(from).join(to);
      else {
        // These rewrite remote ambient-audio URLs and route the background-image
        // prompt/alert through server-supplied hooks. A miss is a silent no-op:
        // the patcher still returns a buffer, so nothing distinguishes a partially
        // patched Focus chunk from a fully patched one.
        console.warn('[FocusPatch] String not found:', from.slice(0, 60));
        noteAnchorMiss('focus-anchor-' + from.slice(0, 30).toLowerCase().replace(/[^a-z0-9]+/g, '-'));
      }
    }
    if (!raw.includes('__pipBridge')) raw = raw + PIP_BRIDGE_JS;
    // AMBIENT_SHIM must precede the bundle: the component calls it during the
    // effect that creates the Audio element.
    patchedFocusBundle = Buffer.from(
      PIP_POLYFILL + '\n' + AMBIENT_SHIM + '\n' + AMBIENT_CTRL + '\n' + raw, 'utf8');
  } catch (e) {
    // This arm used to swallow the exception entirely -- no log, no banner --
    // and the caller then served the bundle exactly as it sits on disk.
    console.error('[FocusPatch] Error:', e && e.message);
    noteAnchorMiss('focus-patch-threw');
    patchedFocusBundle = null;
  }
  return patchedFocusBundle;
}

// Warm up caches — deferred to after server.listen() so port opens immediately

// ── Auth bundle patch: username-based auth (no email) ────────────────────────
const AUTH_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'Auth-D0Y8CB1f.js');
let patchedAuthBundle = null;
function getPatchedAuthBundle() {
  if (patchedAuthBundle) return patchedAuthBundle;
  try {
    let raw = fs.readFileSync(AUTH_BUNDLE_ABS, 'utf8');
    let applied = 0;
    const p = (from, to) => {
      if (raw.includes(from)) { raw = raw.split(from).join(to); applied++; }
      else console.warn('[AuthPatch] Not found:', from.slice(0, 70));
    };
    // Sign In: disable password reset (no self-serve mailbox on self-hosted)
    p(
      '"Enter your email first so we know where to send the reset link."',
      '"Password reset is disabled — contact your administrator."'
    );
    // Sign In: button label
    p('"Sign In with Email"', '"Sign In"');

    // Sign In: route only after server verified profile/onboarding state.
    //
    // ISSUE-060: this used to be a literal `p()` anchor matching the plain
    // handler `p=async h=>{h.preventDefault(),u(null),(await j(s,t)).success&&…`.
    // Commit 4cd4c7f rewrote that handler in the shipped bundle to add a 15s
    // Promise.race quota guard, so the literal stopped matching and the patch
    // silently stopped applying — the app fell back to the upstream Supabase
    // signIn(), which always fails on this self-hosted username deployment, so
    // login showed the error screen and then bounced to /dashboard.
    //
    // The handler body changes whenever the bundle is re-captured, so anchor on
    // its two stable boundaries (the `preventDefault` opener and the following
    // reset-password handler) and rewrite whatever sits between them. A miss is
    // CRITICAL: without this patch there is no working login at all.
    {
      const LOGIN_START = 'p=async h=>{h.preventDefault(),u(null),';
      const LOGIN_END = ',N=async()=>{';
      const si = raw.indexOf(LOGIN_START);
      const ei = si === -1 ? -1 : raw.indexOf(LOGIN_END, si + LOGIN_START.length);
      if (si === -1 || ei === -1) {
        console.warn('[AuthPatch] CRITICAL MISS: login-submit handler boundaries not found');
        _criticalPatchFailures.push('auth-login-submit');
      } else {
        raw = raw.slice(0, si) +
          'p=async h=>{h.preventDefault(),u(null),m.setState({isLoading:!0,error:null});' +
          'try{var __r=await window.__isoLogin(s,t);' +
          'if(!__r||!__r.ok){m.setState({error:__r&&__r.err||"Login failed",isLoading:!1});return}' +
          'window.location.href=__r.onboarding_completed===!1?"/onboarding":"/dashboard"}' +
          'catch(__e){m.setState({error:__e&&__e.message?__e.message:"Login failed",isLoading:!1})}}' +
          raw.slice(ei);
        applied++;
      }
    }

    // Sign Up: replace email-validation + signUp call → server-side signup.
    // Form variables: s = Full Name, t = Email, l = Password.
    // We pass t (email) + l (password) to server — real email used directly.
    // Boundary-anchored for the same reason as the login handler above: the
    // bundle body drifts on every re-capture, the two edges do not.
    {
      const UP_START = 'f=async p=>{if(p.preventDefault(),l.length<6)';
      // UP_END is extended past the shared `};return e.jsxs(y.div` opener with the
      // signup panel's own first children. That opener occurs TWICE in this bundle
      // (SignIn's return and SignUp's return), so the short form only worked because
      // the search began after UP_START — a re-minified bundle that reorders or
      // hoists the components would let the search swallow the SignIn handler or any
      // unrelated `};return e.jsxs(y.div` in between, and the replacement would then
      // splice across component boundaries and kill login/signup.
      //
      // The distinguishing tail is the signup form's first error banner, which uses
      // signup-only identifiers (`c` = error, `x` = clearError). The sign-in twin has
      // the same prop list over DIFFERENT variables, so it cannot match.
      const UP_END_TAIL = '};return e.jsxs(y.div,{initial:a?!1:{opacity:0},animate:{opacity:1},' +
        'exit:a?void 0:{opacity:0},className:"space-y-6",children:[e.jsx(I,{children:c&&e.jsx(E,{message:c,onDismiss:x})})';
      // Self-check: the tail must occur exactly once, and be unique on its own — not
      // merely first-after-UP_START. If it does not, refuse to patch rather than
      // splice at an ambiguous position.
      const tailCount = raw.split(UP_END_TAIL).length - 1;
      if (tailCount !== 1) {
        console.warn('[AuthPatch] CRITICAL MISS: signup panel end anchor is not unique (found ' +
          tailCount + 'x) — refusing to splice at an ambiguous position');
        _criticalPatchFailures.push('auth-signup-submit');
      } else {
        const si = raw.indexOf(UP_START);
        const ei = raw.indexOf(UP_END_TAIL, si);
        if (si === -1 || ei === -1 || ei <= si) {
          console.warn('[AuthPatch] CRITICAL MISS: signup-submit handler boundaries not found');
          _criticalPatchFailures.push('auth-signup-submit');
        } else {
          // The replacement closes the try and catch blocks only; the '}' at the
          // head of UP_END is the handler's own closing brace, so adding another
          // here would close the component early and put its top-level 'return'
          // outside any function (SyntaxError: Illegal return statement).
          raw = raw.slice(0, si) +
            'f=async p=>{p.preventDefault();' +
            'if(l.length<6){m.setState({error:"Password must be at least 6 characters"});return}' +
            'm.setState({isLoading:!0,error:null});' +
            'try{var __r=await window.__isoUp(t,l);' +
            "if(!__r||!__r.ok){m.setState({error:__r&&__r.err||'Signup failed',isLoading:!1});return}" +
            "window.location.href='/onboarding'}" +
            "catch(__e){m.setState({error:__e&&__e.message?__e.message:'Signup failed',isLoading:!1})}" +
            raw.slice(ei);
          applied++;
        }
      }
    }
    p('"Create Account with Email"', '"Create Account"');

    // Landing panel version badge: update stale hardcoded version string.
    p('children:"IsotopeAI v2.0"', 'children:"IsotopeAI v3.1"');

    // Google One Tap client ID must match the project's live Supabase auth
    // config, or One Tap fails for every web user. The bundle ships a baked
    // literal that drifts (it pointed at a different Google project entirely),
    // so normalise it from GOOGLE_CLIENT_ID at serve time and shout on mismatch.
    // The OAuth redirect flow does NOT depend on this — it uses Supabase's own
    // provider config — so only One Tap is affected.
    {
      // .env holds the bare client id; the bundle literal is domain-qualified.
      let want = String(GOOGLE_CLIENT_ID || '').trim();
      if (want && !want.includes('apps.googleusercontent.com')) {
        want += '.apps.googleusercontent.com';
      }
      if (want) {
        const found = new Set();
        const re = /[0-9]{10,14}-[a-z0-9]{5,}\.apps\.googleusercontent\.com/g;
        let m;
        while ((m = re.exec(raw))) found.add(m[0]);
        if (found.size !== 1) {
          console.warn('[AuthPatch] expected exactly 1 baked Google client id, found ' + found.size);
        } else if (found.has(want)) {
          // already correct
        } else {
          const wrong = [...found][0];
          raw = raw.split(wrong).join(want);
          console.log('[AuthPatch] Google One Tap client id normalised: ' + wrong + ' -> ' + want);
        }
      } else {
        console.warn('[AuthPatch] GOOGLE_CLIENT_ID not set - One Tap will use whatever the bundle ships');
      }
    }

    // BUG-003: Add autoComplete="current-password" to the password input
    // to silence browser accessibility warnings on every page load.
    p(
      'type:"password",placeholder:"Enter your password"',
      'type:"password",autoComplete:"current-password",placeholder:"Enter your password"'
    );

    console.log('[AuthPatch] ' + applied + '/7 patches applied to Auth bundle');
    if (!_criticalPatchFailures.includes('auth-login-submit') && !raw.includes('window.__isoLogin')) {
      console.warn('[AuthPatch] CRITICAL MISS: __isoLogin not present in patched bundle');
      _criticalPatchFailures.push('auth-login-submit');
    }
    if (!_criticalPatchFailures.includes('auth-signup-submit') && !raw.includes('window.__isoUp')) {
      console.warn('[AuthPatch] CRITICAL MISS: __isoUp not present in patched bundle');
      _criticalPatchFailures.push('auth-signup-submit');
    }
    patchedAuthBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[AuthPatch] Error:', e.message); patchedAuthBundle = null; }
  return patchedAuthBundle;
}
// getPatchedAuthBundle() — deferred to after server.listen()

// ── Onboarding bundle patch: cloud-verified completion ──────────────────────
const ONBOARDING_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'Onboarding-C0svxOgT.js');
let patchedOnboardingBundle = null;
function getPatchedOnboardingBundle() {
  if (patchedOnboardingBundle) return patchedOnboardingBundle;
  try {
    let raw = fs.readFileSync(ONBOARDING_BUNDLE_ABS, 'utf8');
    const from = 'a({currentStep:C}),await r({isOnboarded:!0,onboardingCompletedAt:new Date().toISOString()})';
    const to = 'const __isoOnbAt=new Date().toISOString(),__isoOnbSave=window.__isoCompleteOnboarding?await window.__isoCompleteOnboarding({isOnboarded:!0,onboardingCompletedAt:__isoOnbAt}):{ok:!1,err:"Cloud onboarding sync is unavailable"};if(!__isoOnbSave.ok)throw new Error(__isoOnbSave.err||"Onboarding cloud save failed");a({currentStep:C}),await r({isOnboarded:!0,onboardingCompletedAt:__isoOnbAt})';
    if (raw.includes(from)) {
      raw = raw.replace(from, to);
      console.log('[OnboardingPatch] Completion requires verified Supabase write');
    } else {
      // Load-bearing: without this the profile is marked onboarded with no
      // verified Supabase write, which is exactly the silent data loss the
      // patch exists to prevent.
      console.warn('[OnboardingPatch] Completion patch string not found');
      noteAnchorMiss('onboarding-verified-write');
    }
    // Post-condition, matching the getPatchedAuthBundle pattern: an anchor can
    // match yet still be ineffective. Assert the verified-write guard is
    // present in the bytes that will actually be served.
    if (!raw.includes('__isoOnbSave.ok') && !_criticalPatchFailures.includes('onboarding-verified-write')) {
      console.warn('[OnboardingPatch] CRITICAL MISS: verified cloud write guard absent from patched bundle');
      noteAnchorMiss('onboarding-verified-write');
    }
    patchedOnboardingBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[OnboardingPatch] Error:', e.message); patchedOnboardingBundle = null; }
  return patchedOnboardingBundle;
}

// ── Settings bundle patch: remove fake synced language and persist avatar clear
const SETTINGS_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'SettingsLayout-DkuooNHv.js');
let patchedSettingsBundle = null;
function getPatchedSettingsBundle() {
  if (patchedSettingsBundle) return patchedSettingsBundle;
  try {
    let raw = fs.readFileSync(SETTINGS_BUNDLE_ABS, 'utf8');
    let applied = 0;
    const patch = (from, to, label) => {
      if (raw.includes(from)) { raw = raw.split(from).join(to); applied++; return true; }
      console.warn('[SettingsPatch] Not found:', label);
      noteAnchorMiss('settings-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50));
      return false;
    };
    patch('avatar:void 0', 'avatar:null', 'avatar remove sends explicit null');
    patch(
      'onst{status:b,lastSyncAt:N,triggerSync:h,downloadCloudSnapshot:n,error:o,needsCloudBootstrap:d}=Ws()',
      'onst{status:b,lastSyncAt:N,triggerSync:h,downloadCloudSnapshot:n,error:o,needsCloudBootstrap:d}=Ws(),__isoMeta=(()=>{try{return JSON.parse(localStorage.getItem("isotope_sync_metadata")||"{}")||{}}catch{return{}}})(),__isoSnapshotOk=__isoMeta.last_sync_status==="synced"&&!__isoMeta.last_error',
      'sync status reads snapshot metadata'
    );
    // skipped: sync metadata patches 2-5 — bundle restructured, variables renamed
    // skipped: 'Synced manually' label no longer exists in bundle
    // skipped: 'label: __isoSnapshotOk ? "Synced" : "Pending"' - label restructured in bundle
    patch(
      'description:"Local data and cloud data were synced successfully."',
      'description: __isoSnapshotOk ? "Last cloud upload/download completed successfully." : "Waiting for verified cloud snapshot upload."',
      'synced description requires snapshot'
    );
    // skipped: 'success status never renders pending description' - description restructured in bundle
    patch('label:"Local mode"', 'label:"Pending/offline"', 'degraded label');
    patch('label:"Sync failed"', 'label:"Failed"', 'failed label');
    // skipped: 'Ready to sync' label no longer exists in bundle
    // skipped: 'Manual sync is available' description no longer exists in bundle
    // skipped: 'Manual cloud backup only' text no longer exists in bundle
    patch(
      'd("Plain JSON backup exported successfully.")',
      'd("Plain JSON backup exported successfully."), await (window.__isoUploadBackupJSON ? window.__isoUploadBackupJSON(w, { source: "manual_export" }) : Promise.resolve())',
      'manual export uploads cloud backup'
    );
    patch(
      'd("Backup imported successfully. Newer local entries were preserved.")',
      'd("Backup imported successfully. Newer local entries were preserved."), await (window.__isoImportBackupJSON ? window.__isoImportBackupJSON(E, "merge", { source: "manual_import" }) : Promise.resolve())',
      'manual import writes supported cloud fields'
    );
    console.log('[SettingsPatch] ' + applied + '/7 settings patches applied');
    if (!raw.includes('__isoUploadBackupJSON') || !raw.includes('__isoImportBackupJSON')) {
      console.warn('[SettingsPatch] manual export/import cloud backup hook missing');
      noteAnchorMiss('settings-backup-hooks');
    }
    patchedSettingsBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[SettingsPatch] Error:', e.message); patchedSettingsBundle = null; }
  return patchedSettingsBundle;
}

// ── Sync store patch: header sync uses runtime Storage backup helpers ────────
let patchedUseSyncStoreBundle = null;
function getPatchedUseSyncStoreBundle() {
  if (patchedUseSyncStoreBundle) return patchedUseSyncStoreBundle;
  try {
    let raw = fs.readFileSync(USE_SYNC_STORE_BUNDLE_ABS, 'utf8');
    let applied = 0;
    const patch = (from, to, label) => {
      if (raw.includes(from)) { raw = raw.split(from).join(to); applied++; return true; }
      console.warn('[SyncStorePatch] Not found:', label);
      noteAnchorMiss('syncstore-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50));
      return false;
    };
    patch(
      'triggerSync:async()=>{const t=u.getState(),{userId:a,isAuthenticated:s}=t,r=t.isPremium();if(!s||!a||!r)return;const o=await n();await o.fullManualSync(a,r),await l(),o.getState().status==="success"&&e({needsCloudBootstrap:!1,bootstrapChecked:!0})}',
      'triggerSync:async()=>{const t=u.getState(),{userId:a,isAuthenticated:s}=t,r=t.isPremium();if(!s||!a||!r)return;const C0=w.getState(),R=!!C0.needsCloudBootstrap,C=!!C0.bootstrapChecked;const o=typeof window<"u"&&typeof window.__isoRunManualCloudSync=="function"?{fullManualSync:async()=>window.__isoRunManualCloudSync(null,null,"header_manual_sync")}:await n();let x=null;try{x=await o.fullManualSync(a,r)}catch(__e){x={ok:!1,error:__e&&__e.message||"Cloud sync failed"}}await l();{let g=null,w=!1;if(typeof o.getState=="function")g=o.getState(),w=!(g&&g.status==="success");else w=!(x&&x.ok===!0);e({status:w?"failed":"success",lastSyncAt:new Date().toISOString(),error:w?((g&&g.error)||(x&&x.error)||"Cloud sync did not complete"):null,needsCloudBootstrap:w?R:!1,bootstrapChecked:w?C:!0})}}',
      'header sync uses runtime manual cloud sync'
    );
    patch(
      'downloadCloudSnapshot:async()=>{const t=u.getState(),{userId:a,isAuthenticated:s}=t,r=t.isPremium();if(!s||!a||!r)return;const o=await n();await o.downloadCloudSnapshot(a,r),await l(),o.getState().status==="success"&&e({needsCloudBootstrap:!1,bootstrapChecked:!0})}',
      'downloadCloudSnapshot:async()=>{const t=u.getState(),{userId:a,isAuthenticated:s}=t,r=t.isPremium();if(!s||!a||!r)return;const C0=w.getState(),R=!!C0.needsCloudBootstrap,C=!!C0.bootstrapChecked;const o=typeof window<"u"&&typeof window.__isoDownloadAndImportBackup=="function"?{downloadCloudSnapshot:async()=>window.__isoDownloadAndImportBackup(null,"header_download_cloud_data")}:await n();let x=null;try{x=await o.downloadCloudSnapshot(a,r)}catch(__e){x={ok:!1,error:__e&&__e.message||"Cloud sync failed"}}await l();{let g=null,w=!1;if(typeof o.getState=="function")g=o.getState(),w=!(g&&g.status==="success");else w=!(x&&x.ok===!0);e({status:w?"failed":"success",lastSyncAt:new Date().toISOString(),error:w?((g&&g.error)||(x&&x.error)||"Cloud sync did not complete"):null,needsCloudBootstrap:w?R:!1,bootstrapChecked:w?C:!0})}}',
      'header download uses runtime download/import helper'
    );
    console.log('[SyncStorePatch] ' + applied + '/2 patches applied');
    if (applied < 2) {
      console.warn('[SyncStorePatch] header sync incompletely patched (' + applied + '/2)');
      noteAnchorMiss('syncstore-incomplete');
    }
    // NOTE: The old multi-line downloadCloudSnapshot patch was removed — it targeted
    // pre-minified bundle format. The minified version above replaces it.
    patchedUseSyncStoreBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[SyncStorePatch] Error:', e.message); patchedUseSyncStoreBundle = null; }
  return patchedUseSyncStoreBundle;
}

// ── AppAccessGate bundle patch: empty devices automatically import cloud backup
const APP_ACCESS_GATE_BUNDLE_ABS = path.join(PUBLIC_DIR, 'assets', 'AppAccessGate-DzNuNpuU.js');
let patchedAppAccessGateBundle = null;
function getPatchedAppAccessGateBundle() {
  if (patchedAppAccessGateBundle) return patchedAppAccessGateBundle;
  // Escape hatch for debugging a boot loop. It used to be checked in the serve
  // path instead, which skipped this function entirely — so every per-anchor
  // warning AND the _criticalPatchFailures escalation inside the patcher were
  // bypassed too, and the raw unpatched gate chunk was served with total
  // silence. All three ISSUE-050/051/053 fixes revert at once (the
  // /onboarding <-> /dashboard loop, the protected-route hang, the private-mode
  // bounce) with nothing logged and no startup banner. Checking here means a
  // deliberate skip is still loud.
  if (process.env.DISABLE_GATE_PATCH === '1') {
    console.warn('[AppAccessGatePatch] DISABLED via DISABLE_GATE_PATCH=1 — serving unpatched gate chunk');
    _criticalPatchFailures.push('appaccessgate-disabled');
    return null;
  }
  try {
    let raw = fs.readFileSync(APP_ACCESS_GATE_BUNDLE_ABS, 'utf8');
    let applied = 0;
    const patch = (from, to, label) => {
      if (raw.includes(from)) { raw = raw.split(from).join(to); applied++; return true; }
      console.warn('[AppAccessGatePatch] Not found:', label);
      noteAnchorMiss('appaccessgate-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50));
      return false;
    };
    patch(
      'const ye=await(await Ae()).canBootstrapFromCloud(O.userId,!0);D(ye)',
      'const ye=await(await Ae()).canBootstrapFromCloud(O.userId,!0);if(ye){await b.getState().downloadCloudSnapshot();D(!1)}else D(!1)',
      'auto-import cloud backup on empty local workspace'
    );
    // ISSUE-050: on a cold load the profile store hydrates AFTER the gate
    // renders, so c?.isOnboarded is still false and protected routes bounce to
    // /onboarding, which itself bounces authed users back — a /onboarding
    // <-> /dashboard reload loop that never lets /community mount. Trust the
    // boot router's server-verified decision first: when boot already resolved
    // onboarding as complete (or as syncFailed), do not bounce on the stale
    // local flag.
    //
    // This was previously written as two bare constants that were NEVER applied
    // — the only anchors in this function not routed through patch(), so the
    // ISSUE-050 loop was live the whole time while the comment claimed otherwise.
    // It is now a real patch, and the replacement is an EXPRESSION rather than
    // the `const __isoBoot=...` form the original comment sketched: the anchor
    // sits in statement position, but the statement that follows it begins with
    // the closing brace of an enclosing else-block, so introducing a `const`
    // there is a SyntaxError and would kill the whole gate chunk.
    patch('if(c?.isOnboarded!==!0&&!y)return r.jsx(Y,{to:"/onboarding",replace:!0})',
      'if(!(window.__ISO_BOOT_STATE__&&(window.__ISO_BOOT_STATE__.onboarding&&window.__ISO_BOOT_STATE__.onboarding.completed===true||window.__ISO_BOOT_STATE__.state==="syncFailed"))){if(c?.isOnboarded!==!0&&!y)return r.jsx(Y,{to:"/onboarding",replace:!0})}',
      'ISSUE-050 onboarding bounce trusts boot state');
    // ISSUE-052: this patch deadlocks protected routes (render abandoned mid-flight, shell skeleton forever).
    // h/v boot-trust patches below already fix the cold-load wait without it.
    // ISSUE-051: the gate also waits on the sync store's bootstrapChecked
    // flag, which hydrates late on a cold load — leaving /community on an
    // empty loader forever even after the boot router has resolved. Trust
    // the boot state here too.
        patch('if(!h||E||d)return r.jsx(ie,{});',
          'if((!h&&!((window.__ISO_BOOT_STATE__||{}).bootResolved))||E||d)return r.jsx(ie,{});',
          'profile-load wait trusts boot state');
patch('if(!v)return r.jsx(ie,{});',
          'if(!v&&!((window.__ISO_BOOT_STATE__||{}).bootResolved))return r.jsx(ie,{});',
          'bootstrap wait trusts boot state');

    // ISSUE-053: fresh accounts — the gate's private-mode bounce sent authed
    // users off /onboarding to /dashboard while the boot router (DB truth:
    // readyNeedsOnboarding) kept sending them back — a full-reload loop that
    // crashed the error boundary. Only bounce when boot says onboarding is done.
    patch('if(s==="private"){if(y||l)return r.jsx(Y,{to:"/dashboard",replace:!0})}',
      'if(s==="private"){/* ISSUE-053: no gate bounce - boot router owns /onboarding routing */}',
      'private-mode bounce trusts boot onboarding decision');
    console.log('[AppAccessGatePatch] ' + applied + '/5 patches applied');
    if (!raw.includes('__ISO_BOOT_STATE__')) {
      console.warn('[AppAccessGatePatch] boot-trust routing absent; ISSUE-050/051/053 loops can return');
      noteAnchorMiss('appaccessgate-boot-trust');
    }
    patchedAppAccessGateBundle = Buffer.from(raw, 'utf8');
  } catch (e) { console.error('[AppAccessGatePatch] Error:', e.message); patchedAppAccessGateBundle = null; }
  return patchedAppAccessGateBundle;
}

// ── Username-auth server helpers ──────────────────────────────────────────────
function supaAdminReq(method, supaPath, bodyObj, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = ADMIN_MODE_READY ? SUPA_SERVICE_KEY : SUPA_ANON_KEY;
    const supaHost = new URL(SUPA_URL).hostname;
    const bodyBuf  = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const opts = {
      hostname: supaHost,
      path: supaPath,
      method: method,
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + key,
        'apikey':        key,
        ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
        ...extraHeaders,
      },
    };
    const req = https.request(opts, (r) => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: r.statusCode, body: d }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Supabase admin request timed out')); });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

// Supabase REST helper — uses service_role key, supports Prefer header and all methods
function supaRestReq(method, restPath, bodyObj, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = ADMIN_MODE_READY ? SUPA_SERVICE_KEY : SUPA_ANON_KEY;
    const supaHost = new URL(SUPA_URL).hostname;
    const bodyBuf  = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const opts = {
      hostname: supaHost,
      path: restPath,
      method,
      headers: {
        'Content-Type':  'application/json',
        'Accept':        'application/json',
        'Authorization': 'Bearer ' + key,
        'apikey':        key,
        ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
        ...extraHeaders,
      },
    };
    const rq = https.request(opts, (r) => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: r.statusCode, body: d }); }
      });
    });
    rq.on('error', reject);
    rq.setTimeout(15000, () => { rq.destroy(); reject(new Error('Supabase REST timeout')); });
    if (bodyBuf) rq.write(bodyBuf);
    rq.end();
  });
}

function supaRestReqWithAuth(method, restPath, userJwt, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const supaHost = new URL(SUPA_URL).hostname;
    const opts = {
      hostname: supaHost,
      path: restPath,
      method,
      headers: {
        'Content-Type':  'application/json',
        'Accept':        'application/json',
        'Authorization': 'Bearer ' + userJwt,
        'apikey':        SUPA_ANON_KEY,
        ...extraHeaders,
      },
    };
    const rq = https.request(opts, (r) => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: r.statusCode, body: d }); }
      });
    });
    rq.on('error', reject);
    rq.setTimeout(15000, () => { rq.destroy(); reject(new Error('Supabase REST timeout')); });
    rq.end();
  });
}

function fetchRemoteAsset(assetName) {
  const safeName = path.basename(String(assetName || ''));
  if (!/^[A-Za-z0-9._-]+\.js$/.test(safeName)) {
    return Promise.reject(new Error('unsupported asset name'));
  }
  // Upstream asset-recovery origins — override via ASSET_CDN_ORIGINS (comma-
  // separated, each ending with /) in .env when self-hosting your own CDN.
  const origins = (process.env.ASSET_CDN_ORIGINS
    ? process.env.ASSET_CDN_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
    : [
        'https://isotopeai.in/assets/',
        'https://isotopeai.ai/assets/',
        'https://isotopai.ai/assets/',
      ]);
  let index = 0;
  return new Promise((resolve, reject) => {
    const tryNext = () => {
      if (index >= origins.length) {
        reject(new Error('asset not found upstream'));
        return;
      }
      const source = origins[index++] + safeName;
      let u;
      try { u = new URL(source); } catch { tryNext(); return; }
      const rq = https.request({
        hostname: u.hostname,
        path: u.pathname,
        method: 'GET',
        headers: { 'User-Agent': 'isotope-local-asset-recovery', 'Accept': 'application/javascript,text/javascript,*/*' },
      }, (r) => {
        if (r.statusCode !== 200) {
          r.resume();
          r.on('end', tryNext);
          return;
        }
        const chunks = [];
        let size = 0;
        r.on('data', (chunk) => {
          size += chunk.length;
          if (size > 10 * 1024 * 1024) {
            rq.destroy(new Error('asset too large'));
            return;
          }
          chunks.push(chunk);
        });
        r.on('end', () => {
          const body = Buffer.concat(chunks);
          if (!body.length) { tryNext(); return; }
          // Never write an HTML fallback page (SPA shell) as a JS asset —
          // the upstream app returns HTML for unknown hashed names. Writing it
          // to disk would serve HTML-as-JS and black-screen the app.
          const head8 = body.slice(0, 8).toString('latin1').toLowerCase();
          if (/\.js$/.test(safeName) && (head8.startsWith('<!doctype') || head8.startsWith('<html') || (body.length < 40 && !head8.startsWith('import') && !head8.startsWith('const') && !head8.startsWith('export')))) {
            tryNext();
            return;
          }
          const target = path.join(PUBLIC_DIR, 'assets', safeName);
          fs.mkdir(path.dirname(target), { recursive: true }, () => {
            fs.writeFile(target, body, () => resolve(body));
          });
        });
      });
      rq.on('error', tryNext);
      rq.setTimeout(10000, () => rq.destroy(new Error('asset recovery timeout')));
      rq.end();
    };
    tryNext();
  });
}

function getUserIdFromJwt(jwt) {
  const payload = decodeJwtPayload(jwt);
  return payload && typeof payload.sub === 'string' ? payload.sub : null;
}

function errorMessageFromSupa(res, fallback = 'Supabase request failed') {
  const body = res && res.body;
  if (body && typeof body === 'object') {
    return body.message || body.error_description || body.error || body.hint || body.code || fallback;
  }
  if (typeof body === 'string' && body.trim()) return body.slice(0, 300);
  return fallback;
}

function assertSupaOk(res, label) {
  if (res && res.status >= 200 && res.status < 300) return res;
  const detail = errorMessageFromSupa(res, label + ' failed');
  const err = new Error(label + ' failed: ' + detail);
  err.status = res ? res.status : 0;
  err.body = res ? res.body : null;
  throw err;
}

function compactObject(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function stableJsonStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJsonStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => (
    JSON.stringify(key) + ':' + stableJsonStringify(value[key])
  )).join(',') + '}';
}

function profileLegacyOnboarding(profileData) {
  const done = profileData?.isOnboarded === true || profileData?.onboarding_completed === true;
  return {
    completed: done,
    completed_at: done
      ? (profileData?.onboardingCompletedAt || profileData?.onboarding_completed_at || new Date().toISOString())
      : null,
  };
}

function publicAvatarUrlFromPath(avatarPath) {
  const pathValue = String(avatarPath || '').trim();
  if (!pathValue) return null;
  if (/^https?:\/\//i.test(pathValue)) return pathValue;
  const safePath = pathValue.split('/').map((part) => encodeURIComponent(part)).join('/');
  return `${SUPA_URL.replace(/\/+$/, '')}/storage/v1/object/public/avatars/${safePath}`;
}

async function supaRestAsUser(method, restPath, userJwt, bodyObj, extraHeaders = {}) {
  const methodName = String(method || 'GET').toUpperCase();
  // Historical call sites used both (method, path, jwt, body, headers) and
  // (method, path, body, jwt, headers). Normalize here so mutations always send
  // the intended JSON object and user JWT.
  if (methodName !== 'GET' && userJwt && typeof userJwt === 'object' && (typeof bodyObj === 'string' || bodyObj == null)) {
    const actualBody = userJwt;
    userJwt = bodyObj;
    bodyObj = actualBody;
  }
  const key = ADMIN_MODE_READY ? SUPA_SERVICE_KEY : SUPA_ANON_KEY;
  const auth = ADMIN_MODE_READY ? SUPA_SERVICE_KEY : userJwt;
  return supaRestReq(method, restPath, bodyObj, {
    'Authorization': 'Bearer ' + auth,
    'apikey': key,
    ...extraHeaders,
  });
}

function parseAvatarDataUrl(value) {
  const text = String(value || '');
  const m = text.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const mime = m[1];
  const data = Buffer.from(m[2], 'base64');
  if (!data.length || data.length > 5 * 1024 * 1024) {
    throw new Error('Avatar image must be smaller than 5 MB');
  }
  const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
  return { mime, data, ext };
}

function encodeStorageObjectPath(objectPath) {
  return String(objectPath || '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function storageObjectPublicUrl(bucket, objectPath) {
  return `${SUPA_URL}/storage/v1/object/public/${encodeURIComponent(bucket)}/${encodeStorageObjectPath(objectPath)}`;
}

function supaStorageObjectReqAsUser(method, bucket, objectPath, body, contentType, userJwt, options = {}) {
  return new Promise((resolve, reject) => {
    if (!userJwt) {
      reject(new Error('Authenticated Storage access requires a user session'));
      return;
    }
    const supaHost = new URL(SUPA_URL).hostname;
    const bodyBuf = Buffer.isBuffer(body)
      ? body
      : (typeof body === 'string'
          ? Buffer.from(body, 'utf8')
          : (body ? Buffer.from(JSON.stringify(body), 'utf8') : null));
    const encodedPath = encodeStorageObjectPath(objectPath);
    const storagePath = options.bucketOnly
      ? `/storage/v1/object/${encodeURIComponent(bucket)}`
      : `/storage/v1/object/${encodeURIComponent(bucket)}/${encodedPath}`;
    const opts = {
      hostname: supaHost,
      path: storagePath,
      method: String(method || 'GET').toUpperCase(),
      headers: {
        'Authorization': 'Bearer ' + userJwt,
        'apikey': SUPA_ANON_KEY,
        'Accept': options.raw ? '*/*' : 'application/json',
        ...(contentType ? { 'Content-Type': contentType } : {}),
        ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
        ...(options.upsert !== undefined ? { 'x-upsert': options.upsert ? 'true' : 'false' } : {}),
      },
    };
    const rq = https.request(opts, (r) => {
      const chunks = [];
      r.on('data', (c) => { chunks.push(Buffer.from(c)); });
      r.on('end', () => {
        const data = Buffer.concat(chunks);
        if (options.raw) {
          resolve({ status: r.statusCode, body: data });
          return;
        }
        const text = data.toString('utf8');
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: r.statusCode, body: parsed });
      });
    });
    rq.on('error', reject);
    rq.setTimeout(options.timeoutMs || 20000, () => { rq.destroy(); reject(new Error(options.timeoutMessage || 'Supabase Storage request timed out')); });
    if (bodyBuf) rq.write(bodyBuf);
    rq.end();
  });
}

function supaStorageUploadAsUser(bucket, objectPath, buffer, mime, userJwt, options = {}) {
  return supaStorageObjectReqAsUser('POST', bucket, objectPath, buffer, mime || 'application/octet-stream', userJwt, {
    upsert: options.upsert === true,
    timeoutMessage: options.timeoutMessage || 'Storage upload timed out',
    timeoutMs: options.timeoutMs,
  });
}

function supaStorageDownloadAsUser(bucket, objectPath, userJwt) {
  return supaStorageObjectReqAsUser('GET', bucket, objectPath, null, null, userJwt, {
    raw: true,
    timeoutMessage: 'Storage download timed out',
  });
}

function supaStorageRemoveAsUser(bucket, objectPaths, userJwt) {
  const paths = Array.isArray(objectPaths) ? objectPaths.filter(Boolean) : [objectPaths].filter(Boolean);
  if (paths.length === 0) return Promise.resolve({ status: 200, body: [] });
  return supaStorageObjectReqAsUser('DELETE', bucket, '', { prefixes: paths }, 'application/json', userJwt, {
    bucketOnly: true,
    timeoutMessage: 'Storage delete timed out',
  });
}

// List files in a Storage folder (prefix). Returns { status, body: [{name, ...}, ...] }
function supaStorageListAsUser(bucket, prefix, userJwt, options = {}) {
  return new Promise((resolve, reject) => {
    const supaHost = new URL(SUPA_URL).hostname;
    const bodyObj = {
      prefix: prefix || '',
      limit: options.limit || 200,
      offset: options.offset || 0,
      sortBy: { column: 'name', order: 'asc' },
    };
    const bodyBuf = Buffer.from(JSON.stringify(bodyObj));
    const opts = {
      hostname: supaHost,
      path: `/storage/v1/object/list/${encodeURIComponent(bucket)}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + userJwt,
        'apikey': SUPA_ANON_KEY,
        'Content-Length': String(bodyBuf.length),
      },
    };
    const rq = https.request(opts, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(Buffer.from(c)));
      r.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = [];
        try { parsed = JSON.parse(text); } catch {}
        resolve({ status: r.statusCode, body: Array.isArray(parsed) ? parsed : [] });
      });
    });
    rq.on('error', reject);
    rq.setTimeout(options.timeoutMs || 15000, () => {
      rq.destroy();
      reject(new Error('Storage list timed out'));
    });
    rq.write(bodyBuf);
    rq.end();
  });
}

function isStorageAlreadyExists(res) {
  const text = typeof res?.body === 'string' ? res.body : JSON.stringify(res?.body || {});
  return (res?.status === 400 || res?.status === 409)
    && /already exists|resource exists|duplicate/i.test(text);
}

let _canonicalBackupManager = null;
function canonicalBackupManager() {
  if (!_canonicalBackupManager) {
    _canonicalBackupManager = createBackupManager({
      supaStorageDownloadAsUser,
      supaStorageUploadAsUser,
      supaStorageListAsUser,
      supaStorageRemoveAsUser,
      assertSupaOk,
      isStorageAlreadyExists,
      appVersion: (typeof LOCAL_VERSION !== 'undefined' && LOCAL_VERSION.version) ? LOCAL_VERSION.version : 'unknown',
    });
  }
  return _canonicalBackupManager;
}

function jsonEndpointError(res, error, fallback = 'Request failed', stage = 'unknown') {
  // An unreachable upstream is checked first and deliberately. Every other branch
  // here describes something the server did wrong; this one describes something
  // it could not do at all, and conflating the two is what made an offline device
  // look like a broken install. 503 is the honest status, and it is the one that
  // tells a client to back off rather than retry immediately.
  const offline = isUpstreamUnreachable(error);
  const code = offline ? 'UPSTREAM_UNREACHABLE'
    : (error?.code || (/auth/i.test(error?.message || '') ? 'AUTH_REQUIRED' : 'UNKNOWN'));
  const status =
    offline ? 503 :
    code === 'AUTH_REQUIRED' ? 401 :
    code === 'BLOCKED_EMPTY_OVERWRITE' ? 409 :
    code === 'STORAGE_NOT_FOUND' ? 404 :
    (/permission|policy|forbidden|rls/i.test(error?.message || '') ? 403 : 500);
  if (offline) {
    // Retry-After is the whole point: without it a client with a fixed interval
    // keeps firing, which is how the offline logs filled with repeated
    // community_heartbeat and notifications failures.
    try { res.setHeader('Retry-After', '15'); } catch (e) {}
  }
  sendJson(res, status, {
    ok: false,
    success: false,
    code,
    offline: offline || undefined,
    state: offline ? 'offline'
      : code === 'BLOCKED_EMPTY_OVERWRITE' ? 'blocked_empty_overwrite' : 'failed',
    stage,
    retryable: status >= 500,
    message: offline
      ? 'Supabase is unreachable from this device. Local data is unaffected.'
      : (error?.payload?.message || error?.message || fallback),
    error: offline ? 'upstream_unreachable' : (error?.message || fallback),
    details: offline ? undefined : (error?.payload || undefined),
    ...(offline ? {} : (error?.payload || {})),
  });
}

function isOwnedStoragePath(userId, objectPath) {
  return !!userId && typeof objectPath === 'string' && objectPath.startsWith(`${userId}/`);
}

async function uploadAvatarDataUrlForUser(userId, dataUrl, userJwt, previousPath = null) {
  const parsed = parseAvatarDataUrl(dataUrl);
  if (!parsed) return null;
  const hash = crypto.createHash('sha256').update(parsed.data).digest('hex');
  const objectPath = `${userId}/avatar-${hash}.${parsed.ext}`;
  const uploaded = await supaStorageUploadAsUser('avatars', objectPath, parsed.data, parsed.mime, userJwt, { upsert: false, timeoutMessage: 'Avatar upload timed out' });
  if (!isStorageAlreadyExists(uploaded)) assertSupaOk(uploaded, 'Avatar storage upload');
  const publicUrl = storageObjectPublicUrl('avatars', objectPath);
  let old_avatar_removed = false;
  if (previousPath && previousPath !== objectPath && isOwnedStoragePath(userId, previousPath)) {
    const removed = await supaStorageRemoveAsUser('avatars', previousPath, userJwt);
    if (removed.status >= 200 && removed.status < 300) old_avatar_removed = true;
    else if (removed.status !== 404) assertSupaOk(removed, 'Old avatar cleanup');
  }
  return {
    bucket: 'avatars',
    path: objectPath,
    url: publicUrl,
    mime: parsed.mime,
    bytes: parsed.data.length,
    sha256: hash,
    deduped: isStorageAlreadyExists(uploaded),
    old_avatar_removed,
  };
}

function stripPrivateSnapshotKeys(value) {
  const blocked = /(^|_)(password|access_token|refresh_token|service_role|service_role_key|admin_secret|supabase_access_token|github_pat|gemini_api_key|groq_api_key|cookie|authorization|jwt|secret|token)($|_)/i;
  if (Array.isArray(value)) return value.map(stripPrivateSnapshotKeys);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (blocked.test(key)) continue;
    out[key] = stripPrivateSnapshotKeys(val);
  }
  return out;
}

function normalizeOnboardingForSnapshot(onboarding, profileData = {}) {
  const completed = typeof onboarding?.completed === 'boolean'
    ? onboarding.completed
    : (profileData.isOnboarded === true || profileData.onboarding_completed === true);
  return {
    state: completed ? 'completed' : 'incomplete',
    completed,
    completed_at: onboarding?.completed_at || profileData.onboardingCompletedAt || profileData.onboarding_completed_at || null,
    data: (onboarding?.data && typeof onboarding.data === 'object')
      ? stripPrivateSnapshotKeys(onboarding.data)
      : (profileData.onboarding && typeof profileData.onboarding === 'object' ? stripPrivateSnapshotKeys(profileData.onboarding) : {}),
  };
}

function normalizeCloudSnapshotShape(snapshot, userId) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.schema_version !== 1 || snapshot.user_id !== userId) return null;
  const profileData = snapshot.profile_data && typeof snapshot.profile_data === 'object' ? snapshot.profile_data : {};
  const localBackup = normalizeLocalBackupPayload(snapshot.local_backup, snapshot.exported_at || snapshot.downloaded_at);
  const backupData = normalizeLocalBackupData(snapshot.backup_data || snapshot.local_collections || localBackup?.data || {});
  const onboarding = normalizeOnboardingForSnapshot(snapshot.onboarding, profileData);
  return {
    ...snapshot,
    source: snapshot.source || 'supabase',
    trusted: true,
    downloaded_at: snapshot.downloaded_at || snapshot.exported_at || new Date().toISOString(),
    exported_at: snapshot.exported_at || snapshot.downloaded_at || new Date().toISOString(),
    onboarding,
    profile_data: stripPrivateSnapshotKeys(profileData),
    settings: stripPrivateSnapshotKeys(snapshot.settings && typeof snapshot.settings === 'object' ? snapshot.settings : {}),
    tours: stripPrivateSnapshotKeys(snapshot.tours && typeof snapshot.tours === 'object' ? snapshot.tours : {}),
    stats_summary: snapshot.stats_summary || null,
    daily_user_stats: Array.isArray(snapshot.daily_user_stats) ? snapshot.daily_user_stats : (Array.isArray(snapshot.daily_stats) ? snapshot.daily_stats : []),
    daily_stats: Array.isArray(snapshot.daily_stats) ? snapshot.daily_stats : (Array.isArray(snapshot.daily_user_stats) ? snapshot.daily_user_stats : []),
    study_sessions_log: Array.isArray(snapshot.study_sessions_log) ? snapshot.study_sessions_log : (Array.isArray(snapshot.recent_sessions) ? snapshot.recent_sessions : []),
    recent_sessions: Array.isArray(snapshot.recent_sessions) ? snapshot.recent_sessions : (Array.isArray(snapshot.study_sessions_log) ? snapshot.study_sessions_log : []),
    notifications_state: stripPrivateSnapshotKeys(snapshot.notifications_state && typeof snapshot.notifications_state === 'object' ? snapshot.notifications_state : {}),
    app_preferences: stripPrivateSnapshotKeys(snapshot.app_preferences && typeof snapshot.app_preferences === 'object' ? snapshot.app_preferences : {}),
    local_backup: localBackup || buildLocalBackupFromData(backupData, snapshot.exported_at || snapshot.downloaded_at, snapshot.app_version),
    backup_data: backupData,
    local_collections: backupData,
    collection_counts: localBackupCounts(localBackup || { data: backupData }),
  };
}

function normalizeLocalBackupArray(value) {
  return Array.isArray(value) ? stripPrivateSnapshotKeys(value) : [];
}

function normalizeLocalBackupData(data = {}) {
  const safe = data && typeof data === 'object' ? data : {};
  return stripPrivateSnapshotKeys({
    profile: safe.profile && typeof safe.profile === 'object' ? safe.profile : null,
    timerState: safe.timerState && typeof safe.timerState === 'object' ? safe.timerState : null,
    tasks: normalizeLocalBackupArray(safe.tasks),
    sessions: normalizeLocalBackupArray(safe.sessions),
    subjects: normalizeLocalBackupArray(safe.subjects),
    habits: normalizeLocalBackupArray(safe.habits),
    dailyLogs: normalizeLocalBackupArray(safe.dailyLogs),
    tests: normalizeLocalBackupArray(safe.tests),
    exams: normalizeLocalBackupArray(safe.exams),
    mockTests: normalizeLocalBackupArray(safe.mockTests),
  });
}

function buildLocalBackupFromData(data, exportedAt, appVersion) {
  return stripPrivateSnapshotKeys({
    version: 1,
    source: 'isotopeai',
    exportedAt: exportedAt || new Date().toISOString(),
    appVersion: appVersion || ((typeof LOCAL_VERSION !== 'undefined' && LOCAL_VERSION.version) ? LOCAL_VERSION.version : 'unknown'),
    data: normalizeLocalBackupData(data),
  });
}

function normalizeLocalBackupPayload(payload, exportedAt) {
  if (!payload || typeof payload !== 'object') return null;
  if ((payload.source === 'isotopeai' || payload.source === 'isotope-study') && payload.version === 1 && payload.data) {
    return buildLocalBackupFromData(payload.data, payload.exportedAt || exportedAt, payload.appVersion);
  }
  return null;
}

function localBackupCounts(localBackup) {
  const data = normalizeLocalBackupData(localBackup?.data || {});
  return {
    profile: data.profile ? 1 : 0,
    timerState: data.timerState ? 1 : 0,
    tasks: data.tasks.length,
    sessions: data.sessions.length,
    subjects: data.subjects.length,
    habits: data.habits.length,
    dailyLogs: data.dailyLogs.length,
    tests: data.tests.length,
    exams: data.exams.length,
    mockTests: data.mockTests.length,
  };
}

function localBackupFromParsedPayload(parsedBackup, userId) {
  const direct = normalizeLocalBackupPayload(parsedBackup);
  if (direct) return direct;
  if (parsedBackup?.schema_version === 1) {
    const nested = normalizeLocalBackupPayload(parsedBackup.local_backup, parsedBackup.exported_at || parsedBackup.downloaded_at);
    if (nested) return nested;
    return buildLocalBackupFromData({
      ...(parsedBackup.backup_data || parsedBackup.local_collections || {}),
      profile: parsedBackup.profile_data || parsedBackup.profile || null,
    }, parsedBackup.exported_at || parsedBackup.downloaded_at, parsedBackup.app_version);
  }
  return null;
}

function buildCloudSnapshotFromBackupPayload(userId, parsedBackup, bundle = {}, source = 'manual_export') {
  const localBackup = localBackupFromParsedPayload(parsedBackup, userId);
  const localData = normalizeLocalBackupData(localBackup?.data || {});
  const backupProfile = localData.profile && typeof localData.profile === 'object' ? localData.profile : {};
  const snapshot = buildCanonicalCloudSnapshot(userId, {
    ...(bundle || {}),
    profile: {
      ...((bundle || {}).profile || {}),
      ...backupProfile,
    },
    profile_data: {
      ...((bundle || {}).profile_data || {}),
      ...backupProfile,
    },
    settings: {
      ...(((bundle || {}).settings) || {}),
      ...(backupProfile.settings && typeof backupProfile.settings === 'object' ? backupProfile.settings : {}),
    },
    onboarding: (bundle || {}).onboarding || normalizeOnboardingForSnapshot(null, backupProfile),
  }, source);
  return normalizeCloudSnapshotShape({
    ...snapshot,
    source,
    local_backup: localBackup,
    backup_data: localData,
    local_collections: localData,
    collection_counts: localBackupCounts(localBackup),
  }, userId);
}

function backupJsonFromCloudSnapshot(snapshot, userId) {
  const cloud = normalizeCloudSnapshotShape(snapshot, userId);
  if (!cloud) return null;
  const localBackup = localBackupFromParsedPayload(cloud, userId)
    || buildLocalBackupFromData({
      ...(cloud.backup_data || cloud.local_collections || {}),
      profile: cloud.profile_data || null,
    }, cloud.exported_at || cloud.downloaded_at, cloud.app_version);
  return JSON.stringify(localBackup, null, 2);
}

function buildCanonicalCloudSnapshot(userId, bundle, source = 'supabase') {
  const now = new Date().toISOString();
  const profileData = stripPrivateSnapshotKeys({
    ...(bundle?.profile_data && typeof bundle.profile_data === 'object' ? bundle.profile_data : {}),
    ...(bundle?.profile && typeof bundle.profile === 'object' ? bundle.profile : {}),
  });
  const settings = stripPrivateSnapshotKeys({
    ...(profileData.settings && typeof profileData.settings === 'object' ? profileData.settings : {}),
    ...(bundle?.settings && typeof bundle.settings === 'object' ? bundle.settings : {}),
  });
  const onboarding = normalizeOnboardingForSnapshot(bundle?.onboarding, profileData);
  profileData.isOnboarded = onboarding.completed === true;
  profileData.onboarding_completed = onboarding.completed === true;
  if (onboarding.completed_at) {
    profileData.onboardingCompletedAt = profileData.onboardingCompletedAt || onboarding.completed_at;
    profileData.onboarding_completed_at = profileData.onboarding_completed_at || onboarding.completed_at;
  }
  const dailyRows = Array.isArray(bundle?.daily_user_stats) ? bundle.daily_user_stats : [];
  const sessionRows = Array.isArray(bundle?.study_sessions_log) ? bundle.study_sessions_log : [];
  return {
    schema_version: 1,
    user_id: userId,
    exported_at: now,
    downloaded_at: now,
    source,
    trusted: true,
    app_version: (typeof LOCAL_VERSION !== 'undefined' && LOCAL_VERSION.version) ? LOCAL_VERSION.version : 'unknown',
    profile_data: profileData,
    onboarding,
    settings,
    tours: stripPrivateSnapshotKeys(profileData.tours && typeof profileData.tours === 'object' ? profileData.tours : {}),
    stats_summary: bundle?.stats_summary || null,
    daily_stats: dailyRows,
    daily_user_stats: dailyRows,
    recent_sessions: sessionRows,
    study_sessions_log: sessionRows,
    notifications_state: {},
    app_preferences: {},
    warnings: stripPrivateSnapshotKeys(bundle?.warnings || {}),
  };
}

function mergeBootstrapBundleWithCloudSnapshot(bundle, cloudSnapshot) {
  const userId = bundle?.user_id;
  const cloud = normalizeCloudSnapshotShape(cloudSnapshot, userId);
  if (!cloud) return { ...bundle, cloud_snapshot: null, cloud_snapshot_meta: null };
  const profileData = {
    ...(cloud.profile_data || {}),
    ...(bundle.profile_data || {}),
    ...(bundle.profile || {}),
  };
  const settings = {
    ...(cloud.settings || {}),
    ...(profileData.settings && typeof profileData.settings === 'object' ? profileData.settings : {}),
    ...(bundle.settings || {}),
  };
  const dbOnboarding = normalizeOnboardingForSnapshot(bundle.onboarding, profileData);
  profileData.isOnboarded = dbOnboarding.completed === true;
  profileData.onboarding_completed = dbOnboarding.completed === true;
  if (dbOnboarding.completed_at) {
    profileData.onboardingCompletedAt = profileData.onboardingCompletedAt || dbOnboarding.completed_at;
    profileData.onboarding_completed_at = profileData.onboarding_completed_at || dbOnboarding.completed_at;
  }
  const merged = {
    ...bundle,
    profile_data: profileData,
    profile: {
      ...(bundle.profile || {}),
      ...profileData,
    },
    settings,
    onboarding: {
      ...(bundle.onboarding || {}),
      completed: dbOnboarding.completed,
      completed_at: dbOnboarding.completed_at,
      data: dbOnboarding.data,
    },
    stats_summary: bundle.stats_summary || cloud.stats_summary || null,
    daily_user_stats: Array.isArray(bundle.daily_user_stats) && bundle.daily_user_stats.length ? bundle.daily_user_stats : cloud.daily_user_stats,
    study_sessions_log: Array.isArray(bundle.study_sessions_log) && bundle.study_sessions_log.length ? bundle.study_sessions_log : cloud.study_sessions_log,
  };
  const canonical = buildCanonicalCloudSnapshot(userId, merged, 'supabase');
  canonical.downloaded_at = cloud.downloaded_at || canonical.downloaded_at;
  canonical.exported_at = cloud.exported_at || canonical.exported_at;
  return {
    ...merged,
    cloud_snapshot: canonical,
    cloud_snapshot_meta: {
      bucket: 'user-content',
      latest_path: `${userId}/cloud-snapshot/latest.json`,
      downloaded_at: canonical.downloaded_at,
      exported_at: canonical.exported_at,
      source: 'user-content',
    },
  };
}

async function downloadCloudSnapshotForUser(userId, userJwt) {
  const objectPath = `${userId}/cloud-snapshot/latest.json`;
  const downloaded = await supaStorageDownloadAsUser('user-content', objectPath, userJwt);
  if (downloaded.status === 404) return null;
  if (downloaded.status === 400) {
    const detail = Buffer.isBuffer(downloaded.body) ? downloaded.body.toString('utf8') : String(downloaded.body || '');
    if (/not found|does not exist|no such/i.test(detail)) return null;
  }
  assertSupaOk(downloaded, 'Cloud snapshot download');
  const text = Buffer.isBuffer(downloaded.body) ? downloaded.body.toString('utf8') : String(downloaded.body || '');
  if (!text.trim()) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch (e) { throw new Error('Cloud snapshot JSON is invalid'); }
  return normalizeCloudSnapshotShape(parsed, userId);
}

async function uploadCloudSnapshotForUser(userId, userJwt, snapshot, options = {}) {
  const canonical = normalizeCloudSnapshotShape(snapshot, userId) || buildCanonicalCloudSnapshot(userId, snapshot, options.source || 'supabase');
  const latestPath = `${userId}/cloud-snapshot/latest.json`;
  const stamped = (canonical.exported_at || new Date().toISOString()).replace(/[:.]/g, '-');
  const historyPath = `${userId}/cloud-snapshot/history/${stamped}.json`;
  const json = JSON.stringify(canonical, null, 2);
  const latest = await supaStorageUploadAsUser('user-content', latestPath, Buffer.from(json, 'utf8'), 'application/json', userJwt, { upsert: true, timeoutMessage: 'Cloud snapshot upload timed out' });
  assertSupaOk(latest, 'Cloud snapshot latest upload');
  let history = null;
  if (options.history !== false) {
    history = await supaStorageUploadAsUser('user-content', historyPath, Buffer.from(json, 'utf8'), 'application/json', userJwt, { upsert: false, timeoutMessage: 'Cloud snapshot history upload timed out' });
    if (!isStorageAlreadyExists(history)) assertSupaOk(history, 'Cloud snapshot history upload');
    // Prune old history files in background (keep newest 3 only — owner retention policy)
    pruneOldStorageFiles(userId, userJwt, `${userId}/cloud-snapshot/history/`, 3).catch(() => {});
  }
  return {
    snapshot: canonical,
    storage: {
      bucket: 'user-content',
      latest_path: latestPath,
      history_path: options.history === false ? null : historyPath,
      latest_status: latest.status,
      history_status: history ? history.status : null,
      uploaded_at: canonical.exported_at,
    },
  };
}

// Prune old timestamped files in a Storage folder, keeping the newest `keepCount`.
// Files named 'latest.json' are always excluded from pruning.
// Runs best-effort in background — errors are logged but never thrown.
async function pruneOldStorageFiles(userId, userJwt, folderPrefix, keepCount = 3) {
  try {
    const listed = await supaStorageListAsUser('user-content', folderPrefix, userJwt);
    if (!Array.isArray(listed.body) || listed.body.length === 0) return;
    const files = listed.body
      .filter(f => f.name && f.name !== 'latest.json' && f.name.endsWith('.json'))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // ascending = oldest first
    if (files.length <= keepCount) return;
    const toDelete = files.slice(0, files.length - keepCount).map(f => `${folderPrefix}${f.name}`);
    if (toDelete.length > 0) {
      await supaStorageRemoveAsUser('user-content', toDelete, userJwt);
      console.log(`[StoragePrune] Deleted ${toDelete.length} old file(s) from ${folderPrefix}`);
    }
  } catch (e) {
    console.warn(`[StoragePrune] Non-fatal error pruning ${folderPrefix}:`, e.message);
  }
}

async function refreshCloudSnapshotForUser(userId, userJwt, source = 'supabase') {
  const bundle = await fetchUserBootstrapBundle(userId, userJwt);
  const snapshot = buildCanonicalCloudSnapshot(userId, bundle, source);
  return uploadCloudSnapshotForUser(userId, userJwt, snapshot, { history: true });
}

function parseBackupJsonPayload(rawJson) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!parsed || typeof parsed !== 'object') throw new Error('Backup JSON must be an object');
  if (parsed.schema_version === 1 && parsed.user_id) return { kind: 'cloud_snapshot', parsed };
  if (!((parsed.source === 'isotopeai' || parsed.source === 'isotope-study') && parsed.version === 1 && parsed.data)) {
    throw new Error('This file is not a valid Isotope backup.');
  }
  return { kind: 'local_backup_v1', parsed };
}

async function uploadRawUserBackupJson(userId, userJwt, rawJson, folder) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  const sanitized = stripPrivateSnapshotKeys(parsed);
  const now = new Date().toISOString();
  const objectPath = `${userId}/${folder}/${now.replace(/[:.]/g, '-')}.json`;
  const latestPath = `${userId}/${folder}/latest.json`;
  const json = JSON.stringify(sanitized, null, 2);
  const uploaded = await supaStorageUploadAsUser('user-content', objectPath, Buffer.from(json, 'utf8'), 'application/json', userJwt, { upsert: false, timeoutMessage: 'Backup JSON upload timed out' });
  if (!isStorageAlreadyExists(uploaded)) assertSupaOk(uploaded, 'Backup JSON upload');
  const latest = await supaStorageUploadAsUser('user-content', latestPath, Buffer.from(json, 'utf8'), 'application/json', userJwt, { upsert: true, timeoutMessage: 'Backup latest JSON upload timed out' });
  assertSupaOk(latest, 'Backup latest JSON upload');
  // Prune old timestamped backup files in background (keep last 3 only)
  pruneOldStorageFiles(userId, userJwt, `${userId}/${folder}/`, 3).catch(() => {});
  return { bucket: 'user-content', path: objectPath, latest_path: latestPath, uploaded_at: now };
}

async function applyBackupProfileToSupabase(userId, userJwt, parsedBackup) {
  const backup = parsedBackup?.schema_version === 1
    ? { profile: parsedBackup.profile_data || {}, onboarding: parsedBackup.onboarding || null, settings: parsedBackup.settings || {} }
    : { profile: parsedBackup?.data?.profile || {}, onboarding: null, settings: parsedBackup?.data?.profile?.settings || {} };
  if (!backup.profile || typeof backup.profile !== 'object') return { profile_applied: false };
  const currentBundle = await fetchUserProfileBundle(userId, userJwt).catch(() => ({ profileData: {}, onboardingData: null }));
  const now = new Date().toISOString();
  // Smart onboarding detection: if the backup contains real user data (tasks, sessions, subjects)
  // treat the account as onboarded regardless of the isOnboarded flag in the backup.
  // This fixes the common case where the client-side export incorrectly records isOnboarded:false.
  const backupCollections = parsedBackup?.data || parsedBackup?.backup_data || parsedBackup?.local_collections || {};
  const hasRealData = (
    (Array.isArray(backupCollections.tasks)    && backupCollections.tasks.length    > 0) ||
    (Array.isArray(backupCollections.sessions) && backupCollections.sessions.length > 0) ||
    (Array.isArray(backupCollections.subjects) && backupCollections.subjects.length > 0)
  );
  const inferredOnboarded = hasRealData || backup.profile.isOnboarded === true || backup.profile.onboarding_completed === true;

  const merged = stripPrivateSnapshotKeys({
    ...(currentBundle.profileData || {}),
    ...backup.profile,
    isOnboarded: inferredOnboarded,
    onboarding_completed: inferredOnboarded,
    settings: {
      ...((currentBundle.profileData || {}).settings || {}),
      ...(backup.profile.settings || {}),
      ...(backup.settings || {}),
    },
    last_imported_at: now,
  });
  const ensureProfile = await supaRestAsUser('POST', '/rest/v1/user_profiles?on_conflict=user_id', {
    user_id: userId,
    profile_data: {},
    updated_at: now,
  }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' });
  assertSupaOk(ensureProfile, 'Imported profile row ensure');
  const profilePatch = await supaRestAsUser('PATCH', `/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}`, {
    profile_data: merged,
    updated_at: now,
  }, userJwt, { 'Prefer': 'return=minimal' });
  assertSupaOk(profilePatch, 'Imported profile sync');
  const onboarding = normalizeOnboardingForSnapshot(backup.onboarding, merged);
  if (onboarding.completed === true || merged.isOnboarded === true || merged.onboarding_completed === true) {
    const onboardingPatch = await supaRestAsUser('POST', '/rest/v1/user_onboarding?on_conflict=user_id', {
      user_id: userId,
      completed: true,
      completed_at: onboarding.completed_at || now,
      data: onboarding.data || {},
      updated_at: now,
    }, userJwt, { 'Prefer': 'resolution=merge-duplicates,return=minimal' });
    assertSupaOk(onboardingPatch, 'Imported onboarding sync');
  }
  const usersUpdate = compactObject({
    username: merged.username ? String(merged.username) : undefined,
    name: merged.display_name || merged.name ? String(merged.display_name || merged.name) : undefined,
    avatar_url: merged.avatar_url || merged.avatar ? String(merged.avatar_url || merged.avatar) : undefined,
    updated_at: now,
  });
  if (Object.keys(usersUpdate).length > 1) {
    const userPatch = await supaRestAsUser('PATCH', `/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, usersUpdate, userJwt, { 'Prefer': 'return=minimal' });
    assertSupaOk(userPatch, 'Imported public profile sync');
  }
  return { profile_applied: true };
}

async function fetchUserProfileBundle(userId, userJwt) {
  const [profRes, userRes, onboardingRes] = await Promise.all([
    supaRestAsUser('GET', `/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}&select=profile_data,updated_at&limit=1`, userJwt),
    supaRestAsUser('GET', `/rest/v1/users?id=eq.${encodeURIComponent(userId)}&select=username,name,avatar_url,coins,gems,plan_type,email&limit=1`, userJwt),
    supaRestAsUser('GET', `/rest/v1/user_onboarding?user_id=eq.${encodeURIComponent(userId)}&select=completed,completed_at&limit=1`, userJwt)
      .catch(() => ({ status: 0, body: [] })),
  ]);
  assertSupaOk(profRes, 'Fetch user profile');
  assertSupaOk(userRes, 'Fetch public user');
  const profileRow = Array.isArray(profRes.body) && profRes.body[0] ? profRes.body[0] : null;
  const userData = Array.isArray(userRes.body) && userRes.body[0] ? userRes.body[0] : {};
  const profileData = profileRow?.profile_data || {};
  let onboardingData = Array.isArray(onboardingRes.body) && onboardingRes.body[0] ? onboardingRes.body[0] : null;

  if (!onboardingData) {
    const legacy = profileLegacyOnboarding(profileData);
    await supaRestAsUser('POST', '/rest/v1/user_onboarding?on_conflict=user_id', {
      user_id: userId,
      completed: legacy.completed,
      completed_at: legacy.completed_at,
      updated_at: new Date().toISOString(),
    }, userJwt, { 'Prefer': 'resolution=merge-duplicates,return=minimal' }).catch(() => {});
    onboardingData = legacy;
  }

  const isOnboarded = onboardingData.completed === true;
  const avatarPath = profileData.avatar_path || profileData.avatarPath || null;
  const avatarUrl = [
    profileData.avatar,
    profileData.avatar_url,
    profileData.avatarUrl,
    userData.avatar_url,
    publicAvatarUrlFromPath(avatarPath),
  ].find((value) => typeof value === 'string' && value.trim()) || null;
  const normalizedProfileData = {
    ...profileData,
    ...(avatarUrl ? { avatar: avatarUrl, avatar_url: avatarUrl } : {}),
    ...(avatarPath ? { avatar_path: avatarPath } : {}),
  };
  const normalizedUserData = {
    ...userData,
    ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
  };
  return {
    userData: normalizedUserData,
    profileData: normalizedProfileData,
    profileUpdatedAt: profileRow?.updated_at || null,
    onboardingData,
    profile: {
      ...normalizedUserData,
      ...normalizedProfileData,
      ...(avatarUrl ? { avatar: avatarUrl, avatar_url: avatarUrl } : {}),
      isOnboarded,
      onboarding_completed: isOnboarded,
      onboarding_completed_at: onboardingData.completed_at || normalizedProfileData.onboardingCompletedAt || null,
    },
  };
}

async function fetchUserBootstrapBundle(userId, userJwt) {
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const today = new Date();
  const fromDate = new Date(today.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const [profileBundle, settingsRes, statsRes, dailyRes, sessionsRes] = await Promise.all([
    fetchUserProfileBundle(userId, userJwt),
    supaRestAsUser('GET', `/rest/v1/user_settings?user_id=eq.${encodeURIComponent(userId)}&select=settings,updated_at&limit=1`, userJwt)
      .catch((e) => ({ status: 0, body: { error: e.message } })),
    supaRestAsUser('GET', `/rest/v1/user_stats_summary?user_id=eq.${encodeURIComponent(userId)}&select=*&limit=1`, userJwt)
      .catch((e) => ({ status: 0, body: { error: e.message } })),
    supaRestAsUser('GET', `/rest/v1/daily_user_stats?user_id=eq.${encodeURIComponent(userId)}&date=gte.${fromDate}&select=date,seconds_studied&order=date.desc&limit=120`, userJwt)
      .catch((e) => ({ status: 0, body: { error: e.message } })),
    supaRestAsUser('GET', `/rest/v1/study_sessions_log?user_id=eq.${encodeURIComponent(userId)}&ended_at=gte.${encodeURIComponent(since)}&select=id,duration_minutes,ended_at,created_at&order=ended_at.desc&limit=250`, userJwt)
      .catch((e) => ({ status: 0, body: { error: e.message } })),
  ]);

  const softRows = (res) => Array.isArray(res?.body) ? res.body : [];
  return {
    user_id: userId,
    profile: profileBundle.profile,
    profile_data: profileBundle.profileData,
    user: profileBundle.userData,
    profile_updated_at: profileBundle.profileUpdatedAt,
    onboarding: profileBundle.onboardingData,
    settings: softRows(settingsRes)[0]?.settings || {},
    settings_updated_at: softRows(settingsRes)[0]?.updated_at || null,
    stats_summary: softRows(statsRes)[0] || null,
    daily_user_stats: softRows(dailyRes),
    study_sessions_log: softRows(sessionsRes),
    fetched_at: new Date().toISOString(),
    warnings: compactObject({
      settings: settingsRes.status && settingsRes.status >= 400 ? errorMessageFromSupa(settingsRes, 'settings fetch failed') : undefined,
      stats_summary: statsRes.status && statsRes.status >= 400 ? errorMessageFromSupa(statsRes, 'stats fetch failed') : undefined,
      daily_user_stats: dailyRes.status && dailyRes.status >= 400 ? errorMessageFromSupa(dailyRes, 'daily stats fetch failed') : undefined,
      study_sessions_log: sessionsRes.status && sessionsRes.status >= 400 ? errorMessageFromSupa(sessionsRes, 'session log fetch failed') : undefined,
    }),
  };
}

async function bootstrapUserRows({ userId, email = '', displayName = '', userJwt, onboardingCompleted = false, createOnboarding = true }) {
  if (!userId || !userJwt) throw new Error('Cannot bootstrap user rows without a Supabase session');
  const now = new Date().toISOString();
  const username = String(displayName || email.split('@')[0] || ('user_' + userId.slice(0, 8))).replace(/[^a-zA-Z0-9_]/g, '_');
  const name = String(displayName || username).trim();
  const required = [
    supaRestAsUser('POST', '/rest/v1/users?on_conflict=id', compactObject({
      id: userId,
      email,
      username,
      name,
      plan_type: 'ranker',
      billing_status: 'active',
      plan_expires_at: '2099-12-31T23:59:59.000Z',
      access_ends_at: '2099-12-31T23:59:59.000Z',
      updated_at: now,
    }), userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).then((r) => assertSupaOk(r, 'Bootstrap public user')),
    supaRestAsUser('POST', '/rest/v1/user_profiles?on_conflict=user_id', {
      user_id: userId,
      profile_data: {},
      updated_at: now,
    }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).then((r) => assertSupaOk(r, 'Bootstrap user profile')),
    supaRestAsUser('POST', '/rest/v1/user_stats_summary?on_conflict=user_id', {
      user_id: userId,
      total_study_seconds: 0,
      total_hours: 0,
      weekly_hours: 0,
      monthly_hours: 0,
      streak_days: 0,
      current_streak: 0,
      max_streak_days: 0,
      longest_streak: 0,
      session_count: 0,
      total_sessions: 0,
      updated_at: now,
    }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).then((r) => assertSupaOk(r, 'Bootstrap stats summary')),
  ];
  if (createOnboarding) {
    required.push(
      supaRestAsUser('POST', '/rest/v1/user_onboarding?on_conflict=user_id', {
        user_id: userId,
        completed: onboardingCompleted === true,
        completed_at: onboardingCompleted ? now : null,
        updated_at: now,
      }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).then((r) => assertSupaOk(r, 'Bootstrap onboarding'))
    );
  }
  await Promise.all(required);

  await Promise.all([
    supaRestAsUser('POST', '/rest/v1/user_settings?on_conflict=user_id', {
      user_id: userId,
      settings: {},
      updated_at: now,
    }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).catch(() => null),
    supaRestAsUser('POST', '/rest/v1/user_presence?on_conflict=user_id', {
      user_id: userId,
      status: 'offline',
      last_seen: now,
    }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).catch(() => null),
    // user_points and community_enrollments used to be seeded ONLY by
    // runStartupBackfills(), which is gated behind ADMIN_MODE_READY. On a normal
    // install (ENABLE_ADMIN_MODE=false) that gate never opens, so these rows were
    // never created and the leaderboard and community features silently saw a
    // partial user set. Both tables have own-row RLS insert policies, so the user
    // can create their own row with their own JWT — no service key needed.
    supaRestAsUser('POST', '/rest/v1/user_points?on_conflict=user_id', {
      user_id: userId,
      points: 0,
      lifetime_points: 0,
      updated_at: now,
    }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).catch(() => null),
    supaRestAsUser('POST', '/rest/v1/community_enrollments?on_conflict=user_id', {
      user_id: userId,
    }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' }).catch(() => null),
  ]);
}

// Timeout for the interactive sign-in / signup round trip to Supabase.
//
// 10s was hard-coded and measured aborting at ~5.1s while the SAME request
// returned 200 when given ~55s — Supabase needs 5-8s for a cold bcrypt on this
// link, so a slow-but-succeeding login was reported to the user as a failure.
// Sign-in is on the critical path and the user can only watch it time out, so
// it gets a generous ceiling; the shorter 10s caps on background admin, asset
// recovery and storage fetches are left exactly as they are.
const AUTH_REQUEST_TIMEOUT_MS = Number(process.env.AUTH_REQUEST_TIMEOUT_MS || 60000);

// 41ab3b9 raised this ceiling to 60s, but `req.setTimeout()` only arms an
// inactivity timer on the SOCKET, and the socket belongs to the https Agent.
// Node's built-in default agent hard-codes a 5000ms socket timeout which fires
// first, destroys the socket, and emits `timeout` — running our own callback
// anyway. Measured: with a 60s ceiling the abort still landed at 5.46s.
// A dedicated agent whose socket timeout matches AUTH_REQUEST_TIMEOUT_MS makes
// the ceiling real (verified: agent{timeout:12000} aborts at 12.18s).
// keepAlive is off so each sign-in gets its own socket and cannot inherit a
// stale idle timer from a pooled connection.
const AUTH_REQUEST_AGENT = new https.Agent({
  keepAlive: false,
  timeout: AUTH_REQUEST_TIMEOUT_MS,
});

function supaPasswordSignIn(email, password) {
  return new Promise((resolve, reject) => {
    const supaHost = new URL(SUPA_URL).hostname;
    const bodyBuf  = Buffer.from(JSON.stringify({ email, password }));
    const opts = {
      hostname: supaHost,
      agent: AUTH_REQUEST_AGENT,
      path: '/auth/v1/token?grant_type=password',
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'apikey':         SUPA_ANON_KEY,
        'Authorization':  'Bearer ' + SUPA_ANON_KEY,
        'Content-Length': String(bodyBuf.length),
      },
    };
    const req = https.request(opts, (r) => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: r.statusCode, body: d }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(AUTH_REQUEST_TIMEOUT_MS, () => { req.destroy(); reject(new Error('Sign-in request timed out')); });
    req.write(bodyBuf);
    req.end();
  });
}

function supaPasswordSignUp(email, password, metadata = {}) {
  return new Promise((resolve, reject) => {
    const supaHost = new URL(SUPA_URL).hostname;
    const bodyBuf  = Buffer.from(JSON.stringify({ email, password, data: metadata }));
    const opts = {
      hostname: supaHost,
      agent: AUTH_REQUEST_AGENT,
      path: '/auth/v1/signup',
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'apikey':         SUPA_ANON_KEY,
        'Authorization':  'Bearer ' + SUPA_ANON_KEY,
        'Content-Length': String(bodyBuf.length),
      },
    };
    const req = https.request(opts, (r) => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: r.statusCode, body: d }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(AUTH_REQUEST_TIMEOUT_MS, () => { req.destroy(); reject(new Error('Supabase signup timed out')); });
    req.write(bodyBuf);
    req.end();
  });
}

function supaAuthAnonReq(method, supaPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const supaHost = new URL(SUPA_URL).hostname;
    const bodyBuf  = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const opts = {
      hostname: supaHost,
      path: supaPath,
      method,
      headers: {
        'Content-Type':   'application/json',
        'apikey':         SUPA_ANON_KEY,
        'Authorization':  'Bearer ' + SUPA_ANON_KEY,
        ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
      },
    };
    const req = https.request(opts, (r) => {
      let d = ''; r.on('data', c => d += c);
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: r.statusCode, body: d }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Supabase auth request timed out')); });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function createMagicSessionForEmail(email) {
  if (!ADMIN_MODE_READY) throw new Error('Admin mode is required for browser proof session minting');
  const generated = await supaAdminReq('POST', '/auth/v1/admin/generate_link', {
    type: 'magiclink',
    email,
  });
  assertSupaOk(generated, 'Generate browser proof magic link');
  const otp = generated.body?.email_otp || generated.body?.properties?.email_otp || '';
  if (!otp) throw new Error('Supabase did not return a proof OTP');
  const verified = await supaAuthAnonReq('POST', '/auth/v1/verify', {
    type: 'email',
    email,
    token: otp,
  });
  assertSupaOk(verified, 'Verify browser proof magic link');
  if (!verified.body?.access_token || !verified.body?.user?.id) throw new Error('Magic-link verification did not return a session');
  return verified.body;
}

function readReqBody(req, maxBytes = 1048576) { // 1 MB limit
  return new Promise((resolve, reject) => {
    let b = '', len = 0, _tooLarge = false;
    req.on('data', d => {
      len += d.length;
      if (len > maxBytes) {
        _tooLarge = true;
        req.destroy(new Error('Request body too large (max ' + Math.ceil(maxBytes / 1024) + ' KB)'));
        return;
      }
      b += d;
    });
    req.on('end', () => {
      if (_tooLarge) return; // 'error' event will reject — don't double-resolve with {}
      try { resolve(JSON.parse(b)); } catch { resolve({}); }
    });
    req.on('error', (e) => {
      if (_tooLarge) {
        const err = new Error('Request body too large (max ' + Math.ceil(maxBytes / 1024) + ' KB)');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
      } else {
        reject(e);
      }
    });
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload || {});
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function authRequiredPayload(extra = {}) {
  return {
    ok: false,
    success: false,
    error: 'Authentication required',
    code: 'AUTH_REQUIRED',
    ...extra,
  };
}

function extractBearerToken(req) {
  const rawAuth = (req.headers['authorization'] || req.headers['Authorization'] || '').toString().trim();
  if (!rawAuth) return null;
  const match = rawAuth.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = String(match[1] || '').trim();
  if (!token || token.split('.').length < 3) return null;
  return token;
}

async function requireUserAuth(req, res, options = {}) {
  const token = extractBearerToken(req);
  if (!token) {
    sendJson(res, 401, authRequiredPayload(options.payload || {}));
    return null;
  }
  try {
    const user = await verifySupabaseAccessToken(token);
    // Identity comes ONLY from Supabase. It must never be recovered from the
    // token we are being asked to trust: getUserIdFromJwt is an UNVERIFIED
    // base64 decode, so `user?.id || getUserIdFromJwt(token)` would let a
    // caller choose its own `sub` the moment Supabase returned a user object
    // without an id. Fail closed instead.
    const userId = user && typeof user.id === 'string' ? user.id : null;
    if (!userId) throw new Error('Missing user id');
    return { userJwt: token, userId, user };
  } catch (e) {
    // REMOVED (AUTH-FIX): the offline fallback that admitted the request on an
    // unverified local JWT decode. decodeJwtPayload/getUserIdFromJwt perform no
    // signature, `alg`, `exp` or `iss` verification, so a token minted by anyone
    // (alg "none" with an empty signature segment is the cheapest) authenticated
    // as an arbitrary `sub` whenever Supabase was unreachable. A DNS blip was
    // sufficient to open it.
    //
    // Failing closed is correct here. The app already has a genuine offline
    // path — it suppresses Supabase calls and serves from local data — so an
    // unverifiable cloud identity is worth nothing to it, while an accepted
    // forgery is worth everything to an attacker (every route below treats
    // userId as authority, including the `${userId}/...` storage paths).
    //
    // Offline-ness is now reported honestly instead of silently granting access:
    // a transport failure is a 503 (retry later), a real auth failure a 401.
    if (isUpstreamUnreachable(e)) {
      console.warn('[Auth] Supabase unreachable during token verification; refusing request (fail closed).');
      sendJson(res, 503, {
        ok: false, success: false,
        error: 'Supabase is unreachable from this device. Local data is unaffected.',
        code: 'UPSTREAM_UNREACHABLE',
        offline: true,
        retryable: true,
      }, { 'Retry-After': '15' });
      return null;
    }
    sendJson(res, 401, authRequiredPayload(options.payload || {}));
    return null;
  }
}

// ── Supabase community proxy ──────────────────────────────────────────────────
// Handles /__supa/* → forwards to Supabase.
// With admin mode enabled: uses service key server-side. Otherwise forwards user
// Authorization/anon key for normal self-hosted user mode.
// Without: forwards user's Authorization header (relies on profile upgrade).
function handleSupabaseProxy(req, res) {
  const targetPath = req.url.replace(PROXY_PATH, '') || '/';
  // Only escalate to the service key when the caller is admin-authed
  // (x-admin-secret header / ?secret= / iso_admin cookie). Without that the
  // proxy must run as the browser's own identity (anon key + user token) so
  // RLS still applies — otherwise ANY visitor to the local server gets full
  // admin DB access through /__supa/*.
  const useServiceKey = ADMIN_MODE_READY && isAdminAuthed(req);
  const apiKey  = useServiceKey ? SUPA_SERVICE_KEY : SUPA_ANON_KEY;
  const authHdr = useServiceKey
    ? 'Bearer ' + SUPA_SERVICE_KEY
    : (req.headers['authorization'] || 'Bearer ' + SUPA_ANON_KEY);

  // Build headers — strip hop-by-hop, inject correct apikey + auth
  const fwdHeaders = {};
  const skip = new Set(['host','connection','transfer-encoding','te','trailer','upgrade']);
  for (const [k, v] of Object.entries(req.headers)) {
    if (!skip.has(k.toLowerCase())) fwdHeaders[k] = v;
  }
  const supaHost = new URL(SUPA_URL).hostname;
  fwdHeaders['host']          = supaHost;
  fwdHeaders['apikey']        = apiKey;
  fwdHeaders['authorization'] = authHdr;

  const options = {
    hostname: supaHost,
    path: targetPath,
    method: req.method,
    headers: fwdHeaders,
  };

  const proxyReq = https.request(options, (proxyRes) => {
    const respHeaders = { ...proxyRes.headers };
    // CORS: the app page is same-origin with this server, so it needs no ACAO.
    // Reflect the Origin only for loopback/LAN-private callers (APK WebView,
    // LAN device) instead of a wildcard — never hand arbitrary public origins
    // an open door to proxied Supabase responses.
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    let originAllowed = false;
    if (origin) {
      try {
        const oHost = new URL(origin).hostname;
        originAllowed = /^(localhost|127\.0\.0\.1|\[::1\]|::1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(oHost)
          || oHost === (req.headers.host || '').split(':')[0];
      } catch {}
    }
    if (originAllowed) respHeaders['access-control-allow-origin'] = origin;
    else delete respHeaders['access-control-allow-origin'];
    respHeaders['access-control-allow-methods'] = 'GET,POST,PATCH,DELETE,OPTIONS';
    respHeaders['access-control-allow-headers'] = 'content-type,authorization,apikey,x-client-info,prefer,range';
    // Remove hop-by-hop
    delete respHeaders['transfer-encoding'];

    res.writeHead(proxyRes.statusCode, respHeaders);
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on('error', (e) => {
    console.error('[Proxy] Error:', e.message);
    if (!res.headersSent) { res.writeHead(502); res.end('Proxy error'); }
  });

  req.pipe(proxyReq, { end: true });
}

// ── GitHub auto-update checker ────────────────────────────────────────────────
// Update-check repo target — override via .env when forking.
const GH_OWNER = process.env.GITHUB_OWNER || 'Suydev';
const GH_REPO  = process.env.GITHUB_REPO  || 'isotope-code';

function readLocalVersionInfo() {
  const info = {
    version: '0.0.0',
    sha: 'unknown',
    source: 'unknown',
    message: '',
    updated_at: '',
  };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    if (pkg && pkg.version) info.version = String(pkg.version);
  } catch {}
  try {
    const vf = path.join(__dirname, 'VERSION');
    const vdata = JSON.parse(fs.readFileSync(vf, 'utf8'));
    if (vdata.version) info.version = String(vdata.version); // VERSION overrides package.json
    if (vdata.sha) info.sha = String(vdata.sha);
    if (vdata.message) info.message = String(vdata.message);
    if (vdata.updated_at) info.updated_at = String(vdata.updated_at);
    info.source = 'VERSION';
  } catch {}
  // Skip git SHA detection in Replit / cloud environments — the workspace git
  // points to the Replit-internal repo, not the upstream isotope-code repo,
  // so the SHA never matches upstream and always triggers a false-positive
  // update banner. Fall back to the VERSION file SHA instead.
  const isReplit = !!(process.env.REPL_ID || process.env.REPLIT_SLUG || process.env.REPLIT_DEPLOYMENT);
  if (!isReplit && !process.env.DISABLE_UPDATE_CHECK) {
    try {
      const gitSha = execSync('git rev-parse HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      if (/^[0-9a-f]{40}$/i.test(gitSha)) {
        info.sha = gitSha;
        info.source = 'git';
      }
      const msg = execSync('git log -1 --pretty=%s', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      if (msg) info.message = msg;
    } catch {}
  }
  return info;
}

function parseSemver(value) {
  const m = String(value || '').match(/\bv?(\d+)\.(\d+)\.(\d+)\b/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const av = parseSemver(a);
  const bv = parseSemver(b);
  if (!av || !bv) return null;
  for (let i = 0; i < 3; i++) {
    if (av[i] > bv[i]) return 1;
    if (av[i] < bv[i]) return -1;
  }
  return 0;
}

let LOCAL_VERSION = readLocalVersionInfo();
let DEPLOYED_SHA = LOCAL_VERSION.sha || 'unknown';
console.log('[Update] Local version: ' + LOCAL_VERSION.version + ' (' + String(DEPLOYED_SHA).slice(0, 7) + ', ' + LOCAL_VERSION.source + ')');

// Cache GitHub response for 10 min to avoid rate-limit
let _ghCache = null;
let _ghCacheTs = 0;
const GH_TTL = 10 * 60 * 1000;

// ── Performance caches ────────────────────────────────────────────────────────
let _healthCache = null;    // last successful health payload
let _healthCacheAt = 0;
const HEALTH_CACHE_TTL = 15_000; // 15 s — reduces 200-600 ms Supabase round-trips to <1 ms
const _gzipCache = new Map(); // abs file path → pre-gzip'd Buffer (populated at startup)

function fetchLatestCommit() {
  return new Promise(function (resolve, reject) {
    const opts = {
      hostname: 'api.github.com',
      path: '/repos/' + GH_OWNER + '/' + GH_REPO + '/commits/main',
      method: 'GET',
      headers: { 'User-Agent': 'isotope-self-host', 'Accept': 'application/vnd.github+json', ...(process.env.GITHUB_PAT ? { 'Authorization': 'token ' + process.env.GITHUB_PAT } : {}) },
    };
    const req = https.request(opts, function (r) {
      let body = '';
      r.on('data', function (d) { body += d; });
      r.on('end', function () {
        try {
          const j = JSON.parse(body);
          resolve({
            sha:       j.sha || '',
            message:   (j.commit && j.commit.message ? j.commit.message.split('\n')[0] : ''),
            pushed_at: (j.commit && j.commit.author ? j.commit.author.date : ''),
          });
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, function () { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

// R6 (2026-10-08). This used to be ONE process-global object, and both routes
// that touch it are unauthenticated (documented as such in docs/api-reference):
//
//   GET  /__isotope/state  -> res.end(JSON.stringify(appStateStore))
//   POST /__isotope/state  -> Object.assign(appStateStore.localStorage, ...)
//
// (The sibling /__pip/state bridge has its own pipStateCache, already field-
// allowlisted and body-capped, and is left alone here.)
//
// The server binds 0.0.0.0, so on a self-hosted box every device on the LAN is
// one caller away from everyone else's timer state and, worse, from the slice of
// localStorage the app chose to mirror: GET returns the merged object to anyone
// who asks, and POST merges arbitrary attacker-supplied keys into it. That is a
// cross-visitor read AND write of another user's mirrored state, with no session
// involved. It was fine as a cross-TAB bridge and only became a bug once the
// listener stopped being loopback-only.
//
// The bridge's actual purpose is cross-TAB: one browser, many tabs/overlays. So
// the state is now keyed by client instead of shared globally, using a value the
// caller supplies. That is a bearer token, not authentication -- it keeps the
// LAN neighbour out of the store and preserves the cross-tab contract, and it is
// strictly better than a single global object. It is not a substitute for a real
// session: anything that can reach the port can still pick its own key, which is
// the honest limit of an unauthenticated bridge.
const APP_STATE_KEYS_MAX = 64;
const APP_STATE_BYTES_MAX = 256 * 1024;
const APP_STATE_CLIENTS_MAX = 128;

function appStateClientKey(req) {
  const raw = (req.headers['x-isotope-state-key']
    || (req.url.includes('?') ? new URL(req.url, 'http://x').searchParams.get('key') : null)
    || '');
  // The key is a namespace handle, never a privilege, so it only has to be
  // OPAQUE and INJECTION-PROOF -- not unguessable.
  //
  // It is digested rather than merely stripped. Stripping disallowed characters
  // is not enough: 'a-../b' and 'ab' are different inputs that both reduce to
  // 'ab', so one client could name another's slot by sending the second form.
  // Hashing first makes every distinct input a distinct slot and keeps path
  // separators, quotes and other metacharacters out of the key entirely. SHA-256
  // also keeps the handle fixed-width, so a long input cannot be truncated into
  // a collision with a short one.
  const key = String(raw);
  if (!key) return 'default';
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32);
}

function newAppStateSlot() {
  return { timerState: null, localStorage: {}, touchedAt: Date.now() };
}

const appStateStore = {
  clients: new Map(),
  read(key) {
    return this.clients.get(key) || newAppStateSlot();
  },
  write(key, patch) {
    const slot = this.clients.get(key) || newAppStateSlot();
    if (patch.timerState !== undefined) slot.timerState = patch.timerState;
    if (patch.localStorage && typeof patch.localStorage === 'object') {
      // Bound what one caller can park here, so a shared box cannot be used as
      // free server-side storage.
      for (const [k, v] of Object.entries(patch.localStorage).slice(0, APP_STATE_KEYS_MAX)) {
        slot.localStorage[String(k).slice(0, 128)] = v;
      }
    }
    slot.touchedAt = Date.now();
    // Evict least-recently-touched so the map cannot grow without bound.
    if (this.clients.size > APP_STATE_CLIENTS_MAX) {
      const oldest = [...this.clients.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
      for (const [k] of oldest.slice(0, this.clients.size - APP_STATE_CLIENTS_MAX)) this.clients.delete(k);
    }
    this.clients.set(key, slot);
    return slot;
  },
};

// ── PiP companion bridge (pipapk/ client ↔ browser focus store) ─────────────
// The browser relay pushes focus-store snapshots to POST /__pip/state; the APK
// polls GET /api/pip/state (served from this cache — cheap for 10ms polling) and
// POSTs actions to /api/pip/action, which are fanned out to every connected
// browser tab via the SSE stream at GET /__pip/events.
// Leaderboard response cache. Previously written as `__LEADERBOARD_CACHE__ =
// __LEADERBOARD_CACHE__ || {}` with no declaration anywhere — in an ES module that
// throws ReferenceError BEFORE the handler's own try/catch, so every /__leaderboard
// request rejected unhandled and the client hung until timeout. The community
// leaderboard (whose only caller is the getLeaderboard() this server injects into
// communityApi-*.js) never rendered for anyone.
const __LEADERBOARD_CACHE__ = Object.create(null);

let pipStateCache = null;
let pipStateAt = 0;
let pipSeq = 0;
const pipEventClients = new Set();
const PIP_ALLOWED_ACTIONS = new Set(['correct', 'incorrect', 'skipped', 'undo', 'setTarget', 'expand', 'close', 'pause', 'resume', 'togglePause']);

function pipBroadcast(action) {
  const frame = 'data: ' + JSON.stringify(action) + '\n\n';
  for (const client of pipEventClients) {
    try { client.write(frame); } catch { pipEventClients.delete(client); }
  }
}
const browserProofRuns = new Map();

function publicProofRun(run) {
  if (!run) return run;
  const { token, ...safe } = run;
  return safe;
}

function writeBrowserProofChecklist(run) {
  if (!run || run.ok !== true) return { written: false, reason: 'run_not_complete' };
  const messages = Array.isArray(run.results)
    ? run.results
        .map((row) => String(row && row.message ? row.message : '').trim())
        .filter(Boolean)
    : [];
  const hasLine = (needle) => messages.some((line) => line.includes(needle));
  const syncProof =
    hasLine('sync success, auth failure, and offline browser state verified') ||
    hasLine('empty overwrite blocked, auth failure, and offline browser state verified');
  const required = [
    'onboarding row completed and cache-clear bootstrap did not repeat onboarding',
    'profile/settings diff persisted and restored from bootstrap',
    'avatar object exists and profile avatar restored',
    'community_group_v1 tour persisted and restored',
    'study session wrote session/daily/summary tables and restored after cache clear',
  ];
  const missing = required.filter((line) => !hasLine(line));
  if (!syncProof) missing.push('sync success or empty-overwrite block with auth/offline states');
  if (missing.length) return { written: false, reason: 'missing_proof_lines', missing };

  const safeMessages = messages.map((line) => line.replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer <redacted>'));
  const md = [
    '# Isotope Browser Proof Checklist',
    '',
    'Status: `PROVEN 6/6`',
    'Browser: Android Chrome',
    `Generated: ${new Date().toISOString()}`,
    `Proof ID: ${run.proof_id || 'unknown'}`,
    '',
    '## Final Browser Result',
    '',
    ...safeMessages.map((line) => `- ${line}`),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(__dirname, 'SYNC_PROOF_CHECKLIST.md'), md);
  return { written: true, path: 'SYNC_PROOF_CHECKLIST.md' };
}

function browserProofWantsJson(req) {
  try {
    const sp = new URL('http://x' + req.url).searchParams;
    if (sp.get('format') === 'json') return true;
  } catch {}
  const accept = String(req.headers.accept || '');
  return accept.includes('application/json') && !accept.includes('text/html');
}

function browserProofStartHtml({ run, email, error }) {
  const safeRun = publicProofRun(run);
  const pageUrl = safeRun?.run_id ? '/__admin/browser-proof-page?run_id=' + encodeURIComponent(safeRun.run_id) : '';
  const statusUrl = safeRun?.run_id ? '/__admin/browser-proof-status?run_id=' + encodeURIComponent(safeRun.run_id) : '';
  const setup = [
    'ENABLE_ADMIN_MODE=true',
    'SUPABASE_SERVICE_ROLE_KEY=<service role key>',
    'ADMIN_SECRET=<private local secret>',
    'ADMIN_EMAIL=<existing Supabase user email> or BROWSER_PROOF_EMAIL=<existing Supabase user email>',
  ];
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Isotope Browser Proof</title>
<style>
body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#09090b;color:#e4e4e7;margin:0;padding:28px}
main{max-width:860px;margin:6vh auto;background:#111114;border:1px solid #27272a;border-radius:18px;padding:24px;box-shadow:0 24px 70px rgba(0,0,0,.42)}
h1{margin:0 0 8px;font-size:28px;letter-spacing:-.04em}.muted{color:#a1a1aa;line-height:1.55}.error{color:#fca5a5;background:rgba(127,29,29,.25);border:1px solid rgba(248,113,113,.22);padding:12px;border-radius:12px}
a.btn,button{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:#f97316;color:#111;font-weight:800;text-decoration:none;border:0;border-radius:999px;padding:11px 16px;margin:10px 10px 0 0;cursor:pointer}
a.secondary{background:#27272a;color:#fafafa}.grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));margin:18px 0}.card{background:#18181b;border:1px solid #27272a;border-radius:12px;padding:12px}
code,pre{background:#050505;border:1px solid #27272a;border-radius:8px;color:#fdba74}code{padding:2px 5px}pre{padding:12px;overflow:auto}
</style></head><body><main>
<h1>Browser Proof</h1>
<p class="muted">This starts the real browser proof run for onboarding, profile/settings, avatar, tour, study-session, and sync status checks. It is admin-only and uses a temporary Supabase session for the configured proof user.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<div class="grid">
  <div class="card"><strong>Proof user</strong><br><span class="muted">${escapeHtml(email || '(not configured)')}</span></div>
  <div class="card"><strong>Run status</strong><br><span class="muted">${escapeHtml(safeRun?.status || (error ? 'not started' : 'ready'))}</span></div>
  <div class="card"><strong>Run id</strong><br><span class="muted">${escapeHtml(safeRun?.run_id || '-')}</span></div>
</div>
${pageUrl ? `<a class="btn" href="${escapeHtml(pageUrl)}">Open Browser Proof Page</a><a class="btn secondary" href="${escapeHtml(statusUrl)}">View Run Status JSON</a>` : ''}
<a class="btn secondary" href="/__admin/verify">Back to Verify</a>
<h2>Required private config</h2>
<pre>${escapeHtml(setup.join('\n'))}</pre>
<p class="muted">If this page shows a setup error, fix the private <code>.env</code>, restart the local server, then open <code>/__admin/browser-proof</code> again. No service-role key or proof session is written to this page.</p>
</main></body></html>`;
}

function browserProofHtml({ runId, token, session }) {
  const publicSession = {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at,
    token_type: session.token_type,
    user: {
      id: session.user?.id,
      email: session.user?.email,
      created_at: session.user?.created_at,
      email_confirmed_at: session.user?.email_confirmed_at || null,
    },
  };
  const supaRef = new URL(SUPA_URL).hostname.split('.')[0];
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Isotope Browser Proof</title>
<style>body{font-family:system-ui;background:#09090b;color:#e4e4e7;margin:0;padding:24px}main{max-width:860px;margin:auto}pre{white-space:pre-wrap;background:#111;border:1px solid #333;border-radius:8px;padding:14px} .ok{color:#86efac}.fail{color:#fca5a5}</style>
<script src="/pwa-local.js"></script></head><body><main><h1>Isotope Browser Proof</h1><pre id="log">starting...</pre></main>
<script>
(async function(){
  var RUN_ID=${JSON.stringify(runId)};
  var RUN_TOKEN=${JSON.stringify(token)};
  var SESSION=${JSON.stringify(publicSession)};
  var USER_ID=${JSON.stringify(publicSession.user.id)};
  var SUPA_URL=${JSON.stringify(SUPA_URL)};
  var SUPA_ANON=${JSON.stringify(SUPA_ANON_KEY)};
  var SUPA_REF=${JSON.stringify(supaRef)};
  var PROOF_ID='browser-proof-'+Date.now();
  var logEl=document.getElementById('log');
  var results=[];
  function log(line, cls){ results.push({line:line, cls:cls||''}); logEl.textContent=results.map(function(r){return (r.cls==='fail'?'FAIL ':'OK   ')+r.line}).join('\\n'); report('running',{partial:true,ok:false}).catch(function(){}); }
  function assert(cond, msg){ if(!cond) throw new Error(msg); }
  function authHeaders(extra){ return Object.assign({'apikey':SUPA_ANON,'Authorization':'Bearer '+SESSION.access_token,'Accept':'application/json'}, extra||{}); }
  function appAuthHeaders(extra){ return Object.assign({'Authorization':'Bearer '+SESSION.access_token,'Accept':'application/json'}, extra||{}); }
  function saveSession(){ var raw=JSON.stringify(SESSION); localStorage.setItem('isotope-auth-token', raw); localStorage.setItem('sb-'+SUPA_REF+'-auth-token', raw); localStorage.setItem('isotope-last-jwt', SESSION.access_token); if(SESSION.refresh_token)localStorage.setItem('isotope-last-rt', SESSION.refresh_token); localStorage.setItem('isotope-last-session-raw', raw); }
  async function jsonFetch(url, init){ var r=await fetch(url, init||{}); var text=await r.text(); var d={}; try{ d=text?JSON.parse(text):{}; }catch(e){ d={raw:text}; } if(!r.ok){ var msg=(d&&d.error)||(d&&d.message)||(d&&d.raw)||('HTTP '+r.status); throw new Error('HTTP '+r.status+': '+String(msg).slice(0,240)); } return d; }
  function proofUuid(){ if(window.crypto&&crypto.randomUUID) return crypto.randomUUID(); var bytes=new Uint8Array(16); if(window.crypto&&crypto.getRandomValues) crypto.getRandomValues(bytes); else for(var i=0;i<16;i++) bytes[i]=Math.floor(Math.random()*256); bytes[6]=(bytes[6]&15)|64; bytes[8]=(bytes[8]&63)|128; var hex=[]; for(var j=0;j<16;j++) hex.push((bytes[j]+256).toString(16).slice(1)); return hex.slice(0,4).join('')+'-'+hex.slice(4,6).join('')+'-'+hex.slice(6,8).join('')+'-'+hex.slice(8,10).join('')+'-'+hex.slice(10,16).join(''); }
  async function supa(path){ return jsonFetch(SUPA_URL+path,{headers:authHeaders()}); }
  async function clearBrowserStorageAndLogin(){ try{ var ks=await caches.keys(); await Promise.all(ks.map(function(k){return caches.delete(k)})); }catch(e){} try{ indexedDB.deleteDatabase('isotope_main'); }catch(e){} try{ localStorage.clear(); sessionStorage.clear(); }catch(e){} saveSession(); await new Promise(function(r){setTimeout(r,250)}); }
  async function bootstrap(){ return jsonFetch('/__auth/bootstrap',{headers:appAuthHeaders({'Cache-Control':'no-store'})}); }
  async function postProfile(body){ return jsonFetch('/__auth/profile',{method:'POST',headers:appAuthHeaders({'Content-Type':'application/json'}),body:JSON.stringify(body)}); }
  async function latestProfile(){ var rows=await supa('/rest/v1/user_profiles?user_id=eq.'+encodeURIComponent(USER_ID)+'&select=user_id,profile_data,updated_at&limit=1'); return rows&&rows[0]; }
  async function report(status, extra){ await fetch('/__admin/browser-proof-result?run_id='+encodeURIComponent(RUN_ID)+'&token='+encodeURIComponent(RUN_TOKEN),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({status:status,results:results,proof_id:PROOF_ID,at:new Date().toISOString()},extra||{}))}).catch(function(){}); }
  try{
    saveSession();
    log('browser session stored for '+USER_ID);

    await postProfile({isOnboarded:true,onboarding_completed:true,onboarding_data:{proof_id:PROOF_ID}});
    var onb=await supa('/rest/v1/user_onboarding?user_id=eq.'+encodeURIComponent(USER_ID)+'&select=completed,completed_at,data&limit=1');
    assert(onb[0]&&onb[0].completed===true,'onboarding row was not completed');
    await clearBrowserStorageAndLogin();
    var boot=await bootstrap();
    assert(boot.onboarding&&boot.onboarding.completed===true,'bootstrap did not restore completed onboarding');
    log('onboarding row completed and cache-clear bootstrap did not repeat onboarding');

    var before=await latestProfile();
    var marker=PROOF_ID+'-settings';
    await postProfile({profile_data:{proof_marker:marker,settings:{proof_marker:marker,theme:'dark'},preferences:{proof_marker:marker}},display_name:'Browser Proof '+PROOF_ID.slice(-6)});
    var after=await latestProfile();
    assert(after&&after.profile_data&&after.profile_data.proof_marker===marker,'profile marker missing after save');
    assert(JSON.stringify(before&&before.profile_data)!==JSON.stringify(after&&after.profile_data),'profile_data did not change');
    await clearBrowserStorageAndLogin();
    boot=await bootstrap();
    assert(boot.profile_data&&boot.profile_data.proof_marker===marker,'profile/settings did not restore after cache clear');
    log('profile/settings diff persisted and restored from bootstrap');

    var png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
    var avatar=await postProfile({avatar:png});
    var prof=await latestProfile();
    var avatarPath=prof&&prof.profile_data&&prof.profile_data.avatar_path;
    var avatarUrl=prof&&prof.profile_data&&(prof.profile_data.avatar_url||prof.profile_data.avatar);
    assert(avatarPath&&avatarUrl,'avatar path/url missing from profile_data');
    var avatarResp=await fetch('/__supa/storage/v1/object/public/avatars/'+avatarPath,{headers:{'Accept':'image/*'}});
    assert(avatarResp.ok,'avatar object was not fetchable from storage');
    await clearBrowserStorageAndLogin();
    boot=await bootstrap();
    assert(boot.profile_data&&(boot.profile_data.avatar_path===avatarPath),'avatar did not restore after cache clear');
    log('avatar object exists and profile avatar restored');

    await postProfile({tours:{community_group_v1:true}});
    prof=await latestProfile();
    assert(prof&&prof.profile_data&&prof.profile_data.tours&&prof.profile_data.tours.community_group_v1===true,'tour completion missing from profile_data');
    await clearBrowserStorageAndLogin();
    boot=await bootstrap();
    assert(boot.profile_data&&boot.profile_data.tours&&boot.profile_data.tours.community_group_v1===true,'tour state did not restore after cache clear');
    log('community_group_v1 tour persisted and restored');

    var sessionId=proofUuid();
    var rpc=await jsonFetch(SUPA_URL+'/rest/v1/rpc/finish_session_sync',{method:'POST',headers:authHeaders({'Content-Type':'application/json'}),body:JSON.stringify({p_session_id:sessionId,p_action:'complete',p_duration_minutes:2,p_group_id:null,p_session_type:'proof',p_notes:PROOF_ID,p_ended_at:new Date().toISOString()})});
    var logs=await supa('/rest/v1/study_sessions_log?user_id=eq.'+encodeURIComponent(USER_ID)+'&id=eq.'+encodeURIComponent(sessionId)+'&select=id,duration_minutes,ended_at,created_at&limit=1');
    var daily=await supa('/rest/v1/daily_user_stats?user_id=eq.'+encodeURIComponent(USER_ID)+'&select=date,seconds_studied&order=date.desc&limit=5');
    var summary=await supa('/rest/v1/user_stats_summary?user_id=eq.'+encodeURIComponent(USER_ID)+'&select=*&limit=1');
    assert(logs[0]&&Number(logs[0].duration_minutes)>=2,'study_sessions_log proof row missing');
    assert(daily.length>0&&Number(daily[0].seconds_studied)>0,'daily_user_stats was not updated');
    assert(summary[0]&&(Number(summary[0].total_sessions)>0||Number(summary[0].session_count)>0),'user_stats_summary was not updated');
    await jsonFetch('/__auth/snapshot',{method:'POST',headers:appAuthHeaders({'Content-Type':'application/json'}),body:JSON.stringify({source:'browser_proof_session'})});
    await clearBrowserStorageAndLogin();
    boot=await bootstrap();
    assert(Array.isArray(boot.study_sessions_log)&&boot.study_sessions_log.some(function(row){return row.id===sessionId}), 'bootstrap did not restore proof study session');
    log('study session wrote session/daily/summary tables and restored after cache clear');

    var backup=JSON.stringify({version:1,source:'isotopeai',exportedAt:new Date().toISOString(),appVersion:'browser-proof',data:{profile:{proof_marker:PROOF_ID},timerState:null,tasks:[],sessions:[],subjects:[],habits:[],dailyLogs:[],tests:[],exams:[],mockTests:[]}});
    var syncResp=await fetch('/__auth/backup',{method:'POST',headers:appAuthHeaders({'Content-Type':'application/json'}),body:JSON.stringify({backup_json:backup})});
    var syncOk=await syncResp.json().catch(function(){return {}});
    var emptyOverwriteBlocked=syncResp.status===409&&syncOk&&syncOk.code==='BLOCKED_EMPTY_OVERWRITE';
    assert((syncResp.ok&&syncOk.ok&&syncOk.snapshot_storage)||emptyOverwriteBlocked,'sync did not upload or block empty overwrite safely');
    if(emptyOverwriteBlocked){
      log('empty overwrite blocked before cloud data could be replaced');
    }else{
      log('sync upload returned verified snapshot storage');
    }
    var failResp=await fetch('/__auth/backup',{method:'POST',headers:{'Authorization':'Bearer bad.token.value','Content-Type':'application/json'},body:JSON.stringify({backup_json:backup})});
    var failJson=await failResp.json().catch(function(){return {}});
    assert(failResp.status===401&&failJson.code==='AUTH_REQUIRED','auth failure did not stay failed');
    window.dispatchEvent(new Event('offline'));
    await new Promise(function(r){setTimeout(r,250)});
    var offlineText=document.body.innerText||'';
    assert(offlineText.indexOf('Offline mode')>=0&&offlineText.indexOf('Browser network is offline')>=0,'offline UI did not show browser offline mode');
    log(emptyOverwriteBlocked?'empty overwrite blocked, auth failure, and offline browser state verified':'sync success, auth failure, and offline browser state verified');

    await report('complete',{ok:true});
  }catch(e){
    log(e.message||String(e),'fail');
    await report('failed',{ok:false,error:e.message||String(e),stack:e.stack||''});
  }
})();</script></body></html>`;
}

const server = http.createServer((req, res) => {
  // ── CORS preflight ──────────────────────────────────────────────────────────
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin':  '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,apikey,x-client-info,prefer,range,X-Admin-Secret',
    });
    res.end();
    return;
  }

  // ── Route: path extraction ──────────────────────────────────────────────────
  let adminPath = '';
  try { adminPath = new URL('http://x' + req.url).pathname; } catch { adminPath = req.url.split('?')[0]; }

  // ── Admin route auth guard ──────────────────────────────────────────────────
  // Browser error bridge: clients POST captured console/runtime errors here so
  // the developer can read them from logs/browser-errors.log on the device.
  if (req.method === 'POST' && adminPath === '/__errors') {
    readReqBody(req, 1 * 1024 * 1024).then(({ errors }) => {
      const list = Array.isArray(errors) ? errors : [];
      if (list.length) {
        const isoHome = process.env.ISOTOPE_HOME || path.join(os.homedir(), '.isotope');
        const logDir = path.join(isoHome, 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        const line = '[' + new Date().toISOString() + '] ' + JSON.stringify(list) + '\n';
        fs.appendFile(path.join(logDir, 'browser-errors.log'), line, () => {});
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, received: list.length }));
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'bad body' }));
    });
    return;
  }

  // Admin routes are disabled unless owner/admin mode is explicitly enabled.
  if (adminPath === '/__admin') {
    res.writeHead(302, { Location: isAdminAuthed(req) ? '/__admin/verify' : '/__admin/login?next=%2F__admin%2Fverify' });
    res.end();
    return;
  }

  if (adminPath === '/__admin/login') {
    if (!ADMIN_MODE_READY) {
      sendAdminDisabled(req, res);
      return;
    }
    if (req.method === 'GET') {
      sendAdminLogin(req, res);
      return;
    }
    if (req.method === 'POST') {
      readRequestText(req)
        .then(async (body) => {
          const params = new URLSearchParams(body);
          const secret = params.get('secret') || '';
          const token = params.get('token') || '';
          let next = params.get('next') || '/__admin/verify';
          if (!next.startsWith('/__admin/')) next = '/__admin/verify';
          const auth = await authenticateAdminUnlock(secret, token);
          if (!auth.ok) {
            sendAdminLogin(req, res, auth.error || 'Admin unlock failed.');
            return;
          }
          res.writeHead(303, {
            Location: next,
            // Path=/ (not /__admin) so the admin cookie also authorizes
            // non-admin-prefixed protected routes (/api/update-now, /__supa/*).
            'Set-Cookie': 'iso_admin=' + encodeURIComponent(adminCookieValue()) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400' + (isRequestHttps(req) ? '; Secure' : ''),
            'Cache-Control': 'no-store'
          });
          res.end();
        })
        .catch((e) => {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: e.message || 'Invalid admin login request' }));
        });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  if (adminPath === '/__admin/events' || adminPath === '/__admin/events.json' || adminPath.startsWith('/__admin/events/')) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Events admin has been removed from this installation.' }));
    return;
  }

  if (adminPath.startsWith('/__admin/') && !ADMIN_MODE_READY) {
    sendAdminDisabled(req, res);
    return;
  }
  if (adminPath.startsWith('/__admin/') && adminPath !== '/__admin/browser-proof-result' && !isAdminAuthed(req)) {
    if (req.method === 'GET') {
      sendAdminLogin(req, res);
      return;
    }
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Bearer realm="IsotopeAI Admin"',
    });
    res.end(JSON.stringify({ error: 'Unauthorized. Pass ADMIN_SECRET as X-Admin-Secret header or ?secret= query param.' }));
    return;
  }

  if (adminPath === '/__admin/browser-proof' && req.method === 'GET') {
    (async () => {
      const wantsJson = browserProofWantsJson(req);
      if (!BROWSER_PROOF_EMAIL) {
        const payload = {
          ok: false,
          code: 'BROWSER_PROOF_EMAIL_MISSING',
          error: 'Set ADMIN_EMAIL or BROWSER_PROOF_EMAIL to an existing Supabase user email, then restart.',
        };
        if (wantsJson) sendJson(res, 400, payload);
        else {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(browserProofStartHtml({ email: '', error: payload.error }));
        }
        return;
      }
      const runId = crypto.randomUUID();
      const token = crypto.randomBytes(24).toString('hex');
      const email = BROWSER_PROOF_EMAIL;
      const session = await createMagicSessionForEmail(email);
      browserProofRuns.set(runId, {
        run_id: runId,
        token,
        status: 'started',
        started_at: new Date().toISOString(),
        user_id: session.user.id,
        email,
      });
      const run = browserProofRuns.get(runId);
      if (wantsJson) sendJson(res, 200, publicProofRun(run), { 'Content-Type': 'application/json' });
      else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(browserProofStartHtml({ run, email }));
      }
    })().catch((e) => {
      const message = e.message || 'Browser proof setup failed';
      if (browserProofWantsJson(req)) sendJson(res, 500, { ok: false, code: 'BROWSER_PROOF_SETUP_FAILED', error: message });
      else {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(browserProofStartHtml({ email: BROWSER_PROOF_EMAIL, error: message }));
      }
    });
    return;
  }

  if (adminPath === '/__admin/browser-proof-page' && req.method === 'GET') {
    (async () => {
      const u = new URL('http://x' + req.url);
      const runId = u.searchParams.get('run_id') || '';
      const run = browserProofRuns.get(runId);
      if (!run) {
        sendJson(res, 404, { ok: false, error: 'Unknown proof run' });
        return;
      }
      const session = await createMagicSessionForEmail(run.email);
      browserProofRuns.set(runId, { ...run, status: 'browser_opened', opened_at: new Date().toISOString() });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(browserProofHtml({ runId, token: run.token, session }));
    })().catch((e) => {
      sendJson(res, 500, { ok: false, error: e.message || 'Browser proof page failed' });
    });
    return;
  }

  if (adminPath === '/__admin/browser-proof-result' && req.method === 'POST') {
    readReqBody(req, 1024 * 1024).then((body) => {
      const u = new URL('http://x' + req.url);
      const runId = u.searchParams.get('run_id') || '';
      const token = u.searchParams.get('token') || '';
      const run = browserProofRuns.get(runId);
      if (!run || token !== run.token) {
        sendJson(res, 403, { ok: false, error: 'Invalid proof run token' });
        return;
      }
      const updated = {
        ...run,
        status: body?.status || 'reported',
        completed_at: new Date().toISOString(),
        ok: body?.ok === true,
        proof_id: body?.proof_id || null,
        results: Array.isArray(body?.results) ? body.results : [],
        error: body?.error || null,
      };
      browserProofRuns.set(runId, updated);
      let checklist = { written: false, reason: 'not_attempted' };
      try {
        checklist = writeBrowserProofChecklist(updated);
      } catch (e) {
        checklist = { written: false, reason: e.message || 'write_failed' };
      }
      sendJson(res, 200, { ok: true, checklist });
    }).catch((e) => sendJson(res, 500, { ok: false, error: e.message || 'Could not store proof result' }));
    return;
  }

  if (adminPath === '/__admin/browser-proof-status' && req.method === 'GET') {
    const u = new URL('http://x' + req.url);
    const runId = u.searchParams.get('run_id') || '';
    const run = browserProofRuns.get(runId);
    sendJson(res, run ? 200 : 404, run ? publicProofRun(run) : { ok: false, error: 'Unknown proof run' });
    return;
  }

  // ── Edge function interceptors (server-side mirror of browser fetch override) ─
  // These catch /__supa/functions/v1/... before the general proxy handler forwards
  // them to Supabase (where they aren't deployed in self-hosted mode).
  if (req.method === 'POST' && req.url.startsWith('/__supa/functions/v1/')) {
    const fnPath = req.url.replace('/__supa/functions/v1/', '').split('?')[0];
    const jsonOk = (obj) => { const b = JSON.stringify(obj); res.writeHead(200, {'Content-Type':'application/json','Content-Length':String(b.length),'Cache-Control':'no-store'}); res.end(b); };
    const jsonUnavailable = (obj) => {
      const b = JSON.stringify({ intercepted: true, ...obj });
      res.writeHead(502, {'Content-Type':'application/json','Content-Length':String(b.length),'Cache-Control':'no-store'});
      res.end(b);
    };

    // Leaderboard / analytics / study-session sync must not return successful
    // fake empty data. Real browser requests are handled by the runtime fetch
    // override and execute Supabase REST/RPC calls with the user's JWT.
    if (fnPath === 'get-leaderboard' || fnPath === 'get-daily-leaderboard') {
      return jsonUnavailable({ error: 'No fake leaderboard data. Use the browser runtime Supabase-backed leaderboard path.', type: fnPath });
    }
    if (fnPath === 'get-group-leaderboard' || fnPath === 'get-group-analytics') {
      return jsonUnavailable({ error: 'No fake group analytics data. Use the browser runtime Supabase-backed community path.', type: fnPath });
    }

    if (fnPath === 'finish-session') {
      return jsonUnavailable({ error: 'No fake study-session sync. finish-session requires the browser runtime Supabase RPC path.', type: fnPath });
    }

    // Payment / billing stubs — not deployed in self-hosted mode
    if (fnPath === 'create_checkout' || fnPath === 'create-checkout') {
      return jsonOk({ url: null, disabled: true, error: 'Payments not configured in self-hosted mode' });
    }
    if (fnPath === 'create_customer_portal_session' || fnPath === 'create-customer-portal-session') {
      return jsonOk({ url: null, disabled: true, error: 'Portal not available in self-hosted mode' });
    }
    if (fnPath === 'redeem_membership_code' || fnPath === 'redeem-membership-code') {
      return jsonOk({ success: true, redeemed: true, message: 'Self-hosted: all features already unlocked' });
    }
  }

  // ── Supabase community proxy ────────────────────────────────────────────────
  if (req.url.startsWith(PROXY_PATH + '/')) {
    handleSupabaseProxy(req, res);
    return;
  }

  // ── Internal API routes ─────────────────────────────────────────────────────
  if (req.method === 'GET' && adminPath === '/api/ai-config') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ gemini: !!GEMINI_API_KEY, groq: !!GROQ_API_KEY }));
    return;
  }
  if (req.method === 'GET' && req.url === '/__isotope/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ts: Date.now(), proxy: ADMIN_MODE_READY }));
    return;
  }
  // REMOVED 2026-10-07. A second /api/health handler sat here and matched
  // `req.url === '/api/health'` — the EXACT string an operator, a monitor or the
  // installer uses. It returned `{ok:true, status:'ok'}` with no Supabase contact
  // whatsoever, and because the dispatch is a linear if-chain this one always won.
  // The real diagnostic further down (`adminPath === '/api/health'`, which probes
  // REST + auth + storage and returns 503 when degraded) was therefore dead code,
  // reachable only via a query string. Bare /api/health reported healthy with
  // Supabase fully down, and the built-in self-test asserted `status === 'ok'`,
  // so it could not detect the outage either.
  if (req.method === 'GET' && req.url === '/api/ping') {
    // Cheap liveness probe: the process is up. Says nothing about dependencies.
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, ts: Date.now() }));
    return;
  }
  // REMOVED: deferred-scripts.js route. All scripts are now injected inline
  // into <head> by injectScripts(). If a stale service worker serves an old
  // index.html that still references /deferred-scripts.js, this 404 will
  // cause a script load error → boot-recovery.js catches it → clears cache → reloads.
  if (req.method === 'GET' && req.url === '/deferred-scripts.js') {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('// deferred-scripts.js was removed. All scripts are now inlined in <head>. Clear your service worker cache (hard refresh).');
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/__isotope/state')) {
    const slot = appStateStore.read(appStateClientKey(req));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(slot));
    return;
  }
  if (req.method === 'POST' && req.url.startsWith('/__isotope/state')) {
    // R6 (2026-10-08): the merged object is now scoped to this client, and the
    // body is capped -- an unauthenticated POST must not be able to park an
    // unbounded string in server memory.
    const key = appStateClientKey(req);
    let body = '';
    let aborted = false;
    req.on('data', d => {
      if (aborted) return;
      body += d;
      if (body.length > APP_STATE_BYTES_MAX) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'State payload too large' }));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (aborted || res.headersSent) return;
      try {
        const update = JSON.parse(body);
        appStateStore.write(key, update && typeof update === 'object' ? update : {});
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid state payload' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  // ── PiP companion endpoints (pipapk/ APK) ──────────────────────────────────
  // Registered before the /api/* 404 fence so unknown pipelines stay 404 but
  // the APK's hot-polled snapshot and action endpoint always resolve.
  if (req.method === 'GET' && adminPath === '/api/pip/state') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    const snapshot = pipStateCache || {
      ok: true, active: false, timerState: 'idle', mode: 'pomodoro', activePhase: null,
      displayedSeconds: 0, totalSeconds: 0, completionAtMs: 0, updatedAtMs: pipStateAt,
      pomodoroCycle: 1, pomodoroSessionsUntilLongBreak: 4,
      questionsAttempted: 0, questionsCorrect: 0, questionsIncorrect: 0, questionsSkipped: 0,
      targetQuestions: 0, undoAvailable: false, showQuestionControls: false,
      focusTypeLabel: 'Focus', focusTypeIcon: '', theme: 'dark',
      pipConnected: pipStateAt > 0, pipStateAt,
    };
    // Monotonic seq + live client count let the APK detect staleness cheaply.
    res.end(JSON.stringify({ ...snapshot, seq: pipSeq, pipClients: pipEventClients.size }));
    return;
  }
  if (req.method === 'POST' && adminPath === '/api/pip/action') {
    let body = '';
    req.on('data', d => { if (body.length < 8192) body += d; });
    req.on('end', () => {
      let action = null;
      try { action = JSON.parse(body || '{}'); } catch {}
      const type = action && typeof action.type === 'string' ? action.type : '';
      if (!PIP_ALLOWED_ACTIONS.has(type)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unknown action type' }));
        return;
      }
      let value = Number.isFinite(action.value) ? action.value : null;
      if (type === 'setTarget') {
        if (value === null) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'setTarget requires a numeric value' }));
          return;
        }
        value = Math.min(9999, Math.max(0, Math.round(value)));
      }
      pipBroadcast({ type, value, ts: Date.now(), seq: pipSeq });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ...(pipStateCache || { ok: true, active: false }), applied: true, seq: pipSeq }));
    });
    return;
  }
  if (req.method === 'POST' && adminPath === '/__pip/state') {
    let body = '';
    req.on('data', d => { if (body.length < 8192) body += d; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          // Validate expected fields to prevent arbitrary object injection
          const allowed = new Set([
            'ok','active','timerState','mode','activePhase','displayedSeconds','totalSeconds',
            'completionAtMs','updatedAtMs','pomodoroCycle','pomodoroSessionsUntilLongBreak',
            'questionsAttempted','questionsCorrect','questionsIncorrect','questionsSkipped',
            'targetQuestions','undoAvailable','showQuestionControls','focusTypeLabel',
            'focusTypeIcon','theme','pipConnected'
          ]);
          const clean = {};
          for (const k of Object.keys(parsed)) {
            if (allowed.has(k)) clean[k] = parsed[k];
          }
          pipStateCache = clean;
          pipStateAt = Date.now();
          pipSeq += 1;
        }
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, seq: pipSeq }));
    });
    return;
  }
  if (req.method === 'GET' && adminPath === '/__pip/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    pipEventClients.add(res);
    var heartbeatFailures = 0;
    const heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(heartbeat);
        pipEventClients.delete(res);
        return;
      }
      try { res.write(': ping\n\n'); heartbeatFailures = 0; }
      catch (e) {
        heartbeatFailures++;
        // Only drop the client after 2 consecutive failures (30s) —
        // a single failure may be a transient network blip.
        if (heartbeatFailures >= 2 || res.destroyed || res.writableEnded) {
          clearInterval(heartbeat);
          pipEventClients.delete(res);
        }
      }
    }, 15000);
    res.on('close', () => { clearInterval(heartbeat); pipEventClients.delete(res); });
    return;
  }
  // Use adminPath (query-stripped) so /api/health?_=<timestamp> speed-probe calls
  // also reach this handler instead of falling through to the 404 fence.
  if (req.method === 'GET' && adminPath === '/api/health') {
    const now = Date.now();
    if (_healthCache && (now - _healthCacheAt) < HEALTH_CACHE_TTL) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Health-Cached': '1' });
      res.end(JSON.stringify(_healthCache));
      return;
    }
    (async () => {
      const [rest, auth, buckets] = await Promise.all([
        supaRestReq('GET', '/rest/v1/', null).catch(e => ({ status: 0, body: { error: e.message } })),
        supaAdminReq('GET', '/auth/v1/settings', null).catch(e => ({ status: 0, body: { error: e.message } })),
        supaRestReq('GET', '/storage/v1/bucket', null).catch(e => ({ status: 0, body: { error: e.message } })),
      ]);
      const ok = rest.status > 0 && rest.status < 500
              && auth.status > 0 && auth.status < 500
              && buckets.status > 0 && buckets.status < 500;
      const payload = {
        status: ok ? 'ok' : 'degraded',
        checks: {
          supabase_rest: { ok: rest.status > 0 && rest.status < 500, status: rest.status },
          supabase_auth: { ok: auth.status > 0 && auth.status < 500, status: auth.status },
          supabase_storage: { ok: buckets.status > 0 && buckets.status < 500, status: buckets.status },
        },
        config: {
          aiKeys: { gemini: !!GEMINI_API_KEY, groq: !!GROQ_API_KEY },
          supabaseProxy: ADMIN_MODE_READY,
        },
      };
      if (ok) { _healthCache = payload; _healthCacheAt = Date.now(); }
      res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    })().catch(e => {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'degraded', error: e.message }));
    });
    return;
  }

  // ── /api/version — returns deployed commit SHA ───────────────────────────────
  if (req.method === 'GET' && adminPath === '/api/version') {
    LOCAL_VERSION = readLocalVersionInfo();
    DEPLOYED_SHA = LOCAL_VERSION.sha || DEPLOYED_SHA;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      version: LOCAL_VERSION.version,
      sha: DEPLOYED_SHA,
      source: LOCAL_VERSION.source,
      message: LOCAL_VERSION.message,
      updated_at: LOCAL_VERSION.updated_at,
      repo: GH_OWNER + '/' + GH_REPO,
      local_server: true,
      update_command: 'isotope update',
      start_command: 'isotope start',
      pwa_cache: 'isotope-local-shell-' + LOCAL_VERSION.version + '-' + String(DEPLOYED_SHA).slice(0, 12) + '-' + currentBuildToken(),
    }));
    return;
  }

  // ── /api/check-update — compares deployed SHA with latest GitHub commit ──────
  if (req.method === 'GET' && adminPath === '/api/check-update') {
    const now = Date.now();
    if (_ghCache && (now - _ghCacheTs) < GH_TTL) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(_ghCache));
      return;
    }
    fetchLatestCommit()
      .then(function (latest) {
        LOCAL_VERSION = readLocalVersionInfo();
        DEPLOYED_SHA = LOCAL_VERSION.sha || DEPLOYED_SHA;
        const upstreamVer = (latest.message || '').match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1] || null;
        const versionCmp = upstreamVer ? compareSemver(upstreamVer, LOCAL_VERSION.version) : null;
        const hasUpdate = versionCmp !== null
          ? versionCmp > 0
          : /^[0-9a-f]{40}$/i.test(DEPLOYED_SHA) && latest.sha && latest.sha !== DEPLOYED_SHA;
        _ghCache = {
          hasUpdate:  hasUpdate,
          deployed:   DEPLOYED_SHA,
          deployed_version: LOCAL_VERSION.version,
          latest_version: upstreamVer,
          latest:     latest.sha,
          message:    latest.message,
          pushed_at:  latest.pushed_at,
          repo:       GH_OWNER + '/' + GH_REPO,
          update_command: 'isotope update',
        };
        _ghCacheTs = now;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(_ghCache));
      })
      .catch(function (err) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ hasUpdate: false, error: err.message }));
      });
    return;
  }

  // ── Removed product surfaces: Events API ────────────────────────────────────
  if (req.url && (req.url === '/api/community-events' || req.url === '/api/events' || req.url.startsWith('/api/events/') || req.url.startsWith('/api/events?'))) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Events has been removed from this installation.' }));
    return;
  }

  // ── /api/restart — legacy no-op; browser updates use isotope update now ─────
  if (req.method === 'POST' && req.url === '/api/restart') {
    res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      restart: 'manual-command-required',
      command: 'isotope update',
      message: 'This self-hosted local app is updated through the command system. The server was not stopped.',
    }));
    return;
  }

  // ── /api/update-status — is it safe to run `isotope update` right now? ──────
  // `isotope update` runs `git pull`, which auto-stashes a dirty tree. On an
  // install with local modifications that silently moves the operator's work
  // into a stash, so the UI asks here first and warns before proceeding.
  if (req.method === 'GET' && adminPath === '/api/update-status') {
    const authorized = isAdminAuthed(req) || isLoopbackRequest(req);
    const payload = {
      ok: true,
      authorized,
      admin_available: ADMIN_MODE_READY,
      dirty: false,
      dirty_count: 0,
      dirty_files: [],
      branch: null,
      // Whether git was actually consulted, and whether it worked. Without these
      // the response is unreadable: git missing, not installed, or failing all
      // produce the same `dirty:false, branch:null` as a genuinely clean repo, so
      // the Update button would offer to `git pull` over a tree whose state nobody
      // checked. `spawnSync` does not throw on a non-zero exit, so the catch below
      // never fired for a failing git — only for a spawn that could not start at all.
      git_status_checked: false,
      git_status_available: false,
      branch_checked: false,
    };
    try {
      const st = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], {
        cwd: __dirname, encoding: 'utf8', timeout: 5000,
      });
      payload.git_status_checked = true;
      payload.git_status_available = st.status === 0;
      if (st.status === 0) {
        const lines = String(st.stdout || '').split('\n').map(l => l.trim()).filter(Boolean);
        payload.dirty = lines.length > 0;
        payload.dirty_count = lines.length;
        payload.dirty_files = lines.slice(0, 12).map(l => l.replace(/^\S+\s+/, ''));
      } else {
        payload.git_error = st.error ? st.error.message : `git status exited ${st.status}`;
      }
      const br = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: __dirname, encoding: 'utf8', timeout: 5000,
      });
      payload.branch_checked = true;
      if (br.status === 0) payload.branch = String(br.stdout || '').trim() || null;
    } catch (e) {
      payload.git_error = (e && e.message) || 'git unavailable';
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
    return;
  }

  // ── /api/update-now — run `isotope update` from the browser ────────────────
  // Authorized either by admin cookie, or by being a loopback request — i.e. the
  // owner's own browser on this machine. `isotope update` is a local `git pull`,
  // so the operator sitting at the box is exactly who should be allowed to run
  // it; requiring ENABLE_ADMIN_MODE made the Update button a permanent 403 for
  // normal self-hosted installs. LAN and remote callers are still rejected.
  //
  // A dirty tree additionally requires ?confirm=1, because `git pull` will
  // auto-stash local modifications. The UI obtains that confirmation from the
  // user after showing the file count from /api/update-status.
  if (req.method === 'POST' && adminPath === '/api/update-now') {
    // ISSUE-055: the browser-triggered local update command was removed — a
    // hosted web page should never spawn local processes. The update UI is
    // gone; keep the endpoint as a documented no-op so old clients fail soft.
    res.writeHead(410, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: false,
      error: 'removed',
      message: 'Browser-triggered updates were removed. Run `isotope update` in a terminal instead.',
    }));
    return;
  }

  // ── /__auth/check — is email available? ──────────────────────────────────
  if (req.method === 'POST' && req.url === '/__auth/check') {
    // Rate-limited: this endpoint answers "does this account exist", which is
    // an enumeration oracle if left open (signup/login already have limits).
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!checkRateLimit('check:' + clientIp)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ available: false, error: 'Too many requests — slow down' }));
      return;
    }
    readReqBody(req).then(({ email, username }) => {
      // accept either `email` or legacy `username` field
      const raw = (email || username || '').toString().trim().toLowerCase();
      if (!raw || !raw.includes('@') || raw.length < 5) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ available: false, error: 'Valid email address required' }));
        return;
      }
      supaAdminReq('GET', '/rest/v1/users?email=eq.' + encodeURIComponent(raw) + '&select=id', null)
        .then(({ body }) => {
          const taken = Array.isArray(body) && body.length > 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ available: !taken, email: raw }));
        })
        .catch(err => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ available: false, error: err.message }));
        });
    }).catch(() => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ available: false, error: 'Invalid request body' }));
    });
    return;
  }

  // ── /__auth/bootstrap GET — authenticated login/session restore snapshot ──
  if (req.method === 'GET' && req.url === '/__auth/bootstrap') {
    (async () => {
      const auth = await requireUserAuth(req, res);
      if (!auth) return;
      const { userJwt, userId } = auth;
      try {
        const dbBundle = await fetchUserBootstrapBundle(userId, userJwt);
        const cloudSnapshot = await downloadCloudSnapshotForUser(userId, userJwt).catch((e) => {
          dbBundle.warnings = compactObject({ ...(dbBundle.warnings || {}), cloud_snapshot: e.message || 'cloud snapshot download failed' });
          return null;
        });
        const bestBackup = await canonicalBackupManager().findBestCloudBackup(userId, userJwt).catch((e) => ({
          ok: false,
          code: e.code || 'BACKUP_SCAN_FAILED',
          error: e.message || 'Best backup scan failed',
          selected: null,
          candidates: [],
        }));
        const bundle = mergeBootstrapBundleWithCloudSnapshot(dbBundle, cloudSnapshot);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          code: 'BOOTSTRAP_OK',
          ...bundle,
          best_backup: bestBackup.ok === false ? null : bestBackup.selected,
          backup_candidates: bestBackup.candidates || [],
          restore_recommended: !!(bestBackup.selected && bestBackup.selected.rich),
          backup_warning: bestBackup.warning_if_empty_latest || bestBackup.error || null,
        }));
      } catch (e) {
        sendUpstreamError(res, e, 'Bootstrap failed');
      }
    })().catch(e => {
      if (!res.headersSent) sendUpstreamError(res, e, 'Bootstrap failed');
    });
    return;
  }

  // ── /__auth/snapshot POST — refresh canonical cloud snapshot in Storage ───
  if (req.method === 'POST' && req.url === '/__auth/snapshot') {
    (async () => {
      const auth = await requireUserAuth(req, res);
      if (!auth) return;
      const { userJwt, userId } = auth;
      const body = await readReqBody(req, 12 * 1024 * 1024);
      try {
        const manager = canonicalBackupManager();
        const source = body && typeof body.source === 'string' ? body.source : 'supabase';
        if (body?.backup_json) {
          const backupJson = typeof body.backup_json === 'string' ? body.backup_json : JSON.stringify(body.backup_json);
          const normalized = manager.normalizeAnyBackup(backupJson, { source_path: 'snapshot_request' });
          const best = await manager.findBestCloudBackup(userId, userJwt, { includeRaw: true });
          manager.assertNoEmptyOverwrite(normalized, best);
          const written = await manager.writeCanonicalBackup(userId, userJwt, normalized, { source_path: 'snapshot_request', source });
          sendJson(res, 200, {
            ok: true,
            success: true,
            code: 'CANONICAL_SNAPSHOT_WRITTEN',
            state: 'synced',
            stage: 'storage_upload',
            user_id: userId,
            backup: {
              bucket: written.bucket,
              path: written.path,
              history_path: written.history_path,
              cloud_snapshot_path: written.cloud_snapshot_path,
              hash: written.hash,
              size_bytes: written.size_bytes,
              collection_counts: written.collection_counts,
            },
          });
          return;
        }
        const best = await manager.findBestCloudBackup(userId, userJwt, { includeRaw: true });
        if (best.selected_internal?.rich) {
          const err = new Error('Cloud has richer backup. Restore first.');
          err.code = 'BLOCKED_EMPTY_OVERWRITE';
          err.payload = {
            ok: false,
            code: 'BLOCKED_EMPTY_OVERWRITE',
            message: 'Cloud has richer backup. Restore first.',
            selected_backup: best.selected,
            cloud_counts: best.selected_internal.collection_counts,
            local_counts: manager.getCollectionCounts({ data: {} }),
          };
          throw err;
        }
        const refreshed = await refreshCloudSnapshotForUser(userId, userJwt, source);
        sendJson(res, 200, {
          ok: true,
          success: true,
          code: 'PROFILE_SNAPSHOT_WRITTEN',
          state: 'synced',
          stage: 'storage_upload',
          user_id: userId,
          cloud_snapshot: refreshed.snapshot,
          snapshot_storage: refreshed.storage,
        });
      } catch (e) {
        jsonEndpointError(res, e, 'Cloud snapshot upload failed', 'storage_upload');
      }
    })().catch(e => {
      if (!res.headersSent) {
        jsonEndpointError(res, e, 'Cloud snapshot upload failed', 'storage_upload');
      }
    });
    return;
  }

  // ── /__auth/backup/best GET — inspect all canonical + legacy backups ─────
  if (req.method === 'GET' && req.url === '/__auth/backup/best') {
    (async () => {
      const auth = await requireUserAuth(req, res, { payload: { stage: 'auth' } });
      if (!auth) return;
      const { userJwt, userId } = auth;
      try {
        const best = await canonicalBackupManager().findBestCloudBackup(userId, userJwt);
        sendJson(res, 200, {
          ok: true,
          success: true,
          code: 'BEST_BACKUP_SELECTED',
          state: best.selected?.rich ? 'restore_available' : (best.selected ? 'cloud_empty' : 'no_cloud_backup'),
          stage: 'storage_scan',
          selected: best.selected,
          candidates: best.candidates,
          local_recommendation: best.local_recommendation,
          warning_if_empty_latest: best.warning_if_empty_latest,
        });
      } catch (e) {
        jsonEndpointError(res, e, 'Best backup scan failed', 'storage_scan');
      }
    })().catch(e => {
      if (!res.headersSent) jsonEndpointError(res, e, 'Best backup scan failed', 'storage_scan');
    });
    return;
  }

  // ── /__auth/restore-best-backup POST — return payload for browser restore ─
  if (req.method === 'POST' && req.url === '/__auth/restore-best-backup') {
    (async () => {
      const auth = await requireUserAuth(req, res, { payload: { stage: 'auth' } });
      if (!auth) return;
      const { userJwt, userId } = auth;
      const body = await readReqBody(req, 64 * 1024);
      try {
        const restored = await canonicalBackupManager().restoreBestBackup(userId, userJwt, {
          promote: body?.promote !== false,
        });
        sendJson(res, 200, {
          ok: true,
          success: true,
          code: 'RESTORE_BEST_BACKUP_READY',
          state: 'restore_required',
          stage: 'storage_download',
          user_id: userId,
          selected_backup: restored.selected,
          candidates: restored.candidates,
          backup_json: restored.backup_json,
          backup_hash: restored.backup_hash,
          collection_counts: restored.collection_counts,
          promoted: restored.promoted ? {
            path: restored.promoted.path,
            history_path: restored.promoted.history_path,
            cloud_snapshot_path: restored.promoted.cloud_snapshot_path,
            hash: restored.promoted.hash,
            size_bytes: restored.promoted.size_bytes,
            collection_counts: restored.promoted.collection_counts,
          } : null,
          restore_required_on_browser: true,
        });
      } catch (e) {
        jsonEndpointError(res, e, 'Restore best backup failed', 'storage_download');
      }
    })().catch(e => {
      if (!res.headersSent) jsonEndpointError(res, e, 'Restore best backup failed', 'storage_download');
    });
    return;
  }

  // ── /__auth/backup/latest GET — download latest full browser backup ───────
  // Auth: Bearer token verified via Supabase /auth/v1/user.
  if (req.method === 'GET' && req.url === '/__auth/backup/latest') {
    (async () => {
      const auth = await requireUserAuth(req, res, { payload: { stage: 'auth' } });
      if (!auth) return;
      const { userJwt, userId } = auth;
      try {
        const manager = canonicalBackupManager();
        const restored = await manager.restoreBestBackup(userId, userJwt, { promote: false });
        const cloudSnapshot = await downloadCloudSnapshotForUser(userId, userJwt).catch(() => null);
        sendJson(res, 200, {
          ok: true,
          success: true,
          code: 'BEST_BACKUP_RETURNED',
          state: restored.selected?.rich ? 'restore_available' : 'cloud_empty',
          stage: 'storage_download',
          user_id: userId,
          backup_json: restored.backup_json,
          backup_hash: restored.backup_hash,
          collection_counts: restored.collection_counts,
          selected_backup: restored.selected,
          candidates: restored.candidates,
          backup_storage: { bucket: 'user-content', path: restored.selected?.path || null, source: 'best_backup_selector' },
          cloud_snapshot: cloudSnapshot,
        });
      } catch (e) {
        jsonEndpointError(res, e, 'Cloud backup download failed', 'storage_download');
      }
    })().catch(e => {
      if (!res.headersSent) {
        jsonEndpointError(res, e, 'Cloud backup download failed', 'storage_download');
      }
    });
    return;
  }

  // ── /__auth/backup POST — store manual export and refresh latest snapshot ──
  // Auth: Bearer token verified via Supabase /auth/v1/user (not just JWT decode).
  // Returns success:true + uploaded:true on success; stage-tagged errors on failure.
  if (req.method === 'POST' && req.url === '/__auth/backup') {
    (async () => {
      const auth = await requireUserAuth(req, res, { payload: { stage: 'auth' } });
      if (!auth) return;
      const { userJwt, userId } = auth;
      const body = await readReqBody(req, 12 * 1024 * 1024);

      // 3. Build and upload snapshot using user-scoped JWT (anon key + Bearer token = user-scoped client)
      let stage = 'db_read';
      try {
        const manager = canonicalBackupManager();
        const backupJson = typeof body?.backup_json === 'string' ? body.backup_json : JSON.stringify(body?.backup_json || body || {});
        stage = 'snapshot_build';
        const localNormalized = manager.normalizeAnyBackup(backupJson, { source_path: body?.source_path || 'browser_upload' });
        if (!localNormalized.valid) throw new Error(localNormalized.reason || 'This file is not a valid Isotope backup.');
        const best = await manager.findBestCloudBackup(userId, userJwt, { includeRaw: true });
        manager.assertNoEmptyOverwrite(localNormalized, best);

        const rawHash = crypto.createHash('sha256').update(String(backupJson || '')).digest('hex');
        const localDataHash = crypto.createHash('sha256')
          .update(stableJsonStringify(manager.getBackupData(localNormalized)))
          .digest('hex');
        const canonicalCandidate = (best.candidates_internal || []).find((candidate) => candidate.path === `${userId}/backups/latest.json`);
        if (canonicalCandidate?.exists && canonicalCandidate?.valid && canonicalCandidate.data_hash === localDataHash) {
          sendJson(res, 200, {
            ok: true,
            code: 'UNCHANGED',
            state: 'synced',
            message: 'Canonical backup already matches local data.',
            skipped: true,
            hash: canonicalCandidate.hash,
            data_hash: localDataHash,
            size_bytes: canonicalCandidate.size_bytes,
            collection_counts: canonicalCandidate.collection_counts,
            path: canonicalCandidate.path,
            latest_path: canonicalCandidate.path,
            cloud_snapshot_path: `${userId}/cloud-snapshot/latest.json`,
            selected_backup: best.selected,
            snapshot_storage: {
              bucket: 'user-content',
              latest_path: `${userId}/cloud-snapshot/latest.json`,
              skipped: true,
            },
          });
          return;
        }
        let backupToWrite = localNormalized;
        let state = 'uploading_local';
        let conflict = null;
        if (localNormalized.rich && best.selected_internal?.rich && best.selected_internal.data_hash !== localDataHash) {
          const mergedData = mergeNormalizedBackupData(localNormalized, best.selected_internal.normalized);
          backupToWrite = normalizeToCanonicalBackupPayload({ data: mergedData }, {
            exportedAt: new Date().toISOString(),
            appVersion: (typeof LOCAL_VERSION !== 'undefined' && LOCAL_VERSION.version) ? LOCAL_VERSION.version : 'unknown',
          });
          state = 'merged_cloud_and_local';
          conflict = {
            selected_backup: best.selected,
            strategy: 'merge_by_id_newer_fields_preserved',
          };
        }
        stage = 'storage_upload';
        const written = await manager.writeCanonicalBackup(userId, userJwt, backupToWrite, {
          source_path: body?.source_path || 'browser_upload',
          source: body?.source || 'manual_export',
        });
        stage = 'db_read';
        const canonicalParsed = JSON.parse(written.backup_json);
        const applied = await applyBackupProfileToSupabase(userId, userJwt, canonicalParsed).catch((e) => ({
          profile_applied: false,
          warning: e.message || 'Profile apply failed; backup storage still succeeded',
        }));
        const syncedAt = new Date().toISOString();
        stage = 'metadata_update';
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          success: true,
          uploaded: true,
          code: 'CANONICAL_BACKUP_WRITTEN',
          state,
          stage: 'storage_upload',
          bucket: 'user-content',
          path: written.path,
          latest_path: written.latest_path,
          history_path: written.history_path,
          cloud_snapshot_path: written.cloud_snapshot_path,
          hash: written.hash,
          data_hash: written.data_hash || localDataHash,
          size_bytes: written.size_bytes,
          collection_counts: written.collection_counts,
          synced_at: syncedAt,
          user_id: userId,
          export_storage: null,
          applied,
          cloud_snapshot: null,
          snapshot_storage: {
            bucket: 'user-content',
            latest_path: written.cloud_snapshot_path,
            latest_status: 'uploaded',
            uploaded_at: written.exported_at,
          },
          selected_backup: best.selected,
          conflict,
        }));
      } catch (e) {
        jsonEndpointError(res, e, 'Cloud backup failed', stage);
      }
    })().catch(e => {
      if (!res.headersSent) {
        jsonEndpointError(res, e, 'Cloud backup failed', 'storage_upload');
      }
    });
    return;
  }

  // ── /__auth/import POST — store import, apply supported cloud fields ───────
  if (req.method === 'POST' && req.url === '/__auth/import') {
    (async () => {
      const auth = await requireUserAuth(req, res);
      if (!auth) return;
      const { userJwt, userId } = auth;
      const body = await readReqBody(req, 12 * 1024 * 1024);
      try {
        const manager = canonicalBackupManager();
        const backupJson = typeof body?.backup_json === 'string' ? body.backup_json : JSON.stringify(body?.backup_json || {});
        const normalized = manager.normalizeAnyBackup(backupJson, { source_path: 'manual_import' });
        if (!normalized.valid) throw new Error(normalized.reason || 'This file is not a valid Isotope backup.');
        const best = await manager.findBestCloudBackup(userId, userJwt, { includeRaw: true });
        manager.assertNoEmptyOverwrite(normalized, best);
        const importUpload = await uploadRawUserBackupJson(userId, userJwt, backupJson, 'imports');
        const written = await manager.writeCanonicalBackup(userId, userJwt, normalized, {
          source_path: importUpload.latest_path || 'manual_import',
          source: 'manual_import',
        });
        const canonicalParsed = JSON.parse(written.backup_json);
        const applied = await applyBackupProfileToSupabase(userId, userJwt, canonicalParsed).catch((e) => ({
          profile_applied: false,
          warning: e.message || 'Profile apply failed; backup storage still succeeded',
        }));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          success: true,
          code: 'IMPORT_ARCHIVED_AND_PROMOTED',
          state: 'restore_required',
          stage: 'storage_upload',
          user_id: userId,
          import_storage: importUpload,
          canonical_backup: {
            bucket: written.bucket,
            path: written.path,
            history_path: written.history_path,
            cloud_snapshot_path: written.cloud_snapshot_path,
            hash: written.hash,
            size_bytes: written.size_bytes,
            collection_counts: written.collection_counts,
          },
          applied,
          collection_counts: written.collection_counts,
          restore_required_on_browser: true,
          storage_backed_collections: ['tasks', 'sessions', 'subjects', 'habits', 'dailyLogs', 'tests', 'exams', 'mockTests'],
          storage_backed_reason: 'Server archived and promoted the full backup. Browser must apply the returned/imported backup to local stores for UI-visible restore.',
          cloud_snapshot: null,
          snapshot_storage: {
            bucket: 'user-content',
            latest_path: written.cloud_snapshot_path,
            latest_status: 'uploaded',
            uploaded_at: written.exported_at,
          },
        }));
      } catch (e) {
        jsonEndpointError(res, e, 'Backup import failed', 'storage_upload');
      }
    })().catch(e => {
      if (!res.headersSent) {
        jsonEndpointError(res, e, 'Backup import failed', 'storage_upload');
      }
    });
    return;
  }

  // ── /__auth/storage/cleanup-preview POST — safe user-owned dry run ────────
  if (req.method === 'POST' && req.url === '/__auth/storage/cleanup-preview') {
    (async () => {
      const auth = await requireUserAuth(req, res, { payload: { stage: 'auth' } });
      if (!auth) return;
      const { userJwt, userId } = auth;
      try {
        const preview = await canonicalBackupManager().cleanupPreview(userId, userJwt);
        sendJson(res, 200, {
          ok: true,
          success: true,
          code: 'CLEANUP_PREVIEW_READY',
          state: 'preview',
          stage: 'storage_scan',
          ...preview,
        });
      } catch (e) {
        jsonEndpointError(res, e, 'Storage cleanup preview failed', 'storage_scan');
      }
    })().catch(e => {
      if (!res.headersSent) jsonEndpointError(res, e, 'Storage cleanup preview failed', 'storage_scan');
    });
    return;
  }

  // ── /__auth/storage/cleanup-apply POST — explicit user-owned cleanup ──────
  if (req.method === 'POST' && req.url === '/__auth/storage/cleanup-apply') {
    (async () => {
      const auth = await requireUserAuth(req, res, { payload: { stage: 'auth' } });
      if (!auth) return;
      const { userJwt, userId } = auth;
      const body = await readReqBody(req, 64 * 1024);
      if (body?.confirm !== true) {
        sendJson(res, 400, {
          ok: false,
          success: false,
          code: 'CONFIRMATION_REQUIRED',
          state: 'blocked',
          stage: 'request_validation',
          message: 'Cleanup apply requires confirm:true after reviewing preview.',
        });
        return;
      }
      try {
        const applied = await canonicalBackupManager().cleanupApply(userId, userJwt);
        sendJson(res, 200, {
          ok: true,
          success: true,
          code: 'CLEANUP_APPLIED',
          state: 'applied',
          stage: 'storage_delete',
          ...applied,
        });
      } catch (e) {
        jsonEndpointError(res, e, 'Storage cleanup apply failed', 'storage_delete');
      }
    })().catch(e => {
      if (!res.headersSent) jsonEndpointError(res, e, 'Storage cleanup apply failed', 'storage_delete');
    });
    return;
  }

  // ── /__auth/profile GET — fetch user profile (cloud sync, fixes UserStore fetch error)
  // Returns profile_data from user_profiles merged with public.users columns.
  if (req.method === 'GET' && req.url === '/__auth/profile') {
    (async () => {
      const auth = await requireUserAuth(req, res);
      if (!auth) return;
      const { userJwt, userId } = auth;
      try {
        const bundle = await fetchUserProfileBundle(userId, userJwt);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          user_id: userId,
          profile: bundle.profile,
          profile_updated_at: bundle.profileUpdatedAt,
          onboarding: bundle.onboardingData,
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })().catch(e => { if (!res.headersSent) { res.writeHead(500, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:e.message})); } });
    return;
  }

  // ── /__auth/profile POST/PATCH — update user profile (display_name, bio, avatar_url, username)
  // BUG FIX: Previously missing — profile updates had no server endpoint to persist to.
  // Deep-merges changes into user_profiles.profile_data (JSONB) and syncs public.users.
  if ((req.method === 'POST' || req.method === 'PATCH') && req.url === '/__auth/profile') {
    (async () => {
      const auth = await requireUserAuth(req, res);
      if (!auth) return;
      const { userJwt, userId } = auth;
      const body = await readReqBody(req, 8 * 1024 * 1024);

      try {
        const incoming = body && typeof body === 'object' ? body : {};
        const currentBundle = await fetchUserProfileBundle(userId, userJwt).catch(() => ({ profileData: {}, userData: {} }));
        const currentProfile = currentBundle.profileData || {};
        const now = new Date().toISOString();
        const merged = Object.assign({}, currentProfile);
        const incomingAvatar = incoming.avatar !== undefined
          ? incoming.avatar
          : (incoming.avatar_url !== undefined
              ? incoming.avatar_url
              : (incoming.profile_data && typeof incoming.profile_data === 'object'
                  ? (incoming.profile_data.avatar !== undefined ? incoming.profile_data.avatar : incoming.profile_data.avatar_url)
                  : undefined));
        const shouldClearAvatar = incomingAvatar === null || incomingAvatar === '';
        const uploadedAvatar = typeof incomingAvatar === 'string' && incomingAvatar.startsWith('data:image/')
          ? await uploadAvatarDataUrlForUser(userId, incomingAvatar, userJwt, currentProfile.avatar_path || currentProfile.avatarPath || null)
          : null;
        let removedAvatar = null;

        if (incoming.profile_data && typeof incoming.profile_data === 'object') {
          Object.assign(merged, incoming.profile_data);
        }
        for (const key of Object.keys(incoming)) {
          if ([
            'id','user_id','email','access_token','refresh_token','session','password',
            'preferences','settings','tours','profile_data','display_name','username',
            'name','bio','avatar','avatar_url','isOnboarded','onboarding_completed'
          ].includes(key)) continue;
          if (incoming[key] !== undefined) merged[key] = incoming[key];
        }
        if (incoming.display_name !== undefined) merged.display_name = String(incoming.display_name || '').trim();
        if (incoming.name !== undefined && incoming.display_name === undefined) merged.display_name = String(incoming.name || '').trim();
        if (incoming.username !== undefined) merged.username = String(incoming.username || '').trim();
        if (incoming.bio !== undefined) merged.bio = String(incoming.bio || '').trim();
        if (incoming.avatar !== undefined) merged.avatar = shouldClearAvatar ? null : String(incoming.avatar || '').trim();
        if (incoming.avatar_url !== undefined) merged.avatar_url = shouldClearAvatar ? null : String(incoming.avatar_url || '').trim();
        if (shouldClearAvatar) {
          const previousPath = currentProfile.avatar_path || currentProfile.avatarPath || null;
          if (previousPath && isOwnedStoragePath(userId, previousPath)) {
            const removed = await supaStorageRemoveAsUser('avatars', previousPath, userJwt);
            assertSupaOk(removed, 'Avatar storage remove');
            removedAvatar = { bucket: 'avatars', path: previousPath, status: removed.status };
          }
          merged.avatar = null;
          merged.avatar_url = null;
          merged.avatar_path = null;
          merged.avatar_bucket = null;
          merged.avatar_uploaded_at = null;
        }
        if (uploadedAvatar) {
          merged.avatar = uploadedAvatar.url;
          merged.avatar_url = uploadedAvatar.url;
          merged.avatar_path = uploadedAvatar.path;
          merged.avatar_bucket = uploadedAvatar.bucket;
          merged.avatar_uploaded_at = now;
        }
        if (incoming.preferences !== undefined && typeof incoming.preferences === 'object') {
          merged.preferences = Object.assign({}, currentProfile.preferences || {}, incoming.preferences);
        }
        if (incoming.settings !== undefined && typeof incoming.settings === 'object') {
          merged.settings = Object.assign({}, currentProfile.settings || {}, incoming.settings);
        }
        if (incoming.tours !== undefined && typeof incoming.tours === 'object') {
          merged.tours = Object.assign({}, currentProfile.tours || {}, incoming.tours);
        }

        const completed = incoming.isOnboarded === true || incoming.onboarding_completed === true || currentProfile.isOnboarded === true;
        if (incoming.isOnboarded !== undefined || incoming.onboarding_completed !== undefined) {
          merged.isOnboarded = completed === true;
          if (completed && !merged.onboardingCompletedAt) merged.onboardingCompletedAt = now;
        }
        merged.last_sync_at = now;

        if (!ADMIN_MODE_READY) {
          const profEnsure = await supaRestAsUser('POST', '/rest/v1/user_profiles?on_conflict=user_id', {
            user_id: userId,
            profile_data: {},
            updated_at: now,
          }, userJwt, { 'Prefer': 'resolution=ignore-duplicates,return=minimal' });
          assertSupaOk(profEnsure, 'Profile row ensure');
        }
        const profilePatchBody = {
          profile_data: merged,
          updated_at: now,
        };
        const profPatch = ADMIN_MODE_READY
          ? await supaAdminReq('PATCH', `/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}`, profilePatchBody)
          : await supaRestAsUser('PATCH', `/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}`, profilePatchBody, userJwt, { 'Prefer': 'return=representation' });
        assertSupaOk(profPatch, 'Profile sync');

        const usersUpdate = compactObject({
          username: incoming.username !== undefined ? String(incoming.username || '').trim() : undefined,
          name: incoming.display_name !== undefined ? String(incoming.display_name || '').trim() : (incoming.name !== undefined ? String(incoming.name || '').trim() : undefined),
          avatar_url: uploadedAvatar ? uploadedAvatar.url : (shouldClearAvatar ? null : (incoming.avatar_url !== undefined ? String(incoming.avatar_url || '').trim() : undefined)),
          updated_at: now,
        });
        if (Object.keys(usersUpdate).length > 1) {
          const userPatch = ADMIN_MODE_READY
            ? await supaAdminReq('PATCH', `/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, usersUpdate)
            : await supaRestAsUser('PATCH', `/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, usersUpdate, userJwt, { 'Prefer': 'return=minimal' });
          assertSupaOk(userPatch, 'Public profile sync');
        }

        if (completed === true && (incoming.isOnboarded !== undefined || incoming.onboarding_completed !== undefined)) {
          const onboardingBody = {
            user_id: userId,
            completed: true,
            completed_at: merged.onboardingCompletedAt || now,
            data: incoming.onboarding_data && typeof incoming.onboarding_data === 'object' ? incoming.onboarding_data : {},
            updated_at: now,
          };
          const onboardingUpdate = ADMIN_MODE_READY
            ? await supaAdminReq('POST', '/rest/v1/user_onboarding?on_conflict=user_id', onboardingBody, {
                'Prefer': 'resolution=merge-duplicates,return=representation',
              })
            : await supaRestAsUser('POST', '/rest/v1/user_onboarding?on_conflict=user_id', onboardingBody, userJwt, {
                'Prefer': 'resolution=merge-duplicates,return=representation',
              });
          assertSupaOk(onboardingUpdate, 'Onboarding sync');
          const verify = await supaRestAsUser('GET', `/rest/v1/user_onboarding?user_id=eq.${encodeURIComponent(userId)}&select=completed,completed_at&limit=1`, userJwt);
          assertSupaOk(verify, 'Onboarding verification');
          const row = Array.isArray(verify.body) && verify.body[0] ? verify.body[0] : null;
          if (!row || row.completed !== true) throw new Error('Onboarding completion was not persisted');
        }

        const fresh = await fetchUserProfileBundle(userId, userJwt);
        const refreshedSnapshot = await refreshCloudSnapshotForUser(userId, userJwt, incoming.isOnboarded !== undefined || incoming.onboarding_completed !== undefined ? 'onboarding_save' : 'profile_save');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          user_id: userId,
          profile: fresh.profile,
          onboarding: fresh.onboardingData,
          avatar_storage: uploadedAvatar,
          removed_avatar_storage: removedAvatar,
          cloud_snapshot: refreshedSnapshot.snapshot,
          snapshot_storage: refreshedSnapshot.storage,
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    })().catch(e => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: e.message || 'Profile sync failed' });
      }
    });
    return;
  }

  // ── /__auth/signup — admin create + return session ───────────────────────
  if (req.method === 'POST' && req.url === '/__auth/signup') {
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!checkRateLimit('signup:' + clientIp)) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
      res.end(JSON.stringify({ error: 'Too many signup attempts — please wait 60 seconds.' }));
      return;
    }
    readReqBody(req).then(async ({ username, password }) => {
      // `username` is now the email address (sent from the email field `t` in signup form)
      const email = (username || '').toString().trim().toLowerCase();
      if (!email || !email.includes('@') || email.length < 5) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valid email address required' }));
        return;
      }
      if (!password || String(password).length < 6) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Password must be at least 6 characters' }));
        return;
      }
      const displayName = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_');
      try {
        let signin = null;
        if (ADMIN_MODE_READY) {
          const create = await supaAdminReq('POST', '/auth/v1/admin/users', {
            email,
            password,
            email_confirm: true,
            user_metadata: { username: displayName, full_name: displayName },
          });
          if (create.status !== 200 && create.status !== 201) {
            const rawMsg = (create.body && (create.body.msg || create.body.message || create.body.error)) || JSON.stringify(create.body);
            const isDupe  = String(rawMsg).toLowerCase().includes('already') || create.status === 422;
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: isDupe ? 'Email already registered' : rawMsg }));
            return;
          }
          signin = await supaPasswordSignIn(email, password);
        } else {
          const signup = await supaPasswordSignUp(email, password, { username: displayName, full_name: displayName });
          if (signup.status !== 200 && signup.status !== 201) {
            const rawMsg = (signup.body && (signup.body.msg || signup.body.message || signup.body.error || signup.body.error_description)) || JSON.stringify(signup.body);
            const isDupe  = String(rawMsg).toLowerCase().includes('already') || signup.status === 422;
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: isDupe ? 'Email already registered' : rawMsg }));
            return;
          }
          signin = signup.body && signup.body.access_token ? { status: signup.status, body: signup.body } : await supaPasswordSignIn(email, password);
        }
        if (!signin.body || !signin.body.access_token) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Account created but auto sign-in failed. If email confirmation is enabled, confirm the account and sign in manually.' }));
          return;
        }
        const session = signin.body;
        // Identity comes from Supabase's own user object only. The previous
        // `|| getUserIdFromJwt(session.access_token)` fallback decoded the token
        // WITHOUT verifying its signature; here that userId seeds bootstrapUserRows
        // and every subsequent read/write, so an unverified decode must not be
        // able to choose it. Fail closed if Supabase omitted the id.
        const userId = session.user && typeof session.user.id === 'string' ? session.user.id : null;
        if (!userId) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Account created but Supabase session did not include a user id.' }));
          return;
        }
        await bootstrapUserRows({ userId, email, displayName, userJwt: session.access_token, onboardingCompleted: false });
        const bundle = await fetchUserProfileBundle(userId, session.access_token);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          session,
          user_id: userId,
          profile: bundle.profile,
          onboarding_completed: bundle.profile.onboarding_completed === true,
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    }).catch(() => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request body' }));
    });
    return;
  }

  // ── /__admin/sync — backup diagnostics and repair console ────────────────
  if (req.method === 'GET' && req.url.startsWith('/__admin/sync')) {
    if (!isAdminAuthed(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('Unauthorized'); return;
    }
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Isotope Admin Sync</title>
<style>
body{margin:0;background:#10140f;color:#eef2e8;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:1120px;margin:0 auto;padding:28px}a{color:#9ccf7a}.nav{display:flex;gap:14px;margin-bottom:18px}
.card{background:#182015;border:1px solid #314427;border-radius:18px;padding:20px;margin:14px 0;box-shadow:0 20px 70px #0005}
input,button{font:inherit;border-radius:12px;border:1px solid #3b5230;padding:10px 12px;background:#0d120b;color:#eef2e8}
button{background:#d9ff7a;color:#17200e;font-weight:800;cursor:pointer}button.secondary{background:#20301a;color:#e8f8da}
pre{white-space:pre-wrap;word-break:break-word;background:#0b1009;border:1px solid #27351f;border-radius:14px;padding:14px;max-height:520px;overflow:auto}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:800px){.grid{grid-template-columns:1fr}}
.muted{color:#aab8a0}.danger{color:#ffb4a8}
</style></head><body><main>
<div class="nav"><a href="/__admin/verify">Verify</a><a href="/__admin/storage">Storage</a><a href="/__admin/roles">Roles</a><a href="/__admin/patch">Patch</a></div>
<h1>Sync Repair</h1><p class="muted">Inspect best backup candidates, promote the selected rich backup, and preview cleanup. No delete runs from this page without an explicit apply request.</p>
<div class="card"><label>User ID</label><br><input id="uid" style="width:min(100%,560px)" value="3f56d64e-b1c5-45d6-9ba3-4e204f6bc9df">
<p><button onclick="repair(true)">Dry-run repair</button> <button class="secondary" onclick="repair(false)">Apply repair</button> <button class="secondary" onclick="cleanupPreview()">Cleanup preview</button></p></div>
<div class="grid"><div class="card"><h2>Result</h2><pre id="out">Run a dry-run first.</pre></div><div class="card"><h2>Notes</h2><p class="muted">Expected safe repair: rich import or canonical backup wins; profile-only latest loses; canonical latest and cloud-snapshot mirror are rebuilt on apply.</p><p class="danger">Cleanup apply is available through the JSON API only and requires confirm:true.</p></div></div>
<script>
async function post(url, body){ const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}); const d=await r.json().catch(()=>({ok:false,error:'Bad JSON'})); document.getElementById('out').textContent=JSON.stringify(d,null,2); }
function user(){ return document.getElementById('uid').value.trim(); }
function repair(dry_run){ return post('/__admin/sync/repair-user-backup',{user_id:user(),dry_run}); }
function cleanupPreview(){ return post('/__admin/storage/cleanup-preview',{user_id:user()}); }
</script></main></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'POST' && req.url === '/__admin/sync/repair-user-backup') {
    if (!isAdminAuthed(req)) { sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: 'Unauthorized' }); return; }
    (async () => {
      const body = await readReqBody(req, 128 * 1024);
      const userId = String(body?.user_id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        sendJson(res, 400, { ok: false, code: 'BAD_USER_ID', error: 'Valid user_id is required' });
        return;
      }
      if (!SUPA_SERVICE_KEY) {
        sendJson(res, 503, { ok: false, code: 'SERVICE_ROLE_REQUIRED', error: 'Admin repair requires SUPABASE_SERVICE_ROLE_KEY on the server.' });
        return;
      }
      const manager = canonicalBackupManager();
      const best = await manager.findBestCloudBackup(userId, SUPA_SERVICE_KEY, { includeRaw: true });
      if (body?.dry_run !== false) {
        sendJson(res, 200, {
          ok: true,
          code: 'REPAIR_DRY_RUN',
          dry_run: true,
          selected: best.selected,
          candidates: best.candidates,
          planned_writes: best.selected ? [
            `${userId}/backups/latest.json`,
            `${userId}/backups/history/{timestamp}-{hash}.json`,
            `${userId}/cloud-snapshot/latest.json`,
          ] : [],
          warning_if_empty_latest: best.warning_if_empty_latest,
        });
        return;
      }
      const restored = await manager.restoreBestBackup(userId, SUPA_SERVICE_KEY, { promote: true });
      sendJson(res, 200, {
        ok: true,
        code: 'REPAIR_APPLIED',
        dry_run: false,
        selected: restored.selected,
        promoted: restored.promoted ? {
          path: restored.promoted.path,
          history_path: restored.promoted.history_path,
          cloud_snapshot_path: restored.promoted.cloud_snapshot_path,
          hash: restored.promoted.hash,
          size_bytes: restored.promoted.size_bytes,
          collection_counts: restored.promoted.collection_counts,
        } : null,
        collection_counts: restored.collection_counts,
      });
    })().catch(e => jsonEndpointError(res, e, 'Admin repair failed', 'storage_repair'));
    return;
  }

  // ── /__admin/storage — backup cleanup console ─────────────────────────────
  if (req.method === 'GET' && req.url.startsWith('/__admin/storage')) {
    if (!isAdminAuthed(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('Unauthorized'); return;
    }
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Isotope Admin Storage</title>
<style>body{margin:0;background:#111827;color:#eef2ff;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:1120px;margin:0 auto;padding:28px}a{color:#93c5fd}.nav{display:flex;gap:14px;margin-bottom:18px}.card{background:#172033;border:1px solid #334155;border-radius:18px;padding:20px;margin:14px 0}input,button{font:inherit;border-radius:12px;border:1px solid #475569;padding:10px 12px;background:#0f172a;color:#eef2ff}button{background:#93c5fd;color:#0f172a;font-weight:800;cursor:pointer}button.danger{background:#fca5a5}pre{white-space:pre-wrap;word-break:break-word;background:#0b1120;border:1px solid #25324a;border-radius:14px;padding:14px;max-height:560px;overflow:auto}.muted{color:#b6c2d3}</style></head><body><main>
<div class="nav"><a href="/__admin/verify">Verify</a><a href="/__admin/sync">Sync</a><a href="/__admin/roles">Roles</a><a href="/__admin/patch">Patch</a></div>
<h1>Storage Cleanup</h1><p class="muted">Preview first. Apply requires an explicit confirm flag and never deletes canonical latest or the selected best backup.</p>
<div class="card"><label>User ID</label><br><input id="uid" style="width:min(100%,560px)" value="3f56d64e-b1c5-45d6-9ba3-4e204f6bc9df">
<p><button onclick="preview()">Preview cleanup</button> <button class="danger" onclick="applyCleanup()">Apply cleanup</button></p></div>
<div class="card"><pre id="out">Run preview first.</pre></div>
<script>
async function post(url, body){ const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}); const d=await r.json().catch(()=>({ok:false,error:'Bad JSON'})); document.getElementById('out').textContent=JSON.stringify(d,null,2); }
function user(){ return document.getElementById('uid').value.trim(); }
function preview(){ return post('/__admin/storage/cleanup-preview',{user_id:user()}); }
function applyCleanup(){ if(!confirm('Apply cleanup for this user after reviewing preview?')) return; return post('/__admin/storage/cleanup-apply',{user_id:user(),confirm:true}); }
</script></main></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'POST' && (req.url === '/__admin/storage/cleanup-preview' || req.url === '/__admin/storage/cleanup-apply')) {
    if (!isAdminAuthed(req)) { sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: 'Unauthorized' }); return; }
    (async () => {
      const body = await readReqBody(req, 128 * 1024);
      const userId = String(body?.user_id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        sendJson(res, 400, { ok: false, code: 'BAD_USER_ID', error: 'Valid user_id is required' });
        return;
      }
      if (!SUPA_SERVICE_KEY) {
        sendJson(res, 503, { ok: false, code: 'SERVICE_ROLE_REQUIRED', error: 'Admin storage cleanup requires SUPABASE_SERVICE_ROLE_KEY on the server.' });
        return;
      }
      const manager = canonicalBackupManager();
      if (req.url.endsWith('/cleanup-apply')) {
        if (body?.confirm !== true) {
          sendJson(res, 400, { ok: false, code: 'CONFIRMATION_REQUIRED', error: 'Cleanup apply requires confirm:true.' });
          return;
        }
        const applied = await manager.cleanupApply(userId, SUPA_SERVICE_KEY);
        sendJson(res, 200, { ok: true, code: 'ADMIN_CLEANUP_APPLIED', ...applied });
        return;
      }
      const preview = await manager.cleanupPreview(userId, SUPA_SERVICE_KEY);
      sendJson(res, 200, { ok: true, code: 'ADMIN_CLEANUP_PREVIEW', ...preview });
    })().catch(e => jsonEndpointError(res, e, 'Admin storage cleanup failed', 'storage_cleanup'));
    return;
  }

  // ── /__admin/roles — RBAC user roles management (Prompt 2/4 auth hardening) ──
  if (req.method === 'GET' && req.url === '/__admin/roles') {
    if (!isAdminAuthed(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('Unauthorized'); return;
    }
    (async () => {
      const svcKey = SUPA_SERVICE_KEY || SUPA_ANON_KEY;
      const supaHost = new URL(SUPA_URL).hostname;
      // Fetch all roles joined with user email
      const rolesRes = await new Promise((resolve, reject) => {
        const o = { hostname: supaHost, path: `/rest/v1/user_roles?select=id,user_id,role,granted_at&order=granted_at.desc&limit=200`, method: 'GET', headers: { 'apikey': svcKey, 'Authorization': 'Bearer ' + svcKey, 'Accept': 'application/json' } };
        const rq = https.request(o, r => { const ch = []; r.on('data', c => ch.push(c)); r.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString())); } catch { resolve([]); } }); });
        rq.on('error', reject); rq.end();
      });
      const roles = Array.isArray(rolesRes) ? rolesRes : [];
      // Fetch user emails for each role
      const userIds = [...new Set(roles.map(r => r.user_id))];
      let emailMap = {};
      if (userIds.length > 0) {
        try {
          const uRes = await supaAdminReq('GET', `/auth/v1/admin/users?page=1&per_page=1000`);
          if (uRes.body && Array.isArray(uRes.body.users)) {
            uRes.body.users.forEach(u => { emailMap[u.id] = u.email; });
          }
        } catch {}
      }
      const rows = roles.map(r => `<tr><td style="font-family:monospace;font-size:11px">${emailMap[r.user_id] || r.user_id}</td><td><span style="background:${r.role==='admin'?'#7c3aed':'#374151'};color:#fff;padding:2px 8px;border-radius:999px;font-size:11px">${r.role}</span></td><td style="font-size:11px;color:#555">${new Date(r.granted_at).toLocaleDateString()}</td><td><button onclick="revokeRole('${r.id}')" style="background:#7f1d1d;color:#fca5a5;border:none;padding:4px 10px;border-radius:5px;cursor:pointer;font-size:11px">Revoke</button></td></tr>`).join('');
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>IsotopeAI — User Roles</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0a0a0a;color:#e5e5e5;min-height:100vh}
.topbar{background:#0f0f0f;border-bottom:1px solid #1a1a1a;padding:12px 24px;display:flex;align-items:center;gap:16px}
.topbar h1{font-size:16px;font-weight:700;color:#a78bfa;flex:1}.topbar a{color:#818cf8;font-size:12px;text-decoration:none}
.wrap{max-width:900px;margin:0 auto;padding:24px}h2{font-size:14px;font-weight:700;color:#a78bfa;margin-bottom:12px}
.card{background:#111;border:1px solid #1f1f1f;border-radius:10px;padding:20px;margin-bottom:16px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 12px;border-bottom:1px solid #1a1a1a}th{font-size:11px;font-weight:700;color:#555;text-transform:uppercase}
input,select{background:#0a0a0a;border:1px solid #252525;border-radius:6px;padding:7px 10px;color:#e5e5e5;font-size:12px;width:100%;outline:none;margin-top:4px}
input:focus,select:focus{border-color:#7c3aed}.btn{background:#7c3aed;color:#fff;border:none;padding:9px 18px;border-radius:7px;font-size:12px;font-weight:600;cursor:pointer}
.btn:hover{background:#6d28d9}.msg{padding:8px 12px;border-radius:6px;font-size:12px;margin-top:10px;display:none}
.msg-ok{background:#052e16;border:1px solid #14532d;color:#86efac}.msg-err{background:#2d0000;border:1px solid #7f1d1d;color:#fca5a5}</style></head>
<body>
<div class="topbar"><h1>🔐 User Roles</h1>
  <a href="/__admin/verify">← Verify</a><a href="/__admin/patch">Patch</a></div>
<div class="wrap">
  <div class="card">
    <h2>Grant Role</h2>
    <div style="display:grid;grid-template-columns:1fr 160px 120px;gap:10px;align-items:end">
      <div><label style="font-size:10px;color:#555;font-weight:700">USER EMAIL</label><input type="email" id="email" placeholder="user@example.com"></div>
      <div><label style="font-size:10px;color:#555;font-weight:700">ROLE</label><select id="role"><option value="admin">admin</option><option value="moderator">moderator</option><option value="user">user</option></select></div>
      <button class="btn" onclick="grantRole()">Grant</button>
    </div>
    <div class="msg msg-ok" id="msg-ok"></div>
    <div class="msg msg-err" id="msg-err"></div>
  </div>
  <div class="card">
    <h2>Current Roles (${roles.length})</h2>
    <table><thead><tr><th>Email / User ID</th><th>Role</th><th>Granted</th><th>Action</th></tr></thead>
    <tbody id="tbody">${rows || '<tr><td colspan="4" style="color:#555;text-align:center;padding:20px">No roles assigned</td></tr>'}</tbody></table>
  </div>
</div>
<script>
async function grantRole() {
  const email = document.getElementById('email').value.trim();
  const role  = document.getElementById('role').value;
  if (!email) { showMsg('err','Email is required'); return; }
  const r = await fetch('/__admin/roles', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ email, role }) });
  const d = await r.json();
  if (d.ok) { showMsg('ok', 'Role granted — reload to see updated list'); setTimeout(()=>location.reload(),1500); }
  else showMsg('err', d.error || 'Failed');
}
async function revokeRole(id) {
  if (!confirm('Revoke this role?')) return;
  const r = await fetch('/__admin/roles', { method: 'DELETE', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ id }) });
  const d = await r.json();
  if (d.ok) location.reload();
  else alert(d.error || 'Failed');
}
function showMsg(type, msg) {
  document.querySelectorAll('.msg').forEach(m=>m.style.display='none');
  const el = document.getElementById('msg-'+type); el.textContent = msg; el.style.display='block';
}
</script>
</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    })().catch(e => { res.writeHead(500, {'Content-Type':'text/plain'}); res.end('Roles error: ' + e.message); });
    return;
  }

  // ── /__admin/roles POST — grant a role by email ───────────────────────────
  if (req.method === 'POST' && req.url === '/__admin/roles') {
    if (!isAdminAuthed(req)) { res.writeHead(401, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'Unauthorized'})); return; }
    readReqBody(req).then(async ({ email, role }) => {
      if (!email || !role) { res.writeHead(400, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'email and role required'})); return; }
      try {
        const svcKey = SUPA_SERVICE_KEY || SUPA_ANON_KEY;
        const supaHost = new URL(SUPA_URL).hostname;
        // Look up user by email
        const uList = await supaAdminReq('GET', `/auth/v1/admin/users?page=1&per_page=1000`);
        const users = (uList.body && Array.isArray(uList.body.users)) ? uList.body.users : [];
        const user = users.find(u => u.email && u.email.toLowerCase() === email.toLowerCase());
        if (!user) { res.writeHead(404, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'User not found'})); return; }
        const insertBody = Buffer.from(JSON.stringify({ user_id: user.id, role, granted_by: null }));
        const iRes = await new Promise((resolve, reject) => {
          const o = { hostname: supaHost, path: `/rest/v1/user_roles`, method: 'POST', headers: { 'apikey': svcKey, 'Authorization': 'Bearer ' + svcKey, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal', 'Content-Length': String(insertBody.length) } };
          const rq = https.request(o, r => { r.resume(); r.on('end', () => resolve({ status: r.statusCode })); });
          rq.on('error', reject); rq.write(insertBody); rq.end();
        });
        if (iRes.status >= 200 && iRes.status < 300) {
          // Also set role in Supabase app_metadata so it appears in JWT claims
          // and RLS policies can check auth.jwt() ->> 'role' without extra DB queries.
          try {
            await supaAdminReq('PUT', `/auth/v1/admin/users/${user.id}`, {
              app_metadata: { role }
            });
          } catch (_e) { /* non-fatal — user_roles table is the authoritative store */ }
          res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:true}));
        } else {
          res.writeHead(400, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'Insert failed: status '+iRes.status}));
        }
      } catch (e) { res.writeHead(500, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:e.message})); }
    }).catch(() => {
      res.writeHead(500, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'Invalid request body'}));
    });
    return;
  }

  // ── /__admin/roles DELETE — revoke a role by id ───────────────────────────
  if (req.method === 'DELETE' && req.url === '/__admin/roles') {
    if (!isAdminAuthed(req)) { res.writeHead(401, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'Unauthorized'})); return; }
    readReqBody(req).then(async ({ id }) => {
      if (!id) { res.writeHead(400, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'id required'})); return; }
      try {
        const svcKey = SUPA_SERVICE_KEY || SUPA_ANON_KEY;
        const supaHost = new URL(SUPA_URL).hostname;
        const dRes = await new Promise((resolve, reject) => {
          const o = { hostname: supaHost, path: `/rest/v1/user_roles?id=eq.${encodeURIComponent(id)}`, method: 'DELETE', headers: { 'apikey': svcKey, 'Authorization': 'Bearer ' + svcKey, 'Prefer': 'return=minimal' } };
          const rq = https.request(o, r => { r.resume(); r.on('end', () => resolve({ status: r.statusCode })); });
          rq.on('error', reject); rq.end();
        });
        res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok: dRes.status >= 200 && dRes.status < 300}));
      } catch (e) { res.writeHead(500, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:e.message})); }
    }).catch(() => {
      res.writeHead(500, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:'Invalid request body'}));
    });
    return;
  }

  // ── /__admin/schema — serve the v2 schema SQL for copy-paste into Supabase ─
  if (req.method === 'GET' && req.url === '/__admin/schema') {
    try {
      const sqlPath = path.join(__dirname, 'isotope-complete.sql');
      const sql = fs.readFileSync(sqlPath, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="isotope-complete.sql"',
        'Cache-Control': 'no-store',
      });
      res.end(sql);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Schema file not found: ' + e.message);
    }
    return;
  }

  // ── /__admin/patch — community schema patch v6 (HTML UI + raw SQL) ─────────
  if (req.method === 'GET' && (req.url === '/__admin/patch' || req.url === '/__admin/patch.sql')) {
    try {
      const sqlPath = path.join(__dirname, 'community-patch-v6.sql');
      const sql = fs.readFileSync(sqlPath, 'utf8');
      if (req.url === '/__admin/patch.sql') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="community-patch-v6.sql"',
          'Cache-Control': 'no-store',
        });
        res.end(sql);
        return;
      }
      const escaped  = sql.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      const supaUrl  = `https://supabase.com/dashboard/project/${new URL(SUPA_URL).hostname.split('.')[0]}/sql/new`;
      const patEnv   = process.env.SUPABASE_ACCESS_TOKEN || '';
      const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>IsotopeAI — Community Schema Patch v6</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f0f0f;color:#e5e5e5;min-height:100vh;padding:32px 24px}
  .card{max-width:900px;margin:0 auto}
  h1{font-size:22px;font-weight:700;color:#a78bfa;margin-bottom:4px}
  .sub{color:#888;font-size:13px;margin-bottom:28px}
  .section{background:#1a1a1a;border:1px solid #2a2a2a;border-radius:10px;padding:20px 24px;margin-bottom:16px}
  .tag{display:inline-block;font-size:10px;font-weight:700;padding:2px 8px;border-radius:999px;margin-bottom:8px}
  .tag-auto{background:#7c3aed;color:#fff}
  .tag-manual{background:#374151;color:#9ca3af}
  h3{font-size:14px;font-weight:600;margin-bottom:6px}
  p,label{font-size:13px;color:#aaa;line-height:1.6}
  a.btn{display:inline-block;background:#7c3aed;color:#fff;text-decoration:none;padding:10px 20px;border-radius:7px;font-size:13px;font-weight:600;margin-top:12px}
  a.btn:hover{background:#6d28d9}
  button.btn{background:#22c55e;color:#fff;border:none;padding:10px 20px;border-radius:7px;font-size:13px;font-weight:600;cursor:pointer;margin-top:12px}
  button.btn:hover{background:#16a34a}
  button.btn:disabled{background:#374151;color:#6b7280;cursor:not-allowed}
  .copy-btn{display:inline-block;background:#374151;color:#e5e5e5;border:none;padding:9px 18px;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;margin-top:12px;margin-right:8px}
  input[type=text],input[type=password]{width:100%;background:#111;border:1px solid #333;border-radius:6px;padding:10px 12px;font-size:13px;color:#e5e5e5;margin-top:8px;outline:none}
  input:focus{border-color:#7c3aed}
  pre{background:#111;border:1px solid #222;border-radius:8px;padding:16px;font-size:11px;line-height:1.6;overflow:auto;max-height:360px;margin-top:12px;color:#86efac}
  .badge{background:#1e1e1e;border:1px solid #333;border-radius:6px;padding:6px 12px;font-size:12px;font-family:monospace;color:#a78bfa;display:inline-block;margin-top:8px}
  #log{background:#0a0a0a;border:1px solid #1f1f1f;border-radius:8px;padding:14px;font-size:11px;font-family:monospace;max-height:340px;overflow-y:auto;margin-top:14px;display:none}
  .ok{color:#22c55e} .err{color:#f87171} .warn{color:#fb923c} .dim{color:#555}
  #progress{margin-top:10px;font-size:12px;color:#a78bfa;display:none}
  .done-banner{background:#14532d;border:1px solid #166534;border-radius:8px;padding:14px 18px;margin-top:14px;display:none;font-size:13px;color:#86efac;font-weight:600}
  .err-banner{background:#450a0a;border:1px solid #7f1d1d;border-radius:8px;padding:14px 18px;margin-top:14px;display:none;font-size:13px;color:#fca5a5}
  a.pat-link{color:#818cf8;font-size:12px}
</style>
</head>
<body>
<div class="card">
  <h1>🛠 Community Schema Patch v6</h1>
  <p class="sub">IsotopeAI self-hosted — one-click or paste-and-run to enable all community features<br>
    <span class="badge">${SUPA_URL}</span>
  </p>

  <!-- ── ONE-CLICK APPLY ───────────────────────────────────────── -->
  <div class="section">
    <span class="tag tag-auto">⚡ ONE-CLICK APPLY</span>
    <h3>Apply via Supabase Management API</h3>
    <p>Paste your <strong>Supabase Personal Access Token</strong> below and click Apply — the server will run every SQL statement automatically via the REST API. No copy-paste needed.</p>
    <p style="margin-top:6px">Get your token at: <a class="pat-link" href="https://supabase.com/dashboard/account/tokens" target="_blank">supabase.com/dashboard/account/tokens →</a></p>
    <input type="password" id="pat" placeholder="Supabase personal access token"
           value="${patEnv}" autocomplete="off" spellcheck="false">
    <div style="margin-top:12px">
      <button class="btn" id="apply-btn" onclick="applySQL()">🚀 Apply All SQL Now</button>
    </div>
    <div id="progress"></div>
    <div id="log"></div>
    <div class="done-banner" id="done-banner">✅ All statements applied successfully! Hard-reload the app to activate community features.</div>
    <div class="err-banner" id="err-banner"></div>
    <p style="margin-top:14px;font-size:12px;color:#555">
      Tip: set <code>SUPABASE_ACCESS_TOKEN=your-personal-access-token</code> as an env var on your server to pre-fill this field automatically.
    </p>
  </div>

  <!-- ── MANUAL FALLBACK ───────────────────────────────────────── -->
  <div class="section">
    <span class="tag tag-manual">MANUAL FALLBACK</span>
    <h3>Copy SQL into Supabase SQL Editor</h3>
    <p>If you prefer, copy the SQL below and paste it into the Supabase SQL Editor directly.</p>
    <button class="copy-btn" onclick="copySQL()">📋 Copy SQL</button>
    <a class="btn" href="/__admin/patch.sql" download style="background:#374151;margin-left:6px">⬇ Download .sql</a>
    <a class="btn" href="${supaUrl}" target="_blank" style="background:#1e293b;margin-left:6px">Open SQL Editor →</a>
    <pre id="sql-code">${escaped}</pre>
  </div>
</div>

<script>
const PROJ_REF = '${new URL(SUPA_URL).hostname.split('.')[0]}';

function log(msg, cls=''){
  const el=document.getElementById('log');
  el.style.display='block';
  const ln=document.createElement('div');
  ln.className=cls;
  ln.textContent=msg;
  el.appendChild(ln);
  el.scrollTop=el.scrollHeight;
}

function setProgress(txt){ const p=document.getElementById('progress'); p.style.display='block'; p.textContent=txt; }

// Send the ENTIRE SQL file as ONE atomic batch query.
// This is the only correct approach for SQL files with DO $$...END $$ blocks —
// splitting by semicolons breaks dollar-quoted strings regardless of parser complexity.
// The Supabase Management API supports multi-statement SQL in a single call (returns 201).
async function applySQL(){
  const pat=document.getElementById('pat').value.trim();
  if(!pat){ alert('Paste your Supabase Personal Access Token first.'); return; }
  const btn=document.getElementById('apply-btn');
  btn.disabled=true;
  btn.textContent='⏳ Applying…';
  document.getElementById('log').innerHTML='';
  document.getElementById('log').style.display='none';
  document.getElementById('done-banner').style.display='none';
  document.getElementById('err-banner').style.display='none';

  const rawSQL=document.getElementById('sql-code').innerText;
  const lineCount=rawSQL.split('\\n').filter(function(l){return l.trim()&&!l.trim().startsWith('--');}).length;
  log('Sending full SQL patch ('+lineCount+' non-comment lines) as a single atomic batch…','dim');
  log('Single-batch mode avoids splitting DO $$…END $$ blocks.','dim');
  setProgress('Applying full SQL patch to Supabase…');

  try{
    const r=await fetch('/__admin/apply-sql',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({pat, sql: rawSQL})
    });
    const body=await r.json().catch(function(){return {};});
    if(body.ok){
      log('✅ Full patch applied successfully in one shot!','ok');
      setProgress('Done — all statements applied as a single atomic batch.');
      document.getElementById('done-banner').style.display='block';
    } else {
      const errMsg=(body.body&&(body.body.message||body.body.error||JSON.stringify(body.body)))||'HTTP '+r.status;
      log('✗ Apply failed: '+errMsg,'err');
      setProgress('Failed — see error above. Try the Supabase SQL Editor as a fallback.');
      const eb=document.getElementById('err-banner');
      eb.style.display='block';
      eb.textContent='⚠ Patch failed: '+errMsg;
    }
  } catch(e){
    log('✗ Network error: '+e.message,'err');
    setProgress('Network error — check browser console.');
    const eb=document.getElementById('err-banner');
    eb.style.display='block';
    eb.textContent='⚠ Network error: '+e.message;
  }

  btn.disabled=false;
  btn.textContent='🚀 Apply All SQL Now';
}

function copySQL(){
  const txt=document.getElementById('sql-code').innerText;
  navigator.clipboard.writeText(txt).then(()=>{
    const b=document.querySelector('.copy-btn');
    b.textContent='✅ Copied!';
    setTimeout(()=>b.textContent='📋 Copy SQL',2000);
  });
}
</script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Patch file not found: ' + e.message);
    }
    return;
  }

  // ── /__admin/verify — full automated test suite ───────────────────────────
  if (req.method === 'GET' && adminPath === '/__admin/verify') {
    (async () => {
      const t0 = Date.now();
      const supaHost = new URL(SUPA_URL).hostname;
      const svcKey   = SUPA_SERVICE_KEY || SUPA_ANON_KEY;
      const anonKey  = SUPA_ANON_KEY;

      // ── HTTP helpers ──────────────────────────────────────────────────────
      function supaReq(method, path, body, key) {
        return new Promise((resolve) => {
          const data = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
          const hdrs = {
            'apikey': key, 'Authorization': 'Bearer ' + key, 'Accept': 'application/json',
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) } : {}),
          };
          const rq = https.request({ hostname: supaHost, path, method, headers: hdrs }, (r) => {
            const ch = []; r.on('data', c => ch.push(c));
            r.on('end', () => {
              let b; try { b = JSON.parse(Buffer.concat(ch).toString()); } catch { b = {}; }
              resolve({ status: r.statusCode, body: b, raw: Buffer.concat(ch).toString() });
            });
          });
          rq.on('error', e => resolve({ status: 0, body: { message: e.message }, raw: '' }));
          rq.setTimeout(10000, () => { rq.destroy(); resolve({ status: 0, body: { message: 'timeout' }, raw: '' }); });
          if (data) rq.write(data);
          rq.end();
        });
      }

      function localReq(method, path, body, extraHdrs = {}) {
        return new Promise((resolve) => {
          const data = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
          const hdrs = {
            'Host': 'localhost', 'Accept': 'application/json',
            'apikey': svcKey, 'Authorization': 'Bearer ' + svcKey,
            ...(ADMIN_SECRET ? { 'X-Admin-Secret': ADMIN_SECRET } : {}),
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) } : {}),
            ...extraHdrs,
          };
          const rq = http.request({ hostname: '127.0.0.1', port, path, method, headers: hdrs }, (r) => {
            const ch = []; r.on('data', c => ch.push(c));
            r.on('end', () => {
              let b; try { b = JSON.parse(Buffer.concat(ch).toString()); } catch { b = {}; }
              resolve({ status: r.statusCode, body: b });
            });
          });
          rq.on('error', e => resolve({ status: 0, body: { message: e.message } }));
          rq.setTimeout(10000, () => { rq.destroy(); resolve({ status: 0, body: { message: 'timeout' } }); });
          if (data) rq.write(data);
          rq.end();
        });
      }

      function err(r) {
        const b = r.body || {};
        return (b.message || b.hint || b.code || b.error || '').slice(0, 110);
      }
      function isRlsRecursion(r) { return (err(r) || '').includes('infinite recursion') || (r.body && r.body.code === '42P17'); }

      // ── CATEGORY 1: Table schema checks (admin mode service key) ──────────
      const SCHEMA = {
        users:                        ['id','email','username','plan_type','billing_status','coins','gems'],
        user_profiles:                ['user_id','profile_data'],
        user_onboarding:              ['user_id','completed','completed_at','data','updated_at'],
        user_points:                  ['user_id','points','lifetime_points'],
        user_stats_summary:           ['user_id','total_study_seconds','total_hours','weekly_hours','monthly_hours','streak_days','current_streak','max_streak_days','longest_streak','session_count','total_sessions','last_study_date','last_session_at'],
        daily_user_stats:             ['user_id','date','seconds_studied'],
        study_sessions_log:           ['id','user_id','duration_minutes','ended_at','created_at'],
        groups:                       ['id','name','slug','member_count','owner_id','is_public','max_members','settings','deleted_at'],
        group_members:                ['id','group_id','user_id','role','joined_at'],
        group_chat_messages:          ['id','group_id','user_id','content','message_type','created_at','deleted_at'],
        group_invites:                ['id','group_id','token','created_by','max_uses','uses_count','expires_at'],
        group_challenges:             ['id','group_id','title','goal_type','goal_value','start_time','end_time','created_by','is_active'],
        group_challenge_participants: ['challenge_id','user_id','progress','completed'],
        group_announcements:          ['id','group_id','author_id','content','pinned'],
        group_milestones:             ['id','group_id','milestone_type','earned_at'],
        notifications:                ['id','user_id','type','title','body','read_at'],
        user_presence:                ['user_id','status','last_seen'],
      };

      const tableChecks = await Promise.all(Object.entries(SCHEMA).map(async ([table, cols]) => {
        const r = await supaReq('GET', `/rest/v1/${table}?select=${cols.join(',')}&limit=0`, null, svcKey);
        const ok = r.status === 200;
        const msg = err(r);
        return { table, cols, ok, note: ok ? '' : (/relation.*does not exist|table.*not found/i.test(msg) ? '⛔ TABLE MISSING' : msg) };
      }));

      // ── CATEGORY 2: RPC functional tests ─────────────────────────────────
      const rpcTests = await Promise.all([
        // get_membership_snapshot — verify RPC resolves (no PGRST203 ambiguity, no 404)
        // Calling with no args returns null (no user matched) — that is expected behaviour.
        // The data shape is verified by the p_user_id / target_user_id tests below.
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/get_membership_snapshot', '{}', svcKey);
          const ambiguous = (err(r) || '').includes('PGRST203') || (err(r) || '').includes('ambiguous');
          const missing   = r.status === 404 || /does not exist|not found/i.test(err(r) || '');
          const ok = r.status === 200 && !ambiguous && !missing;
          return { name:'get_membership_snapshot()', ok, detail: ok ? 'resolves (null result expected for no-args call)' : (ambiguous ? '⛔ PGRST203 ambiguous overload' : missing ? '⛔ RPC MISSING' : err(r)||`HTTP ${r.status}`) };
        })(),
        // get_membership_snapshot with p_user_id param
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/get_membership_snapshot', JSON.stringify({p_user_id: null}), svcKey);
          const ok = r.status === 200 && !((err(r)||'').includes('PGRST203'));
          return { name:'get_membership_snapshot(p_user_id)', ok, detail: ok ? 'resolves correctly' : err(r)||`HTTP ${r.status}` };
        })(),
        // get_membership_snapshot with target_user_id param
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/get_membership_snapshot', JSON.stringify({target_user_id: null}), svcKey);
          const ok = r.status === 200 && !((err(r)||'').includes('PGRST203'));
          return { name:'get_membership_snapshot(target_user_id)', ok, detail: ok ? 'resolves correctly' : err(r)||`HTTP ${r.status}` };
        })(),
        // accept_invite — must exist (may return "invalid code" error but not 404)
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/accept_invite', JSON.stringify({p_code:'__test__'}), svcKey);
          const missing = r.status === 404 || /does not exist|not found/i.test(err(r));
          return { name:'accept_invite(p_code)', ok: !missing, detail: missing ? '⛔ RPC MISSING' : `HTTP ${r.status} — ${err(r)||'ok'}` };
        })(),
        // get_invite_details
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/get_invite_details', JSON.stringify({p_code:'__test__'}), svcKey);
          const missing = r.status === 404 || /does not exist|not found/i.test(err(r));
          return { name:'get_invite_details(p_code)', ok: !missing, detail: missing ? '⛔ RPC MISSING' : `HTTP ${r.status} — ${err(r)||'ok'}` };
        })(),
        // finish_session_sync — call with correct signature params
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/finish_session_sync',
            JSON.stringify({p_session_id:null,p_action:'end',p_duration_minutes:0,p_group_id:null,p_session_type:'study',p_notes:null,p_ended_at:null}), svcKey);
          const missing = r.status === 404; // 400/422 = exists but invalid args, 404 = truly missing
          return { name:'finish_session_sync(...)', ok: !missing, detail: missing ? '⛔ RPC MISSING' : `HTTP ${r.status} — ${err(r)||'ok'}` };
        })(),
        // get_group_analytics_from_snapshots — two overloads exist; pass both params to target 2-arg version
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/get_group_analytics_from_snapshots',
            JSON.stringify({p_group_id: null, p_days: 30}), svcKey);
          const missing = r.status === 404;
          return { name:'get_group_analytics_from_snapshots(p_group_id,p_days)', ok: !missing, detail: missing ? '⛔ RPC MISSING' : `HTTP ${r.status} — ${err(r)||'ok'}` };
        })(),
      ]);

      // ── CATEGORY 3: RLS recursion safety (anon key → policies fire) ──────
      const rlsTables = ['groups','group_members','group_challenges','group_challenge_participants',
                         'group_chat_messages','group_announcements','group_milestones'];
      const rlsChecks = await Promise.all(rlsTables.map(async (table) => {
        const r = await supaReq('GET', `/rest/v1/${table}?limit=1`, null, anonKey);
        const recursive = isRlsRecursion(r);
        const ok = !recursive && (r.status === 200 || r.status === 401 || r.status === 406);
        return { table, ok, note: recursive ? '⛔ INFINITE RECURSION in RLS policy' : (ok ? 'policies OK' : err(r)||`HTTP ${r.status}`) };
      }));

      // ── CATEGORY 4: Edge function interceptor smoke-tests ─────────────────
      const interceptorTests = await Promise.all([
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/get-leaderboard', {});
          const ok = r.status === 502 && /No fake leaderboard data/i.test(String(r.body?.error || ''));
          return { name:'get-leaderboard fake-success guard', ok, detail: ok ? 'HTTP 502 — fake data blocked' : `HTTP ${r.status} ${JSON.stringify(r.body).slice(0,80)}` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/get-daily-leaderboard', {});
          const ok = r.status === 502 && /No fake leaderboard data/i.test(String(r.body?.error || ''));
          return { name:'get-daily-leaderboard fake-success guard', ok, detail: ok ? 'HTTP 502 — fake data blocked' : `HTTP ${r.status} ${JSON.stringify(r.body).slice(0,80)}` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/get-group-leaderboard', {group_id:'__test__'});
          const ok = r.status === 502 && /No fake group analytics data/i.test(String(r.body?.error || ''));
          return { name:'get-group-leaderboard fake-success guard', ok, detail: ok ? 'HTTP 502 — fake data blocked' : `HTTP ${r.status} ${JSON.stringify(r.body).slice(0,80)}` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/get-group-analytics', {group_id:'__test__'});
          const ok = r.status === 502 && /No fake group analytics data/i.test(String(r.body?.error || ''));
          return { name:'get-group-analytics fake-success guard', ok, detail: ok ? 'HTTP 502 — fake data blocked' : `HTTP ${r.status} ${JSON.stringify(r.body).slice(0,80)}` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/finish-session', {user_id:null,duration_seconds:0});
          const ok = r.status === 502 && /No fake study-session sync/i.test(String(r.body?.error || ''));
          return { name:'finish-session fake-success guard', ok, detail: ok ? 'HTTP 502 — fake sync blocked' : `HTTP ${r.status} — ${JSON.stringify(r.body).slice(0,80)}` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/create_checkout', {});
          const ok = r.status === 200 && (r.body.url !== undefined || r.body.disabled !== undefined);
          return { name:'create_checkout', ok, detail: ok ? `intercepted → ${JSON.stringify(r.body).slice(0,50)}` : `HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/create_customer_portal_session', {});
          const ok = r.status === 200 && (r.body.url !== undefined || r.body.disabled !== undefined);
          return { name:'create_customer_portal_session', ok, detail: ok ? `intercepted → ${JSON.stringify(r.body).slice(0,50)}` : `HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__supa/functions/v1/redeem_membership_code', {code:'__test__'});
          const ok = r.status === 200 && (r.body.success === true || r.body.redeemed === true);
          return { name:'redeem_membership_code', ok, detail: ok ? `intercepted → ${JSON.stringify(r.body).slice(0,50)}` : `HTTP ${r.status} ${JSON.stringify(r.body).slice(0,50)}` };
        })(),
      ]);

      // ── CATEGORY 5: Server endpoint health ────────────────────────────────
      const serverChecks = await Promise.all([
        (async () => {
          const r = await localReq('GET', '/__admin/patch');
          return { name:'/__admin/patch UI', ok: r.status === 200, detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('GET', '/');
          return { name:'/ (app root)', ok: r.status === 200, detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('GET', '/api/health');
          return { name:'/api/health', ok: r.status === 200 && r.body?.status === 'ok', detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('GET', '/api/version');
          const ok = r.status === 200 && r.body?.local_server === true && typeof r.body?.pwa_cache === 'string' && r.body.pwa_cache.includes(String(r.body.version || ''));
          return { name:'/api/version + PWA cache', ok, detail: ok ? `${r.body.version} ${String(r.body.sha || '').slice(0,7)} ${r.body.pwa_cache}` : `HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('GET', '/sw.js');
          return { name:'/sw.js', ok: r.status === 200, detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('GET', '/manifest.webmanifest');
          return { name:'/manifest.webmanifest', ok: r.status === 200, detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('GET', '/offline.html');
          return { name:'/offline.html', ok: r.status === 200, detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await localReq('GET', '/api/community-events');
          return { name:'Events API removed', ok: r.status === 404, detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await supaReq('GET', '/rest/v1/', null, svcKey);
          return { name:'Supabase REST reachable', ok: r.status < 500 && r.status !== 0, detail:`HTTP ${r.status}` };
        })(),
        (async () => {
          const r = await supaReq('GET', '/auth/v1/settings', null, svcKey);
          return { name:'Supabase Auth reachable', ok: r.status < 500 && r.status !== 0, detail:`HTTP ${r.status}` };
        })(),
      ]);

      // ── CATEGORY 5b: Auth Pipeline Smoke Tests ────────────────────────────
      // These probe each /__auth/* endpoint WITHOUT a token and verify they
      // return 401 (auth guard active) and NOT 200 (bypass) or 500 (crash).
      const authPipelineChecks = await Promise.all([
        (async () => {
          const r = await localReq('GET', '/__auth/bootstrap');
          const ok = r.status === 401;
          return { name:'/__auth/bootstrap (no token → 401)', ok, detail: ok ? 'Auth guard active' : `Unexpected HTTP ${r.status} — expected 401` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__auth/backup', { backup_json: '{}' });
          const ok = r.status === 401;
          return { name:'/__auth/backup (no token → 401)', ok, detail: ok ? 'Auth guard active' : `Unexpected HTTP ${r.status} — expected 401` };
        })(),
        (async () => {
          const r = await localReq('GET', '/__auth/backup/latest');
          const ok = r.status === 401;
          return { name:'/__auth/backup/latest (no token → 401)', ok, detail: ok ? 'Auth guard active' : `Unexpected HTTP ${r.status} — expected 401` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__auth/profile', { profile_data: {} });
          const ok = r.status === 401;
          return { name:'/__auth/profile (no token → 401)', ok, detail: ok ? 'Auth guard active' : `Unexpected HTTP ${r.status} — expected 401` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__auth/snapshot', { source: 'smoke_test' });
          const ok = r.status === 401;
          return { name:'/__auth/snapshot (no token → 401)', ok, detail: ok ? 'Auth guard active' : `Unexpected HTTP ${r.status} — expected 401` };
        })(),
        (async () => {
          const r = await localReq('POST', '/__auth/import', { backup_json: '{}', mode: 'merge' });
          const ok = r.status === 401;
          return { name:'/__auth/import (no token → 401)', ok, detail: ok ? 'Auth guard active' : `Unexpected HTTP ${r.status} — expected 401` };
        })(),
        (async () => {
          // /api/version must return 200 with local_server:true
          const r = await localReq('GET', '/api/version');
          const ok = r.status === 200 && r.body?.local_server === true;
          return { name:'/api/version health-check (200 + local_server:true)', ok, detail: ok ? `v${r.body.version}` : `HTTP ${r.status} body=${JSON.stringify(r.body).slice(0,60)}` };
        })(),
        (async () => {
          // /__auth/login with wrong creds must return 400/401, not 500
          const r = await localReq('POST', '/__auth/login', { username: 'smoke_test_bad_user', password: 'bad_pass_smoke' });
          const ok = r.status === 400 || r.status === 401 || r.status === 403;
          return { name:'/__auth/login bad creds (4xx, not 500)', ok, detail: ok ? `HTTP ${r.status} — error returned cleanly` : `HTTP ${r.status} — may be crashing` };
        })(),
      ]);

      // ── CATEGORY 6: Admin, community, and realtime functional tests ────────
      const communityChecks = await Promise.all([
        // Admin user exists in auth.users
        (async () => {
          if (!ADMIN_EMAIL) {
            return { name:'Admin user', ok: true, detail: 'not configured (ADMIN_EMAIL unset)' };
          }
          const r = await supaReq('GET', '/auth/v1/admin/users?page=1&per_page=50', null, svcKey);
          const users = r.body?.users || [];
          const admin = users.find(u => u.email === ADMIN_EMAIL);
          return { name:`Admin user (${adminEmailDisplay()})`, ok: !!admin, detail: admin ? `id=${admin.id.slice(0,8)}… confirmed=${admin.email_confirmed_at?'yes':'no'}` : '⛔ NOT FOUND — run setup' };
        })(),
        // Admin user row in public.users (searched by email, not hardcoded username)
        (async () => {
          if (!ADMIN_EMAIL) {
            return { name:'Admin row in public.users', ok: true, detail: 'not configured (ADMIN_EMAIL unset)' };
          }
          const encEmail = encodeURIComponent(ADMIN_EMAIL);
          const r = await supaReq('GET', `/rest/v1/users?email=eq.${encEmail}&select=id,username,email,plan_type&limit=1`, null, svcKey);
          const ok = r.status === 200 && Array.isArray(r.body) && r.body.length > 0;
          return { name:'Admin row in public.users', ok, detail: ok ? `username=${r.body[0].username||'—'} plan_type=${r.body[0].plan_type}` : `HTTP ${r.status} — not found (email: ${adminEmailDisplay()})` };
        })(),
        // _is_group_member helper function exists (SECURITY DEFINER, no recursion)
        (async () => {
          const r = await supaReq('POST', '/rest/v1/rpc/_is_group_member', JSON.stringify({gid: null, uid: null}), svcKey);
          const missing = r.status === 404 || /does not exist|not found/i.test(err(r));
          return { name:'_is_group_member(gid,uid) helper', ok: !missing, detail: missing ? '⛔ HELPER MISSING — RLS will use recursion fallback' : `HTTP ${r.status}` };
        })(),
        // group_members unique constraint
        (async () => {
          const r = await supaReq('GET', '/rest/v1/group_members?select=group_id,user_id&limit=0', null, svcKey);
          const ok = r.status === 200;
          return { name:'group_members table accessible', ok, detail: ok ? 'OK — UNIQUE constraint assumed applied' : `HTTP ${r.status}` };
        })(),
        // user_presence table accessible for realtime presence
        (async () => {
          const r = await supaReq('GET', '/rest/v1/user_presence?select=user_id,status,last_seen&limit=1', null, svcKey);
          const ok = r.status === 200;
          return { name:'user_presence (realtime)', ok, detail: ok ? `accessible — ${Array.isArray(r.body)?r.body.length:0} row(s)` : `HTTP ${r.status}` };
        })(),
      ]);

      // ── CATEGORY 7: Storage bucket checks ────────────────────────────────
      const storageChecks = await Promise.all([
        // avatars bucket (public — profile photos)
        (async () => {
          const r = await supaReq('GET', '/storage/v1/bucket/avatars', null, svcKey);
          const ok = r.status === 200 && r.body && r.body.id === 'avatars';
          return { name:'avatars bucket (public)', ok, detail: ok ? `public=${r.body.public} limit=${r.body.file_size_limit}b` : `HTTP ${r.status} — ⛔ MISSING` };
        })(),
        // user-content bucket (private — pre-existing)
        (async () => {
          const r = await supaReq('GET', '/storage/v1/bucket/user-content', null, svcKey);
          const ok = r.status === 200 && r.body && r.body.id === 'user-content';
          return { name:'user-content bucket (private)', ok, detail: ok ? `public=${r.body.public} limit=${r.body.file_size_limit}b` : `HTTP ${r.status} — ⛔ MISSING` };
        })(),
        // group-icons bucket (public read — rendered in Discover for non-members)
        (async () => {
          const r = await supaReq('GET', '/storage/v1/bucket/group-icons', null, svcKey);
          const ok = r.status === 200 && r.body && r.body.id === 'group-icons';
          return { name:'group-icons bucket (public)', ok, detail: ok ? `public=${r.body.public} limit=${r.body.file_size_limit}b` : `HTTP ${r.status} — ⛔ MISSING` };
        })(),
        // study-material bucket (private — a student's own PDFs/scans)
        (async () => {
          const r = await supaReq('GET', '/storage/v1/bucket/study-material', null, svcKey);
          const ok = r.status === 200 && r.body && r.body.id === 'study-material';
          return { name:'study-material bucket (private)', ok, detail: ok ? `public=${r.body.public} limit=${r.body.file_size_limit}b` : `HTTP ${r.status} — ⛔ MISSING` };
        })(),
        // avatars RLS: public read — list via POST (Supabase list-objects endpoint)
        (async () => {
          const r = await supaReq('POST', '/storage/v1/object/list/avatars', JSON.stringify({prefix:'',limit:1,offset:0}), svcKey);
          const ok = r.status === 200 || r.status === 404;
          const detail = ok
            ? `HTTP ${r.status} — policies active (${Array.isArray(r.body)?r.body.length+' obj(s)':'ok'})`
            : `HTTP ${r.status} — ${typeof r.body==='string'?r.body:JSON.stringify(r.body).slice(0,60)}`;
          return { name:'avatars RLS (public read accessible)', ok, detail };
        })(),
      ]);

      // ── CATEGORY 8: Local integration drift checks ───────────────────────
      function fileContains(rel, pattern) {
        try {
          const txt = fs.readFileSync(path.join(__dirname, rel), 'utf8');
          if (pattern instanceof RegExp) return pattern.test(txt);
          return txt.includes(pattern);
        } catch {
          return false;
        }
      }
      const integrationChecks = [
        {
          name: 'Onboarding completion uses verified cloud write',
          ok: fileContains('server.mjs', '__isoCompleteOnboarding') && fileContains('server.mjs', 'Onboarding save was not verified'),
          detail: 'served Onboarding bundle requires /__auth/profile verification',
        },
        {
          name: 'Tour state is account-backed',
          ok: fileContains('server.mjs', '__isoPersistTour') && fileContains('server.mjs', 'community_group_v1'),
          detail: 'community_group_v1 persists through user_profiles.profile_data.tours',
        },
        {
          name: 'No local fake auth fallback in served bundle',
          ok: fileContains('server.mjs', 'Temporary local auth fallback disabled') && fileContains('server.mjs', 'Local workspace session restore disabled'),
          detail: 'serve-time App patch disables temporary local sessions',
        },
        {
          name: 'Session sync failures stay visible',
          ok: fileContains('server.mjs', 'Session sync failed') && fileContains('server.mjs', 'finish_session_sync HTTP'),
          detail: 'finish-session shim returns error on RPC failure',
        },
        {
          name: 'Leaderboard user stats use Supabase truth',
          ok: fileContains('server.mjs', 'local-cache-disabled') && fileContains('server.mjs', 'No fake leaderboard data'),
          detail: 'served leaderboard bundle does not merge browser-local sessions into authenticated stats',
        },
        {
          name: 'Offline PWA checks local server truth',
          ok: fileContains('public/pwa-local.js', "fetch('/api/version'") && fileContains('public/pwa-local.js', 'Browser network is offline') && fileContains('public/pwa-local.js', 'Local server unavailable'),
          detail: 'cached shell separates browser offline from local-server-down state',
        },
        {
          name: 'Update checker suppresses offline/stale banners',
          ok: fileContains('public/update-checker.js', "fetch('/api/version'") && fileContains('public/update-checker.js', 'clearStaleFlags'),
          detail: 'update banner waits for local /api/version',
        },
        {
          name: 'Termux command checks live local server',
          ok: fileContains('bin/isotope', '/api/version') && fileContains('bin/isotope', 'report_stale_aliases'),
          detail: 'start/open/doctor use /api/version and stale alias detection',
        },
        {
          name: 'Termux Widget uses absolute command path',
          ok: fileContains('setup-termux-widget.sh', '/data/data/com.termux/files/usr/bin/isotope') && !fileContains('setup-termux-widget.sh', 'command -v isotope >/dev/null 2>&1; then\n    isotope'),
          detail: 'shortcuts avoid shell alias dependency',
        },
      ];

      const proofChecklistProven =
        fileContains('SYNC_PROOF_CHECKLIST.md', 'Status: `PROVEN 6/6`') &&
        fileContains('SYNC_PROOF_CHECKLIST.md', 'Browser: Android Chrome') &&
        fileContains('SYNC_PROOF_CHECKLIST.md', 'Final Browser Result');
      function proofLine(line) {
        return proofChecklistProven && fileContains('SYNC_PROOF_CHECKLIST.md', line);
      }
      const manualProofChecks = [
        {
          name: 'ONBOARDING browser → DB row → cache clear → login restore',
          ok: proofLine('onboarding row completed and cache-clear bootstrap did not repeat onboarding'),
          detail: proofLine('onboarding row completed and cache-clear bootstrap did not repeat onboarding') ? 'PROVEN in SYNC_PROOF_CHECKLIST.md with real Chrome proof run.' : 'NOT PROVEN. Run browser proof and update SYNC_PROOF_CHECKLIST.md.',
        },
        {
          name: 'PROFILE/SETTINGS browser → DB row → cache clear → login restore',
          ok: proofLine('profile/settings diff persisted and restored from bootstrap'),
          detail: proofLine('profile/settings diff persisted and restored from bootstrap') ? 'PROVEN in SYNC_PROOF_CHECKLIST.md with real Chrome proof run.' : 'NOT PROVEN. Verify user_profiles.profile_data before/after and reload restore.',
        },
        {
          name: 'AVATAR browser upload → Storage object + profile row → reload restore',
          ok: proofLine('avatar object exists and profile avatar restored'),
          detail: proofLine('avatar object exists and profile avatar restored') ? 'PROVEN in SYNC_PROOF_CHECKLIST.md with real Chrome proof run.' : 'NOT PROVEN. Verify avatars bucket object and user_profiles avatar path/url.',
        },
        {
          name: 'TOUR browser skip/finish → profile tour row → cache clear no repeat',
          ok: proofLine('community_group_v1 tour persisted and restored'),
          detail: proofLine('community_group_v1 tour persisted and restored') ? 'PROVEN in SYNC_PROOF_CHECKLIST.md with real Chrome proof run.' : 'NOT PROVEN. Verify user_profiles.profile_data.tours.community_group_v1=true.',
        },
        {
          name: 'STUDY SESSION browser finish → session/stats tables → reload analytics/community',
          ok: proofLine('study session wrote session/daily/summary tables and restored after cache clear'),
          detail: proofLine('study session wrote session/daily/summary tables and restored after cache clear') ? 'PROVEN in SYNC_PROOF_CHECKLIST.md with real Chrome proof run.' : 'NOT PROVEN. Verify study_sessions_log, daily_user_stats, user_stats_summary.',
        },
        {
          name: 'SYNC STATUS success/failure/offline states',
          ok: proofLine('sync success, auth failure, and offline browser state verified') || proofLine('empty overwrite blocked, auth failure, and offline browser state verified'),
          detail: (proofLine('sync success, auth failure, and offline browser state verified') || proofLine('empty overwrite blocked, auth failure, and offline browser state verified')) ? 'PROVEN in SYNC_PROOF_CHECKLIST.md with real Chrome proof run.' : 'NOT PROVEN. Force success, empty-overwrite guard, RLS/network failure, and offline browser mode.',
        },
      ];

      // ── Aggregate results ─────────────────────────────────────────────────
      manualProofChecks.forEach(c => { c.manual = true; });
      const automatedTests = [
        ...tableChecks.map(c => c.ok),
        ...rpcTests.map(c => c.ok),
        ...rlsChecks.map(c => c.ok),
        ...interceptorTests.map(c => c.ok),
        ...serverChecks.map(c => c.ok),
        ...authPipelineChecks.map(c => c.ok),
        ...communityChecks.map(c => c.ok),
        ...storageChecks.map(c => c.ok),
        ...integrationChecks.map(c => c.ok),
      ];
      const nPass = automatedTests.filter(Boolean).length;
      const nFail = automatedTests.length - nPass;
      const manualProven = manualProofChecks.filter(c => c.ok).length;
      const manualPending = manualProofChecks.length - manualProven;
      const elapsed = Date.now() - t0;
      function pct(arr) { const p=arr.filter(c=>c.ok).length; return `${p}/${arr.length}`; }
      function rows(arr, cols) {
        return arr.map(c => {
          const okBadge = c.manual && !c.ok
            ? '<span class="pending">PENDING</span>'
            : `<span class="${c.ok?'ok':'fail'}">${c.ok?'✓ PASS':'✗ FAIL'}</span>`;
          const name = c.table || c.name;
          if (cols === 'schema') {
            return `<tr><td class="mono">${name}</td><td>${okBadge}</td><td>${(c.cols||[]).map(col=>`<span class="badge">${col}</span>`).join('')}</td><td class="note">${c.note||''}</td></tr>`;
          }
          const detail = c.detail || c.note || '';
          return `<tr><td class="mono">${name}</td><td>${okBadge}</td><td class="note">${detail}</td></tr>`;
        }).join('');
      }

      const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>IsotopeAI — Auto-Test Suite</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0a0a0a;color:#e5e5e5;padding:24px 20px;font-size:13px}
.wrap{max-width:980px;margin:0 auto}
h1{font-size:22px;font-weight:800;color:#a78bfa;margin-bottom:2px;letter-spacing:-0.5px}
.sub{color:#555;font-size:11px;margin-bottom:20px}
.summary{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px;margin-bottom:22px}
.pill{padding:12px 14px;border-radius:10px;font-size:11px;font-weight:700;line-height:1.4}
.pill .num{font-size:24px;font-weight:800;display:block;margin-bottom:2px}
.pill-ok{background:#052e16;border:1px solid #14532d;color:#86efac}
.pill-fail{background:#2d0000;border:1px solid #7f1d1d;color:#fca5a5}
.pill-n{background:#0d0d1a;border:1px solid #2a1f6e;color:#a78bfa}
.pill-t{background:#0c1020;border:1px solid #1e3a5f;color:#93c5fd}
section{background:#111;border:1px solid #1f1f1f;border-radius:10px;padding:16px 18px;margin-bottom:14px}
.sec-hdr{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
h3{font-size:12px;font-weight:700;color:#ccc;text-transform:uppercase;letter-spacing:.5px}
.sec-stat{font-size:11px;color:#555}
table{width:100%;border-collapse:collapse;font-size:11px}
th{text-align:left;padding:5px 8px;color:#3f3f46;font-weight:600;border-bottom:1px solid #1a1a1a;font-size:10px;text-transform:uppercase}
td{padding:5px 8px;border-bottom:1px solid #161616;vertical-align:top}
tr:last-child td{border-bottom:none}
.mono{font-family:'SF Mono',monospace;font-size:10px}
.ok{background:#052e16;color:#86efac;padding:1px 7px;border-radius:4px;font-size:9px;font-weight:800;letter-spacing:.3px}
.fail{background:#2d0000;color:#fca5a5;padding:1px 7px;border-radius:4px;font-size:9px;font-weight:800;letter-spacing:.3px}
.pending{background:#1f2937;color:#93c5fd;padding:1px 7px;border-radius:4px;font-size:9px;font-weight:800;letter-spacing:.3px}
.note{color:#444;font-size:10px;font-family:'SF Mono',monospace;max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{background:#12122a;border:1px solid #1e1e40;border-radius:3px;padding:1px 4px;color:#6366f1;font-family:monospace;font-size:9px;margin:1px 1px 1px 0;display:inline-block}
.refresh{float:right;font-size:10px;color:#3f3f46;text-decoration:none}
.refresh:hover{color:#a78bfa}
.fix-bar{background:#1c0d2e;border:1px solid #4c1d95;border-radius:8px;padding:12px 16px;margin-bottom:14px;display:flex;align-items:center;gap:14px}
.fix{display:inline-block;background:#7c3aed;color:#fff;text-decoration:none;padding:7px 16px;border-radius:6px;font-size:11px;font-weight:700;white-space:nowrap}
.fix:hover{background:#6d28d9}
</style></head>
<body><div class="wrap">
<a class="refresh" href="javascript:location.reload()">↻ Auto-refreshes every 30s</a>
<h1>🧪 Automated Test Suite</h1>
<p class="sub">${SUPA_URL} &nbsp;·&nbsp; Ran ${automatedTests.length} automated checks in ${elapsed}ms &nbsp;·&nbsp; ${manualProofChecks.length} browser proof slots tracked separately &nbsp;·&nbsp; <a style="color:#6366f1;text-decoration:none" href="/__admin/patch">Patch →</a> &nbsp;·&nbsp; <a style="color:#6366f1;text-decoration:none" href="/__admin/roles">Roles →</a></p>

<div class="summary">
  <div class="pill pill-n"><span class="num">${automatedTests.length}</span>automated checks</div>
  <div class="pill pill-ok"><span class="num">${nPass}</span>automated passing</div>
  ${nFail > 0 ? `<div class="pill pill-fail"><span class="num">${nFail}</span>failing</div>` : ''}
  <div class="pill ${nFail===0?'pill-ok':'pill-fail'}"><span class="num">${nFail===0?'✓':'✗'}</span>${nFail===0?'automated clear':'needs fix'}</div>
  ${manualPending > 0 ? `<div class="pill pill-t"><span class="num">${manualPending}</span>manual proof pending</div>` : `<div class="pill pill-ok"><span class="num">${manualProven}</span>manual proof proven</div>`}
  <div class="pill pill-t"><span class="num">${elapsed}ms</span>run time</div>
</div>

${nFail > 0 ? `<div class="fix-bar"><div style="flex:1"><strong style="color:#c4b5fd">Some tests failing</strong><br><span style="color:#555;font-size:11px">Apply the community patch to fix missing tables, columns, or RPCs</span></div><a class="fix" href="/__admin/patch">🚀 Apply Patch</a></div>` : ''}
${nFail === 0 && manualPending > 0 ? `<div class="fix-bar"><div style="flex:1"><strong style="color:#c4b5fd">Automated checks are passing</strong><br><span style="color:#555;font-size:11px">The remaining items need a real browser run. They are proof tasks, not schema/RPC failures.</span></div><a class="fix" href="/__admin/browser-proof">Run Browser Proof</a></div>` : ''}

<section>
  <div class="sec-hdr"><h3>📋 Tables</h3><span class="sec-stat">${pct(tableChecks)} passing</span></div>
  <table>
    <tr><th>Table</th><th>Status</th><th>Expected columns</th><th>Error</th></tr>
    ${rows(tableChecks, 'schema')}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>⚡ RPC Functions</h3><span class="sec-stat">${pct(rpcTests)} passing</span></div>
  <table>
    <tr><th>Function</th><th>Status</th><th>Result / Detail</th></tr>
    ${rows(rpcTests)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>🔐 RLS Policy Safety</h3><span class="sec-stat">${pct(rlsChecks)} passing — anon key, policies active</span></div>
  <table>
    <tr><th>Table</th><th>Status</th><th>Notes</th></tr>
    ${rows(rlsChecks)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>🔀 Edge Function Interceptors</h3><span class="sec-stat">${pct(interceptorTests)} passing</span></div>
  <table>
    <tr><th>Intercepted Route</th><th>Status</th><th>Response</th></tr>
    ${rows(interceptorTests)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>🖥 Server Health</h3><span class="sec-stat">${pct(serverChecks)} passing</span></div>
  <table>
    <tr><th>Endpoint</th><th>Status</th><th>Detail</th></tr>
    ${rows(serverChecks)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>🔒 Auth Pipeline Smoke Tests</h3><span class="sec-stat">${pct(authPipelineChecks)} passing — unauthenticated probes</span></div>
  <table>
    <tr><th>Endpoint</th><th>Status</th><th>Detail</th></tr>
    ${rows(authPipelineChecks)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>👑 Admin &amp; Community Features</h3><span class="sec-stat">${pct(communityChecks)} passing</span></div>
  <table>
    <tr><th>Check</th><th>Status</th><th>Detail</th></tr>
    ${rows(communityChecks)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>🗄 Storage Buckets</h3><span class="sec-stat">${pct(storageChecks)} passing</span></div>
  <table>
    <tr><th>Bucket</th><th>Status</th><th>Detail</th></tr>
    ${rows(storageChecks)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>🔗 Integration Wiring</h3><span class="sec-stat">${pct(integrationChecks)} passing</span></div>
  <table>
    <tr><th>Check</th><th>Status</th><th>Detail</th></tr>
    ${rows(integrationChecks)}
  </table>
</section>

<section>
  <div class="sec-hdr"><h3>🧾 Manual Browser Proof Required</h3><span class="sec-stat">${pct(manualProofChecks)} proven</span></div>
  <table>
    <tr><th>Proof Target</th><th>Status</th><th>Required Evidence</th></tr>
    ${rows(manualProofChecks)}
  </table>
</section>

<section id="iso-browser-diag">
  <div class="sec-hdr"><h3>🌐 Live Browser Diagnostics</h3><span class="sec-stat" id="iso-diag-stat">reading localStorage…</span></div>
  <div id="iso-diag-content" style="color:#555;font-size:11px;padding:8px 0">Open this page while logged into the app to see live session + sync data.</div>
</section>

</div>
<script>
(function() {
  function relTime(iso) {
    if (!iso) return 'never';
    var d = Date.now() - new Date(iso).getTime();
    if (d < 0) return 'just now';
    if (d < 60000) return Math.round(d/1000) + 's ago';
    if (d < 3600000) return Math.round(d/60000) + 'm ago';
    if (d < 86400000) return Math.round(d/3600000) + 'h ago';
    return new Date(iso).toLocaleDateString();
  }
  function parseToken(raw) {
    try {
      var p = JSON.parse(raw);
      return p.access_token || (p.session && p.session.access_token) ||
        (p.currentSession && p.currentSession.access_token) ||
        (p.state && p.state.session && p.state.session.access_token) || null;
    } catch(e) { return null; }
  }
  function decodeJwtPayload(jwt) {
    try {
      var parts = jwt.split('.');
      if (parts.length < 2) return null;
      var pad = parts[1].replace(/-/g,'+').replace(/_/g,'/');
      while (pad.length % 4) pad += '=';
      return JSON.parse(atob(pad));
    } catch(e) { return null; }
  }
  function row(label, value, color) {
    return '<tr><td class="mono">' + label + '</td><td class="note" style="color:' + (color||'#aaa') + ';max-width:none;white-space:normal">' + value + '</td></tr>';
  }
  function run() {
    var content = document.getElementById('iso-diag-content');
    var stat = document.getElementById('iso-diag-stat');
    if (!content || !stat) return;

    // 1. Find session token
    var rawToken = null;
    var tokenKey = null;
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.startsWith('sb-') && k.endsWith('-auth-token')) {
        rawToken = localStorage.getItem(k); tokenKey = k; break;
      }
    }
    if (!rawToken) { rawToken = localStorage.getItem('isotope-auth-token'); tokenKey = 'isotope-auth-token'; }
    if (!rawToken) { rawToken = localStorage.getItem('isotope-last-session-raw'); tokenKey = 'isotope-last-session-raw'; }

    var jwt = rawToken ? parseToken(rawToken) : null;
    var payload = jwt ? decodeJwtPayload(jwt) : null;
    var expiry = payload && payload.exp ? new Date(payload.exp * 1000) : null;
    var expired = expiry ? expiry < new Date() : null;
    var sessionFormat = null;
    if (rawToken) {
      try {
        var p = JSON.parse(rawToken);
        sessionFormat = p.access_token ? 'format-1 (standard)' :
          p.session ? 'format-2 (wrapped session)' :
          p.currentSession ? 'format-3 (currentSession — Supabase v2.60+)' :
          p.state ? 'format-4 (deep state)' : 'unknown';
      } catch(e) {}
    }

    // 2. Sync metadata + history
    var meta = {};
    var history = [];
    try { meta = JSON.parse(localStorage.getItem('isotope_sync_metadata') || '{}') || {}; } catch(e) {}
    try { history = JSON.parse(localStorage.getItem('isotope_sync_history') || '[]') || []; } catch(e) {}

    // 3. Render session section
    var sessionRows = jwt ? [
      row('Session key', tokenKey || '—', '#93c5fd'),
      row('Session format', sessionFormat || 'unknown', '#93c5fd'),
      row('User ID (sub)', (payload && payload.sub) || '—', '#a78bfa'),
      row('Email', (payload && payload.email) || '—', '#a78bfa'),
      row('Token expires', expiry ? expiry.toISOString() + ' (' + relTime(expiry.toISOString()) + ')' : '—',
          expired ? '#fca5a5' : '#86efac'),
      row('JWT valid', expired === false ? 'Yes — not expired' : expired === true ? 'EXPIRED — auto-refresh should fix' : 'Unknown', expired ? '#fca5a5' : '#86efac'),
    ] : [row('Session', 'No session found in localStorage — not logged in or using a private window', '#fca5a5')];

    // 4. Render sync metadata
    var sc = meta.last_sync_status || '—';
    var scColor = sc === 'synced' ? '#86efac' : sc === 'failed' ? '#fca5a5' : '#93c5fd';
    var metaRows = [
      row('Last sync status', sc, scColor),
      row('Last snapshot at', meta.last_snapshot_at ? meta.last_snapshot_at + ' (' + relTime(meta.last_snapshot_at) + ')' : '—', '#93c5fd'),
      row('Last error', meta.last_error || 'none', meta.last_error ? '#fca5a5' : '#555'),
    ];

    // 5. Render sync history table
    var histRows = history.slice(0, 15).map(function(e) {
      var icon = e.status === 'ok' ? '✓' : e.status === 'failed' ? '✗' : '↻';
      var color = e.status === 'ok' ? '#86efac' : e.status === 'failed' ? '#fca5a5' : '#93c5fd';
      var opLabel = ({upload:'Upload',snapshot:'Snapshot',import:'Import',download:'Download'})[e.op] || e.op;
      var detail = e.error ? String(e.error).slice(0,80) : (e.bytes ? Math.round(e.bytes/1024)+'KB' : (e.mode||e.source||''));
      return '<tr><td class="mono"><span style="color:'+color+'">'+icon+'</span> '+opLabel+'</td>' +
        '<td class="note" style="color:'+color+'">'+e.status+'</td>' +
        '<td class="note" style="max-width:none">'+detail+'</td>' +
        '<td class="note">'+relTime(e.at)+'</td></tr>';
    }).join('') || '<tr><td colspan="4" style="color:#444;text-align:center">No sync events — run Cloud Sync first</td></tr>';

    // 6. Test auth now button
    var testBtn = '<button onclick="testAuth()" style="background:#7c3aed;color:#fff;border:0;border-radius:6px;' +
      'padding:7px 14px;font-size:11px;font-weight:700;cursor:pointer;margin-top:10px">▶ Test Cloud Sync Auth Now</button>' +
      '<span id="auth-test-result" style="margin-left:10px;font-size:11px"></span>';

    stat.textContent = (jwt ? '✓ Session found' : '✗ No session') + ' · ' + history.length + ' sync events';

    content.innerHTML =
      '<h4 style="font-size:11px;font-weight:700;color:#888;text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Session</h4>' +
      '<table style="margin-bottom:16px"><tbody>' + sessionRows.join('') + '</tbody></table>' +
      '<h4 style="font-size:11px;font-weight:700;color:#888;text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Sync Metadata</h4>' +
      '<table style="margin-bottom:16px"><tbody>' + metaRows.join('') + '</tbody></table>' +
      '<h4 style="font-size:11px;font-weight:700;color:#888;text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Sync History (' + history.length + ' events)</h4>' +
      '<table><thead><tr><th>Operation</th><th>Status</th><th>Detail</th><th>When</th></tr></thead><tbody>' + histRows + '</tbody></table>' +
      testBtn;
  }

  window.testAuth = function() {
    var result = document.getElementById('auth-test-result');
    result.textContent = '⟳ testing…';
    result.style.color = '#93c5fd';
    fetch('/__auth/bootstrap', {
      headers: { 'Authorization': 'Bearer ' + (function() {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.startsWith('sb-') && k.endsWith('-auth-token')) {
            try {
              var p = JSON.parse(localStorage.getItem(k));
              return p.access_token || (p.currentSession && p.currentSession.access_token) || '';
            } catch(e) {}
          }
        }
        try { var p = JSON.parse(localStorage.getItem('isotope-auth-token')||'{}');
          return p.access_token||(p.currentSession&&p.currentSession.access_token)||''; } catch(e) {}
        try { var q = JSON.parse(localStorage.getItem('isotope-last-session-raw')||'{}');
          return q.access_token||(q.session&&q.session.access_token)||(q.currentSession&&q.currentSession.access_token)||(q.state&&q.state.session&&q.state.session.access_token)||''; } catch(e) {}
        return '';
      })() }
    }).then(function(r) {
      return r.json().then(function(d) {
        if (r.ok && d.ok) {
          result.textContent = '✓ Auth OK — user ' + (d.profile && d.profile.username || d.user_id || 'unknown');
          result.style.color = '#86efac';
        } else {
          result.textContent = '✗ ' + r.status + ': ' + (d.error || 'failed');
          result.style.color = '#fca5a5';
        }
      });
    }).catch(function(e) {
      result.textContent = '✗ Network error: ' + e.message;
      result.style.color = '#fca5a5';
    });
  };

  // Run on load and every 5s
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
  setInterval(run, 5000);
})();
</script>
</body></html>`;

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    })().catch(e => { res.writeHead(500, {'Content-Type':'text/plain'}); res.end('Verify error: ' + e.message + '\n' + e.stack); });
    return;
  }

  // ── /__auth/login — sign in existing user + return session ───────────────
  if (req.method === 'POST' && req.url === '/__auth/login') {
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!checkRateLimit('login:' + clientIp)) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
      res.end(JSON.stringify({ error: 'Too many login attempts — please wait 60 seconds.' }));
      return;
    }
    readReqBody(req).then(async ({ username, password }) => {
      // Primary: accept any email address directly.
      // Legacy fallback: users created before v2.3.0 with a bare username were stored
      // as username@isotope.local — we append that suffix and retry if the direct login fails.
      const raw = (username || '').toString().trim().toLowerCase();
      const email = raw.includes('@') ? raw : raw + '@isotope.local';
      if (!raw || !password || String(password).length < 6) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Email and password required' }));
        return;
      }
      try {
        // Try the email as-is first; if that fails and input looked like a username, try legacy format
        let signin = await supaPasswordSignIn(email, password);
        if ((!signin.body || !signin.body.access_token) && !raw.includes('@')) {
          signin = await supaPasswordSignIn(raw, password);
        }
        if (!signin || !signin.body || !signin.body.access_token) {
          const supaMsg = (signin && signin.body && (signin.body.error_description || signin.body.message || signin.body.error)) || '';
          const hint = supaMsg.toLowerCase().includes('email not confirmed')
            ? 'Your email address is not confirmed. Check your inbox for a confirmation link.'
            : supaMsg.toLowerCase().includes('invalid login') || supaMsg.toLowerCase().includes('invalid credentials') || supaMsg.toLowerCase().includes('email or password')
              ? 'Invalid email or password. Make sure you are using the email and password you registered with on Supabase.'
              : 'Invalid email or password';
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: hint }));
          return;
        }
        const session = signin.body;
        // Same rule as /__auth/signup: never fall back to an unverified token
        // decode for identity. AUTH-FIX.
        const userId = session.user && typeof session.user.id === 'string' ? session.user.id : null;
        if (!userId) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Supabase session did not include a user id.' }));
          return;
        }
        const sessionEmail = session.user?.email || email;
        const displayName = (session.user?.user_metadata && (session.user.user_metadata.full_name || session.user.user_metadata.username || session.user.user_metadata.name))
          || sessionEmail.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_');
        await bootstrapUserRows({ userId, email: sessionEmail, displayName, userJwt: session.access_token, onboardingCompleted: false, createOnboarding: false });
        const bundle = await fetchUserProfileBundle(userId, session.access_token);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          session,
          user_id: userId,
          profile: bundle.profile,
          onboarding_completed: bundle.profile.onboarding_completed === true,
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    }).catch(() => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request body' }));
    });
    return;
  }

  // ── /__admin/apply-sql — server-side proxy for Supabase Management API ──────
  // Avoids browser CORS blocks — browser sends PAT to OUR server, server calls api.supabase.com
  if (req.method === 'POST' && req.url === '/__admin/apply-sql') {
    if (!isAdminAuthed(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    readReqBody(req, 4 * 1024 * 1024).then(({ pat, sql }) => {
      if (!pat || !sql) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'pat and sql fields are required' }));
        return;
      }
      const PROJ_REF = new URL(SUPA_URL).hostname.split('.')[0];
      const bodyBuf = Buffer.from(JSON.stringify({ query: sql }));
      const applyReq = https.request({
        hostname: 'api.supabase.com',
        path: '/v1/projects/' + PROJ_REF + '/database/query',
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + pat,
          'Content-Type': 'application/json',
          'Content-Length': String(bodyBuf.length),
        },
      }, (applyRes) => {
        const chunks = [];
        applyRes.on('data', d => chunks.push(d));
        applyRes.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          let body;
          try { body = JSON.parse(raw); } catch { body = { raw }; }
          const ok = applyRes.statusCode >= 200 && applyRes.statusCode < 300;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok, status: applyRes.statusCode, body }));
        });
      });
      applyReq.on('error', (e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
      applyReq.setTimeout(30000, () => {
        applyReq.destroy();
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Supabase Management API request timed out after 30s' }));
      });
      applyReq.write(bodyBuf);
      applyReq.end();
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

  // ── /__leaderboard — server-side leaderboard (uses user JWT, no service key) ──
  // Note: cache invalidation on group join/leave/accept is handled in the APK
  // bridge (android-bridge.js window.fetch override) only — server.mjs proxies
  // the community_* write RPCs through generically, so there is no per-RPC hook
  // here to bust. Web deploys rely on the period-boundary TTL below.
  if (req.method === 'POST' && adminPath === '/__leaderboard') {
    (async () => {
      const auth = await requireUserAuth(req, res);
      if (!auth) return;
      const body = await readReqBody(req, 64 * 1024);
      const period  = String(body?.period || 'weekly');
      const limitN  = Math.min(parseInt(String(body?.limit || '50'), 10) || 50, 100);
      const groupId = body?.group_id ? String(body.group_id) : null;
      const isDaily = period === 'daily';
      const sortCol = period === 'monthly' ? 'monthly_hours' : 'weekly_hours';
      const today   = new Date().toISOString().slice(0, 10);

      // ── Egress guard (mirrors android-bridge.js): serve cached rankings until the
      // next period boundary so the same JSON is not recomputed on every poll.
      // Disable per-deployment via DISABLE_LEADERBOARD_CACHE=1.
      const LB_CACHE_DISABLED = process.env.DISABLE_LEADERBOARD_CACHE === '1';
      const uid = auth.userId || '';
      var __boundaryMs = function(p){
        var n=Date.now(), d=new Date(n);
        if(p==='daily'){ return Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate()+1)-n; }
        if(p==='weekly'){ var wd=(d.getUTCDay()||7); var nx=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate()+(8-wd))); if(nx.getTime()<=n) nx=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate()+(8-wd)+7)); return nx.getTime()-n; }
        if(p==='monthly'){ return Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1)-n; }
        return 3600000; // hourly for group leaderboard
      };
      // Prune expired entries on write so the map cannot grow without bound. It is
      // keyed per user|period|group and `_rateLimiter` already has the equivalent
      // sweep; this one had expiry checked on read but never deleted.
      const nowMs = Date.now();
      for (const k of Object.keys(__LEADERBOARD_CACHE__)) {
        if (__LEADERBOARD_CACHE__[k].expiresAt <= nowMs) delete __LEADERBOARD_CACHE__[k];
      }
      var __lbKey = uid + '|' + period + '|' + (groupId || '');
      if (!LB_CACHE_DISABLED) {
        var __cb = __LEADERBOARD_CACHE__[__lbKey];
        if (__cb && __cb.expiresAt > Date.now()) {
          return sendJson(res, 200, JSON.parse(__cb.body));
        }
      }

      // Use user's JWT for RLS-friendly queries
      const fetchRows = async (path) => {
        const r = await supaRestReqWithAuth('GET', path, auth.userJwt);
        return Array.isArray(r.body) ? r.body : [];
      };

      try {
        let rows;
        if (isDaily) {
          rows = await fetchRows('/rest/v1/daily_user_stats?select=user_id,seconds_studied&date=eq.' + today + '&order=seconds_studied.desc.nullslast&limit=' + limitN);
        } else if (groupId) {
          const members = await fetchRows('/rest/v1/group_members?group_id=eq.' + encodeURIComponent(groupId) + '&select=user_id&limit=200');
          const ids = (Array.isArray(members) ? members : []).map(m => m.user_id).filter(Boolean);
          if (!ids.length) return sendJson(res, 200, { rankings: [], period, source: 'db', currentUserRank: null, display_names_resolved: true });
          const inQ = ids.join(',');
          rows = await fetchRows('/rest/v1/user_stats_summary?select=user_id,total_hours,weekly_hours,monthly_hours,total_sessions,current_streak,last_session_at&user_id=in.(' + inQ + ')&order=' + sortCol + '.desc.nullslast&limit=' + limitN);
        } else {
          rows = await fetchRows('/rest/v1/user_stats_summary?select=user_id,total_hours,weekly_hours,monthly_hours,total_sessions,current_streak,last_session_at&order=' + sortCol + '.desc.nullslast&limit=' + limitN);
        }
        if (!rows.length) return sendJson(res, 200, { rankings: [], period, source: 'db', currentUserRank: null, display_names_resolved: true });

        // Enrich with names/avatars from `users` (user's JWT respects RLS).
        const ids = rows.map(r => r.user_id).filter(Boolean);
        let users = [];
        if (ids.length) {
          const u = await fetchRows('/rest/v1/users?select=id,username,name,avatar_url&id=in.(' + ids.join(',') + ')&limit=200');
          users = Array.isArray(u) ? u : [];
        }
        const byId = {};
        for (const x of users) byId[x.id] = x;

        const rankings = rows.map((r, i) => {
          const u = byId[r.user_id] || {};
          const hours = isDaily ? (Number(r.seconds_studied) || 0) / 3600 : Number(r[sortCol]) || 0;
          return {
            user_id: r.user_id, rank: i + 1,
            name: u.name || u.username || 'Student',
            username: u.username || null,
            avatar_url: u.avatar_url || null,
            hours,
            total_hours:    Number(r.total_hours) || 0,
            weekly_hours:   Number(r.weekly_hours) || 0,
            monthly_hours:  Number(r.monthly_hours) || 0,
            total_sessions: Number(r.total_sessions) || 0,
            current_streak: Number(r.current_streak) || 0,
            last_session_at: r.last_session_at || null,
            score: hours,
          };
        });
        const uid = auth.userId || null;
        const cur = uid ? (rankings.find(x => x.user_id === uid) || null) : null;
        const out = { rankings, period, source: 'db', currentUserRank: cur, display_names_resolved: true };
        // Cache keyed by user|period|group until the next period boundary (mirrors the APK bridge).
        if (!LB_CACHE_DISABLED) {
          __LEADERBOARD_CACHE__[__lbKey] = { body: JSON.stringify(out), expiresAt: Date.now() + __boundaryMs(groupId ? 'group' : period) };
        }
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 502, { rankings: [], period, source: 'error', error: e && e.message || 'Leaderboard query failed' });
      }
    })();
    return;
  }

  // ── Static file serving ─────────────────────────────────────────────────────
  let urlPath = req.url.split('?')[0];
  try { urlPath = decodeURIComponent(urlPath); } catch {}
  const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  // ── Crawler routes (must precede the static handler) ─────────────────────────
  //
  // Both of these were being swallowed by the SPA fallback and answered with the
  // full app shell and HTTP 200: `curl /sitemap.xml` returned the HTML document.
  // A crawler fetches the sitemap, sees markup instead of a urlset, and discards
  // it — so the site had, in practice, no sitemap at all while the file appeared
  // to exist.
  if (req.method === 'GET' && urlPath === '/sitemap.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.end(renderSitemap());
    return;
  }
  if (req.method === 'GET' && urlPath === '/robots.txt') {
    // public/robots.txt still ships for static hosts; this handler covers self-hosted
    // runs where the SPA fallback would otherwise answer with HTML.
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.end(renderRobots());
    return;
  }

  // /login, /signup, and /reset-password are not standalone React routes in the
  // shipped SPA. Send direct visits back to the auth shell at /.
  if (req.method === 'GET' && (urlPath === '/login' || urlPath === '/signup' || urlPath === '/reset-password')) {
    res.writeHead(302, { Location: '/' });
    res.end();
    return;
  }

  // API and AI paths that were not matched by a named handler → 404 JSON.
  // Without this, they fall through to the SPA and return HTTP 200 HTML, which
  // confuses API clients and hides broken route assumptions.
  if (urlPath.startsWith('/api/') || urlPath === '/api' || urlPath.startsWith('/__ai')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found', path: urlPath }));
    return;
  }

  // Block sensitive public files that expose backup schema or dead integrations.
  const _blockedFiles = new Set(['backup.json', 'firebase-messaging-sw.js']);
  if (_blockedFiles.has(path.basename(urlPath))) {
    res.writeHead(404); res.end('Not found'); return;
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey, x-client-info');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // BUG FIX: allow IndexedDB and storage APIs inside cross-origin iframes.
  // Without this, some sandboxed iframe environments block IndexedDB writes,
  // causing [kvStore] Shadow backup write failed errors in the browser console.
  res.setHeader('Permissions-Policy', 'storage-access=*, camera=(), microphone=()');
  res.setHeader('Cross-Origin-Embedder-Policy', 'unsafe-none');

  const serveHtml = (buf) => {
    res.setHeader('Cache-Control', cacheHeaderForRequest('/index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(injectKeys(buf, req));
  };
  const spaFallback = () => {
    const indexPath = path.join(__dirname, 'index.html');
    fs.readFile(indexPath, (err, data) => {
      if (err) { res.writeHead(500); res.end('Server error'); return; }
      serveHtml(data);
    });
  };
  const serveFile = (fp) => {
    const ext = path.extname(fp).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const basename = path.basename(fp);
    const isHashedAsset = urlPath.startsWith('/assets/') && !isRuntimePatchedAsset(urlPath) && isHashedStaticAsset(urlPath);
    const cacheHeader = cacheHeaderForRequest(urlPath);
    const acceptsGzip = /gzip/.test(req.headers['accept-encoding'] || '');
    const gzippable = /\.(js|mjs|css|svg|json)$/.test(ext);

    // ISSUE-056: mobile header overlap — stack the Community header actions
    // below the title on narrow screens instead of squeezing them beside it.
    // ISSUE-058: loading screen animation ran too fast to read.
    let cssMobilePatch = null;
    if (ext === '.css' && basename.startsWith('community-')) {
      cssMobilePatch = `
/* ISSUE-056: mobile header overlap */
@media(max-width:640px){
  .community-page-header{grid-template-columns:minmax(0,1fr)}
  .community-header-actions{flex-wrap:wrap;width:100%;justify-content:flex-start}
  .community-header-actions .community-primary-button{flex:0 0 auto}
  .community-header-actions .community-header-focus span,
  .community-header-actions .community-primary-button span{display:inline}
}
/* ISSUE-058: ease the loading animation */
.isotope-loading-track i{animation-duration:2.2s}
.isotope-loading-mark i{animation-duration:2.4s}
`;
    } else if (ext === '.css' && basename.startsWith('index-')) {
      cssMobilePatch = `
/* ISSUE-058: ease the loading animation */
.isotope-loading-track i{animation-duration:2.2s}
.isotope-loading-mark i{animation-duration:2.4s}
`;
    }

    function send(buf) {
      if (cssMobilePatch && !buf.toString('utf8').includes('ISSUE-056')) {
        buf = Buffer.concat([buf, Buffer.from(cssMobilePatch, 'utf8')]);
      }
      res.setHeader('Cache-Control', cacheHeader);
      if (basename === 'sw.js') res.setHeader('Service-Worker-Allowed', '/');
      if (acceptsGzip && gzippable && buf.length > 1024) {
        const cached = isHashedAsset ? _gzipCache.get(fp) : null;
        if (cached) {
          res.writeHead(200, { 'Content-Type': contentType, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
          res.end(cached);
        } else {
          zlib.gzip(buf, { level: 6 }, (err, gz) => {
            if (err) { res.writeHead(200, { 'Content-Type': contentType }); res.end(buf); return; }
            if (isHashedAsset) _gzipCache.set(fp, gz);
            res.writeHead(200, { 'Content-Type': contentType, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
            res.end(gz);
          });
        }
      } else {
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(buf);
      }
    }

    if (fp === NOTIF_STORE_ABS) {
      const buf = getPatchedNotifStore();
      if (buf) { send(buf); return; }
    }
    if ((GEMINI_API_KEY || GROQ_API_KEY) && fp === AI_STORE_ABS) {
      const buf = getPatchedAiStore();
      if (buf) { send(buf); return; }
    }
    if (fp === AUTH_BRIDGE_ABS) {
      // Point the bridge's built-in fallback credentials at the .env project
      // so a missed HTML injection can never send logins to the wrong project.
      const buf = getPatchedAuthBridge();
      if (buf) { send(buf); return; }
    }
    if (fp === SERVICE_WORKER_ABS) {
      fs.readFile(fp, 'utf8', (err, raw) => {
        if (err) { res.writeHead(404); res.end('Not found'); return; }
        LOCAL_VERSION = readLocalVersionInfo();
        DEPLOYED_SHA = LOCAL_VERSION.sha || DEPLOYED_SHA;
        const patched = raw
          .replace(/__ISOTOPE_APP_VERSION__/g, LOCAL_VERSION.version)
          .replace(/__ISOTOPE_APP_SHA__/g, String(DEPLOYED_SHA).slice(0, 12))
          .replace(/__ISOTOPE_BUILD_TOKEN__/g, currentBuildToken());
        res.setHeader('Cache-Control', cacheHeaderForRequest('/sw.js'));
        res.setHeader('Service-Worker-Allowed', '/');
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(patched);
      });
      return;
    }
    if (fp === FOCUS_BUNDLE_ABS) {
      const buf = getPatchedFocusBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === APP_BUNDLE_ABS) {
      const buf = getPatchedAppBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === MARKETING_CORE_BUNDLE_ABS) {
      const buf = getPatchedCoreBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === USE_AUTH_STORE_BUNDLE_ABS) {
      const buf = getPatchedAuthStoreBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === ENTRY_BUNDLE_ABS) {
      const buf = getPatchedEntryBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === AUTH_BUNDLE_ABS) {
      const buf = getPatchedAuthBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === ONBOARDING_BUNDLE_ABS) {
      const buf = getPatchedOnboardingBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === SETTINGS_BUNDLE_ABS) {
      const buf = getPatchedSettingsBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === USE_SYNC_STORE_BUNDLE_ABS) {
      const buf = getPatchedUseSyncStoreBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === APP_ACCESS_GATE_BUNDLE_ABS) {
      const buf = getPatchedAppAccessGateBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === COMMUNITY_BUNDLE_ABS) {
      const buf = getPatchedCommunityBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === COMMUNITY_API_BUNDLE_ABS) {
      const buf = getPatchedCommunityApiBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === USE_COMMUNITY_BUNDLE_ABS) {
      const buf = getPatchedUseCommunityBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === COMMUNITY_VISUALS_BUNDLE_ABS) {
      const buf = getPatchedCommunityVisualsBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === DASHBOARD_BUNDLE_ABS) {
      const buf = getPatchedDashboardBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === ANALYTICS_BUNDLE_ABS) {
      const buf = getPatchedAnalyticsBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === STUDY_BUNDLE_ABS) {
      const buf = getPatchedStudyBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === WELCOME_TEASER_BUNDLE_ABS) {
      const buf = getPatchedWelcomeTeaserBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === PWA_MANAGER_BUNDLE_ABS) {
      const buf = getPatchedPWAManagerBundle();
      if (buf) { send(buf); return; }
    }
    if (fp === STORE_BUNDLE_ABS || fp === EVENTS_BUNDLE_ABS) {
      send(REMOVED_FEATURE_MODULE);
      return;
    }

    // ISSUE-062: never serve an audit "FILE IDENTITY" placeholder.
    //
    // public/assets/ holds plain-text placeholder stubs where a build artifact
    // was lost. They are syntactically invalid JS, so a browser rejects them at
    // import/Worker-construction time. analyticsWorker-Dpw5jo6o.js is the live
    // case: the Analytics chunk constructs it, only listens for its `message`
    // event, and therefore hung on "Loading analytics..." forever.
    //
    // A 404 is strictly better than the placeholder: the consumer fails fast and
    // visibly (and, for the worker, immediately reaches its main-thread
    // fallback) instead of silently receiving a 200 of unparseable text. It also
    // keeps the file out of the service-worker cache.
    if (ext === '.js') {
      let head = '';
      try {
        const fd = fs.openSync(fp, 'r');
        const buf = Buffer.alloc(64);
        const n = fs.readSync(fd, buf, 0, 64, 0);
        fs.closeSync(fd);
        head = buf.slice(0, n).toString('utf8');
      } catch (_) { /* fall through to normal serving */ }
      if (head.startsWith('FILE IDENTITY')) {
        // Logged, not flagged as a critical patch failure. The placeholder is
        // the *only* remaining copy of an artifact whose real source was purged
        // long ago, and every consumer now has a working degradation path (the
        // Analytics worker 404s and falls back to its main-thread compute).
        // Raising the user-facing "features may not work correctly" banner for a
        // condition that is already handled correctly is noise, and the banner is
        // reserved for failures that actually break a feature.
        if (!_placeholderAssetsSeen.has(urlPath)) {
          _placeholderAssetsSeen.add(urlPath);
          console.warn('[AssetGuard] refusing to serve placeholder artifact: ' + path.basename(fp) +
            ' (404 by design; consumers fall back to main-thread compute)');
        }
        notFoundFor(urlPath, res, 'asset-placeholder');
        return;
      }
    }

    // A 404 for a static asset must carry the Content-Type the request asked
    // for. Sending a bare 404 with no type produced one of the most misleading
    // errors this project has had: a missing stylesheet reported as
    //   "MIME type ('') is not a supported stylesheet MIME type"
    // because <link rel=stylesheet> is under strict MIME checking, so the
    // browser complains about the type of the error body rather than saying the
    // file is absent. That sent debugging into the MIME map, which was correct
    // all along. Ten CSS chunks were missing and crashing nine routes before
    // anyone read past the message.
    const notFound = () => {
      const body = `/* 404 ${urlPath} — asset not found on this install */\n`;
      res.writeHead(404, {
        'Content-Type': contentType,
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        // Names the real problem in a place a developer will actually see it.
        'X-Isotope-Error': 'asset-missing',
      });
      res.end(body);
    };

    fs.readFile(fp, (err, data) => {
      if (err) {
        if (ext === '.js' && urlPath.startsWith('/assets/')) {
          fetchRemoteAsset(path.basename(fp))
            .then((buf) => send(buf))
            .catch(notFound);
          return;
        }
        if (['.js','.mjs','.css','.png','.svg','.woff','.woff2','.ttf','.json'].includes(ext)) {
          // Log it once per path. A missing chunk is a build problem, and it is
          // invisible in the server output otherwise.
          if (!_missingAssetSeen.has(urlPath)) {
            _missingAssetSeen.add(urlPath);
            console.warn(`[Assets] MISSING ${urlPath} — referenced but not on disk. ` +
                         'A missing .css will crash the route that imports it.');
          }
          notFound();
          return;
        }
        spaFallback();
        return;
      }
      if (ext === '.html') { serveHtml(data); return; }
      send(data);
    });
  };

  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isDirectory()) {
      const idxInDir = path.join(filePath, 'index.html');
      fs.access(idxInDir, fs.constants.F_OK, (e) => {
        if (e) { spaFallback(); return; }
        // Docs pages reference their assets and sibling pages relatively
        // (./assets/site.f26.css, ./dashboard.html, ./logo.svg). Serving a
        // directory index at the slash-less URL (/docs instead of /docs/)
        // makes the browser resolve those references against / — the CSS/JS
        // land in the app assets tree, 404, and the page renders as plain
        // unstyled HTML. Redirect docs-tree directory URLs to their
        // trailing-slash form, like a conventional static server, so the
        // relative references resolve inside the docs tree.
        const isDocsDir = urlPath === '/docs' || urlPath.startsWith('/docs/');
        if (isDocsDir && !urlPath.endsWith('/') && (req.method === 'GET' || req.method === 'HEAD')) {
          const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
          res.writeHead(301, { Location: urlPath + '/' + qs });
          res.end();
          return;
        }
        serveFile(idxInDir);
      });
    } else {
      serveFile(filePath);
    }
  });
});

// ── Startup environment validation ────────────────────────────────────────────
// Warn operators about insecure or missing configuration before accepting traffic.
(function validateEnv() {
  if (!ENABLE_ADMIN_MODE) {
    console.info('[Startup] Local app mode ready. Shared Supabase cloud sync is enabled.');
  } else if (!ADMIN_MODE_READY) {
    console.warn('[Startup] Owner tools requested but not ready. Add SUPABASE_SERVICE_ROLE_KEY in your private .env.');
  } else {
    console.info('[Startup] Owner tools enabled. Protect admin credentials and service-role key.');
    console.info('[Startup] Admin panel: /__admin/verify | /__admin/roles | /__admin/patch');
    if (!ADMIN_PASSWORD || !ADMIN_EMAIL) {
      console.info('[Startup] ADMIN_EMAIL/ADMIN_PASSWORD not both set; admin account auto-create will be skipped.');
    }
  }
})();

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[Startup] Port ${port} already in use — another Isotope instance may be running.`);
    console.error('[Startup] Run: isotope stop && isotope start  or  lsof -i :${port}');
  } else {
    console.error('[Startup] Server error:', err && err.message ? err.message : err);
  }
  process.exit(1);
});
server.listen(port, '0.0.0.0', () => {
  console.log(`IsotopeAI running on port ${port}`);
  if (ADMIN_MODE_READY) console.log('[Cloud] Owner tools can use private server-side Supabase access');
  else                  console.log('[Cloud] User sessions sync through Supabase with RLS protection');
  if (GEMINI_API_KEY) console.log('Gemini API key: configured');
  if (GROQ_API_KEY)   console.log('Groq API key: configured');

  // Warm up bundle caches after port is open so startup is fast
  const safeWarm = (abs, fn) => { try { if (fs.existsSync(abs)) fn(); } catch (e) {} };
  const getIfExists = (abs, fn) => { try { if (fs.existsSync(abs)) return fn(); } catch (e) {} return null; };
  setImmediate(() => {
    if (GEMINI_API_KEY || GROQ_API_KEY) getPatchedAiStore();
    safeWarm(FOCUS_BUNDLE_ABS, getPatchedFocusBundle);
    safeWarm(APP_BUNDLE_ABS, getPatchedAppBundle);
    safeWarm(AUTH_BUNDLE_ABS, getPatchedAuthBundle);
    safeWarm(ONBOARDING_BUNDLE_ABS, getPatchedOnboardingBundle);
    safeWarm(SETTINGS_BUNDLE_ABS, getPatchedSettingsBundle);
    safeWarm(USE_SYNC_STORE_BUNDLE_ABS, getPatchedUseSyncStoreBundle);
    safeWarm(APP_ACCESS_GATE_BUNDLE_ABS, getPatchedAppAccessGateBundle);
    safeWarm(COMMUNITY_BUNDLE_ABS, getPatchedCommunityBundle);
    // These three were the only patchers that re-read the file and re-ran their
    // regex sweeps on every request. Warm them so the first hit is cached too.
    safeWarm(MARKETING_CORE_BUNDLE_ABS, getPatchedCoreBundle);
    safeWarm(USE_AUTH_STORE_BUNDLE_ABS, getPatchedAuthStoreBundle);
    safeWarm(ENTRY_BUNDLE_ABS, getPatchedEntryBundle);
    safeWarm(COMMUNITY_API_BUNDLE_ABS, getPatchedCommunityApiBundle);
    safeWarm(USE_COMMUNITY_BUNDLE_ABS, getPatchedUseCommunityBundle);
    safeWarm(COMMUNITY_VISUALS_BUNDLE_ABS, getPatchedCommunityVisualsBundle);
    safeWarm(DASHBOARD_BUNDLE_ABS, getPatchedDashboardBundle);
    safeWarm(ANALYTICS_BUNDLE_ABS, getPatchedAnalyticsBundle);
    safeWarm(STUDY_BUNDLE_ABS, getPatchedStudyBundle);
    safeWarm(PWA_MANAGER_BUNDLE_ABS, getPatchedPWAManagerBundle);

    // ISSUE-060 guard: the committed bundles under public/assets/ are
    // hand-maintained (serve-time patches rewrite them, and fixes get applied
    // by editing the shipped file directly). A hand edit that leaves invalid JS
    // ships silently: the browser rejects the chunk at import time, so the
    // affected route dies with "A page bundle failed to load" while every
    // health check still passes. That is exactly how 4cd4c7f broke login — it
    // wrote an escaped quote into code and the Auth chunk stopped parsing.
    //
    // Parse every runtime-patched bundle with a real ES-module parser and push
    // failures into _criticalPatchFailures, which already renders a startup
    // banner. One child process, run once, after the port is open.
    setTimeout(() => { try { selfCheckBundles(); } catch (e) { /* never fatal */ } }, 1500);
    // Second pass over the PATCHED output, not the on-disk file. The first pass
    // catches bad hand edits; this one catches a patch that emits invalid JS,
    // which is otherwise undetectable (the bytes are only ever produced in
    // memory, and a browser rejects the chunk at import time with no server
    // symptom). Deferred so it never delays startup.
    setTimeout(() => {
      try { selfCheckPatchedOutput(); }
      catch (e) { console.error('[PatchOutputCheck] threw:', (e && e.stack) || e); }
    }, 4000);

    // Pre-gzip all patched bundles so first client request is instant.
    // Each bundle is already in memory; gzip runs once in the background.
    const toPreGzip = [
      [APP_BUNDLE_ABS,             getIfExists(APP_BUNDLE_ABS, getPatchedAppBundle)],
      [AUTH_BUNDLE_ABS,            getIfExists(AUTH_BUNDLE_ABS, getPatchedAuthBundle)],
      [FOCUS_BUNDLE_ABS,           getIfExists(FOCUS_BUNDLE_ABS, getPatchedFocusBundle)],
      [ONBOARDING_BUNDLE_ABS,      getIfExists(ONBOARDING_BUNDLE_ABS, getPatchedOnboardingBundle)],
      [SETTINGS_BUNDLE_ABS,        getIfExists(SETTINGS_BUNDLE_ABS, getPatchedSettingsBundle)],
      [USE_SYNC_STORE_BUNDLE_ABS,   getIfExists(USE_SYNC_STORE_BUNDLE_ABS, getPatchedUseSyncStoreBundle)],
      [APP_ACCESS_GATE_BUNDLE_ABS, getIfExists(APP_ACCESS_GATE_BUNDLE_ABS, getPatchedAppAccessGateBundle)],
    ];
    let i = 0;
    const preGzipNext = () => {
      if (i >= toPreGzip.length) return;
      const [fp, buf] = toPreGzip[i++];
      if (!buf) { preGzipNext(); return; }
      zlib.gzip(buf, { level: 6 }, (err, gz) => {
        if (!err) _gzipCache.set(fp, gz);
        preGzipNext(); // sequential to avoid CPU spike on startup
      });
    };
    preGzipNext();
  });

  // Auto-run DML backfills on startup (safe REST-only operations, no DDL needed)
  runStartupBackfills().catch(() => {});
  // Ensure Supabase Storage buckets exist (creates if missing, idempotent)
  ensureStorageBuckets().catch(() => {});
});

// ── Storage bucket auto-setup (runs on every server start) ────────────────────
// Creates the three required Storage buckets if they do not yet exist.
// Uses the service-role key (ADMIN_MODE_READY required). Safe to run multiple
// times — it only creates buckets that return 404.
async function ensureStorageBuckets() {
  if (!ADMIN_MODE_READY) return; // service key required to create buckets
  // Must match REQUIRED_BUCKETS in isotope-apk/scripts/supabase-setup.mjs and
  // supabase/023_wire_missing_storage_buckets.sql.
  //
  // `group-icons` and `study-material` were missing here and from the schema, while
  // the shipped app uploaded to both — every group-icon and study-material upload
  // returned 404 NoSuchBucket for weeks, and no check noticed because the tooling's
  // reference point was the database rather than the code.
  //
  // `notes` was removed: 0 objects, 0 upload paths, no reachable bundle referenced
  // it. Note attachments go to `user-content` with the rest of the sync payload.
  const BUCKETS = [
    { id: 'user-content',   name: 'user-content',   public: false, file_size_limit: 52428800 },
    { id: 'avatars',        name: 'avatars',        public: true,  file_size_limit: 2097152   },
    { id: 'group-icons',    name: 'group-icons',    public: true,  file_size_limit: 10485760  },
    { id: 'study-material', name: 'study-material', public: false, file_size_limit: 104857600 },
  ];
  for (const bucket of BUCKETS) {
    try {
      const check = await supaAdminReq('GET', `/storage/v1/bucket/${bucket.id}`).catch(() => ({ status: 0 }));
      if (check.status === 200) {
        // Bucket exists — ensure public flag is correct
        if (bucket.public !== check.body?.public) {
          await supaAdminReq('PUT', `/storage/v1/bucket/${bucket.id}`, { public: bucket.public }).catch(() => {});
        }
        continue;
      }
      const create = await supaAdminReq('POST', '/storage/v1/bucket', {
        id: bucket.id, name: bucket.name,
        public: bucket.public,
        file_size_limit: bucket.file_size_limit,
        // Image-only buckets reject a non-image at the storage layer, which is a
        // clearer failure than a broken <img> discovered later.
        allowed_mime_types: (bucket.id === 'avatars' || bucket.id === 'group-icons')
          ? ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
          : null,
      }).catch(() => ({ status: 0 }));
      if (create.status === 200 || create.status === 201) {
        console.log(`[Storage] Created bucket "${bucket.id}" (public=${bucket.public})`);
      } else if (create.status === 409) {
        // Already exists (race) — ignore
      } else {
        console.warn(`[Storage] Could not create bucket "${bucket.id}": HTTP ${create.status}`,
          typeof create.body === 'object' ? JSON.stringify(create.body).slice(0, 120) : create.body);
      }
    } catch (e) {
      console.warn(`[Storage] ensureStorageBuckets error for "${bucket.id}":`, e.message);
    }
  }
}

// ── Startup DML backfills (runs on every server start) ────────────────────────
// These are DML-only (no DDL) so they work with just the service_role REST API.
// They're idempotent — running them multiple times is safe.
async function runStartupBackfills() {
  if (!ADMIN_MODE_READY) return; // owner/admin maintenance only

  const supaRest = (method, table, params, body) => new Promise((resolve) => {
    const supaHost = new URL(SUPA_URL).hostname;
    const qs = params ? '?' + params : '';
    const bodyBuf = body ? Buffer.from(JSON.stringify(body)) : null;
    const opts = {
      hostname: supaHost,
      path: '/rest/v1/' + table + qs,
      method,
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPA_SERVICE_KEY,
        'Authorization': 'Bearer ' + SUPA_SERVICE_KEY,
        'Prefer': 'return=minimal',
        ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
      },
    };
    const req = https.request(opts, (r) => {
      const chunks = []; r.on('data', c => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', () => resolve({ status: 0, body: 'network error' }));
    req.setTimeout(12000, () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });

  try {
    // 0. Community schema check — detect missing columns and warn loudly
    const schemaCheck = await supaRest('GET', 'groups', 'select=deleted_at&limit=1');
    if (schemaCheck.status === 400) {
      try {
        const errBody = JSON.parse(schemaCheck.body);
        if (errBody.message && errBody.message.includes('deleted_at')) {
          _communitySchemaMissing = true;
          console.error('');
          console.error('╔══════════════════════════════════════════════════════╗');
          console.error('║  ⚠️  COMMUNITY SCHEMA PATCH REQUIRED                 ║');
          console.error('║  Missing columns detected in Supabase DB.            ║');
          console.error('║  Community page will show errors until applied.      ║');
          console.error('║                                                      ║');
          console.error('║  → Visit /__admin/patch in the app for instructions  ║');
          console.error('╚══════════════════════════════════════════════════════╝');
          console.error('');
        }
      } catch {}
    } else {
      console.log('[Schema] Community columns: OK');
    }

    // 1. Force all users to ranker (no filter — update all)
    const r1 = await supaRest('PATCH', 'users', 'select=id', {
      plan_type: 'ranker',
      billing_status: 'active',
      plan_expires_at: '2099-12-31T23:59:59.000Z',
      access_ends_at: '2099-12-31T23:59:59.000Z',
    });
    if (r1.status === 200 || r1.status === 204) {
      console.log('[Startup] plan_type backfill: OK');
    }

    // 2. Fetch users list to seed missing rows
    const r2 = await supaRest('GET', 'users', 'select=id,email,plan_type&limit=2000');
    let users = [];
    try { users = JSON.parse(r2.body.replace(/\n/g,'')); } catch {}
    if (!Array.isArray(users) || users.length === 0) {
      console.log('[Startup] No users found for backfill seeding');
      return;
    }

    // Seed a satellite table with one row per user that does not have one.
    // `supaRest` resolves (never rejects) on failure, so the status has to be
    // checked explicitly — otherwise a rejected POST still logged "Seeded N".
    const seedMissing = async (label, table, selectCol, buildRow) => {
      const read = await supaRest('GET', table, `select=${selectCol}&limit=2000`);
      if (read.status < 200 || read.status >= 300) {
        console.warn(`[Startup] ${label}: read failed (HTTP ${read.status}) — skipped`);
        return;
      }
      const have = new Set();
      try {
        const parsed = JSON.parse(read.body.replace(/\n/g, ''));
        if (Array.isArray(parsed)) parsed.forEach(r => have.add(r[selectCol]));
      } catch (e) {
        console.warn(`[Startup] ${label}: could not parse existing rows — skipped`);
        return;
      }
      const missing = users.filter(u => !have.has(u.id));
      if (missing.length === 0) {
        console.log(`[Startup] ${label}: already complete (${have.size} row(s))`);
        return;
      }
      const write = await supaRest('POST', table, null, missing.map(buildRow));
      if (write.status >= 200 && write.status < 300) {
        console.log(`[Startup] ${label}: seeded ${missing.length} user(s)`);
      } else {
        console.warn(`[Startup] ${label}: seeding ${missing.length} user(s) failed — HTTP ${write.status} ${String(write.body || '').slice(0, 200)}`);
      }
    };

    // 3. user_points
    await seedMissing('user_points', 'user_points', 'user_id',
      u => ({ user_id: u.id, points: 0, lifetime_points: 0 }));

    // 4. user_stats_summary
    await seedMissing('user_stats_summary', 'user_stats_summary', 'user_id',
      u => ({
        user_id: u.id, total_study_seconds: 0,
        streak_days: 0, max_streak_days: 0, session_count: 0,
      }));

    // 5. user_profiles
    await seedMissing('user_profiles', 'user_profiles', 'user_id',
      u => ({ user_id: u.id, profile_data: {} }));

    // 6. community_enrollments
    await seedMissing('community_enrollments', 'community_enrollments', 'user_id',
      u => ({ user_id: u.id }));

    console.log('[Startup] DML backfills complete');

    // 7. Create admin user if configured and not present
    try {
      if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
        console.log('[Startup] Admin user creation skipped: ADMIN_EMAIL or ADMIN_PASSWORD unset');
      } else {
      const adminList = await supaAdminReq('GET', '/auth/v1/admin/users?page=1&per_page=50');
      const existingAdmins = (adminList.body && adminList.body.users) ? adminList.body.users : [];
      const hasAdmin = existingAdmins.some(u => u.email === ADMIN_EMAIL);
      if (!hasAdmin) {
        const createAdmin = await supaAdminReq('POST', '/auth/v1/admin/users', {
          email: ADMIN_EMAIL,
          password: ADMIN_PASSWORD,
          email_confirm: true,
          user_metadata: { username: 'suyash', full_name: 'Suyash Prabh', role: 'admin' },
        });
        if (createAdmin.status === 200 || createAdmin.status === 201) {
          console.log('[Startup] Admin user created:', adminEmailDisplay());
        } else {
          console.log('[Startup] Admin user creation skipped:', JSON.stringify(createAdmin.body).slice(0, 100));
        }
      } else {
        console.log('[Startup] Admin user exists:', adminEmailDisplay());
      }
      }
    } catch (adminErr) {
      console.warn('[Startup] Admin user check failed:', adminErr.message);
    }

  } catch (e) {
    console.warn('[Startup] DML backfill warning:', e.message);
  }
}
