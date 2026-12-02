// MCP structured connection reports (node, mocked fetch — no network).
// Run: node tests/mcp-connection-reports.test.cjs
//
// The runtime REPORTS every connection-relevant outcome to the port as one
// plain object and never picks the user-facing dialog: 401 carries the
// credential VERSION that went on the wire (a stale refusal must not drop
// a newer connection — the host decides, by returning true), 403 is
// reported as a refusal rather than a connection loss, transport failures
// are told apart as timeout / cors / network by one origin probe, and a
// replaced credential opens a fresh session. Legacy ports (no
// reportConnection) keep the exact pre-existing state writes.

const M = require('./helpers/core.cjs');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS ' + name); }
  else { failed++; console.log('FAIL ' + name + (detail !== undefined ? ' | ' + JSON.stringify(detail).slice(0, 400) : '')); }
}

const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(e); });

// --- fetch mock: ordered-routes fake MCP server ---
const calls = [];
const routes = [];
function on(match, respond) { routes.push({ match, respond }); }
function resetServer() { calls.length = 0; routes.length = 0; }
let probeBehavior = 'unreachable'; // 'unreachable' | 'reachable' | 'hang'
global.fetch = async (url, opts) => {
  const rawBody = opts && opts.body;
  const call = {
    url: String(url),
    method: (opts && opts.method) || 'GET',
    mode: (opts && opts.mode) || 'cors',
    headers: (opts && opts.headers) || {},
    body: rawBody == null ? null
      : typeof rawBody === 'string' ? JSON.parse(rawBody)
        : JSON.parse(new TextDecoder('utf-8').decode(rawBody instanceof Uint8Array
          ? rawBody : new Uint8Array(rawBody))),
  };
  calls.push(call);
  // The no-cors origin probe (GET <origin>/) is answered by its own knob.
  if (call.method === 'GET' && call.mode === 'no-cors') {
    if (probeBehavior === 'reachable') return new Response('root', { status: 404 });
    if (probeBehavior === 'hang') {
      // A hanging origin: fetch() itself does not resolve until the deadline
      // aborts it — exactly what a real browser does with the signal.
      return new Promise((_, reject) => {
        opts.signal.addEventListener('abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    throw new TypeError('Failed to fetch');
  }
  for (const r of routes) {
    if (r.match(call)) return r.respond(call);
  }
  throw new TypeError('no mock route for ' + url);
};

const enc = new TextEncoder();
function jsonRpc(result, headers, id) {
  const wire = { jsonrpc: '2.0' };
  if (id !== undefined) wire.id = id;
  wire.result = result;
  return new Response(JSON.stringify(wire),
    { status: 200, headers: Object.assign({ 'content-type': 'application/json' }, headers) });
}
function sseResponse(chunks, headers) {
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === 'string' ? enc.encode(c) : c);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: Object.assign({ 'content-type': 'text/event-stream' }, headers) });
}
function statusResponse(status) {
  return new Response('no', { status: status, headers: { 'content-type': 'text/plain' } });
}
const byMethod = (m) => (c) => !!(c.body && c.body.method === m);
const countBody = (m) => calls.filter((c) => c.body && c.body.method === m).length;
const probes = () => calls.filter((c) => c.method === 'GET' && c.mode === 'no-cors');
async function errOf(p) { try { await p; return null; } catch (e) { return e; } }

// --- fixtures ---
const URL_ = 'https://mcp.acme.test/mcp';
const TOKEN_V7 = 'test-token-version-7';
const TOKEN_V8 = 'test-token-version-8';
function serverRecord(extra) {
  return Object.assign({
    id: 'acme', displayName: 'Acme Documents', description: 'Acme docs server',
    url: URL_, auth: 'bearer', credential: 'ACME_TOKEN', state: 'connected',
  }, extra || {});
}
// A port WITH reportConnection. `take` decides ownership per report (the
// host's stale-version logic); reports are recorded for assertions.
function reportingPort(servers, take) {
  const states = {};
  const notes = [];
  const reports = [];
  return {
    servers: async () => servers,
    setState: (id, state, reason) => { states[id] = { state: state, reason: reason }; },
    states: states,
    noteFailure: (id, token) => { notes.push({ serverId: id, token: token }); },
    noteSuccess: (id) => { notes.push({ serverId: id, token: null }); },
    notes: notes,
    reportConnection: (id, report) => { reports.push(Object.assign({ serverId: id }, report)); return !!(take && take(report)); },
    reports: reports,
    elicit: async () => ({ action: 'cancel' }),
  };
}
// Credential port whose current version/token the test swaps mid-flight.
function credentialPort() {
  const current = { version: 7, token: TOKEN_V7 };
  return {
    current,
    bindings: async () => [{
      name: 'ACME_TOKEN', origin: 'https://mcp.acme.test', pathPrefix: '/',
      header: 'Authorization', scheme: 'Bearer', state: 'connected', version: current.version,
    }],
    value: async () => current.token,
  };
}
function onHappyHandshake(opts) {
  const o = opts || {};
  on(byMethod('initialize'), (c) => jsonRpc({
    protocolVersion: o.version || '2025-06-18',
    capabilities: { tools: {} },
    serverInfo: { name: 'acme-mcp', version: '1.4.0' },
  }, { 'mcp-session-id': 'sess-' + (c.headers.authorization || '').slice(-1) }, c.body.id));
  on(byMethod('notifications/initialized'), () => new Response(null, { status: 202 }));
  on(byMethod('tools/list'), (c) => (o.toolsListBehavior ? o.toolsListBehavior(c)
    : jsonRpc({ tools: [{ name: 'search', description: 'Search' }] }, {}, c.body.id)));
}

(async () => {
  const originalProbeMs = M.MCP_LIMITS.corsProbeTimeoutMs;
  {
    // ============ 1. 401: the report carries the credential version that went on the wire ============
    {
      resetServer();
      const creds = credentialPort();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake();
      let refuseCalls = true;
      on(byMethod('tools/call'), (c) => (refuseCalls ? statusResponse(401)
        : jsonRpc({ content: [{ type: 'text', text: 'ok for ' + (c.headers.authorization || '').slice(-1) }] }, {}, c.body.id)));
      const client = M.createMcpTaskClient(port, { credentials: creds });
      const tools = await client.listTools('acme');
      check('1a handshake + tools/list succeeded first', tools.length === 1 && port.reports.length === 0, port.reports);
      const e = await errOf(client.callTool('acme', 'search', { q: 'x' }));
      check('1a the 401 on tools/call is the credential-refused error (wording unchanged)',
        e && e.mcpCode === 'credential-refused' && /http-401/.test(e.message)
        && e.message.indexOf(TOKEN_V7) === -1, e && e.message);
      check('1a ONE structured report was delivered for the 401',
        port.reports.length === 1, port.reports);
      const r = port.reports[0];
      check('1a report shape: kind credential-rejected, httpStatus 401, phase call, tool, credential, version',
        r.serverId === 'acme' && r.kind === 'credential-rejected' && r.httpStatus === 401
        && r.phase === 'call' && r.tool === 'search' && r.credential === 'ACME_TOKEN'
        && r.credentialVersion === 7 && r.reason === null, r);
      check('1a with the port taking ownership the runtime wrote NO state',
        !port.states.acme, port.states);
      check('1a tools/call was sent exactly once (no retry of a refused call)', countBody('tools/call') === 1);
      check('1a the call that got 401 carried the version-7 token',
        calls.find(byMethod('tools/call')).headers.authorization === 'Bearer ' + TOKEN_V7);
      // After the host replaced the credential (version 8), the next use
      // re-handshakes with the NEW token and succeeds.
      creds.current.version = 8;
      creds.current.token = TOKEN_V8;
      refuseCalls = false;
      const again = await client.callTool('acme', 'search', { q: 'x' });
      check('1b after the credential was replaced the next call re-handshakes with the NEW token',
        countBody('initialize') === 2
        && calls.filter(byMethod('initialize'))[1].headers.authorization === 'Bearer ' + TOKEN_V8
        && again.result.content[0].text === 'ok for 8',
        { inits: countBody('initialize'), res: again.result });
      check('1b the successful call carried the new token and the session issued for it',
        calls.filter(byMethod('tools/call'))[1].headers.authorization === 'Bearer ' + TOKEN_V8
        && calls.filter(byMethod('tools/call'))[1].headers['mcp-session-id'] === 'sess-8');
      check('1b no further report for the recovered call', port.reports.length === 1);
    }

    // ============ 2. 401: a port that declines ownership gets the legacy state write ============
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => false);
      onHappyHandshake();
      on(byMethod('tools/call'), () => statusResponse(401));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      await client.listTools('acme');
      const e = await errOf(client.callTool('acme', 'search', { q: 'x' }));
      check('2a a declining port still receives the report', port.reports.length === 1
        && port.reports[0].kind === 'credential-rejected' && port.reports[0].credentialVersion === 7);
      check('2a the runtime then writes needs-connection itself (legacy behavior intact)',
        e && e.mcpCode === 'credential-refused' && port.states.acme
        && port.states.acme.state === 'needs-connection', port.states);
    }

    // ============ 3. 401: a port without reportConnection / a throwing one ============
    {
      resetServer();
      const states = {};
      const port = {
        servers: async () => [serverRecord()],
        setState: (id, state) => { states[id] = state; },
        elicit: async () => ({ action: 'cancel' }),
      };
      onHappyHandshake();
      on(byMethod('tools/call'), () => statusResponse(401));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      await client.listTools('acme');
      const e = await errOf(client.callTool('acme', 'search', { q: 'x' }));
      check('3a a port without reportConnection gets exactly the legacy needs-connection write',
        e && e.mcpCode === 'credential-refused' && states.acme === 'needs-connection', states);
    }
    {
      resetServer();
      const port = reportingPort([serverRecord()], null);
      port.reportConnection = () => { throw new Error('host report sink exploded'); };
      onHappyHandshake();
      on(byMethod('tools/call'), () => statusResponse(401));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      await client.listTools('acme');
      const e = await errOf(client.callTool('acme', 'search', { q: 'x' }));
      check('3b a throwing report sink never breaks the client and falls back to the legacy write',
        e && e.mcpCode === 'credential-refused' && port.states.acme
        && port.states.acme.state === 'needs-connection', { e: e && e.message, states: port.states });
      unhandled.length = 0;
    }

    // ============ 4. 401 on initialize (first handshake) ============
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), () => statusResponse(401));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('4a initialize 401 → credential-refused wording, phase initialize in the report, no runtime state write',
        e && e.mcpCode === 'credential-refused' && /http-401/.test(e.message)
        && port.reports.length === 1 && port.reports[0].phase === 'initialize'
        && port.reports[0].credentialVersion === 7 && !port.states.acme, port.reports);
      check('4a the handshake request carried the version-7 token',
        calls.find(byMethod('initialize')).headers.authorization === 'Bearer ' + TOKEN_V7);
    }

    // ============ 5. concurrency: two calls in flight, the credential replaced in between ============
    {
      resetServer();
      const creds = credentialPort();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake();
      let releaseFirst;
      const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
      let callNo = 0;
      on(byMethod('tools/call'), (c) => {
        callNo++;
        const mine = callNo;
        if (mine === 1) {
          // Sent with version 7; its 401 lands only after the host moved on.
          return firstGate.then(() => statusResponse(401));
        }
        return jsonRpc({ content: [{ type: 'text', text: 'ok ' + mine }] }, {}, c.body.id);
      });
      const client = M.createMcpTaskClient(port, { credentials: creds });
      await client.listTools('acme');
      const first = client.callTool('acme', 'search', { q: 'first' });
      // Let the first request go out, then replace the credential.
      while (countBody('tools/call') < 1) await new Promise((r) => setTimeout(r, 5));
      creds.current.version = 8;
      creds.current.token = TOKEN_V8;
      const second = client.callTool('acme', 'search', { q: 'second' });
      const secondRes = await second;
      releaseFirst();
      const firstErr = await errOf(first);
      check('5a the second call (sent with version 8) succeeded while the first was still in flight',
        secondRes && secondRes.result.content[0].text === 'ok 2', secondRes && secondRes.result);
      check('5b the stale 401 reports version 7 — the version its own request carried — and nothing else',
        firstErr && firstErr.mcpCode === 'credential-refused'
        && port.reports.length === 1 && port.reports[0].kind === 'credential-rejected'
        && port.reports[0].credentialVersion === 7, port.reports);
      const sent = calls.filter(byMethod('tools/call'));
      check('5c the two calls went out with the two different tokens, in order',
        sent[0].headers.authorization === 'Bearer ' + TOKEN_V7
        && sent[1].headers.authorization === 'Bearer ' + TOKEN_V8,
        sent.map((c) => c.headers.authorization));
      check('5d the runtime wrote no state (ownership with the host) and sent each call exactly once',
        !port.states.acme && countBody('tools/call') === 2);
      check('5e no unhandled rejection from the contained paths', unhandled.length === 0, unhandled.map(String));
    }

    // ============ 6. 403 ============
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), () => statusResponse(403));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('6a initialize 403 → unavailable (legacy state write kept), report kind forbidden / phase initialize',
        e && e.mcpCode === 'unavailable' && /http-403/.test(e.message)
        && port.states.acme && port.states.acme.state === 'unavailable' && port.states.acme.reason === 'http-403'
        && port.reports.length === 1 && port.reports[0].kind === 'forbidden'
        && port.reports[0].phase === 'initialize' && port.reports[0].httpStatus === 403,
        { e: e && e.message, states: port.states, reports: port.reports });
      check('6a the initialize-403 message says what a 403 means', /not allowed to start a session/.test(e.message));
    }
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake();
      let refuse = true;
      on(byMethod('tools/call'), (c) => (refuse ? statusResponse(403)
        : jsonRpc({ content: [{ type: 'text', text: 'fine' }] }, {}, c.body.id)));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      await client.listTools('acme');
      const e = await errOf(client.callTool('acme', 'search', { q: 'x' }));
      check('6b tools/call 403 → mcpCode forbidden, names the tool, is NOT outcome-unknown',
        e && e.mcpCode === 'forbidden' && /the call to search/ .test(e.message)
        && /http-403/.test(e.message) && !e.lostReason && e.message.indexOf(TOKEN_V7) === -1, e && { m: e.message, l: e.lostReason });
      check('6b tools/call 403 writes NO state and NO transient note (the credential is fine)',
        !port.states.acme && port.notes.filter((n) => n.token).length === 0, { states: port.states, notes: port.notes });
      check('6b the report names kind forbidden, phase call, the tool and the credential version',
        port.reports.length === 1 && port.reports[0].kind === 'forbidden'
        && port.reports[0].phase === 'call' && port.reports[0].tool === 'search'
        && port.reports[0].credentialVersion === 7 && port.reports[0].httpStatus === 403, port.reports);
      check('6b the refused call was sent exactly once', countBody('tools/call') === 1);
      // The session is still good: the next call goes through without a re-handshake.
      refuse = false;
      const ok = await client.callTool('acme', 'search', { q: 'y' });
      check('6b after a 403 the session stays usable (no re-handshake needed)',
        ok.result.content[0].text === 'fine' && countBody('initialize') === 1);
    }
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake({ toolsListBehavior: () => statusResponse(403) });
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('6c tools/list 403 → forbidden with phase tools-list',
        e && e.mcpCode === 'forbidden' && port.reports.length === 1
        && port.reports[0].phase === 'tools-list' && port.reports[0].tool === null, port.reports);
    }

    // ============ 7. transient: 5xx ============
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake();
      on(byMethod('tools/call'), () => statusResponse(503));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      await client.listTools('acme');
      const e = await errOf(client.callTool('acme', 'search', { q: 'x' }));
      check('7a 503 → transient unreachable (legacy note + state kept) and reported as unavailable/http-503',
        e && e.mcpCode === 'unreachable' && /http-503/.test(e.message)
        && port.notes.some((n) => n.token === 'http-503') && !port.states.acme
        && port.reports.length === 1 && port.reports[0].kind === 'unavailable'
        && port.reports[0].reason === 'http-503' && port.reports[0].httpStatus === 503,
        { e: e && e.message, reports: port.reports });
    }

    // ============ 8. transport: timeout / cors / network ============
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake();
      // The transport layer's own timeout classification (the deadline error
      // openDirectIncremental raises), raised by the fake transport.
      on(byMethod('tools/call'), () => { throw Object.assign(new Error('deadline'), { networkCode: 'network_timeout' }); });
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      await client.listTools('acme');
      const e = await errOf(client.callTool('acme', 'search', { q: 'x' }));
      check('8a a timed-out tools/call stays outcome-unknown (never re-sent) and is reported as unreachable/timeout',
        e && e.mcpCode === 'outcome-unknown' && /\(timeout\)/.test(e.message)
        && port.reports.length === 1 && port.reports[0].kind === 'unreachable'
        && port.reports[0].reason === 'timeout' && port.reports[0].phase === 'call'
        && port.notes.some((n) => n.token === 'timeout') && countBody('tools/call') === 1,
        { e: e && e.message, reports: port.reports });
      check('8a no origin probe was sent for a timeout', probes().length === 0);
      // Fresh routes (ordered matching): handshake only, then a tools/list that times out.
      resetServer();
      const port2 = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), (c) => jsonRpc({ protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'acme-mcp', version: '1.4.0' } }, { 'mcp-session-id': 'sess-t' }, c.body.id));
      on(byMethod('notifications/initialized'), () => new Response(null, { status: 202 }));
      on(byMethod('tools/list'), () => { throw Object.assign(new Error('deadline'), { networkCode: 'network_timeout' }); });
      const client2 = M.createMcpTaskClient(port2, { credentials: credentialPort() });
      const e2 = await errOf(client2.listTools('acme'));
      check('8a a timed-out READ-ONLY tools/list is unreachable(timeout) (not resent: timeouts are not retry-eligible) and reported',
        e2 && e2.mcpCode === 'unreachable' && /\(timeout\)/.test(e2.message)
        && port2.reports.length === 1 && port2.reports[0].reason === 'timeout'
        && port2.reports[0].phase === 'tools-list'
        && calls.filter((c) => c.body && c.body.method === 'tools/list').length === 1
        && probes().length === 0,
        { e: e2 && e2.message, reports: port2.reports });
    }
    {
      resetServer();
      probeBehavior = 'reachable'; // the origin answers the probe → the failure was CORS
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), () => { throw new TypeError('Failed to fetch'); });
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('8b transport TypeError + reachable origin → unreachable(cors), reported and noted as cors',
        e && e.mcpCode === 'unreachable' && /\(cors\)/.test(e.message)
        && port.reports.some((r) => r.kind === 'unreachable' && r.reason === 'cors')
        && port.notes.some((n) => n.token === 'cors'),
        { e: e && e.message, reports: port.reports });
      check('8b every probe is one no-cors GET to the server ORIGIN, unauthenticated, no body',
        probes().length === 2 && probes().every((c) => c.url === 'https://mcp.acme.test/'
          && !c.headers.authorization && c.body === null), probes());
      check('8b the readonly initialize was still resent exactly once (legacy retry kept), so two probes in total',
        calls.filter(byMethod('initialize')).length === 2 && probes().length === 2);
      check('8b no state write for a transport failure', !port.states.acme);
    }
    {
      resetServer();
      probeBehavior = 'unreachable';
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), () => { throw new TypeError('Failed to fetch'); });
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('8c transport TypeError + unreachable origin → unreachable(network)',
        e && e.mcpCode === 'unreachable' && /\(network\)/.test(e.message)
        && port.reports.some((r) => r.kind === 'unreachable' && r.reason === 'network'),
        { e: e && e.message, reports: port.reports });
      check('8c one probe per failed attempt (initialize resent once) and every report names the credential version',
        probes().length === 2 && port.reports.length === 2
        && port.reports.every((r) => r.credentialVersion === 7), port.reports);
    }
    {
      resetServer();
      probeBehavior = 'reachable';
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), () => { throw new TypeError('Failed to fetch'); });
      // The host's per-client knob disables the probe (the frozen limits stay untouched).
      const client = M.createMcpTaskClient(port, { credentials: credentialPort(), corsProbeTimeoutMs: 0 });
      const e = await errOf(client.listTools('acme'));
      check('8d with the probe disabled the classification stays network and NO probe is sent',
        e && /\(network\)/.test(e.message) && probes().length === 0, e && e.message);
    }
    {
      resetServer();
      probeBehavior = 'hang';
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), () => { throw new TypeError('Failed to fetch'); });
      const t0 = Date.now();
      // A short probe deadline keeps this fast; a hanging probe resolves as network after it.
      const client = M.createMcpTaskClient(port, { credentials: credentialPort(), corsProbeTimeoutMs: 300 });
      const e = await errOf(client.listTools('acme'));
      const dt = Date.now() - t0;
      check('8e a hanging probe is bounded by its deadline and classified network',
        e && /(network)/.test(e.message) && dt < 5000 && dt >= 250, { dt, m: e && e.message });
    }

    // ============ 9. needs-connection: reported when the task asks for the server ============
    {
      resetServer();
      const port = reportingPort([serverRecord({ state: 'needs-connection' })], () => true);
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('9a a use of a needs-connection server is reported (credential named) with nothing sent',
        e && e.mcpCode === 'needs-connection' && port.reports.length === 1
        && port.reports[0].kind === 'needs-connection' && port.reports[0].credential === 'ACME_TOKEN'
        && calls.length === 0 && !port.states.acme, { reports: port.reports, calls: calls.length });
      const e2 = await errOf(client.callTool('acme', 'search', {}));
      check('9a a second use reports again (the host dedupes), still nothing sent',
        e2 && e2.mcpCode === 'needs-connection' && port.reports.length === 2 && calls.length === 0);
      const list = await client.servers();
      check('9b the pure listing path sends nothing and reports nothing',
        list.length === 1 && port.reports.length === 2 && calls.length === 0);
    }

    // ============ 10. a replaced credential opens a fresh session even without a 401 ============
    {
      resetServer();
      const creds = credentialPort();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake();
      const client = M.createMcpTaskClient(port, { credentials: creds });
      await client.listTools('acme');
      check('10a first handshake with the version-7 token', countBody('initialize') === 1
        && calls.find(byMethod('initialize')).headers.authorization === 'Bearer ' + TOKEN_V7);
      await client.listTools('acme');
      check('10a unchanged credential → session reused (no second handshake)', countBody('initialize') === 1);
      creds.current.version = 8;
      creds.current.token = TOKEN_V8;
      await client.listTools('acme');
      check('10b replaced credential → a fresh handshake with the NEW token and its session id',
        countBody('initialize') === 2
        && calls.filter(byMethod('initialize'))[1].headers.authorization === 'Bearer ' + TOKEN_V8
        && calls.filter(byMethod('tools/list'))[1].headers['mcp-session-id'] === 'sess-8',
        calls.filter(byMethod('tools/list')).map((c) => c.headers['mcp-session-id']));
      check('10b a silent replacement produces no report', port.reports.length === 0);
    }

    // ============ 11. unsupported protocol + failed initialization notification ============
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), (c) => jsonRpc({ protocolVersion: '1999-01-01', capabilities: {}, serverInfo: { name: 'x', version: '1' } }, {}, c.body.id));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('11a an unsupported protocol is reported as unavailable/unsupported-protocol with the credential version',
        e && e.mcpCode === 'unsupported-protocol' && port.states.acme
        && port.states.acme.state === 'unavailable' && port.states.acme.reason === 'unsupported-protocol'
        && port.reports.length === 1 && port.reports[0].kind === 'unavailable'
        && port.reports[0].reason === 'unsupported-protocol' && port.reports[0].credentialVersion === 7,
        port.reports);
    }
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      on(byMethod('initialize'), (c) => jsonRpc({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'x', version: '1' } }, { 'mcp-session-id': 's' }, c.body.id));
      on(byMethod('notifications/initialized'), () => statusResponse(500));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      const e = await errOf(client.listTools('acme'));
      check('11b a rejected initialized notification is reported as unavailable/handshake',
        e && e.mcpCode === 'unreachable' && port.reports.some((r) => r.kind === 'unavailable' && r.reason === 'handshake'),
        { e: e && e.message, reports: port.reports });
    }

    // ============ 12. the report never carries the token ============
    {
      resetServer();
      const port = reportingPort([serverRecord()], () => true);
      onHappyHandshake();
      on(byMethod('tools/call'), () => statusResponse(401));
      on(byMethod('tools/list'), () => statusResponse(403));
      const client = M.createMcpTaskClient(port, { credentials: credentialPort() });
      await client.listTools('acme');
      await errOf(client.callTool('acme', 'search', { q: 'x' }));
      const serialized = JSON.stringify(port.reports) + JSON.stringify(port.notes);
      check('12a no report or note ever contains the credential value',
        serialized.indexOf(TOKEN_V7) === -1 && serialized.indexOf(TOKEN_V8) === -1);
      check('12a every report has the full fixed key set',
        port.reports.every((r) => JSON.stringify(Object.keys(r).sort()) === JSON.stringify(
          ['credential', 'credentialVersion', 'httpStatus', 'kind', 'phase', 'reason', 'serverId', 'tool'])),
        port.reports.map((r) => Object.keys(r).sort()));
    }

    // ============ 13. public surface ============
    {
      const index = await import('../src/index.js');
      check('13a the package entry exports createMcpTaskClient (a host verifies a connection with it)',
        typeof index.createMcpTaskClient === 'function');
      check('13a the probe limit is a declared MCP_LIMITS entry',
        index.MCP_LIMITS.corsProbeTimeoutMs === originalProbeMs && originalProbeMs > 0);
    }
  }

  console.log('---');
  console.log(failed ? failed + ' check(s) FAILED' : 'all ' + passed + ' connection-report checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error((e && e.stack) || e); process.exit(1); });
