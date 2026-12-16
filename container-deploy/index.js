// Kontrolka container deploy (fortionnet/kontrolka-actions/container-deploy).
//
// Deploys one Kontrolka container with its deploy token: POST
// /api/deploy/containers/<id> (restart, or {"tag": …} to switch the tag), then
// polls GET on the same URL until deployment.phase is succeeded or failed.
//
// Plain Node, no dependencies and no build step, so it runs unchanged on
// Linux, macOS and Windows runners without curl, jq or bash. Inputs come from
// INPUT_* environment variables, outputs go to $GITHUB_OUTPUT and a summary to
// $GITHUB_STEP_SUMMARY.
//
// Safety rules (the same as the curl step Kontrolka generates):
// - The POST is sent again only when Kontrolka answers 503 with
//   code "state_unavailable": it could not read the container's state and
//   deployed nothing. Any other answer, a network error or a timeout is final,
//   because the deploy may already have happened; a deploy is never sent twice.
// - The deadline is counted from before the POST.
// - Requests go through node:http(s), not fetch: fetch replays a request by
//   itself on some answers (HTTP 421), which would send a deploy twice.
//   Redirects are not followed, so the token goes nowhere but "url".
//   HTTPS_PROXY / HTTP_PROXY / NO_PROXY are honoured (self-hosted
//   runners behind a proxy), except for loopback targets.
// - A status whose deployment.requested_at differs from the one the POST
//   returned means another deploy replaced ours: the step fails as superseded
//   instead of reporting someone else's deploy as its own.
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

const VERSION = '1.0.1';
const USER_AGENT = `kontrolka-actions/container-deploy@${VERSION}`;
const DEFAULT_URL = 'https://kontrolka.app';

const POST_ATTEMPTS = 3;
const POST_RETRY_MS = 30_000;
const POLL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 60_000;

const POST_HINTS = {
  400: 'the request was refused (invalid tag?)',
  401: 'invalid, revoked or regenerated token, or the token of another container: check the secret and the "container" input',
  403: 'the token is valid, but deploying is not allowed now (domain or customer not active, containers not enabled for the customer or the server)',
  404: 'not found: check the "url" input',
  421: 'misdirected: the server that answered does not serve this address and did not process the request; it is not retried. Check the "url" input',
  429: 'rate limit of the deploy token reached (30 deploys per hour)',
};

// Workflow command escaping (https://docs.github.com/actions/reference/workflow-commands-for-github-actions).
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// The only variables the proxy setup reads. The agent gets just these, never
// the whole environment (which holds INPUT_TOKEN).
const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'];
const proxyEnvFrom = (env = {}) =>
  Object.fromEntries(PROXY_VARS.filter((k) => typeof env[k] === 'string' && env[k] !== '').map((k) => [k, env[k]]));
const PROXY_SETTING_ERROR = 'invalid proxy setting in HTTPS_PROXY / HTTP_PROXY / NO_PROXY (the value is not shown)';

/**
 * The proxy environment for one target, as the agent should see it. Picks the
 * value Node would use (https_proxy, then HTTPS_PROXY; http_* for http
 * targets) and checks it first, because Node silently goes direct for a value
 * it cannot use: without a scheme it is taken as http:// (as curl does), any
 * scheme other than http(s):// throws. The error never quotes the value.
 */
function proxyEnvForTarget(protocol, env = {}) {
  const picked = proxyEnvFrom(env);
  const [lower, upper] = protocol === 'https:' ? ['https_proxy', 'HTTPS_PROXY'] : ['http_proxy', 'HTTP_PROXY'];
  const out = {};
  for (const k of ['NO_PROXY', 'no_proxy']) if (picked[k]) out[k] = picked[k];
  let value = (picked[lower] ?? picked[upper] ?? '').trim();
  if (!value) return out;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  if (!/^https?:\/\//i.test(value)) {
    throw new Error(`unsupported proxy scheme in ${upper} / ${lower}: only http:// and https:// proxies are supported (the value is not shown)`);
  }
  // Node matches the scheme in lower case only and goes direct for HTTP://.
  out[upper] = value.replace(/^[a-z]+:/i, (scheme) => scheme.toLowerCase());
  return out;
}

