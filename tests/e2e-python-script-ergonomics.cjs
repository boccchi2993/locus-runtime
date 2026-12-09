// Focused browser regression for file-script execution through the public
// RuntimeSession.execute shell path. Run directly with:
//   CHROME=/usr/bin/chromium node tests/e2e-python-script-ergonomics.cjs
// It intentionally avoids the separate Python authority/security suites.
const crypto = require('crypto');
const fs = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  allocateFreePort, closeChrome, connectToTarget, launchChrome, listenWithRetry,
  waitForCdp, waitForPageTarget, waitForRuntimeCondition,
} = require('./helpers/chrome.cjs');
const { loadPythonManifest } = require('./helpers/python-manifest.cjs');

const ROOT = path.join(__dirname, '..');
const ASSET_CACHE_DIR = path.join(ROOT, 'tmp-f04b-probe', 'pyodide');
const { base: PYODIDE_BASE, manifest } = loadPythonManifest();

function verifyAsset(bytes, entry) {
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== entry.size || sha256 !== entry.sha256) {
    throw new Error('pinned Pyodide asset verification failed: ' + entry.name
      + ' (size ' + bytes.length + '/' + entry.size + ', sha256 ' + sha256 + ')');
  }
  return sha256;
}

async function loadAssets() {
  const assets = new Map();
  await fs.mkdir(ASSET_CACHE_DIR, { recursive: true });
  for (const entry of manifest) {
    const file = path.join(ASSET_CACHE_DIR, entry.name);
    let bytes;
    try {
      bytes = await fs.readFile(file);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
      // Use the declared official release URL. curl honors the Cloud proxy
      // and CA trust configuration used for this real-browser check.
      execFileSync('curl', [
        '--fail', '--location', '--silent', '--show-error', '--max-time', '180',
        '--output', file, PYODIDE_BASE + entry.name,
      ], { stdio: 'inherit' });
      bytes = await fs.readFile(file);
    }
    const sha256 = verifyAsset(bytes, entry);
    assets.set(entry.name, bytes);
    console.log('# verified official asset ' + entry.name + ' size=' + bytes.length + ' sha256=' + sha256);
  }
  return assets;
}

function buildPage() {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Python scripts</title></head><body>'
    + '<script type="module">'
    + 'import { createRuntime, createMemoryWorkspace } from "/src/index.js";'
    + 'import { PY_WORKER_SOURCE, GREP_WORKER_SOURCE } from "/src/worker-assets.js";'
    + 'var nativeFetch = window.fetch.bind(window);'
    + 'var cdn = ' + JSON.stringify(PYODIDE_BASE) + ';'
    + 'window.fetch = function (input, init) {'
    + '  var url = typeof input === "string" ? input : (input && input.url) || String(input);'
    + '  if (url.indexOf(cdn) === 0) return nativeFetch("/assets/" + url.slice(cdn.length), init);'
    + '  return nativeFetch(input, init);'
    + '};'
    + 'window.__scriptErgo = { ready: false, error: null };'
    + '(async function () {'
    + '  var host = await createRuntime({ workerAssets: { pyWorkerSource: PY_WORKER_SOURCE, grepWorkerSource: GREP_WORKER_SOURCE } });'
    + '  var session = host.createSession();'
    + '  var workspace = createMemoryWorkspace({ dirs: ["sub"] });'
    + '  await workspace.write("sub/print_file.py", "import sys\\nprint(__file__)\\nprint(sys.argv[1:])\\n");'
    + '  await workspace.write("sub/async_script.py", "import asyncio\\nawait asyncio.sleep(0)\\nprint(\\"ASYNC_OK\\", __file__)\\n");'
    + '  await workspace.write("sub/exit_two.py", "import sys\\nsys.exit(2)\\n");'
    + '  await workspace.write("sub/exit_huge.py", "import sys\\nsys.exit(9007199254740993)\\n");'
    + '  await workspace.write("sub/name_error.py", "print(missing_name)\\n");'
    + '  window.__scriptErgo.run = function (command) {'
    + '    return session.execute({ kind: "shell", input: command, context: { filesystem: workspace } });'
    + '  };'
    + '  window.__scriptErgo.runPython = function (code) {'
    + '    return session.execute({ kind: "python", input: code, context: { filesystem: workspace } });'
    + '  };'
    + '  window.__scriptErgo.dispose = function () { host.dispose("script ergonomics e2e complete"); };'
    + '  window.__scriptErgo.ready = true;'
    + '})().catch(function (error) { window.__scriptErgo.error = String(error && error.stack || error); });'
    + '<\/script></body></html>';
}

