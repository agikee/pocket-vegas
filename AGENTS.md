# Working on PocketVegas

Build the production product in `product/` using the requirements in [the production plan](product/README.md). Give it its own source, dependency manifests, database migrations, build context, configuration and release tests.

Assign customer experience design to a dedicated design agent following the [design brief](product/design-agent.md). Frontend and server implementers use its handoff and return owner-facing design changes to that agent.

The implementation under `pocketvegas/`, the root package and `deploy/` belong to the proof of concept. Keep demo code, schema, data, credentials, infrastructure and test results outside production work. Make production design decisions from the product requirements.

## Discord Bridge (`#pocket-vegas`) & Event-Driven `ops/` Workflow

`🟦 Main · PocketVegas` is connected to Jeff's private Discord channel **`#pocket-vegas`** via `/Users/agikee/nextsteps/discord-bridge`. Keep operational bridge state in local `ops/` (excluded from Git; never overwrite `product/README.md`, `TASKS.md`, or `BUILD_SPEC.md`).

### Outbound Communication (`discord-post`) — Silent Except Real Blockers & One Goal Wrap-Up

Plain Paseo terminal output is **not** visible in Discord, and **`#pocket-vegas` stays silent during autonomous work** (`discord-bridge` suppresses unsolicited mid-run status posts with exit code `3`):

- **Direct reply when Jeff messages `#pocket-vegas`:** `discord-post "Concise reply"`
- **One completion report per finished goal (unpinged, receipt-verified):** `discord-post --complete --goal "<stable-goal-id>" --json "Result, checks, remaining limits, and proposed next goal."` (require `deliveryStatus: "sent"` or `duplicate_noop` with non-empty `messageIds` before marking reporting complete; never mint a new goal ID, blindly resend on `unknown`, or fake `--decision`/`--hard-stop`).
- **Reversible blocker / decision fork (routed via `Overview` + Waka Principles first → 60m timer only if unresolved):** `discord-post --decision "Fork + options + Recommendation (60m default): ..."`
- **Hard-stop blocker (routed via `Overview` + Waka Principles first → owner prompt with no timeout if explicit sign-off is required):** Required before production deployments, persistent database/archive resets, material paid API spend, or external actions: `discord-post --hard-stop "Exact action requiring explicit owner sign-off..."`
  - Personal Waka MCP lives exclusively on `Overview` in read-only mode (never install or call `waka_add_inspiration`). Record `waka-proxy` or `owner` rulings in `ops/DECISIONS.md` and standing preferences in `ops/PRINCIPLES.md`.

### Event-Driven Rhythm (Goal Co-Planning → Silent Autonomous Run)

1. **Phase 1 — Goal Session (co-plan in `#pocket-vegas`):** Inspect `product/README.md`, current Git status, and `ops/PRINCIPLES.md`, resolve 1–3 top ambiguities via `discord-post`, propose a concise **Goal Contract** (Target outcome, Explicit non-goals, Planned slices), and **wait for Jeff's `"Go"`** before marking `ops/GOAL.md` `ACTIVE` *(unless Jeff explicitly authorizes immediate execution)*.
2. **Phase 2 — Autonomous Run (hands-off & silent):** Execute or delegate scoped slices until `ops/GOAL.md` Definition of Done is met, routing real blockers via `--decision` / `--hard-stop`.
3. **Phase 3 — Wrap-up & Hold:** Update `ops/LOG.md`, send **one** concise wrap-up via `discord-post --complete --goal "<stable-goal-id>" --json "..."` (verify and record its non-empty `messageIds` receipt before closing `ops/GOAL.md`), and wait for Jeff's next `"Go"` (never chain goals autonomously).
