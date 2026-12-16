'use strict';
// Tests for container-deploy against a local mock of Kontrolka's deploy API.
// Run: node --test (no dependencies).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { run, httpRequest, proxyEnvFrom, proxyEnvForTarget, proxyTunnelError, stripUserinfo, USER_AGENT } = require('./index.js');

const TOKEN = 'knt_dt_TESTtokenTESTtokenTESTtokenTESTtokenTESTtok';
const REQUESTED_AT = '2026-12-15T10:00:00.000Z';

function body(phase, { requestedAt = REQUESTED_AT, tag = 'sha-1a2b3c', digest = 'sha256:abc123', state = 'running' } = {}) {
  return {
    success: true,
    data: {
      container: { id: 12, fqdn: 'app.example.invalid', image: 'ghcr.io/acme/app', tag },
      live: { state, started_at: '2026-12-15T10:00:20Z', tag, image_digest: digest },
      deployment: { requested_at: requestedAt, tag, phase },
    },
  };
}

/**
 * Starts a mock server. `routes` maps "POST" / "GET" to a list of responses
 * served in order (the last one repeats). A response is
 * { status, json?, text?, headers? }, or "destroy" to drop the connection,
 * or "hang" to never answer.
 */
async function mockServer(routes) {
  const requests = [];
  const counters = {};
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      const list = routes[req.method] || [{ status: 405, json: { error: 'Method not allowed' } }];
      const i = counters[req.method] = (counters[req.method] ?? -1) + 1;
      const r = list[Math.min(i, list.length - 1)];
      if (r === 'destroy') return req.socket.destroy();
      if (r === 'hang') return;
      const payload = r.json !== undefined ? JSON.stringify(r.json) : (r.text ?? '');
      res.writeHead(r.status, { 'Content-Type': r.json !== undefined ? 'application/json' : 'text/html', ...(r.headers || {}) });
      res.end(payload);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    requests,
    count: (method) => requests.filter((r) => r.method === method).length,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/**
 * Runs the action with a fake clock: sleeping advances time instantly (plus
 * `lateMs`, to simulate a timer that fires late).
 */
async function runAction(server, inputs = {}, { lateMs = 0, extraEnv = {}, ...opts } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kontrolka-deploy-test-'));
  const outputFile = path.join(dir, 'output');
  const summaryFile = path.join(dir, 'summary');
  fs.writeFileSync(outputFile, '');
  fs.writeFileSync(summaryFile, '');
  const env = {
    INPUT_TOKEN: TOKEN,
    INPUT_CONTAINER: '12',
    INPUT_TAG: '',
    INPUT_WAIT: 'true',
    INPUT_TIMEOUT: '600',
    INPUT_URL: server.url,
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;

  let clock = 1_000_000;
  const sleeps = [];
  const lines = [];
  const code = await run({
    env,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms + lateMs; },
    log: (line) => lines.push(line),
    ...opts,
  });
  const outputs = Object.fromEntries(
    fs.readFileSync(outputFile, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  const summary = fs.readFileSync(summaryFile, 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  const log = lines.join('\n');
  // The token must never be printed, except in the add-mask command that hides it.
  assert.ok(!lines.filter((l) => !l.startsWith('::add-mask::')).some((l) => l.includes(TOKEN)), 'token leaked into the log');
  assert.ok(!summary.includes(TOKEN), 'token leaked into the summary');
  return { code, outputs, summary, log, sleeps };
}

const errorLine = (log) => log.split('\n').find((l) => l.startsWith('::error'));

test('202 then succeeded: exit 0, outputs and summary', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress') }],
    GET: [{ status: 200, json: body('in_progress', { state: 'activating' }) }, { status: 200, json: body('succeeded') }],
  });
  t.after(s.close);
  const r = await runAction(s, { tag: 'sha-1a2b3c' });
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(r.outputs, {
    'requested-at': REQUESTED_AT,
    tag: 'sha-1a2b3c',
    phase: 'succeeded',
    'image-digest': 'sha256:abc123',
  });
  assert.equal(s.count('POST'), 1);
  assert.equal(s.count('GET'), 2);
  assert.deepEqual(r.sleeps, [5000, 5000]);
  const post = s.requests[0];
  assert.equal(post.url, '/api/deploy/containers/12');
  assert.equal(post.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(post.headers['user-agent'], USER_AGENT);
  assert.match(USER_AGENT, /^kontrolka-actions\/container-deploy@\d+\.\d+\.\d+$/);
  assert.deepEqual(JSON.parse(post.body), { tag: 'sha-1a2b3c' });
  assert.equal(s.requests[1].headers['user-agent'], USER_AGENT);
  assert.match(r.summary, /\| Container \| `12` \(`app\.example\.invalid`\) \|/);
  assert.match(r.summary, /\| Tag \| `sha-1a2b3c` \|/);
  assert.match(r.summary, /\| Image digest \| `sha256:abc123` \|/);
  assert.match(r.summary, /\| Result \| ✅ Succeeded \|/);
});

test('restart without tag sends no body', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress') }],
    GET: [{ status: 200, json: body('succeeded') }],
  });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 0, r.log);
  assert.equal(s.requests[0].body, '');
  assert.equal(s.requests[0].headers['content-type'], undefined);
});