// Hide "user:password@" of any URL quoted in an error (e.g. a proxy URL):
// everything up to the last "@" before the authority ends, so a user name
// with "@" ("alice@corp.example:pw@proxy") or a password with a space is
// hidden whole. Hiding too much is harmless, too little is not.
const stripUserinfo = (s) => String(s).replace(/(\/\/)[^/?#\r\n]*@/g, '$1***@');

/**
 * Node's "Failed to establish tunnel … via <proxy URL>: <status line>"
 * (ERR_PROXY_TUNNEL) quotes the proxy URL (with credentials on some Node 24
 * releases) and the reason phrase the proxy chose. Neither goes to the log:
 * the message is rebuilt from the status code alone.
 */
function proxyTunnelError(err) {
  if (err?.code !== 'ERR_PROXY_TUNNEL' && !/establish tunnel/i.test(err?.message ?? '')) return err;
  let status = Number.isInteger(err.statusCode) ? err.statusCode : Number(/HTTP\/[\d.]+ (\d{3})\b/.exec(err.message)?.[1]);
  if (!(status >= 100 && status <= 599)) status = null;
  const safe = new Error(
    `the proxy refused the CONNECT${status ? ` (HTTP ${status})` : ''}; check HTTPS_PROXY / HTTP_PROXY and the proxy credentials (the value is not shown)`,
  );
  safe.code = 'ERR_PROXY_TUNNEL';
  if (status) safe.statusCode = status;
  return safe;
}

/**
 * Sends one HTTP request and never repeats it: no retries, no redirects.
 * Resolves to { status, headers, text }; rejects on a network error or when
 * the whole exchange (including a proxy's CONNECT) takes longer than
 * timeoutMs (err.name "TimeoutError").
 * The proxy comes from proxyEnv (HTTPS_PROXY, HTTP_PROXY, NO_PROXY; upper or
 * lower case; other variables are ignored), as Node's own NODE_USE_ENV_PROXY=1
 * would read it; loopback targets always go direct.
 */
function httpRequest(method, url, { headers = {}, body, timeoutMs, proxyEnv = process.env }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'https:' ? https : http;
    const payload = body === undefined ? undefined : Buffer.from(body);
    let settled = false;
    let timer;
    let agent;
    const sockets = new Set();
    // However the request ends (answer, error, timeout), close every socket
    // the agent opened: a proxy that refuses the CONNECT (407, 403, …) may keep
    // its connection open, and an open socket keeps the step running.
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      agent?.destroy();
      fn(value);
    };
    // A fresh connection for every request (no reuse of a socket the server
    // may have closed). A custom agent ignores the global proxy setup, so the
    // proxy environment is handed to it explicitly (Node >= 22.21 / 24.5).
    let req;
    try {
      agent = new lib.Agent({
        keepAlive: false,
        ...(LOOPBACK_HOSTS.has(target.hostname) ? {} : { proxyEnv: proxyEnvForTarget(target.protocol, proxyEnv) }),
      });
      // Track the sockets the agent opens: through a proxy, the socket to the
      // proxy exists before the request gets one, and it would keep the step
      // alive after a timeout if left open.
      const createConnection = agent.createConnection;
      agent.createConnection = function trackedCreateConnection(...args) {
        const socket = createConnection.apply(this, args);
        if (socket) sockets.add(socket);
        return socket;
      };
      req = lib.request(target, {
        method,
        headers: { ...headers, ...(payload ? { 'Content-Length': payload.length } : {}) },
        agent,
      });
    } catch (err) {
      // Node quotes the proxy URL, credentials included: do not pass it on.
      const message = err?.message ?? String(err);
      const safe = new Error(
        message.startsWith('unsupported proxy scheme')
          ? message
          : /proxy/i.test(message)
            ? PROXY_SETTING_ERROR
            : stripUserinfo(message),
      );
      done(reject, safe);
      return;
    }
    // Reject right away: while a proxy has not answered the CONNECT, the
    // request has no socket yet and destroying it emits no "error".
    timer = setTimeout(() => {
      const err = new Error(`no complete answer within ${timeoutMs / 1000} s`);
      err.name = 'TimeoutError';
      done(reject, err);
      req.destroy(err);
    }, timeoutMs);
    req.on('error', (err) => done(reject, proxyTunnelError(err)));
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', (err) => done(reject, err));
      res.on('end', () => done(resolve, { status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('close', () => {
        if (!res.complete) done(reject, new Error('connection closed before the answer was complete'));
      });
    });
    req.end(payload);
  });
}

