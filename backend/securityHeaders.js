// backend/securityHeaders.js — the response headers every page and API call
// carries, via helmet.
//
// The Content-Security-Policy is a list of where the site may load things from.
// Anything not listed is refused by the browser, so injected script from
// anywhere else can't run, and no other site can frame the hall and trick an
// officer into clicking through it.
//
// ── NO 'unsafe-inline' FOR SCRIPTS ──────────────────────────────────────────
// This used to allow inline script site-wide, because the landing and command
// pages each carry one inline <script>. That switched XSS protection off for
// the React app too, where it matters most: an injected <script> in a guild
// name or a player name would have run. Instead, those inline scripts are
// allowed by their SHA-256 hash, computed from the files at boot. The pages are
// served as-is (res.sendFile), so the hash always matches what's sent, and
// editing a script needs no change here. Anything else inline is refused.
//
// When something stops loading after a change — a new font, an image host, an
// external API called from the browser — this list is where it gets added. The
// browser console names the directive that blocked it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const helmet = require('helmet');

// Static pages served from backend/ that carry inline <script> blocks.
const INLINE_SCRIPT_PAGES = ['landing.html', 'commands.html'];

// <script> with no src= attribute: an inline block.
const INLINE_SCRIPT = /<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;

// The hash a browser computes for an inline script's text. Not the file's raw
// bytes: the HTML parser turns every CRLF (and lone CR) into LF before the
// script is ever seen, so a file checked out with Windows line endings would
// otherwise produce a hash no browser matches — and the script would be
// blocked on that machine while passing on the Linux host. Untrimmed.
function browserScriptHash(text) {
  const normalized = text.replace(/\r\n?/g, '\n');
  return `'sha256-${crypto.createHash('sha256').update(normalized, 'utf8').digest('base64')}'`;
}

// 'sha256-…' sources for every inline script in `files`.
function inlineScriptHashes(files = INLINE_SCRIPT_PAGES.map((f) => path.join(__dirname, f))) {
  const out = new Set();
  for (const file of files) {
    let html;
    try { html = fs.readFileSync(file, 'utf8'); } catch { continue; } // page not shipped: nothing to allow
    for (const m of html.matchAll(INLINE_SCRIPT)) out.add(browserScriptHash(m[1]));
  }
  return [...out];
}

function directives({ production, scriptHashes }) {
  return {
    defaultSrc: ["'self'"],
    // The Vite build is all external module files. Paddle.js (checkout on
    // /setup) must load from Paddle's CDN — their docs forbid self-hosting it.
    scriptSrc: ["'self'", 'https://cdn.paddle.com', ...scriptHashes],
    // No onclick="…" and friends anywhere; refuse them outright.
    scriptSrcAttr: ["'none'"],
    // 'unsafe-inline' for React's style={{…}} attributes and the static pages'
    // <style> blocks. Inline styles can't run code; the script rules above are
    // the ones that matter.
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdn.paddle.com'],
    fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
    // Any HTTPS image, not a fixed list. The fixed list this replaced left out
    // cdn.questlog.gg, so every loot item icon imported from Questlog was
    // blocked. Avatars (Discord CDN), item icons, Supabase storage, Paddle's
    // checkout art — images can't execute, so the breadth costs little and a
    // fixed list breaks the next new host silently. blob: for local previews.
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    // Same-origin API; Paddle's checkout talks to Paddle. Nothing in the
    // browser calls Supabase directly — its images come through imgSrc, and the
    // roster image export draws text, not fetched pictures. (This used to list
    // *.supabase.co anyway.)
    connectSrc: ["'self'", 'https://*.paddle.com'],
    // Paddle opens checkout in its own frame.
    frameSrc: ['https://*.paddle.com'],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    // Nobody frames the hall — not even itself. Clickjacking defence.
    frameAncestors: ["'none'"],
    // Production is HTTPS; local dev on http://localhost would have every
    // request rewritten to https and fail.
    ...(production ? { upgradeInsecureRequests: [] } : {}),
  };
}

function securityHeaders({
  production = process.env.NODE_ENV === 'production',
  scriptHashes = inlineScriptHashes(),
} = {}) {
  return helmet({
    contentSecurityPolicy: { useDefaults: false, directives: directives({ production, scriptHashes }) },
    // Old-browser twin of frame-ancestors above.
    frameguard: { action: 'deny' },
    // HSTS only where there's HTTPS to pin. Sent over plain HTTP it's ignored
    // anyway, but leaving it off locally keeps the dev setup obviously simple.
    strictTransportSecurity: production,
    // The app is same-origin; this header can interfere with OAuth popups and
    // Paddle's checkout window and buys little here, so keep it relaxed.
    crossOriginOpenerPolicy: false,
  });
}

module.exports = { securityHeaders, directives, inlineScriptHashes, browserScriptHash, INLINE_SCRIPT_PAGES };