test('failed: exit 1 with the phase in outputs and summary', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress') }],
    GET: [{ status: 200, json: body('failed', { state: 'failed' }) }],
  });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(r.outputs.phase, 'failed');
  assert.equal(r.outputs['image-digest'], undefined);
  assert.match(errorLine(r.log), /did not start/);
  assert.match(r.summary, /Result \| ❌ Failed/);
});

test('timeout: polls until the deadline counted from before the POST, then exit 1', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress') }],
    GET: [{ status: 200, json: body('in_progress') }],
  });
  t.after(s.close);
  const r = await runAction(s, { timeout: '12' });
  assert.equal(r.code, 1);
  assert.equal(r.outputs.phase, 'in_progress');
  assert.deepEqual(r.sleeps, [5000, 5000, 2000]);
  assert.equal(s.count('GET'), 2);
  assert.match(errorLine(r.log), /Timed out after 12 s/);
  assert.match(r.summary, /Timed out/);
});

test('503 state_unavailable: POST retried, then deployed', async (t) => {
  const unavailable = { status: 503, json: { error: 'Container state unavailable', code: 'state_unavailable' }, headers: { 'Retry-After': '30' } };
  const s = await mockServer({
    POST: [unavailable, unavailable, { status: 202, json: body('in_progress') }],
    GET: [{ status: 200, json: body('succeeded') }],
  });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 0, r.log);
  assert.equal(s.count('POST'), 3);
  assert.deepEqual(r.sleeps, [30000, 30000, 5000]);
});

test('503 state_unavailable: gives up after 3 attempts', async (t) => {
  const s = await mockServer({
    POST: [{ status: 503, json: { error: 'Container state unavailable', code: 'state_unavailable' } }],
  });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(s.count('POST'), 3);
  assert.equal(s.count('GET'), 0);
  assert.match(errorLine(r.log), /HTTP 503.*nothing was deployed/);
});

test('503 state_unavailable: no retry past the deadline', async (t) => {
  const s = await mockServer({
    POST: [{ status: 503, json: { error: 'Container state unavailable', code: 'state_unavailable' } }],
  });
  t.after(s.close);
  const r = await runAction(s, { timeout: '20' });
  assert.equal(r.code, 1);
  assert.equal(s.count('POST'), 1);
});

test('bare 503 (e.g. from a proxy): not retried', async (t) => {
  const s = await mockServer({ POST: [{ status: 503, text: '<html>Service Unavailable</html>' }] });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(s.count('POST'), 1);
  assert.match(errorLine(r.log), /HTTP 503.*not retried/);
});

test('502 deploy_outcome_unknown: not retried', async (t) => {
  const s = await mockServer({ POST: [{ status: 502, json: { error: 'Deploy outcome unknown', code: 'deploy_outcome_unknown' } }] });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(s.count('POST'), 1);
  assert.equal(s.count('GET'), 0);
  assert.match(errorLine(r.log), /HTTP 502.*may or may not have happened/);
});

test('POST connection dropped: not retried', async (t) => {
  const s = await mockServer({ POST: ['destroy'] });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(s.count('POST'), 1);
  assert.match(errorLine(r.log), /Deploy request failed \(.+\)\. The deploy may or may not have happened; it is not retried/);
});

test('POST timeout: not retried', async (t) => {
  const s = await mockServer({ POST: ['hang'] });
  t.after(s.close);
  const r = await runAction(s, {}, { requestTimeoutMs: 200 });
  assert.equal(r.code, 1);
  assert.equal(s.count('POST'), 1);
  assert.match(errorLine(r.log), /Deploy request failed \(timeout\)/);
});

