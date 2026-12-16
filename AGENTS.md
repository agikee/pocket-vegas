# Working on PocketVegas

Build the production product in `product/` using the requirements in [the production plan](product/README.md). Give it its own source, dependency manifests, database migrations, build context, configuration and release tests.

Assign customer experience design to a dedicated design agent following the [design brief](product/design-agent.md). Frontend and server implementers use its handoff and return owner-facing design changes to that agent.

The implementation under `pocketvegas/`, the root package and `deploy/` belong to the proof of concept. Keep demo code, schema, data, credentials, infrastructure and test results outside production work. Make production design decisions from the product requirements.

## Workflow

Main serves `#pocket-vegas` and follows the [shared Discord workflow](/Users/agikee/nextsteps/discord-bridge/docs/project-workflow.md), with standing owner autonomy to select and execute next product, CI, and documentation goals without waiting for per-goal approval.

Continuous execution uses a **self-chaining GitHub Issue relay** (`ops/loop/{config.json,relay.py,WORKER_PROMPT.md}`) backed by a 60-minute Paseo watchdog: each iteration runs in a fresh worker, claims the highest-priority `status:ready` issue (`p0-owner` > `p1-high` > `p2-normal` > `p3-low`), verifies and closes it with receipts, files 0–3 deduplicated follow-up issues under the backlog cap, and immediately hands off to the next fresh worker.

Keep local operations records (`ops/`) separate from `product/README.md`, `TASKS.md`, and `BUILD_SPEC.md`, and post concise completion receipts to `#pocket-vegas`. Reserve approval requests (`status:needs-owner`) for genuinely high-risk actions: destructive database or archive resets, material paid API spend, external account/DNS/user-facing actions, or breaking/schema-destructive production changes.
