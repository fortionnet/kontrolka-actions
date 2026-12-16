# container-deploy

Deploys a [Kontrolka](https://kontrolka.app) container from GitHub Actions and waits
until it runs: either a **restart** (which pulls a newer image of the container's
current tag) or a **switch to another image tag**.

```yaml
- uses: fortionnet/kontrolka-actions/container-deploy@v1
  with:
    token: ${{ secrets.KONTROLKA_DEPLOY_TOKEN }}
    container: 123
    tag: sha-${{ github.sha }}   # optional
```

Generate the deploy token in the container's dialog in Kontrolka, store it as a repository
or environment secret (e.g. `KONTROLKA_DEPLOY_TOKEN`)
and copy the container id shown next to it. A token deploys only its own container.

Plain Node.js, no dependencies: works on Linux, macOS and Windows runners and needs
no `curl`, `jq` or bash.

## Inputs

| input | required | default | |
|---|---|---|---|
| `token` | yes | | The container's deploy token (`knt_dt_…`). Always pass it from a secret. |
| `container` | yes | | Numeric container id. Must match the token: another container's token is refused (`401`), so a secret pasted into the wrong repository deploys nothing. |
| `tag` | no | *(empty)* | Image tag to deploy. Empty = restart with the current tag. |
| `wait` | no | `true` | `true`: wait until the deploy succeeds or fails. `false`: finish once Kontrolka has accepted it. |
| `timeout` | no | `600` | Seconds to wait, counted from before the deploy request. |
| `url` | no | `https://kontrolka.app` | Kontrolka's address. Change it only for another instance (e.g. staging). Must be `https://`; plain `http://` is accepted only for `localhost`. |

## Outputs

| output | |
|---|---|
| `phase` | `succeeded` or `failed`; `in_progress` with `wait: false` or after a timeout. |
| `tag` | The container's tag after the deploy. |
| `image-digest` | Digest of the image the new container runs (set when the deploy succeeded). |
| `requested-at` | Timestamp that identifies this deploy in Kontrolka. |

The step also writes a short summary (container, tag, digest, result) to the job's
summary page.

## What it does, and when the step fails

1. `POST /api/deploy/containers/<id>` (with `{"tag": …}` when `tag` is set).
   - `503` with `code: state_unavailable`: Kontrolka could not read the container's
     state and **deployed nothing**, so the request is sent again, at most 3 attempts,
     30 s apart, and only while the timeout allows.
   - Anything else is final and **never sent twice**: `502` (`deploy_outcome_unknown`),
     a bare `503` from a proxy, a network error or a timeout may mean the deploy
     happened. The step fails and asks you to check the container in Kontrolka.
     The request is also not repeated behind the scenes (no HTTP client retries,
     e.g. on `421`).
   - `401` invalid, revoked or regenerated token, or another container's token;
     `403` deploying not allowed now (domain or customer not active, containers not
     enabled); `429` rate limit (30 deploys per hour per token).
2. With `wait: true`, `GET` on the same URL every 5 s until `deployment.phase` is
   `succeeded` (step passes) or `failed` (step fails: the container did not start,
   see its logs in Kontrolka). Failed polls (network, `429`, `5xx`) are retried; `401`
   and `403` end the step.
3. If another deploy of the same container (another workflow run, an edit in
   Kontrolka) starts in the meantime, the step fails as **superseded** instead of
   reporting someone else's deploy as its own. Use a `concurrency` group to avoid it.
4. Past `timeout` the step fails; the deploy may still finish in Kontrolka.

The token is masked in the log and is sent only to `url` (redirects are not
followed; a `3xx` answer fails the step). If an error page echoes the token back,
it is replaced by `***` before the page is quoted in the error and the summary.
A single request can take up to 60 s, so the step may run a little longer than
`timeout`; set `timeout-minutes` on the step as a hard bound.

On self-hosted runners behind a proxy, the step uses `HTTPS_PROXY` / `HTTP_PROXY`
and `NO_PROXY` (upper or lower case) from the environment, through Node.js's built-in
proxy support (Node's `NO_PROXY` rules: `.example.com` matches subdomains, `example.com`
only that host); `localhost` is always reached directly. The 60 s limit per request
includes the proxy's `CONNECT`, so a proxy that does not answer fails the step instead
of hanging it; a proxy that refuses the `CONNECT` (e.g. `407` for missing or wrong
credentials) fails it at once, with only the HTTP status in the log (neither the proxy
URL nor the proxy's reason text is shown). A proxy given without a scheme (`proxy:3128`)
is taken as `http://`, as curl does, and the scheme may be in any case (`HTTP://`);
only `http://` and `https://` proxies are supported. An
invalid proxy URL or any other scheme (`socks5://`, …) fails the step without printing
the value (it may contain the proxy's password).

## Examples

### Restart after pushing a new image of the same tag

```yaml
name: Deploy
on:
  push:
    branches: [main]

concurrency: deploy-production

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      # … build and push ghcr.io/acme/app:latest …
      - uses: fortionnet/kontrolka-actions/container-deploy@v1
        timeout-minutes: 15
        with:
          token: ${{ secrets.KONTROLKA_DEPLOY_TOKEN }}
          container: 123
```

### Deploy the commit's image (`sha-<commit>`)

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@v7
      - name: Build and push
        run: |
          echo "${{ secrets.GITHUB_TOKEN }}" | docker login ghcr.io -u "${{ github.actor }}" --password-stdin
          docker build -t "ghcr.io/acme/app:sha-${{ github.sha }}" .
          docker push "ghcr.io/acme/app:sha-${{ github.sha }}"
      - name: Deploy
        id: deploy
        uses: fortionnet/kontrolka-actions/container-deploy@v1
        timeout-minutes: 15
        with:
          token: ${{ secrets.KONTROLKA_DEPLOY_TOKEN }}
          container: 123
          tag: sha-${{ github.sha }}
      - run: echo "Running ${{ steps.deploy.outputs.tag }} (${{ steps.deploy.outputs.image-digest }})"
```

### Do not wait for the container to start

```yaml
- uses: fortionnet/kontrolka-actions/container-deploy@v1
  with:
    token: ${{ secrets.KONTROLKA_DEPLOY_TOKEN }}
    container: 123
    tag: sha-${{ github.sha }}
    wait: false
```

### Another Kontrolka instance (staging)

```yaml
- uses: fortionnet/kontrolka-actions/container-deploy@v1
  with:
    token: ${{ secrets.KONTROLKA_STAGING_DEPLOY_TOKEN }}
    container: 45
    url: https://staging.kontrolka.app
```

## Pin to a commit SHA

`@v1` moves with every compatible release. The action receives your deploy token, so
we recommend pinning it to a full commit SHA of a release and updating it
deliberately (Dependabot and Renovate understand this form):

```yaml
- uses: fortionnet/kontrolka-actions/container-deploy@<full commit SHA> # v1.0.0
```

The SHA of a release is on the repository's
[releases page](https://github.com/fortionnet/kontrolka-actions/releases).