for (const [status, json, pattern] of [
  [401, { error: 'Unauthorized' }, /HTTP 401 – invalid, revoked or regenerated token, or the token of another container/],
  [403, { error: 'Forbidden' }, /HTTP 403 – the token is valid, but deploying is not allowed/],
  [429, { error: 'Too many requests' }, /HTTP 429 – rate limit .*retry after 120 s/],
]) {
  test(`POST ${status}: clear error, no retry`, async (t) => {
    const s = await mockServer({ POST: [{ status, json, headers: status === 429 ? { 'Retry-After': '120' } : {} }] });
    t.after(s.close);
    const r = await runAction(s);
    assert.equal(r.code, 1);
    assert.equal(s.count('POST'), 1);
    assert.equal(s.count('GET'), 0);
    assert.match(errorLine(r.log), pattern);
    assert.match(r.summary, /Result \| ❌ Deploy request failed: HTTP/);
  });
}

test('superseded by another deploy: exit 1', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress') }],
    GET: [{ status: 200, json: body('in_progress') }, { status: 200, json: body('succeeded', { requestedAt: '2026-12-15T10:00:30.000Z' }) }],
  });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(r.outputs.phase, undefined);
  assert.match(errorLine(r.log), /Superseded/);
  assert.match(r.summary, /Superseded/);
});

test('failed polls (network, 429, non-JSON 200) are retried', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress') }],
    GET: ['destroy', { status: 429, json: { error: 'Too many requests' } }, { status: 200, text: '<html>proxy</html>' }, { status: 200, json: body('succeeded') }],
  });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 0, r.log);
  assert.equal(s.count('POST'), 1);
  assert.equal(s.count('GET'), 4);
});

test('poll 401 (token revoked meanwhile): exit 1', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress') }],
    GET: [{ status: 401, json: { error: 'Unauthorized' } }],
  });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(s.count('GET'), 1);
  assert.match(errorLine(r.log), /Status request refused: HTTP 401/);
});

test('wait: false returns right after the POST', async (t) => {
  const s = await mockServer({ POST: [{ status: 202, json: body('in_progress') }] });
  t.after(s.close);
  const r = await runAction(s, { wait: 'false', tag: 'sha-1a2b3c' });
  assert.equal(r.code, 0, r.log);
  assert.equal(s.count('GET'), 0);
  assert.deepEqual(r.sleeps, []);
  assert.deepEqual(r.outputs, { 'requested-at': REQUESTED_AT, tag: 'sha-1a2b3c', phase: 'in_progress' });
  assert.match(r.summary, /not waited for/);
});

for (const [name, inputs, pattern] of [
  ['empty token', { token: '' }, /Input "token" is empty/],
  ['non-numeric container', { container: 'abc' }, /Input "container" must be the numeric container id/],
  ['invalid wait', { wait: 'yes' }, /Input "wait" must be "true" or "false"/],
  ['invalid timeout', { timeout: '0' }, /Input "timeout" must be a positive whole number/],
  ['invalid url', { url: 'kontrolka.app' }, /Input "url" must be an http\(s\) URL/],
  ['plain http to a remote host', { url: 'http://kontrolka.example.invalid' }, /Input "url" must use https \(http is allowed only for localhost\)/],
  ['url with credentials', { url: 'https://user:pw@kontrolka.example.invalid' }, /Input "url" must be a plain base URL/],
  ['url ending with a bare "?"', { url: 'https://kontrolka.example.invalid?' }, /Input "url" must be a plain base URL/],
  ['url ending with a bare "#"', { url: 'https://kontrolka.example.invalid#' }, /Input "url" must be a plain base URL/],
  ['url with a bare "?" before the path', { url: 'https://kontrolka.example.invalid?/' }, /Input "url" must be a plain base URL/],
]) {
  test(`input validation: ${name}`, async (t) => {
    const s = await mockServer({});
    t.after(s.close);
    const r = await runAction(s, inputs);
    assert.equal(r.code, 1);
    assert.equal(s.requests.length, 0);
    assert.match(errorLine(r.log), pattern);
  });
}

