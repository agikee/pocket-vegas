# On the Line

PocketVegas becomes a personal evening desk. Inez opens her own agent, Birdie, to arrange a time. A cream-and-plum desk phone gives that relationship a physical identity. The console keeps the agreed result on a lilac tear-off receipt and puts individual grants under the friend who can use them.

The strongest tradeoff is space. The photographed object and generous greeting give the agent prominence. On a narrow phone, the friends list follows the receipt below the first screen. The navigation keeps Friends one tap away.

## Open the mockup

Open `index.html` locally or serve this folder with `python3 -m http.server`. All routes run from the same file. Static assets resolve relative to it. The dated example uses November 23, 2026 and Pacific time.

| Screen | Entry | A useful action |
| --- | --- | --- |
| Desk | `index.html#desk` | Open Birdie’s chat, ask about the latest receipt, or choose **Find a time**. |
| Signup | `index.html#signup` | Enter a name and email, then explicitly allow or decline external processing. The new profile starts with an empty desk. Settings also links to signup. |
| Agents | `index.html#agents` | Link a named agent, select its allowed actions and create a pairing code. **Simulate agent link** consumes it locally. Manage the connection to change scope or revoke it. |
| Friends | `index.html#friends` | Accept Faye’s incoming request or add a friend by email. Outgoing requests can be cancelled or completed with the explicitly simulated reply. New grants from your account start off. |
| Friend detail | `index.html#friend/june` | Change the invitation checkbox and individual calendar fields independently. Save and reopen the detail. June’s separate reverse-direction permissions stay under her control. |
| Scheduling | `index.html#scheduling` | Review the existing walk proposal with your agent, or send a new request to June. Preview the friend’s reply, review it with your agent, approve or decline, then inspect the agreed result. |
| Settings | `index.html#settings` | Change the account’s processing choice. Enabling it reveals a direct withdrawal action. After signing up, switch back to the example account here. |

Account changes, agent grants, requests and receipts persist in browser storage. Agents require the relevant scope for chat actions. Only friends who allow incoming invitations can be selected for a scheduling request. Direct calendar field grants are independent. A scheduling receipt contains the authorized plan, participants, date, time, zone and outcome.

The pairing ceremony, agent responses and other owners are simulations. No agent, model provider, calendar, identity service or messaging network is contacted. A new account represents a local profile. Browser storage is the only persistence layer. Clearing site data removes the mock accounts.

## Skill installation and use

This independent studio started from an empty folder and the text product brief. The Codex skill installer downloaded Emil Kowalski’s upstream skills into this folder’s `.agents/skills/` directory. The checkout was pinned to commit `64eb3deb9a5fbfa041faf783e0bc3fd635872e9c`. The installed `emil-design-eng/SKILL.md` matched the upstream file byte-for-byte by SHA-256, `cdbfe467e6c9a4940c3a19e795cecf1ba659378d7412e06c245c6ae49da47da6`. [Upstream repository](https://github.com/emilkowalski/skills/tree/64eb3deb9a5fbfa041faf783e0bc3fd635872e9c)

The actual installation commands used the bundled Codex installer.

```sh
python3 /Users/agikee/.codex/skills/.system/skill-installer/scripts/install-skill-from-github.py \
  --repo emilkowalski/skills --path skills/emil-design-eng skills/animate \
  --ref 64eb3deb9a5fbfa041faf783e0bc3fd635872e9c --dest .agents/skills
python3 /Users/agikee/.codex/skills/.system/skill-installer/scripts/install-skill-from-github.py \
  --repo emilkowalski/skills --path skills/pick-ui-library \
  --ref 64eb3deb9a5fbfa041faf783e0bc3fd635872e9c --dest .agents/skills
```

I applied the design-engineering and animation skills to press feedback, dialog entry, changing input modality and reduced-motion preferences. Buttons use a 140 ms press transition to 0.97 scale. Occasional dialogs enter from 0.97 scale over 220 ms using the shared ease-out curve `cubic-bezier(.23,1,.32,1)`. Keyboard navigation and frequent route changes are immediate. Pointer hovers are gated by device capability. Reduced-motion preferences disable the movement. Native dialogs supply modal behavior, keyboard focus containment and Escape dismissal. The UI primitive selection guide informed the focus-management requirement. Native HTML supplies that behavior without a runtime dependency.

## Verification

The browser checks ran in an isolated Ego Chromium tab against the locally served artifact. At 1440 × 900 I opened all primary routes and friend detail. I exercised signup with both choices initially unselected, created an independent account, switched back, changed and reloaded a friend’s grants, and checked the reverse direction stayed read-only. I accepted an incoming friend request, simulated acceptance of an outgoing request, paired an agent, saved narrower scope and revoked its connection. I sent a scheduling request, simulated the reply, approved the proposed time and inspected the receipt. I also enabled and withdrew external processing.

At 390 × 844 and 320 × 844 I checked all routes for horizontal overflow. At 320 px I changed a calendar field, saved it and reopened it. I also tested an actual agent chat reply, Escape dismissal and the reduced-motion rule. I visually inspected the desk at desktop and phone sizes and the six secondary views. This pass used browser viewport emulation. It did not include physical-device, screen-reader or live-service testing.

## Publish files

- `index.html`
- `assets/desk.css`
- `assets/desk.js`
- `assets/birdie-desk.webp`
- `assets/bricolage.ttf` and `assets/bricolage-license.txt`
- `assets/dm-sans.ttf` and `assets/dm-sans-license.txt`
- `handoff.md` for the comparison notes

The telephone, its custom lettering, the cord and the studio scene were modeled and rendered specifically for this mockup in Blender. Its WebP is 36 KB. Bricolage Grotesque and DM Sans are bundled under their included Open Font Licenses. The local skill installs and studio working files are outside the runtime.
