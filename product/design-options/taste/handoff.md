# The Directory

PocketVegas opens on the person whose calendar permissions you are reviewing. Choose a person and read both directions beside their named portrait. A separate entry point opens chat with your own agent. The latest authorized result sits beneath the directory.

The strongest tradeoff is screen space. The large portrait helps an owner recognize whose settings they are editing. It also leaves fewer people visible at once. Search and the compact friend index keep switching people quick. On a phone the friend picker sits above the portrait and access controls.

## Run the whole mockup

Open `index.html` directly in a browser. The app uses local fonts, photographs, styles and scripts. Its settings persist in browser storage. The default profile belongs to the fictional Mira Calder. If storage is unavailable, changes last for the current visit.

| Destination | Direct entry | What to try |
|---|---|---|
| Overview | `index.html#overview` | Select Inez, Ren, or Alba. Search by name. Open the selected portrait for details, edit your sharing, or open agent chat. |
| Account setup | `index.html#signup` | Enter a name and email. Explicitly select whether you allow external model processing. Create a separate local profile with an empty directory. |
| Friends | `index.html#friends` | Send or cancel an outgoing friend request. Accept or decline Nora’s example incoming request. Choose an accepted friend’s portrait. |
| Friend detail | `index.html#friends/inez` | Compare the two people’s grants. Change your invitation permission, busy ranges, or event titles independently. Cancel or save, then reload to verify your choice. |
| Scheduling | `index.html#scheduling` | Choose your own scoped agent and an eligible friend. Write the request, choose its duration, review it, and approve it. The result contains the authorized date, time, duration, and friend. |
| Agents | `index.html#agents` | Link a local agent. Grant its scheduling and personal availability scopes separately. Manage its scopes or revoke the connection. |
| Settings | `index.html#settings` | Review processing consent, grant it, or withdraw it for future requests. Start account setup here or switch back to Mira’s example profile. |

Select the account name or initials at the top right to reach Settings from any page. From a newly created profile, accept Nora’s sample request in Friends, link your own agent with the scheduling scope, and submit a request. Nora’s incoming request already carries her permission to invite her. Your own grants start off. A draft awaiting approval survives a reload. Revoking its agent or removing the scheduling scope withdraws the pending proposal.

The photo directory, newly created account, agent connections, accepted and pending friendships, scopes, grants, processing choices, and authorized results are distinct parts of local state. The example scheduling agent returns a fixture time upon approval. The email field identifies a local preview account. Friend requests stay local. Authentication, agent identity verification, calendar reads, processing-provider calls and real scheduling would require production services.

## Design handoff

The desktop overview puts the friend selector, selected portrait, and sharing controls on a common horizontal line. Blue duotone contact photography carries the identity of each person through the overview and full directory. Host Grotesk sets names and interface text. JetBrains Mono sets short direction labels, counts, and account markers. The single cobalt accent identifies actions and outgoing calendar reads.

Each calendar direction names its data owner and recipient. The field selectors belong to the person whose calendar is being shared. Accepting a friend keeps your own grants off. Scheduling presents the owner’s input, explicit approval, and a result. The account settings show the scope of external model consent. The console never presents private negotiations or another person’s events.

## Skill installation and application

The installed skill is `design-taste-frontend` from [Taste Skill](https://github.com/leonxlnx/taste-skill/tree/6c0b5c78f5d31776e2210305abaa210cdc0030bf/skills/taste-skill). The upstream front matter identifies version 2.5.1. The commit is `6c0b5c78f5d31776e2210305abaa210cdc0030bf`. The Codex skill installer fetched the complete upstream skill, scripts, references and assets into this studio’s own project directory.

```sh
python3 /Users/agikee/.codex/skills/.system/skill-installer/scripts/install-skill-from-github.py \
  --repo leonxlnx/taste-skill \
  --ref 6c0b5c78f5d31776e2210305abaa210cdc0030bf \
  --path skills/taste-skill --name design-taste-frontend \
  --dest .agents/skills --method download
```

The installed `SKILL.md` and its references for copy, system, layout, sections, motion, and diagrams informed the design. The upstream layout dealer drew a triptych. Its three-part organization became a person index, a portrait and a permission inspector. The software/SaaS token dealer’s first choices were `white-link-blue` and `host`. Both shipped. The upstream CSS generator supplied the palette and the Host Grotesk/JetBrains Mono pairing. The unmodified upstream motion stylesheet supplies hover, press, and reduced-motion behavior. The project’s own script controls route and permission state.

The owner’s complete-app scope calls for short task pages with immediately visible controls. A full-screen marketing hero, scroll-driven reveal, rotating portraits and promotional closing call to action would interrupt those tasks. The site kit’s landing-page gate records remaining findings for these differing structures, including its interpretation of client-side route links as anchors to missing DOM IDs. The independent browser tests exercise those routes directly.

## Assets and provenance

The built-in ImageGen tool created one original fictional contact sheet. The generation brief requested three equally sized, black-and-white editorial head-and-shoulders portraits. Inez appeared with short curls and a mock-neck knit. Ren wore glasses and a textured jacket. Alba had close-cropped natural hair. Lighting, plain studio backdrops, and analog grain unify the three. The sheet was cropped into three local JPEGs. The browser applies the cyanotype effect. These are sample people, account data, times, and agent names.

Publish `index.html`, `handoff.md`, and the full `assets/` directory. The runtime files are `directory.css`, `directory.js`, `motion.css`, `host-grotesk.woff2`, `jetbrains-mono.woff2`, `inez.jpg`, `ren.jpg`, and `alba.jpg`. The directory also includes both SIL font licenses and the upstream motion stylesheet’s MIT license. The hidden skill installation and QA directory are development material.

## Verification

The final upstream marketing-page gate reported `GATE: OPEN 31 (rounds used up)`. It applied no waivers. The outstanding findings were `hero-fill`, `cta`, `copy-headline`, `heading-scale`, `stagger`, `off-grid`, `links` × 6, `moment-none`, `hero-screen`, `section-height`, `one-section`, `one-heading`, `container-edges` × 6, `row-lines`, `edge-left` × 6, `lines`. They cover the app’s multi-pane alignment, route links, compact overview, profile lettering, and absence of a promotional closing section or scroll reveal.

The upstream copy lint on the overview returned 0 failures and 0 warnings. Its screenshot tool produced a 1440-pixel desktop render. A separate isolated headless Chrome profile exercised the local file offline. Seven views rendered at 1440, 390 and 320 pixels with one visible primary heading, complete images, and no horizontal overflow. Visual inspection covered the desktop overview, the mobile overview and the desktop scheduling and friends screens.

The interaction checks selected people, searched for an absent person, changed one direction’s invitation and calendar fields, reloaded the page, and canceled a second change with Escape. They sent and accepted friend requests, linked and revoked agents, checked saved scopes, persisted a pending request through a reload, approved the request and inspected the authorized receipt. They granted and withdrew account consent, required an explicit signup choice, created a separate profile and reached a first result through that profile’s own agent and an accepted friend. Switching back restored Mira’s settings. An axe-core WCAG 2.1 A/AA scan at 390 pixels reported zero violations across the seven views. Both local fonts loaded offline. The offline browser recorded zero uncaught JavaScript errors and zero HTTP requests.

A browser with JavaScript and native dialog support is required for interaction. Testing covered Chromium. Real account creation, delivery to another person, external processing and calendar integrations are simulated.