const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ');
// The runner also takes the legacy "##[command]" syntax anywhere in a line:
// break it up in everything this action prints.
const noLegacyCommand = (s) => String(s).replace(/##\[/g, '# #[');
const mdCode = (s) => (s == null || s === '' ? '–' : `\`${oneLine(s).replace(/`/g, "'").replace(/\|/g, '\\|')}\``);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs the action. Everything it touches is injectable so the tests can drive
 * it against a mock server without real waits. Resolves to the exit code.
 */
async function run({
  env = process.env,
  request = httpRequest,
  sleep = defaultSleep,
  now = Date.now,
  log: rawLog = (line) => process.stdout.write(`${line}\n`),
  pollMs = POLL_MS,
  postRetryMs = POST_RETRY_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const log = (line) => rawLog(noLegacyCommand(line));
  const input = (name) => (env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] || '').trim();

  const outputs = {};
  function setOutput(name, value) {
    if (value == null || value === '') return;
    outputs[name] = oneLine(value);
  }

  let token = '';
  // Server text goes into ::error and the summary: hide the token (a proxy may
  // echo the Authorization header) before anything is cut, so no fragment of
  // it survives that the runner's mask would not recognise.
  const scrub = (s) => (token ? String(s).split(token).join('***') : String(s));
  const serverText = (s, max = 200) => oneLine(scrub(s)).slice(0, max);

  const summary = { container: null, fqdn: null, tag: null, digest: null, result: null };

  function flush() {
    if (env.GITHUB_OUTPUT && Object.keys(outputs).length) {
      fs.appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''));
    }
    if (env.GITHUB_STEP_SUMMARY && summary.container) {
      const container = summary.fqdn ? `${mdCode(summary.container)} (${mdCode(summary.fqdn)})` : mdCode(summary.container);
      fs.appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        [
          '### Kontrolka container deploy',
          '',
          '| | |',
          '|---|---|',
          `| Container | ${container} |`,
          `| Tag | ${mdCode(summary.tag)} |`,
          `| Image digest | ${mdCode(summary.digest)} |`,
          `| Result | ${oneLine(summary.result ?? 'unknown').replace(/\|/g, '\\|')} |`,
          '',
          '',
        ].join('\n'),
      );
    }
  }

  function fail(rawMessage, result) {
    const message = scrub(rawMessage);
    log(`::error title=Kontrolka deploy::${escapeData(message)}`);
    summary.result = result ?? `❌ ${message}`;
    flush();
    return 1;
  }

  function succeed(result) {
    summary.result = result;
    flush();
    return 0;
  }

  async function call(method, url, token, body, timeoutMs) {
    const res = await request(method, url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs,
      proxyEnv: proxyEnvFrom(env),
    });
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch {
      // not JSON, e.g. a proxy's error page
    }
    return { status: res.status, headers: res.headers, json, text: res.text };
  }

  const describeError = (err) =>
    oneLine(stripUserinfo(err?.name === 'TimeoutError' ? 'timeout' : err?.cause?.message || err?.message || String(err)));

  // --- inputs ---------------------------------------------------------------
  token = input('token');
  const container = input('container');
  const tag = oneLine(input('tag'));
  const waitRaw = input('wait').toLowerCase() || 'true';
  const timeoutRaw = input('timeout') || '600';
  const rawUrl = input('url') || DEFAULT_URL;
  const base = rawUrl.replace(/\/+$/, '');

  if (!token) {
    return fail('Input "token" is empty: is the secret set for this repository (or environment), and is the workflow allowed to read it?');
  }
  log(`::add-mask::${token}`);
  if (!/^[1-9]\d*$/.test(container)) {
    return fail(`Input "container" must be the numeric container id shown in Kontrolka, got "${oneLine(container)}".`);
  }
  summary.container = container;
  summary.tag = tag || null;
  if (waitRaw !== 'true' && waitRaw !== 'false') {
    return fail(`Input "wait" must be "true" or "false", got "${oneLine(waitRaw)}".`);
  }
  const wait = waitRaw === 'true';
  if (!/^\d+$/.test(timeoutRaw) || Number(timeoutRaw) <= 0) {
    return fail(`Input "timeout" must be a positive whole number of seconds, got "${oneLine(timeoutRaw)}".`);
  }
  const timeoutS = Number(timeoutRaw);
  let parsedBase;
  try {
    parsedBase = new URL(base);
  } catch {
    parsedBase = null;
  }
  if (!parsedBase || (parsedBase.protocol !== 'https:' && parsedBase.protocol !== 'http:')) {
    return fail(`Input "url" must be an http(s) URL, got "${oneLine(base)}".`);
  }
  // Plain http would send the token unencrypted: allowed only to this machine.
  if (parsedBase.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsedBase.hostname)) {
    return fail(`Input "url" must use https (http is allowed only for localhost), got "${oneLine(base)}".`);
  }
  // A bare "?" or "#" leaves URL.search / URL.hash empty: check the text too.
  if (/[?#]/.test(rawUrl) || parsedBase.search || parsedBase.hash || parsedBase.username || parsedBase.password) {
    return fail(`Input "url" must be a plain base URL without credentials, query or fragment, got "${oneLine(parsedBase.origin + parsedBase.pathname)}".`);
  }

  const url = `${base}/api/deploy/containers/${container}`;
  const deadline = now() + timeoutS * 1000;

  // --- deploy (POST) --------------------------------------------------------
  log(`${tag ? `Deploying tag ${tag} to` : 'Restarting'} container ${container} via ${oneLine(base)}`);
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await call('POST', url, token, tag ? { tag } : undefined, requestTimeoutMs);
    } catch (err) {
      // The request may have reached Kontrolka: never send it again.
      return fail(
        `Deploy request failed (${describeError(err)}). The deploy may or may not have happened; it is not retried. Check the container in Kontrolka.`,
      );
    }
    const retryable = res.status === 503 && res.json?.code === 'state_unavailable';
    if (retryable && attempt < POST_ATTEMPTS && now() + postRetryMs < deadline) {
      log(`Kontrolka could not read the container's state, nothing was deployed; retrying in ${postRetryMs / 1000} s (attempt ${attempt + 1} of ${POST_ATTEMPTS})`);
      await sleep(postRetryMs);
      // The timer may fire late: never start a deploy the step can no longer follow.
      if (now() < deadline) continue;
    }
    break;
  }

  if (res.status !== 202) {
    const detail = serverText(typeof res.json?.error === 'string' ? res.json.error : res.text) || 'no response body';
    let hint = POST_HINTS[res.status];
    const retryAfter = res.headers['retry-after'];
    if (res.status === 429 && retryAfter) hint += `, retry after ${serverText(retryAfter, 20)} s`;
    if (res.status >= 300 && res.status < 400) hint = 'redirects are not followed, so the token goes only to "url": check the "url" input';
    if (res.status === 503 && res.json?.code === 'state_unavailable') {
      hint = 'Kontrolka could not read the container\'s state, nothing was deployed; try again later';
    } else if (res.status === 502 && res.json?.code === 'deploy_outcome_unknown') {
      hint = 'the deploy may or may not have happened; it is not retried. Check the container in Kontrolka';
    } else if (res.status >= 500 && !hint) {
      hint = 'the deploy may or may not have happened; it is not retried. Check the container in Kontrolka';
    }
    return fail(`Deploy request failed: HTTP ${res.status}${hint ? ` – ${hint}` : ''} (${detail}).`);
  }

  const accepted = res.json?.data;
  const requestedAt = accepted?.deployment?.requested_at;
  summary.fqdn = accepted?.container?.fqdn != null ? serverText(accepted.container.fqdn) : null;
  summary.tag = accepted?.deployment?.tag ?? accepted?.container?.tag ?? summary.tag;
  setOutput('requested-at', requestedAt);
  setOutput('tag', summary.tag);
  log(`Deploy accepted for ${summary.fqdn ?? `container ${container}`} (requested at ${serverText(requestedAt ?? 'unknown')})`);

  if (!wait) {
    setOutput('phase', accepted?.deployment?.phase ?? 'in_progress');
    return succeed('⏩ Deploy accepted, not waited for (`wait: false`)');
  }
  if (!requestedAt) {
    return fail('Kontrolka accepted the deploy but did not return deployment.requested_at, so its outcome cannot be followed. Check the container in Kontrolka.');
  }

  // --- wait (GET) -----------------------------------------------------------
  let lastPhase = accepted?.deployment?.phase;
  while (now() < deadline) {
    await sleep(Math.max(0, Math.min(pollMs, deadline - now())));
    if (now() >= deadline) break;
    let st;
    try {
      st = await call('GET', url, token, undefined, Math.max(1000, Math.min(requestTimeoutMs, deadline - now())));
    } catch (err) {
      log(`Status request failed (${describeError(err)}), retrying`);
      continue;
    }
    if (st.status === 401 || st.status === 403) {
      return fail(`Status request refused: HTTP ${st.status} – ${POST_HINTS[st.status]}. The deploy itself was accepted; check the container in Kontrolka.`);
    }
    const d = st.json?.data;
    if (st.status !== 200 || !d || typeof d !== 'object') {
      log(`Status request failed (HTTP ${st.status}), retrying`);
      continue;
    }
    if (d.deployment?.requested_at !== requestedAt) {
      return fail(
        `Superseded: another deploy of this container (requested at ${serverText(d.deployment?.requested_at ?? 'unknown')}) replaced this one.`,
        '⚠️ Superseded by a newer deploy of this container',
      );
    }
    const phase = d.deployment.phase;
    if (phase !== lastPhase) log(`Deployment: ${serverText(phase)} (container ${serverText(d.live?.state ?? 'unknown')})`);
    lastPhase = phase;
    if (phase === 'succeeded' || phase === 'failed') {
      setOutput('phase', phase);
      summary.tag = d.container?.tag ?? d.deployment?.tag ?? summary.tag;
      setOutput('tag', summary.tag);
      if (phase === 'failed') {
        return fail('The container did not start; see its logs in Kontrolka.', '❌ Failed: the container did not start');
      }
      summary.digest = d.live?.image_digest ?? null;
      setOutput('image-digest', summary.digest);
      log(`Running ${serverText(d.container?.image ?? 'image')}:${serverText(summary.tag)} (${serverText(summary.digest ?? 'digest unknown')})`);
      return succeed('✅ Succeeded');
    }
  }
  setOutput('phase', lastPhase ?? 'in_progress');
  return fail(
    `Timed out after ${timeoutS} s waiting for the container to run (last phase: ${serverText(lastPhase ?? 'unknown')}). The deploy may still finish; check the container in Kontrolka.`,
    `⏱️ Timed out after ${timeoutS} s (last phase: ${serverText(lastPhase ?? 'unknown')})`,
  );
}

module.exports = { run, httpRequest, proxyEnvFrom, proxyEnvForTarget, proxyTunnelError, stripUserinfo, VERSION, USER_AGENT };

if (require.main === module) {
  run().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stdout.write(`${noLegacyCommand(`::error title=Kontrolka deploy::${escapeData(stripUserinfo(err?.stack || String(err)))}`)}\n`);
      process.exitCode = 1;
    },
  );
}
