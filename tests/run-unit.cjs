// Runs every Node unit suite sequentially. No internet required.
// Usage: node tests/run-unit.cjs   (npm test)
const { spawnSync } = require('child_process');
const path = require('path');

const SUITES = [
  'workspace.test.cjs',
  'opfs-workspace.test.cjs',
  'vfs.test.cjs',
  'shell.test.cjs',
  'shell-compat.test.cjs',
  'shell-compat2.test.cjs',
  'shell-compat3.test.cjs',
  'shell-compat4.test.cjs',
  'shell-compat5.test.cjs',
  'python-script-ergonomics.test.cjs',
  'vfs-audit.test.cjs',
  'network.test.cjs',
  'network-runtime.test.cjs',
  'network-credentials.test.cjs',
  'mcp-client.test.cjs',
  // structured connection reports (401 with the credential version that
  // went on the wire + host ownership of the state decision, 403 as a
  // refusal, timeout / cors / network via the origin probe, a replaced
  // credential opening a fresh session, the report never carrying the token)
  'mcp-connection-reports.test.cjs',
  'shell-mcp.test.cjs',
  'runtime-visibility.test.cjs',
  'mutation-policy.test.cjs',
  'grep-worker.test.cjs',
  'worker-init.test.cjs',
  'worker-output.test.cjs',
  'python-lifecycle.test.cjs',
  'python-authority.test.cjs',
  'python-bootstrap-integrity.test.cjs',
  'python-abi.test.cjs',
  'python-plugin-runtime.test.cjs',
  'shell-sleep.test.cjs',
  'runtime-standalone.test.mjs',
  'runtime-import-purity.test.mjs',
  'runtime-session-lifecycle.test.mjs',
  // chrome helper infrastructure (test/ci-port-chrome-readiness): the
  // DevToolsActivePort parsing and the EADDRINUSE service-port retry
  // ported from product PR #52 — parsing (normal / CRLF / missing second
  // line / malformed), the late-file waitForCdp path and the retry shapes
  'chrome-helper.test.cjs',
  'runtime-boundary.test.cjs',
];

let failed = 0;
for (const [index, s] of SUITES.entries()) {
  const ordinal = (index + 1) + '/' + SUITES.length;
  const startedAt = performance.now();
  console.log('[unit] start ' + ordinal);
  const r = spawnSync(process.execPath, [path.join(__dirname, s)], { stdio: 'inherit' });
  const durationMs = Math.round(performance.now() - startedAt);
  const outcome = r.error ? 'spawn error' : (r.signal || 'exit ' + r.status);
  console.log('[unit] end ' + ordinal + ' (' + durationMs + ' ms, ' + outcome + ')');
  if (r.status !== 0) {
    failed++;
    console.error('SUITE FAIL: ' + ordinal);
  }
}
console.log('---');
console.log(failed ? failed + ' suite(s) FAILED' : 'all ' + SUITES.length + ' suites passed');
process.exit(failed ? 1 : 0);
