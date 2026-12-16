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
// - A status whose deployment.requested_at differs from the one the POST
//   returned means another deploy replaced ours: the step fails as superseded
//   instead of reporting someone else's deploy as its own.
'use strict';

const fs = require('node:fs');

const VERSION = '1.0.0';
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
  429: 'rate limit of the deploy token reached (30 deploys per hour)',
};

// Workflow command escaping (https://docs.github.com/actions/reference/workflow-commands-for-github-actions).
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ');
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
  fetch = globalThis.fetch,
  sleep = defaultSleep,
  now = Date.now,
  log = (line) => process.stdout.write(`${line}\n`),
  pollMs = POLL_MS,
  postRetryMs = POST_RETRY_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const input = (name) => (env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] || '').trim();

  const outputs = {};
  function setOutput(name, value) {
    if (value == null || value === '') return;
    outputs[name] = oneLine(value);
  }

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

  function fail(message, result) {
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
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', // never send the token anywhere else
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON, e.g. a proxy's error page
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  const describeError = (err) =>
    err?.name === 'TimeoutError' ? 'timeout' : err?.cause?.message || err?.message || String(err);

  // --- inputs ---------------------------------------------------------------
  const token = input('token');
  const container = input('container');
  const tag = input('tag');
  const waitRaw = input('wait').toLowerCase() || 'true';
  const timeoutRaw = input('timeout') || '600';
  const base = (input('url') || DEFAULT_URL).replace(/\/+$/, '');

  if (!token) {
    return fail('Input "token" is empty: is the secret set for this repository (or environment), and is the workflow allowed to read it?');
  }
  log(`::add-mask::${token}`);
  if (!/^[1-9]\d*$/.test(container)) {
    return fail(`Input "container" must be the numeric container id shown in Kontrolka, got "${container}".`);
  }
  summary.container = container;
  if (waitRaw !== 'true' && waitRaw !== 'false') {
    return fail(`Input "wait" must be "true" or "false", got "${waitRaw}".`);
  }
  const wait = waitRaw === 'true';
  if (!/^\d+$/.test(timeoutRaw) || Number(timeoutRaw) <= 0) {
    return fail(`Input "timeout" must be a positive whole number of seconds, got "${timeoutRaw}".`);
  }
  const timeoutS = Number(timeoutRaw);
  let parsedBase;
  try {
    parsedBase = new URL(base);
  } catch {
    parsedBase = null;
  }
  if (!parsedBase || (parsedBase.protocol !== 'https:' && parsedBase.protocol !== 'http:')) {
    return fail(`Input "url" must be an http(s) URL, got "${base}".`);
  }

  const url = `${base}/api/deploy/containers/${container}`;
  const deadline = now() + timeoutS * 1000;

  // --- deploy (POST) --------------------------------------------------------
  log(`${tag ? `Deploying tag ${tag} to` : 'Restarting'} container ${container} via ${base}`);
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
      continue;
    }
    break;
  }

  if (res.status !== 202) {
    const detail = res.json?.error ?? (oneLine(res.text).slice(0, 200) || 'no response body');
    let hint = POST_HINTS[res.status];
    if (res.status === 429 && res.headers.get('retry-after')) hint += `, retry after ${res.headers.get('retry-after')} s`;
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
  summary.fqdn = accepted?.container?.fqdn ?? null;
  summary.tag = accepted?.deployment?.tag ?? accepted?.container?.tag ?? (tag || null);
  setOutput('requested-at', requestedAt);
  setOutput('tag', summary.tag);
  log(`Deploy accepted for ${summary.fqdn ?? `container ${container}`} (requested at ${requestedAt ?? 'unknown'})`);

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
        `Superseded: another deploy of this container (requested at ${d.deployment?.requested_at ?? 'unknown'}) replaced this one.`,
        '⚠️ Superseded by a newer deploy of this container',
      );
    }
    const phase = d.deployment.phase;
    if (phase !== lastPhase) log(`Deployment: ${phase} (container ${d.live?.state ?? 'unknown'})`);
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
      log(`Running ${d.container?.image ?? 'image'}:${summary.tag} (${summary.digest ?? 'digest unknown'})`);
      return succeed('✅ Succeeded');
    }
  }
  setOutput('phase', lastPhase ?? 'in_progress');
  return fail(
    `Timed out after ${timeoutS} s waiting for the container to run (last phase: ${lastPhase ?? 'unknown'}). The deploy may still finish; check the container in Kontrolka.`,
    `⏱️ Timed out after ${timeoutS} s (last phase: ${lastPhase ?? 'unknown'})`,
  );
}

module.exports = { run, VERSION, USER_AGENT };

if (require.main === module) {
  run().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stdout.write(`::error title=Kontrolka deploy::${escapeData(err?.stack || String(err))}\n`);
      process.exitCode = 1;
    },
  );
}