test('url with a trailing slash', async (t) => {
  const s = await mockServer({ POST: [{ status: 202, json: body('in_progress') }] });
  t.after(s.close);
  const r = await runAction(s, { url: `${s.url}/`, wait: 'false' });
  assert.equal(r.code, 0, r.log);
  assert.equal(s.requests[0].url, '/api/deploy/containers/12');
});

// End to end: the real entry point as the runner starts it (node index.js).
function runEntryPoint(env, { timeout = 0 } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, 'index.js')], { env: { PATH: process.env.PATH, ...env }, timeout }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.killed ? 'killed' : err.code) : 0, stdout, stderr }),
    );
  });
}

test('entry point: exit code, outputs file and masked token', async (t) => {
  const s = await mockServer({ POST: [{ status: 202, json: body('in_progress') }] });
  t.after(s.close);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kontrolka-deploy-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    INPUT_TOKEN: TOKEN,
    INPUT_CONTAINER: '12',
    INPUT_TAG: 'sha-1a2b3c',
    INPUT_WAIT: 'false',
    INPUT_TIMEOUT: '600',
    INPUT_URL: s.url,
    GITHUB_OUTPUT: path.join(dir, 'output'),
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
  };
  const ok = await runEntryPoint(env);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout.split('\n')[0], `::add-mask::${TOKEN}`);
  assert.equal(ok.stdout.split(TOKEN).length, 2, 'token printed outside add-mask');
  assert.match(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), /^requested-at=2026-12-15T10:00:00.000Z\ntag=sha-1a2b3c\nphase=in_progress\n$/);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Kontrolka container deploy/);

  const bad = await runEntryPoint({ ...env, INPUT_CONTAINER: '' });
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /::error title=Kontrolka deploy::Input "container"/);
});

test('http to localhost is allowed', async (t) => {
  const s = await mockServer({ POST: [{ status: 202, json: body('in_progress') }] });
  t.after(s.close);
  const r = await runAction(s, { url: s.url.replace('127.0.0.1', 'localhost'), wait: 'false' });
  assert.equal(r.code, 0, r.log);
  assert.equal(s.count('POST'), 1);
});

test('POST 421: sent exactly once, clear error', async (t) => {
  // fetch would replay the request on 421 by itself; the action must not.
  for (const tag of ['', 'sha-1a2b3c']) {
    const s = await mockServer({ POST: [{ status: 421, json: { error: 'Misdirected Request' } }] });
    const r = await runAction(s, { tag });
    await s.close();
    assert.equal(r.code, 1);
    assert.equal(s.count('POST'), 1, `tag "${tag}": POST sent more than once`);
    assert.equal(s.count('GET'), 0);
    assert.match(errorLine(r.log), /Deploy request failed: HTTP 421 – misdirected: .*did not process the request; it is not retried.*\(Misdirected Request\)/);
  }
});

test('POST redirect: not followed, token not sent elsewhere', async (t) => {
  const s = await mockServer({ POST: [{ status: 307, text: '', headers: { Location: 'http://127.0.0.1:1/elsewhere' } }] });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  assert.equal(s.requests.length, 1);
  assert.match(errorLine(r.log), /HTTP 307 – redirects are not followed/);
});

test('error body echoing the token: token replaced before cutting', async (t) => {
  // A proxy page that echoes the request headers; the 200-character cut would
  // fall in the middle of the token if it were cut first.
  const echo = `${'x'.repeat(150)} Authorization: Bearer ${TOKEN} User-Agent: test`;
  const s = await mockServer({ POST: [{ status: 400, text: echo }] });
  t.after(s.close);
  const r = await runAction(s);
  assert.equal(r.code, 1);
  const fragments = Array.from({ length: TOKEN.length - 7 }, (_, i) => TOKEN.slice(i, i + 8));
  for (const text of [errorLine(r.log), r.summary]) {
    assert.match(text, /Bearer \*\*\*/);
    assert.ok(!fragments.some((f) => text.includes(f)), `part of the token leaked: ${text}`);
  }
});

test('503 state_unavailable: no new POST when the retry timer fires after the deadline', async (t) => {
  const s = await mockServer({
    POST: [{ status: 503, json: { error: 'Container state unavailable', code: 'state_unavailable' } }, { status: 202, json: body('in_progress') }],
  });
  t.after(s.close);
  const r = await runAction(s, { timeout: '65' }, { lateMs: 40_000 });
  assert.equal(r.code, 1);
  assert.equal(s.count('POST'), 1);
  assert.match(errorLine(r.log), /HTTP 503.*nothing was deployed/);
});

