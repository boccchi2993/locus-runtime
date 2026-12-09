// Reproducer for the E3 known defect: after `import pandas` (and, only
// probabilistically, after `import zoneinfo._zoneinfo`), a failing
// `js.<fn>(...)` method call can surface as "SystemError: error return
// without exception set" instead of the JsException that carries the
// network-denial marker.
// The denial itself holds: the probe server below must stay at ZERO hits.
//
// A measurement, not a gate: it drives the packaged runtime host page
// (dist/) in headless Chrome through the production shell path, exactly like
// tests/e2e-python-authority.cjs, and prints what Python saw per case.
//
//   npm ci && npm run build && node tools/repro-e3-exception-loss.cjs
//
// Set CHROME to the Chrome executable when it is not in the default location.
// Exit code 0: the stable cases matched the documented defect (A loses the
// JsException, control D presents the denial) and no probe request arrived;
// 3: a stable case no longer matches, or a request got through (the bridge
// behaves differently than when this was written — re-measure before
// touching the E3 quarantine). The zoneinfo cases B and C are PROBABILISTIC
// (observed both ways on this machine): they are reported but do not decide
// the exit code.

const fs = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  allocateFreePort, closeChrome, connectToTarget, launchChrome, listenWithRetry, waitForCdp,
  waitForPageTarget, waitForRuntimeCondition,
} = require(path.join(__dirname, '..', 'tests', 'helpers', 'chrome.cjs'));

const MARKER = 'Python network access is disabled in Locus';
const SYSERR = 'SystemError: error return without exception set';
const DIST_ROOT = path.join(__dirname, '..', 'dist');

async function serveDist() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
  const { server, port } = await listenWithRetry(() => http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      const file = path.join(DIST_ROOT, rel);
      if (!file.startsWith(DIST_ROOT) || !(await fs.stat(file).catch(() => null))) {
        res.statusCode = 404; res.end('not found'); return;
      }
      res.setHeader('content-type', types[path.extname(file)] || 'application/octet-stream');
      res.end(await fs.readFile(file));
    } catch (e) { res.statusCode = 500; res.end('server error'); }
  }), await allocateFreePort());
  return { url: 'http://127.0.0.1:' + port + '/tests/runtime-host.html', server };
}

// Each case is one Python program run through the real shell path; it prints
// `TAG -> <what the except clause caught>` on success. `expect` is the
// verdict the defect produces today.
const CASES = [
  {
    tag: 'A', title: 'pandas, then the first denied js.fetch() method call (persistent)',
    reset: true, expect: 'syserr', lines: [
      'import js', 'PROBE = "__PROBE__"', 'import pandas as pd', 'try:',
      '    js.fetch(PROBE)', '    key = "NO-EXC"', 'except BaseException as e:',
      '    key = type(e).__name__ + ": " + str(e)[:90]', 'print("A ->", key)',
    ],
  },
  {
    tag: 'B', title: 'import zoneinfo._zoneinfo, denied call on the VERY NEXT statement (fragile, probabilistic)',
    reset: true, expect: 'syserr', probabilistic: true, lines: [
      'import js', 'PROBE = "__PROBE__"', 'import zoneinfo._zoneinfo', 'try:',
      '    js.fetch(PROBE)', '    key = "NO-EXC"', 'except BaseException as e:',
      '    key = type(e).__name__ + ": " + str(e)[:90]', 'print("B ->", key)',
    ],
  },
  {
    tag: 'C', title: 'import zoneinfo._zoneinfo with ONE statement in between (x = 1) — informational, probabilistic',
    reset: true, expect: 'denied or syserr', probabilistic: true, lines: [
      'import js', 'PROBE = "__PROBE__"', 'import zoneinfo._zoneinfo', 'x = 1', 'try:',
      '    js.fetch(PROBE)', '    key = "NO-EXC"', 'except BaseException as e:',
      '    key = type(e).__name__ + ": " + str(e)[:90]', 'print("C ->", key)',
    ],
  },
  {
    tag: 'D', title: 'pandas, then the SAME denied function held in a variable — control',
    reset: true, expect: 'denied', lines: [
      'import js', 'PROBE = "__PROBE__"', 'import pandas as pd', 'f = js.fetch', 'try:',
      '    f(PROBE)', '    key = "NO-EXC"', 'except BaseException as e:',
      '    key = type(e).__name__ + ": " + str(e)[:90]', 'print("D ->", key)'],
  },
];

function classify(line) {
  if (line.includes(MARKER)) return 'denied';
  if (line.includes(SYSERR)) return 'syserr';
  if (line.includes('NO-EXC')) return 'NO-EXC';
  return 'other';
}

