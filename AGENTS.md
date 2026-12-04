# Working on PocketVegas

Build the production product in `product/` using the requirements in [the production plan](product/README.md). Give it its own source, dependency manifests, database migrations, build context, configuration and release tests.

Assign customer experience design to a dedicated design agent following the [design brief](product/design-agent.md). Frontend and server implementers use its handoff and return owner-facing design changes to that agent.

The implementation under `pocketvegas/`, the root package and `deploy/` belong to the proof of concept. Keep demo code, schema, data, credentials, infrastructure and test results outside production work. Make production design decisions from the product requirements.

## Discord workflow

Main serves `#pocket-vegas`. Follow the [shared Discord workflow](/Users/agikee/nextsteps/discord-bridge/docs/project-workflow.md).

Read `product/README.md` and check Git status before scoping work. Keep local operations records separate from `product/README.md`, `TASKS.md`, and `BUILD_SPEC.md`. Request approval for production deployment, persistent database or archive resets, material paid API spend, or external actions.