test('failed POST: summary shows the requested tag', async (t) => {
  const s = await mockServer({ POST: [{ status: 401, json: { error: 'Unauthorized' } }] });
  t.after(s.close);
  const r = await runAction(s, { tag: 'sha-1a2b3c' });
  assert.equal(r.code, 1);
  assert.match(r.summary, /\| Tag \| `sha-1a2b3c` \|/);
});

test('line breaks in the tag and in server values cannot inject workflow commands', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress', { requestedAt: `${REQUESTED_AT}\n::warning::injected` }) }],
    GET: [{ status: 200, json: body('in_progress', { requestedAt: `${REQUESTED_AT}\n::warning::injected`, state: 'x\n::warning::injected' }) },
      { status: 200, json: body('succeeded', { requestedAt: `${REQUESTED_AT}\n::warning::injected`, digest: 'sha256:abc\n::warning::injected' }) }],
  });
  t.after(s.close);
  const r = await runAction(s, { tag: 'sha-1\n::warning::injected' });
  assert.equal(r.code, 0, r.log);
  assert.equal(JSON.parse(s.requests[0].body).tag, 'sha-1 ::warning::injected');
  assert.ok(!r.log.split('\n').some((l) => l.startsWith('::warning')), r.log);
});

test('legacy ##[command] syntax in the tag and in server values is broken up', async (t) => {
  const s = await mockServer({
    POST: [{ status: 202, json: body('in_progress', { requestedAt: `${REQUESTED_AT} ##[warning]injected` }) }],
    GET: [{ status: 200, json: body('in_progress', { requestedAt: `${REQUESTED_AT} ##[warning]injected`, state: 'x ##[error]injected' }) },
      { status: 200, json: body('succeeded', { requestedAt: `${REQUESTED_AT} ##[warning]injected`, digest: 'sha256:abc ##[group]injected' }) }],
  });
  t.after(s.close);
  const r = await runAction(s, { tag: 'sha-1##[warning]injected' });
  assert.equal(r.code, 0, r.log);
  assert.equal(JSON.parse(s.requests[0].body).tag, 'sha-1##[warning]injected', 'the value sent to Kontrolka is unchanged');
  assert.ok(!r.log.includes('##['), r.log);
  assert.match(r.log, /sha-1# #\[warning\]injected/);
});

test('legacy ##[command] syntax in an error message is broken up', async (t) => {
  const s = await mockServer({ POST: [{ status: 400, json: { error: 'bad tag ##[warning]injected' } }] });
  t.after(s.close);
  const r = await runAction(s, { tag: 'x' });
  assert.equal(r.code, 1);
  assert.ok(!r.log.includes('##['), r.log);
  assert.match(errorLine(r.log), /bad tag # #\[warning\]injected/);
});

// A minimal forward proxy for plain http: answers absolute-form requests itself.
async function mockProxy() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ via: 'proxy' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

test('requests go through HTTP_PROXY / HTTPS_PROXY from the environment', async (t) => {
  const p = await mockProxy();
  t.after(p.close);
  const res = await httpRequest('GET', 'http://kontrolka.example.invalid/api/deploy/containers/12', {
    timeoutMs: 5000,
    proxyEnv: { HTTP_PROXY: p.url },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.text), { via: 'proxy' });
  assert.deepEqual(p.seen, [{ method: 'GET', url: 'http://kontrolka.example.invalid/api/deploy/containers/12' }]);
});

test('loopback targets bypass the proxy', async (t) => {
  const p = await mockProxy();
  t.after(p.close);
  const s = await mockServer({ GET: [{ status: 200, json: { via: 'direct' } }] });
  t.after(s.close);
  const direct = await httpRequest('GET', `${s.url}/x`, { timeoutMs: 5000, proxyEnv: { HTTP_PROXY: p.url } });
  assert.deepEqual(JSON.parse(direct.text), { via: 'direct' });
  const localhost = await httpRequest('GET', `${s.url.replace('127.0.0.1', 'localhost')}/x`, { timeoutMs: 5000, proxyEnv: { HTTP_PROXY: p.url } });
  assert.deepEqual(JSON.parse(localhost.text), { via: 'direct' });
  assert.equal(p.seen.length, 0);
});

// A proxy that accepts connections and never answers (no reply to CONNECT).
async function silentProxy() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    socket.resume(); // read (and ignore) the CONNECT, so a close is noticed
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let connections = 0;
  server.on('connection', () => connections++);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    connections: () => connections,
    open: () => sockets.size,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); }),
  };
}

