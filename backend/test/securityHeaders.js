// Security headers — what a browser is told it may run. No database.
//
// The failure modes are opposite and both quiet: too loose (inline script
// allowed site-wide, so injected markup in a guild or player name runs) or too
// tight (a page's own script or an image host blocked, which reads as a broken
// page rather than a policy). Both are pinned here, against the real pages
// served through the real middleware.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const { securityHeaders, inlineScriptHashes, INLINE_SCRIPT_PAGES } = require('../securityHeaders');

const BACKEND = path.join(__dirname, '..');
const DIST_INDEX = path.join(BACKEND, '..', 'frontend', 'dist', 'index.html');

// The policy as a map of directive -> sources, from a response header.
const parseCsp = (header) => Object.fromEntries(String(header || '').split(';')
  .map((d) => d.trim().split(/\s+/)).filter((p) => p[0]).map(([k, ...v]) => [k, v]));

// Independent of securityHeaders.js's own regex: split on the closing tag and
// take everything after the opening tag of each block without a src attribute.
function inlineBodies(html) {
  const out = [];
  for (const chunk of html.split(/<\/script>/i).slice(0, -1)) {
    const open = chunk.lastIndexOf('<script');
    if (open === -1) continue;
    const tagEnd = chunk.indexOf('>', open);
    if (/\bsrc\s*=/.test(chunk.slice(open, tagEnd))) continue;
    out.push(chunk.slice(tagEnd + 1));
  }
  return out;
}
// Written out again rather than imported, so a mistake in the module isn't
// copied into the check: the HTML parser turns CRLF and lone CR into LF before
// a browser hashes a script. (The first version of both hashed raw bytes; a
// real browser blocked the landing page's script on a CRLF checkout while
// this test, agreeing with the module, passed.)
const browserHash = (body) => `'sha256-${crypto.createHash('sha256')
  .update(body.replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}'`;

async function serve(opts) {
  const app = express();
  app.use(securityHeaders(opts));
  for (const page of INLINE_SCRIPT_PAGES) {
    app.get(`/${page}`, (req, res) => res.sendFile(path.join(BACKEND, page)));
  }
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

describe('script policy', () => {
  let http;
  before(async () => { http = await serve({ production: false }); });
  after(() => http.server.close());

  for (const page of INLINE_SCRIPT_PAGES) {
    test(`${page}: every inline script it serves is allowed by hash`, async () => {
      const res = await fetch(`${http.base}/${page}`);
      const csp = parseCsp(res.headers.get('content-security-policy'));
      const bodies = inlineBodies(await res.text());
      assert.ok(bodies.length > 0, `${page} has no inline script — drop it from INLINE_SCRIPT_PAGES`);
      for (const b of bodies) assert.ok(csp['script-src'].includes(browserHash(b)), `missing hash for a script in ${page}`);
    });
  }

  test("no 'unsafe-inline' or 'unsafe-eval' for scripts, and no inline handlers", async () => {
    const csp = parseCsp((await fetch(`${http.base}/api/ping`)).headers.get('content-security-policy'));
    assert.ok(!csp['script-src'].includes("'unsafe-inline'"));
    assert.ok(!csp['script-src'].includes("'unsafe-eval'"));
    assert.deepEqual(csp['script-src-attr'], ["'none'"]);
  });

  test('a script hashes the same whatever line endings the file was checked out with', () => {
    // Windows checkouts have CRLF, the Linux host LF; the browser sees LF in both.
    const { browserScriptHash } = require('../securityHeaders');
    const lf = '\n  document.title = "x";\n  run();\n';
    assert.equal(browserScriptHash(lf.replace(/\n/g, '\r\n')), browserScriptHash(lf));
    assert.equal(browserScriptHash(lf.replace(/\n/g, '\r')), browserScriptHash(lf));
    assert.equal(browserScriptHash(lf), browserHash(lf));
  });

  test('only the hashes the pages need — nothing stale is allowed', () => {
    const expected = new Set(INLINE_SCRIPT_PAGES.flatMap((p) =>
      inlineBodies(fs.readFileSync(path.join(BACKEND, p), 'utf8')).map(browserHash)));
    assert.deepEqual(new Set(inlineScriptHashes()), expected);
  });

  test('the built app page needs no inline script', { skip: !fs.existsSync(DIST_INDEX) && 'frontend not built' }, () => {
    // The SPA is served from frontend/dist with this same policy and no hashes
    // of its own, so an inline script there would be blocked and blank the app.
    assert.deepEqual(inlineBodies(fs.readFileSync(DIST_INDEX, 'utf8')), []);
  });
});

describe('everything else', () => {
  test('images from any HTTPS host — Questlog item icons included', async () => {
    const http = await serve({ production: false });
    try {
      const csp = parseCsp((await fetch(`${http.base}/api/ping`)).headers.get('content-security-policy'));
      assert.ok(csp['img-src'].includes('https:'));
      assert.deepEqual(csp['frame-ancestors'], ["'none'"]);
      assert.deepEqual(csp['object-src'], ["'none'"]);
      assert.ok(csp['script-src'].includes('https://cdn.paddle.com'), 'Paddle checkout on /setup');
      assert.ok(csp['frame-src'].some((s) => s.includes('paddle.com')), 'Paddle checkout frame');
    } finally { http.server.close(); }
  });

  test('framing refused, and no HSTS or https upgrade outside production', async () => {
    const http = await serve({ production: false });
    try {
      const res = await fetch(`${http.base}/api/ping`);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('strict-transport-security'), null);
      assert.ok(!('upgrade-insecure-requests' in parseCsp(res.headers.get('content-security-policy'))));
    } finally { http.server.close(); }
  });

  test('production pins HTTPS', async () => {
    const http = await serve({ production: true });
    try {
      const res = await fetch(`${http.base}/api/ping`);
      assert.match(res.headers.get('strict-transport-security') || '', /max-age=\d+/);
      assert.ok('upgrade-insecure-requests' in parseCsp(res.headers.get('content-security-policy')));
    } finally { http.server.close(); }
  });
});
