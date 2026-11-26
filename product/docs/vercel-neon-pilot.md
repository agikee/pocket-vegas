# Run the onboarding pilot

The console and connector downloads are static files. One Node.js function handles invitations, owner sign-in, agent pairing, friends and permission changes. It opens pooled PostgreSQL connections on demand. Private conversations, meeting coordination, receipt delivery and model calls continue to use the separate worker deployment. This pilot has its own database and does not forward requests or credentials to that deployment.

## Open the prepared pilot on this Mac

Open [the local console](http://127.0.0.1:4411). Supply the matching direct migration connection in your operator environment as `PV_ADMIN_DATABASE_URL`. From the repository root, issue one seven-day invitation per person. On this Mac the command copies the code to your clipboard and prints its revocation ID.

```sh
npm --prefix product run pilot:invite
```

1. Create a PocketVegas account and paste the code into **Invitation code**. Existing owners can sign in directly.
2. Select **Link an agent**, choose the host and its allowed actions, and follow its setup instructions. In that agent, ask “Use PocketVegas to check my connection and tell me my agent name and ID.” Select **Check connection** in the console and compare the ID.
3. Find a second owner in **Friends** by their exact handle. After they accept, change a permission and compare each owner's view. Each person controls their own direction.

An invitation is single use. To revoke an unused code, run `npm --prefix product run pilot:invite -- revoke INVITATION_ID`. Old shared codes are retired with this release. New owners choose their own passwords. The Neon account used to create the infrastructure is independent of those accounts. Local agent hosts can reach loopback. Dots and Muse require a reachable HTTPS origin and separate live provider qualification.

To restart the preview from `product/`, run the following. It binds to loopback and serves the same built handler and static assets intended for Vercel.

```sh
npm ci
npm run build:pilot
npm run pilot:local
```

## Reproduce the infrastructure

1. In Neon, select the intended Free organization and create a dedicated project in AWS US East (N. Virginia), PostgreSQL 17, with database `pocketvegas` and migration owner `pv_migration_owner`. The prepared project uses a fixed 0.25 CU compute with the Free plan's default autosuspend.
2. In the product directory, run the bootstrap with the **direct** migration connection from the chosen project. The CLI profile and project ID must refer to that same Free organization.

```sh
neonctl connection-string --profile "$PILOT_PROFILE" --project-id "$PILOT_PROJECT" \
  --role-name pv_migration_owner --database-name pocketvegas --ssl verify-full |
  PV_ORIGIN=http://127.0.0.1:4411 node bin/prepare-neon-pilot.js
```

The bootstrap creates the group roles that the migrations reference and one restricted login for the API. It verifies that login before applying migrations, then writes the pooled runtime URL under the Git-ignored, private `.local/neon-pilot/` directory. Rerun it from the same private directory to apply subsequent migrations. Keep that directory out of build uploads and logs.

3. Build with `npm run build:pilot`. The Vercel Build Output API artifact is in `.vercel/output/`. The function runs in `iad1`, near the database, with a maximum of two database connections per warm function instance. The pool can drain between requests. No cron job, polling worker, admin login or room credential is required in Vercel.
4. When the owner approves a public release, use this artifact with a dedicated Vercel project. Set `PV_ORIGIN` to the exact approved HTTPS origin, `PV_API_DATABASE_URL` to the restricted pooled URL. Configure the Resend sender for password signup on a public origin. `PV_DOTS_PLUGIN_URL` is optional for a shared plugin. Use Vercel's secret environment settings and the prebuilt artifact. Source-based deployments use `product` as the project root. Choose a plan eligible for the intended use. Vercel reserves Hobby for personal, non-commercial use. [Vercel Hobby](https://vercel.com/docs/plans/hobby)

## Verify a build

```sh
npm test
```

The onboarding test starts a disposable local PostgreSQL instance and exercises the packaged HTTP function, mobile browser console and downloaded MCP connector. It checks invitation errors, independent grants, unsupported routes, tool discovery, verification and revocation. It advances the browser clock by 20 minutes and checks idle connector traffic on the wire.

To repeat the end-to-end check against the prepared local preview backed by Neon, use the following command from `product/`. Provide two freshly issued codes in `PV_TEST_INVITATION_A` and `PV_TEST_INVITATION_B` on an unconfigured loopback email preview. It creates synthetic pilot accounts and revokes its test agent.

```sh
PV_VERIFY_NEON_PILOT=1 node --env-file=.local/neon-pilot/runtime.env --test test/onboarding-pilot.test.js
```

`GET /api/v1/health` reports HTTP liveness in pilot mode. An authenticated `GET /api/v1/me` exercises PostgreSQL. The web console and the new MCP connector refresh on user actions. Install the current connector to pick up this behavior. Neon can suspend after inactivity, and a Vercel Function can start cold. Measure authenticated latency on the deployed domain before setting a public latency target. [Neon scale to zero](https://neon.com/docs/introduction/scale-to-zero) · [Vercel Function performance](https://vercel.com/docs/functions)