test('proxy that never answers CONNECT: request times out', { timeout: 10_000 }, async (t) => {
  const p = await silentProxy();
  t.after(p.close);
  const started = Date.now();
  await assert.rejects(
    httpRequest('POST', 'https://kontrolka.example.invalid/api/deploy/containers/12', {
      body: '{}',
      timeoutMs: 300,
      proxyEnv: { HTTPS_PROXY: p.url },
    }),
    { name: 'TimeoutError' },
  );
  assert.ok(Date.now() - started < 3000, 'timeout not honoured');
  assert.equal(p.connections(), 1);
  // The socket to the proxy is closed too, or it would keep the step running.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(p.open(), 0, 'socket to the proxy left open');
});

test('proxy that never answers CONNECT: deploy fails with timeout, POST not retried', { timeout: 10_000 }, async (t) => {
  const p = await silentProxy();
  t.after(p.close);
  const r = await runAction({ url: 'https://kontrolka.example.invalid' }, { tag: 'sha-1' }, {
    requestTimeoutMs: 300,
    extraEnv: { HTTPS_PROXY: p.url },
  });
  assert.equal(r.code, 1);
  assert.match(errorLine(r.log), /Deploy request failed \(timeout\).*not retried/);
  assert.equal(p.connections(), 1);
});

test('entry point exits after a request timeout through a silent proxy', { timeout: 10_000 }, async (t) => {
  const p = await silentProxy();
  t.after(p.close);
  const script = `require(${JSON.stringify(path.join(__dirname, 'index.js'))}).httpRequest('GET', 'https://kontrolka.example.invalid/', { timeoutMs: 200, proxyEnv: { HTTPS_PROXY: ${JSON.stringify(p.url)} } }).catch((e) => console.log(e.name))`;
  const out = await new Promise((resolve) => {
    execFile(process.execPath, ['-e', script], { timeout: 5000 }, (err, stdout) => resolve({ err, stdout }));
  });
  assert.equal(out.err, null, 'process did not exit by itself');
  assert.equal(out.stdout.trim(), 'TimeoutError');
});

// A proxy that refuses every CONNECT with `status` and keeps the connection
// open, as Squid does after a 407.
async function refusingProxy(status, reason = 'Refused') {
  const sockets = new Set();
  let connects = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let head = '';
    socket.on('data', (c) => {
      head += c;
      if (!head.includes('\r\n\r\n')) return;
      if (head.startsWith('CONNECT ')) connects++;
      head = '';
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\n\r\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    connects: () => connects,
    open: () => sockets.size,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); }),
  };
}