async function evaluate(cdp, expression, timeoutMs) {
  const result = await cdp.send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs || 240000,
  });
  if (result?.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 1000));
  return result?.result?.value;
}

async function main() {
  const assets = await loadAssets();
  const pageHtml = buildPage();
  let chrome = null;
  let cdp = null;
  let server = null;
  let profileDir = null;
  let passed = 0;
  let failed = 0;
  const check = (name, condition, details) => {
    if (condition) {
      passed++;
      console.log('PASS ' + name);
    } else {
      failed++;
      console.log('FAIL ' + name + (details ? ' | ' + details : ''));
    }
  };
  const bound = await listenWithRetry(() => http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(pageHtml);
      return;
    }
    if (url.pathname.startsWith('/src/')) {
      const srcRoot = path.join(ROOT, 'src');
      const file = path.resolve(srcRoot, url.pathname.slice('/src/'.length));
      if (!file.startsWith(srcRoot + path.sep)) { res.statusCode = 403; res.end('forbidden'); return; }
      try {
        res.setHeader('content-type', 'text/javascript; charset=utf-8');
        res.end(await fs.readFile(file));
      } catch (error) {
        res.statusCode = 404;
        res.end('not found');
      }
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      const name = url.pathname.slice('/assets/'.length);
      const bytes = assets.get(name);
      if (!bytes) { res.statusCode = 404; res.end('unknown asset'); return; }
      res.setHeader('content-type', manifest.find((entry) => entry.name === name).mime);
      res.setHeader('content-length', bytes.length);
      res.setHeader('cache-control', 'no-store');
      res.end(bytes);
      return;
    }
    if (url.pathname === '/favicon.ico') { res.statusCode = 204; res.end(); return; }
    res.statusCode = 404;
    res.end('not found');
  }), await allocateFreePort());
  server = bound.server;
  const pageUrl = 'http://127.0.0.1:' + bound.port + '/';

  try {
    profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'locus-script-ergonomics-'));
    chrome = await launchChrome(pageUrl, {
      chromePath: process.env.CHROME,
      label: 'Python script ergonomics Chromium',
      profileDir,
    });
    await waitForCdp(chrome);
    const target = await waitForPageTarget(chrome, pageUrl, { timeoutMs: 20000 });
    cdp = await connectToTarget(target);
    await waitForRuntimeCondition(cdp,
      '!!(window.__scriptErgo && (window.__scriptErgo.ready || window.__scriptErgo.error))',
      { process: chrome, phase: 'script-ergonomics-page', timeoutMs: 30000 });
    const state = await evaluate(cdp, 'window.__scriptErgo');
    if (!state || !state.ready) throw new Error('page initialization failed: ' + (state && state.error));
    console.log('# executing scripts through real Chromium RuntimeSession.execute');

    const fileRun = await evaluate(cdp,
      'window.__scriptErgo.run("cd sub && python print_file.py alpha \'two words\'")');
    console.log('# __file__/argv result: ' + JSON.stringify(fileRun));
    check('Python file script receives absolute __file__ and argv',
      fileRun.ok === true && fileRun.output.includes('/mnt/workspace/sub/print_file.py')
      && fileRun.output.includes('alpha') && fileRun.output.includes('two words'), JSON.stringify(fileRun));

    const contextAfter = await evaluate(cdp,
      'window.__scriptErgo.runPython(' + JSON.stringify('import sys\nprint(globals().get("__file__"))\nprint(sys.argv)') + ')');
    console.log('# restored Python context result: ' + JSON.stringify(contextAfter));
    check('script __file__ and sys.argv are restored after file execution',
      contextAfter.success === true
      && !contextAfter.stdout.includes('/mnt/workspace/sub/print_file.py')
      && !contextAfter.stdout.includes('two words'), JSON.stringify(contextAfter));

    const asyncRun = await evaluate(cdp,
      'window.__scriptErgo.run("cd sub && python async_script.py")');
    console.log('# top-level await result: ' + JSON.stringify(asyncRun));
    check('Python file script permits top-level await',
      asyncRun.ok === true && asyncRun.output.includes('ASYNC_OK')
      && asyncRun.output.includes('/mnt/workspace/sub/async_script.py'), JSON.stringify(asyncRun));

    const exitTwo = await evaluate(cdp,
      'window.__scriptErgo.run("cd sub && python exit_two.py")');
    console.log('# SystemExit(2) result: ' + JSON.stringify(exitTwo));
    check('Python SystemExit(2) preserves its numeric exit code',
      exitTwo.ok === false && exitTwo.exitCode === 2, JSON.stringify(exitTwo));

    const exitHuge = await evaluate(cdp,
      'window.__scriptErgo.run("cd sub && python exit_huge.py")');
    console.log('# oversized SystemExit result: ' + JSON.stringify(exitHuge));
    check('oversized Python exit remains failed with exact-value diagnostic',
      exitHuge.ok === false && exitHuge.exitCode === 1
      && /9007199254740993.*mapped to 1/.test(exitHuge.output), JSON.stringify(exitHuge));

    const cExit = await evaluate(cdp,
      'window.__scriptErgo.run(' + JSON.stringify('cd sub && python -c "import sys; sys.exit(2)"') + ')');
    console.log('# python -c SystemExit(2) result: ' + JSON.stringify(cExit));
    check('python -c preserves SystemExit(2)', cExit.ok === false && cExit.exitCode === 2, JSON.stringify(cExit));

    const heredocExit = await evaluate(cdp,
      'window.__scriptErgo.run(' + JSON.stringify("python <<'PY'\nimport sys\nsys.exit(2)\nPY") + ')');
    console.log('# python heredoc SystemExit(2) result: ' + JSON.stringify(heredocExit));
    check('python heredoc preserves SystemExit(2)', heredocExit.ok === false && heredocExit.exitCode === 2,
      JSON.stringify(heredocExit));

    const directExit = await evaluate(cdp,
      'window.__scriptErgo.runPython(' + JSON.stringify('import sys\nsys.exit(2)') + ')');
    console.log('# direct Python SystemExit(2) result: ' + JSON.stringify(directExit));
    check('direct Python calls preserve SystemExit(2)', directExit.success === false && directExit.exitCode === 2,
      JSON.stringify(directExit));

    const nameError = await evaluate(cdp,
      'window.__scriptErgo.run("cd sub && python name_error.py")');
    console.log('# NameError result: ' + JSON.stringify(nameError));
    check('Python NameError remains a nonzero script failure',
      nameError.ok === false && nameError.exitCode === 1 && /NameError/.test(nameError.output), JSON.stringify(nameError));
  } finally {
    if (cdp) {
      try { await evaluate(cdp, 'window.__scriptErgo && window.__scriptErgo.dispose && window.__scriptErgo.dispose()'); } catch (error) {}
      try { await cdp.close(); } catch (error) {}
    }
    if (chrome) await closeChrome(chrome);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (profileDir) await fs.rm(profileDir, { recursive: true, force: true });
  }

  console.log(passed + '/9 Python script ergonomics Chromium checks passed');
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