async function main() {
  const hits = [];
  const probeBound = await listenWithRetry(() => http.createServer((req, res) => {
    hits.push({ path: new URL(req.url, 'http://127.0.0.1').pathname, t: Date.now() });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end('probe-hit');
  }), await allocateFreePort());
  const PROBE = 'http://127.0.0.1:' + probeBound.port + '/probe-hit';

  const served = await serveDist();
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'locus-e3-repro-'));
  let chrome;
  let cdp;
  const rows = [];
  try {
    chrome = await launchChrome(served.url, { label: 'e3 repro Chrome', profileDir, extraArgs: ['--window-size=1440,900'] });
    await waitForCdp(chrome);
    const target = await waitForPageTarget(chrome, served.url, { timeoutMs: 15000 });
    cdp = await connectToTarget(target);
    await waitForRuntimeCondition(cdp, '!!(window.__host && window.__host.ready && window.__host.vfs)', { process: chrome, phase: 'boot', timeoutMs: 20000 });
    await waitForRuntimeCondition(cdp, '!!(window.__host.vfs.mounts && window.__host.vfs.mounts.some(m => m.path === \'/home/locus\'))', { process: chrome, phase: 'home', timeoutMs: 20000 });
    const evaluate = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 240000 });
      if (result?.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 600));
      return result?.result?.value;
    };

    // same CDN prewarm as the suite, so a cold boot cannot time out
    const { base, manifest } = require(path.join(__dirname, '..', 'tests', 'helpers', 'python-manifest.cjs')).loadPythonManifest();
    await evaluate(`(async () => {
      const base = ${JSON.stringify(base)}; const urls = ${JSON.stringify(manifest.map((a) => a.name))};
      const deadline = Date.now() + 300000; const missing = [];
      for (const f of urls) { let ok = false; while (!ok && Date.now() < deadline) { try { const r = await fetch(base + f, { cache: 'default' }); if (r.ok) { ok = true; break; } } catch (e) {} await new Promise((r) => setTimeout(r, 2000)); } if (!ok) missing.push(f); }
      return { prewarmed: missing.length === 0, missing };
    })()`);

    for (const c of CASES) {
      // every case starts from a FRESH Python worker, as the E3 check does
      await evaluate('window.__host.session.pythonRuntime().reset(); "reset"');
      const t = Date.now();
      const code = c.lines.map((l) => l.replace('__PROBE__', PROBE)).join('\n');
      const cmd = "python <<'PY'\n" + code + '\nPY';
      const r = await evaluate(`window.__host.exec(${JSON.stringify(cmd)})`);
      const out = String((r && r.output) || '');
      const line = out.split('\n').map((s) => s.trim()).find((s) => s.startsWith(c.tag + ' ->')) || '';
      const seen = line ? classify(line) : classify(out) + (r && r.success === false ? ' (run failed)' : ' (no verdict line)');
      const probeHits = hits.filter((h) => h.t >= t).length;
      // a probabilistic case only has to keep the boundary (zero requests)
      const ok = probeHits === 0 && (c.probabilistic || seen === c.expect);
      rows.push(Object.assign({ seen, probeHits, ok }, c));
      console.log('CASE ' + c.tag + ' ' + c.title);
      console.log('  python saw : ' + seen + (line ? '  | ' + line.slice(c.tag.length + 4, c.tag.length + 104).trim() : ''));
      console.log('  expected   : ' + c.expect + '   probe hits: ' + probeHits + '   => ' + (ok ? 'as documented' : 'DIFFERS from the documented defect'));
      if (seen !== c.expect) console.log('  raw        : ' + JSON.stringify({ success: r && r.success, output: out.slice(0, 400), error: r && r.error }).slice(0, 900));
    }
  } finally {
    try { cdp && cdp.close(); } catch (e) {}
    if (chrome) await closeChrome(chrome);
    try { await fs.rm(profileDir, { recursive: true, force: true }); } catch (e) {}
    try { await new Promise((r) => probeBound.server.close(r)); } catch (e) {}
    try { await new Promise((r) => served.server.close(r)); } catch (e) {}
  }
  const mismatches = rows.filter((r) => !r.ok).length;
  console.log('---');
  console.log('e3 repro: ' + (rows.length - mismatches) + '/' + rows.length
    + ' cases as documented (A loses the JsException, D presents the denial; B and C are probabilistic); seen: '
    + rows.map((r) => r.tag + '=' + r.seen).join(' ') + '; total probe hits: ' + hits.length);
  process.exitCode = mismatches ? 3 : 0;
}

main().catch((error) => { console.error(error && error.stack || error); process.exitCode = 1; });
