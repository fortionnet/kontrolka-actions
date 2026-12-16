# Kontrolka GitHub Actions

GitHub Actions for [Kontrolka](https://kontrolka.app), the Fortion hosting control panel.
Each action lives in its own directory and is used as `fortionnet/kontrolka-actions/<action>@v1`.

| action | what it does |
|---|---|
| [`container-deploy`](container-deploy/) | Deploys a Kontrolka container (restart, or switch to an image tag) with its deploy token and waits until it runs. |

```yaml
- uses: fortionnet/kontrolka-actions/container-deploy@v1
  with:
    token: ${{ secrets.KONTROLKA_DEPLOY_TOKEN }}
    container: 123
```

The actions are plain Node.js (`runs.using: node24`) with no dependencies and no
build step: what is in the repository is what runs. They work on Linux, macOS and
Windows runners.

## Versioning

All actions in this repo share one version. Releases are semver tags (`v1.0.0`)
plus a moving major tag (`v1`) that points at the latest compatible release.
Pin to `@v1` to get fixes, or to a full commit SHA if you want to review every change.
Only maintainers can create `v*` tags.

A new major version (`v2`) is needed for anything that can break an existing
workflow: a removed or renamed input or output, a changed default, or a changed
meaning of an exit status.

## Development

```sh
node --test          # Node 22+; no npm install needed
```

Tests run each action against a local mock of Kontrolka's API; CI runs them and
`actionlint` on every pull request.

## Releasing (maintainers)

1. In a pull request, set `VERSION` in **every** action's `index.js` to the new
   version (all actions share one version; it goes into the `User-Agent` header,
   `kontrolka-actions/<action>@<version>`) and merge it once CI passes.
2. Tag the merge commit on `main` and move the major tag:
   ```sh
   git fetch origin && git checkout origin/main
   git tag -a v1.0.0 -m "v1.0.0"
   git tag -f -a v1 -m "v1 → v1.0.0"
   git push origin v1.0.0
   git push -f origin v1
   ```
3. Create a GitHub release for `v1.0.0` with the changes, and mention the commit SHA
   for those who pin to it.

Never move a semver tag (`v1.0.0`); only the major tag (`v1`) moves.

## License

[MIT](LICENSE)
