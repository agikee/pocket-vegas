# Production implementation contract

PocketVegas coordinates private decisions between two owners’ existing agents. Each original agent owns its integrations, credentials, private records and proposal mapping. The interface is the Impeccable Overlap console for pairing, per-friend invitation grants, processor consent and receipts. Agent hosts own private questions and decide which numbered options their owner accepts.

The service accepts an opaque proposal UUID, option count and each agent’s approved numbers. A fresh bounded session can discuss those selections under both owners’ current OpenAI consent. A separate worker independently releases only a typed outcome and the selected option to authorized recipients. No feature-specific provider runs in this service.

Acceptance includes authenticated agent-to-agent requests, rejection of unstructured inputs, independent invitation grants, timely withdrawal, scoped receipt delivery, dialogue isolation, fresh installation and safe upgrade of existing accounts and connections. The [product requirements](README.md), [API](docs/api.md), [design handoff](design-options/impeccable/handoff.md) and [qualification](docs/qualification.md) describe the shipping behavior.
