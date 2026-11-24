# Two Linux agent hosts against HTTPS staging

This guide describes the historical connection-wide release at commit `1b87a98`. The old release runs its pilot without a version flag. The current coordinator requires the explicit historical flag shown below when using that older staging stack and its guest clients. For the current conversation-scoped native host check, build the connector and run `node --test test/conversation-hosts.js` from the product directory.

The coordinator opens separate Chromium sessions for two synthetic owners and an unrelated observer. Each owner pairs their original Codex app-server in a separate Lima VM. SSH reverse forwards connect each guest’s loopback port 4443 to the stage service, which is exposed on the coordinator’s loopback. All three clients verify TLS. Guests have separate machine IDs, boot IDs, credentials and receipt journals, which the pilot checks.

Both owners start with processor consent off and enable it in Settings. The recipient grants the sender invitation permission. The agents use their local synthetic proposal mapping to approve options through the MCP connector. At release, each agent verifies recovery across a dropped delivery acknowledgement and reconnects to read the result by ID. The Chromium checks compare all fields in both receipt dialogs and exercise an unrelated owner’s denied lookup.

## Prepare once

This setup uses an Apple Silicon coordinator with Lima, Node 24.12 or later, npm, Git and Chrome. The existing staging instance is named `pv-product-stage`. Its Compose project is under `~/pv-product` and its verified TLS port must be forwarded to `127.0.0.1:4443` on the coordinator. Use a stage with an empty model key. Each run creates three synthetic accounts and one request. The room spends no inference tokens.

From the committed product directory, install the test dependencies, create the two dedicated instances and copy the public CA. On later runs, start the same instances with `limactl start pv-pilot-a` and `limactl start pv-pilot-b` if needed.

```sh
npm ci
for vm in pv-pilot-a pv-pilot-b; do
  limactl start -y --name="$vm" --cpus=2 --memory=2 --disk=12 --plain --mount-none --containerd=none template:default
done
mkdir -p .local/two-host
limactl shell pv-product-stage -- sh -ceu 'cd ~/pv-product && docker compose -f deploy/compose.yaml exec -T tls cat /data/caddy/pki/authorities/local/root.crt' > .local/two-host/stage-ca.crt
```

Use the Linux ARM64 Node runtime and npm from the stage image and the versioned Codex Linux ARM64 distribution. Only executables, npm, the public CA and the listed product files are copied. The connector installs its dependencies from the product lockfile on each guest.

```sh
limactl shell pv-product-stage -- sh -ceu 'cd ~/pv-product && docker compose -f deploy/compose.yaml exec -T api tar -czC /usr/local -f - bin/node lib/node_modules/npm' > .local/two-host/node-linux.tgz
npm pack --silent --pack-destination .local/two-host @openai/codex@0.167.0-linux-arm64
for vm in pv-pilot-a pv-pilot-b; do
  limactl shell "$vm" -- sh -ceu 'umask 077; mkdir -p ~/pv-pilot/tools ~/pv-pilot/product'
  limactl shell "$vm" -- tar -xzC pv-pilot/tools < .local/two-host/node-linux.tgz
  limactl shell "$vm" -- tar -xzC pv-pilot/tools --strip-components=3 --wildcards 'package/vendor/*/bin/*' 'package/vendor/*/codex-resources/bwrap' < .local/two-host/openai-codex-0.167.0-linux-arm64.tgz
  git -C .. archive HEAD:product package.json package-lock.json connector test/codex-app-server.js test/pilot-seat.js | limactl shell "$vm" -- tar -xC pv-pilot/product
  limactl shell "$vm" -- sh -c 'cat > ~/pv-pilot/stage-ca.crt' < .local/two-host/stage-ca.crt
  limactl shell "$vm" -- sh -ceu 'export PATH="$HOME/pv-pilot/tools/bin:$PATH"; cd ~/pv-pilot/product; node ~/pv-pilot/tools/lib/node_modules/npm/bin/npm-cli.js ci --omit=dev --ignore-scripts --no-audit --no-fund'
done
```

## Run and verify

```sh
PV_STAGE_CA="$PWD/.local/two-host/stage-ca.crt" npm run verify:two-host -- --historical=1b87a98 pv-pilot-a pv-pilot-b
```

A successful run prints the receipt fingerprint, agreed option, counts of distinct hosts and owner consoles, journal entries after retry, and the observer’s 404. Each console shows its peer’s display name. Both see the same request ID and proposal reference. The original agents use the same reference to resolve the chosen option locally. Browser profiles, pairing codes and connector credentials created by the harness are temporary. Both SSH forwards close when the seat processes exit.

The test invokes Codex tools directly through its app-server protocol. It exercises the network, permissions and release path without relying on a language model to choose tools. The existing live gateway check qualifies model turns separately. [Qualification record](qualification.md)