for (const status of [407, 403, 500]) {
  test(`proxy that refuses CONNECT with ${status} and keeps the connection: request fails, socket closed`, { timeout: 10_000 }, async (t) => {
    const p = await refusingProxy(status);
    t.after(p.close);
    await assert.rejects(
      httpRequest('POST', 'https://kontrolka.example.invalid/api/deploy/containers/12', {
        body: '{}',
        timeoutMs: 5000,
        proxyEnv: { HTTPS_PROXY: p.url },
      }),
      (err) => err.name !== 'TimeoutError' && new RegExp(String(status)).test(err.message),
    );
    assert.equal(p.connects(), 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(p.open(), 0, 'socket to the proxy left open');
  });
}

test('proxy that refuses CONNECT: deploy fails at once, POST not retried', { timeout: 10_000 }, async (t) => {
  const p = await refusingProxy(407);
  t.after(p.close);
  const r = await runAction({ url: 'https://kontrolka.example.invalid' }, { tag: 'sha-1' }, {
    extraEnv: { HTTPS_PROXY: p.url },
  });
  assert.equal(r.code, 1);
  assert.match(errorLine(r.log), /Deploy request failed \(.*407.*\).*not retried/);
  assert.equal(p.connects(), 1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(p.open(), 0, 'socket to the proxy left open');
});

test('entry point exits after a proxy refused the CONNECT', { timeout: 10_000 }, async (t) => {
  const p = await refusingProxy(407);
  t.after(p.close);
  const r = await runEntryPoint({
    INPUT_TOKEN: TOKEN,
    INPUT_CONTAINER: '12',
    INPUT_URL: 'https://kontrolka.example.invalid',
    HTTPS_PROXY: p.url,
  }, { timeout: 5000 });
  assert.equal(r.code, 1, 'process did not exit by itself');
  assert.match(r.stdout, /::error title=Kontrolka deploy::Deploy request failed \(.*407/);
  assert.equal(p.connects(), 1);
});

test('proxy without a scheme is taken as http:// (as curl does)', async (t) => {
  const p = await mockProxy();
  t.after(p.close);
  const res = await httpRequest('GET', 'http://kontrolka.example.invalid/x', {
    timeoutMs: 5000,
    proxyEnv: { http_proxy: p.url.replace('http://', '') },
  });
  assert.deepEqual(JSON.parse(res.text), { via: 'proxy' });
  assert.equal(p.seen.length, 1);
});

test('proxy scheme in upper case (HTTP://) still goes through the proxy', async (t) => {
  const p = await mockProxy();
  t.after(p.close);
  const res = await httpRequest('GET', 'http://kontrolka.example.invalid/x', {
    timeoutMs: 5000,
    proxyEnv: { HTTP_PROXY: p.url.replace('http://', 'HTTP://') },
  });
  assert.deepEqual(JSON.parse(res.text), { via: 'proxy' });
  assert.equal(p.seen.length, 1);
});

test('stripUserinfo hides the whole userinfo: "@" in the user name, space in the password', () => {
  for (const [input, expected] of [
    ['via http://alice@corp.example:mysecret@proxy:3128: HTTP/1.1 407', 'via http://***@proxy:3128: HTTP/1.1 407'],
    ['via http://alice:my secret@proxy:3128/: HTTP/1.1 407', 'via http://***@proxy:3128/: HTTP/1.1 407'],
    ['via http://alice:p@ss@proxy:3128/', 'via http://***@proxy:3128/'],
    ['via http://proxy:3128/: HTTP/1.1 407', 'via http://proxy:3128/: HTTP/1.1 407'],
  ]) {
    assert.equal(stripUserinfo(input), expected);
  }
});

test('proxy tunnel error: rebuilt from the status code, no proxy URL and no reason phrase', () => {
  // The message as some Node 24 releases build it: the raw HTTPS_PROXY value.
  const nodeErr = Object.assign(
    new Error('Failed to establish tunnel to kontrolka.app:443 via http://alice@corp.example:my secret@proxy:3128: HTTP/1.1 407 topsecret-reason'),
    { code: 'ERR_PROXY_TUNNEL', statusCode: 407 },
  );
  const safe = proxyTunnelError(nodeErr);
  assert.match(safe.message, /proxy refused the CONNECT \(HTTP 407\)/);
  assert.equal(safe.statusCode, 407);
  for (const secret of ['alice', 'my secret', 'secret', 'corp.example', 'topsecret-reason', 'proxy:3128']) {
    assert.ok(!safe.message.includes(secret), safe.message);
  }
  // Without code/statusCode (other Node versions) the status comes from the text.
  assert.match(proxyTunnelError(new Error('Failed to establish tunnel to x via y: HTTP/1.1 403 nope')).message, /\(HTTP 403\)/);
  const other = new Error('connect ECONNREFUSED 127.0.0.1:1');
  assert.equal(proxyTunnelError(other), other);
});

test('proxy refuses CONNECT with credentials in HTTPS_PROXY: no credentials or reason phrase in log or summary', { timeout: 10_000 }, async (t) => {
  const p = await refusingProxy(407, 'Proxy Authentication Required topsecret-reason');
  t.after(p.close);
  const port = new URL(p.url).port;
  for (const proxy of [`http://alice@corp.example:mysecret@127.0.0.1:${port}`, `http://alice:my%20secret@127.0.0.1:${port}`, `http://alice:my secret@127.0.0.1:${port}`]) {
    const r = await runAction({ url: 'https://kontrolka.example.invalid' }, {}, { extraEnv: { HTTPS_PROXY: proxy } });
    assert.equal(r.code, 1);
    assert.match(errorLine(r.log), /Deploy request failed \(the proxy refused the CONNECT \(HTTP 407\)/);
    for (const text of [r.log, r.summary]) {
      for (const secret of ['mysecret', 'my%20secret', 'alice', 'corp.example', 'topsecret-reason']) {
        assert.ok(!text.includes(secret), `${secret} in ${text}`);
      }
    }
  }
});

test('proxy env for a target: the variable Node would use, scheme checked, value not shown', () => {
  // Lower case wins, as in Node; the other protocol's variable is ignored.
  assert.deepEqual(
    proxyEnvForTarget('https:', { HTTPS_PROXY: 'http://a:1', https_proxy: 'b:2', HTTP_PROXY: 'socks5://c:3', NO_PROXY: '.x' }),
    { HTTPS_PROXY: 'http://b:2', NO_PROXY: '.x' },
  );
  // The scheme is lower-cased: Node would go direct for "HTTPS://".
  assert.deepEqual(proxyEnvForTarget('http:', { HTTP_PROXY: 'HTTPS://a:1' }), { HTTP_PROXY: 'https://a:1' });
  assert.deepEqual(proxyEnvForTarget('https:', { NO_PROXY: '*' }), { NO_PROXY: '*' });
  for (const value of ['socks5://alice:mysecret@p:1080', 'ftp://alice:mysecret@p:21']) {
    assert.throws(() => proxyEnvForTarget('https:', { HTTPS_PROXY: value }), (err) => {
      assert.match(err.message, /unsupported proxy scheme in HTTPS_PROXY/);
      assert.ok(!err.message.includes('mysecret') && !err.message.includes('alice'), err.message);
      return true;
    });
  }
});

test('unsupported proxy scheme fails the step without sending anything or printing the value', async (t) => {
  const s = await mockServer({ POST: [{ status: 202, json: body('in_progress') }] });
  t.after(s.close);
  const r = await runAction({ url: 'https://kontrolka.example.invalid' }, {}, {
    extraEnv: { HTTPS_PROXY: 'socks5://alice:mysecret@127.0.0.1:1080' },
  });
  assert.equal(r.code, 1);
  assert.match(errorLine(r.log), /unsupported proxy scheme in HTTPS_PROXY/);
  for (const text of [r.log, r.summary]) {
    assert.ok(!text.includes('mysecret') && !text.includes('alice'), text);
  }
});

test('invalid proxy URL: credentials are not printed', async () => {
  const r = await runAction({ url: 'https://kontrolka.example.invalid' }, {}, {
    extraEnv: { HTTPS_PROXY: 'http://alice:mysecret@proxy.example.invalid:bad' },
  });
  assert.equal(r.code, 1);
  assert.match(errorLine(r.log), /invalid proxy setting in HTTPS_PROXY/);
  for (const text of [r.log, r.summary]) {
    assert.ok(!text.includes('mysecret') && !text.includes('alice'), text);
  }
});

test('the proxy setup gets only the proxy variables, not the whole environment', async () => {
  assert.deepEqual(
    proxyEnvFrom({ INPUT_TOKEN: TOKEN, PATH: '/bin', HTTPS_PROXY: 'http://p:1', no_proxy: '.invalid', HTTP_PROXY: '' }),
    { HTTPS_PROXY: 'http://p:1', no_proxy: '.invalid' },
  );
  const seen = [];
  const r = await runAction({ url: 'https://kontrolka.example.invalid' }, {}, {
    extraEnv: { HTTPS_PROXY: 'http://proxy.example.invalid:3128' },
    request: async (method, url, opts) => {
      seen.push(opts.proxyEnv);
      return { status: 401, headers: {}, text: '{}' };
    },
  });
  assert.equal(r.code, 1);
  assert.deepEqual(seen, [{ HTTPS_PROXY: 'http://proxy.example.invalid:3128' }]);
});

test('entry point: an unexpected error cannot inject a legacy ##[command]', async (t) => {
  const s = await mockServer({ POST: [{ status: 401, json: { error: 'Unauthorized' } }] });
  t.after(s.close);
  const r = await runEntryPoint({
    INPUT_TOKEN: TOKEN,
    INPUT_CONTAINER: '12',
    INPUT_URL: s.url,
    // Writing the summary throws, with the path in the message.
    GITHUB_STEP_SUMMARY: path.join(os.tmpdir(), 'kontrolka-missing-dir', '##[warning]injected', 'summary'),
  });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /::error title=Kontrolka deploy::.*ENOENT/);
  assert.ok(!r.stdout.includes('##['), r.stdout);
});
