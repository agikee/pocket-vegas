import type { Agent, AppState } from './types.ts';
import { agentTile, h, icon, link, time } from './ui.ts';
import { agentHostCapabilities, ownerNextAction, supportsAgentAction } from './readiness.ts';

interface HostEntry {
  name: string;
  setup: string;
  group: 'local' | 'remote';
}

const hosts: Record<string, HostEntry> = {
  'claude-desktop': {
    name: 'Claude Desktop',
    setup: 'Installs the local PocketVegas connector and registers MCP for Claude Desktop.',
    group: 'local',
  },
  'claude-code': {
    name: 'Claude Code',
    setup: 'Installs the local PocketVegas connector and registers the Claude Code CLI hook and MCP server.',
    group: 'local',
  },
  codex: {
    name: 'Codex',
    setup: 'Installs the local PocketVegas connector and registers MCP with Codex.',
    group: 'local',
  },
  cursor: {
    name: 'Cursor',
    setup: 'Installs the local PocketVegas connector and registers ~/.cursor/mcp.json automatically.',
    group: 'local',
  },
  windsurf: {
    name: 'Windsurf',
    setup: 'Installs the local PocketVegas connector and registers ~/.codeium/windsurf/mcp_config.json automatically.',
    group: 'local',
  },
  vscode: {
    name: 'VS Code / Copilot',
    setup: 'Installs the local PocketVegas connector and registers your VS Code MCP configuration automatically.',
    group: 'local',
  },
  'gemini-cli': {
    name: 'Gemini CLI',
    setup: 'Installs the local PocketVegas connector and registers ~/.gemini/settings.json automatically.',
    group: 'local',
  },
  antigravity: {
    name: 'Google Antigravity',
    setup: 'Installs the local PocketVegas connector and registers MCP for Google Antigravity.',
    group: 'local',
  },
  generic: {
    name: 'Any local MCP agent',
    setup:
      'Installs the local connector and prints a standard mcpServers JSON snippet for Zed, OpenCode, Continue, Cline, or any local MCP host.',
    group: 'local',
  },
  'remote-mcp': {
    name: 'Any remote MCP agent',
    setup:
      'Connect Claude.ai, Claude mobile, ChatGPT, n8n, LangChain, CrewAI, or any remote Streamable HTTP MCP client over HTTPS via OAuth 2.1 or a scoped Bearer token.',
    group: 'remote',
  },
  dots: {
    name: 'OpenAI Dots',
    setup:
      'Connect OpenAI Dots in ChatGPT over HTTPS via OAuth. Supports identity checks, practice decisions, numbered friend decisions, and permitted friend tools. Local calendar free/busy meetings and encrypted shortlists require a local connector.',
    group: 'remote',
  },
  muse: {
    name: 'Meta Muse',
    setup: 'Create a custom connector in Meta Muse using a scoped PocketVegas Bearer credential.',
    group: 'remote',
  },
};

export type HostGroup = 'local' | 'remote';

export const isHostSlug = (host: string | undefined): boolean => Boolean(host && host in hosts);

export const hostGroup = (host: string | undefined): HostGroup =>
  (host ? hosts[host]?.group : undefined) ?? 'local';

export const hostName = (host: string | undefined): string =>
  (host ? hosts[host]?.name : undefined) ?? 'Your agent';

export const hosted = (host: string | undefined): boolean => agentHostCapabilities(host).hosted;
export const supportsAction = supportsAgentAction;

export function segmentSummary(group: HostGroup): string {
  if (group === 'remote') {
    return 'Zero-install HTTPS connection (/mcp) via OAuth 2.1 or Bearer token. Handles numbered friend decisions and receipts over HTTPS. Local calendar free/busy meetings and encrypted shortlists require a local connector.';
  }
  return 'Single-binary local connector. Handles numbered friend decisions, one-sentence private meetings, encrypted shortlists, and local calendars or profiles.';
}

export function nextActionPanel(state: AppState): string {
  const step = ownerNextAction(state);
  const control =
    step.prompt !== undefined
      ? '<div class="prompt-line"><span id="next-prompt" tabindex="-1">' +
        h(step.prompt) +
        '</span><button type="button" class="secondary" data-copy-setup="next-prompt">Copy prompt</button></div>'
      : link(step.label, step.href);
  return (
    '<section class="owner-next"><h2 class="panel-title">' +
    h(step.title) +
    '</h2><p class="note">' +
    h(step.detail) +
    '</p>' +
    control +
    '</section>'
  );
}

export function loopbackOnly(): boolean {
  const { hostname, protocol } = location;
  return (
    protocol !== 'https:' ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    /^127\./.test(hostname)
  );
}

export const cloudUnavailable = (host: string | undefined): boolean =>
  hosted(host) && loopbackOnly();

export function stateLabel(a: Agent): string {
  if (a.state === 'linked') {
    return a.verifiedAt ? 'Connection verified' : 'Paired · verification pending';
  }
  return a.state === 'expired' ? 'Setup expired' : 'Awaiting setup';
}

export function hostSelect(selected = 'codex'): string {
  const activeHost = isHostSlug(selected) ? selected : 'codex';
  const activeGroup = hostGroup(activeHost);
  const renderGroup = (label: string, group: HostGroup): string =>
    '<optgroup label="' +
    h(label) +
    '">' +
    Object.entries(hosts)
      .filter(([, entry]) => entry.group === group)
      .map(
        ([slug, host]) =>
          '<option value="' +
          slug +
          '" ' +
          (slug === activeHost ? 'selected' : '') +
          '>' +
          h(host.name) +
          '</option>',
      )
      .join('') +
    '</optgroup>';
  return (
    '<div class="host-picker">' +
    '<div class="host-segments" role="group" aria-label="Connection type" data-host-segments>' +
    '<button type="button" class="host-segment" data-host-segment="local" aria-pressed="' +
    String(activeGroup === 'local') +
    '">' +
    agentTile(false) +
    '<span class="host-segment-copy"><strong>Local CLI &amp; IDE</strong><span>Single-binary connector</span></span></button>' +
    '<button type="button" class="host-segment" data-host-segment="remote" aria-pressed="' +
    String(activeGroup === 'remote') +
    '">' +
    agentTile(true) +
    '<span class="host-segment-copy"><strong>Remote web &amp; mobile MCP</strong><span>HTTPS OAuth 2.1 or Bearer</span></span></button>' +
    '</div>' +
    '<p class="note segment-summary" data-segment-summary>' +
    h(segmentSummary(activeGroup)) +
    '</p>' +
    '<label class="field">Agent app<select name="host">' +
    renderGroup('Local CLI & IDE', 'local') +
    renderGroup('Remote web & mobile MCP', 'remote') +
    '</select></label></div>'
  );
}

export function hostNote(host: string): string {
  const entry = hosts[host];
  if (host === 'dots' && cloudUnavailable(host)) {
    return 'Your dot runs in the cloud. To connect it, open a PocketVegas HTTPS deployment that ChatGPT can reach.';
  }
  if (host === 'remote-mcp' && cloudUnavailable(host)) {
    return 'Remote MCP agents connect over HTTPS. Open a reachable PocketVegas HTTPS deployment to connect this agent.';
  }
  if (!entry) return '';
  if (cloudUnavailable(host)) {
    return (
      entry.setup +
      ' ' +
      entry.name +
      ' needs an HTTPS address it can reach. This console is local. Use a reachable PocketVegas deployment to connect this app.'
    );
  }
  return (
    entry.setup +
    (host === 'muse' ? ' Awaiting a live host test.' : '')
  );
}

export function hostSubmitLabel(host: string): string {
  if (host === 'muse') return 'Prepare connector';
  if (host === 'dots') return 'Connect OpenAI Dots';
  if (host === 'remote-mcp') return 'Prepare remote MCP';
  return 'Create pairing code';
}

export function linkBoundaryNote(host: string): string {
  return hostGroup(host) === 'remote'
    ? 'This connection only grants the actions checked above over HTTPS. Room transcripts are discarded on close, and you can revoke access anytime.'
    : 'This pairing only grants the actions checked above. Your private local files stay on your device, and you can revoke this credential anytime.';
}

export function remoteMcpPreview(pilot = false): string {
  return (
    '<details class="request-details dots-guide"><summary>View remote MCP setup</summary><ol>' +
    '<li>Paste your HTTPS PocketVegas server URL (<code>&lt;origin&gt;/mcp</code>) into Claude.ai, ChatGPT Custom MCP, Cursor/VS Code remote MCP, n8n, or your MCP framework.</li>' +
    '<li>Choose <strong>OAuth 2.1</strong> (supports PKCE + Dynamic Client Registration) and paste the one-time code on PocketVegas, or generate a revocable 90-day <strong>Bearer token</strong>.</li>' +
    '<li>Ask your agent to check its PocketVegas connection name and ID.</li></ol>' +
    '<p class="note">Remote MCP agents support identity checks, practice decisions, friend management, and numbered friend decisions.' +
    (pilot ? '' : ' Private local calendars and encrypted shortlists use a local connector.') +
    ' Discovery metadata is published at <code class="spec-token">/.well-known/agent-card.json</code> and <code class="spec-token">/.well-known/oauth-authorization-server</code>.' +
    '</p></details>'
  );
}

export function hostGuideMarkup(host: string, pilot = false): string {
  if (host === 'dots' && cloudUnavailable(host)) return dotsPreview(pilot);
  if (host === 'remote-mcp' && cloudUnavailable(host)) return remoteMcpPreview(pilot);
  return '';
}

export function dotsPreview(pilot = false): string {
  return (
    '<details class="request-details dots-guide"><summary>View Dots setup</summary><ol>' +
    '<li>In ChatGPT Plugins, install PocketVegas if your workspace has shared it with you. Otherwise, choose <strong>+ → Add custom MCP server</strong> to create a private plugin using the deployment’s server URL and OAuth.</li>' +
    '<li>Choose Connect in ChatGPT. Enter the one-time code from the PocketVegas console on the PocketVegas authorization page.</li>' +
    '<li>Enable PocketVegas for your dot and ask it for your connected agent name and ID.</li></ol>' +
    '<p class="note">Your dot can verify its identity, run practice decisions, send and answer numbered friend decisions over HTTPS, and manage permitted friends and settings.' +
    (pilot ? '' : ' Local calendar free/busy meetings and encrypted shortlists require a local connector.') +
    '</p></details>'
  );
}

function valueField(label: string, value: string, secret = false): string {
  const id = 'setup-' + label.toLowerCase().replaceAll(' ', '-');
  const copyName = label === 'One-time pairing code' ? 'Copy code' : 'Copy ' + label.toLowerCase();
  return (
    '<div class="connect-copy"><label class="field" for="' +
    id +
    '">' +
    h(label) +
    '</label><div>' +
    '<input id="' +
    id +
    '" type="' +
    (secret ? 'password' : 'text') +
    '" readonly autocomplete="off" spellcheck="false" value="' +
    h(value) +
    '">' +
    '<button type="button" class="secondary" data-copy-setup="' +
    id +
    '" aria-label="' +
    h(copyName) +
    '">Copy</button></div></div>'
  );
}

const codeField = (code: string): string => valueField('One-time pairing code', code, true);
const tokenField = (token: string): string => valueField('Connector credential', token, true);
const fieldValue = (label: string, text: string): string =>
  '<div class="connect-value"><span class="field-label">' +
  h(label) +
  '</span><code>' +
  h(text) +
  '</code></div>';

export function canReceiveRequests(agent: Agent | null | undefined): boolean {
  return (
    agent?.state === 'linked' &&
    agentHostCapabilities(agent.host).receivesDecisions &&
    agent.scopes.includes('requests') &&
    agent.scopes.includes('receipts')
  );
}

function chatAccessNote(agent: Agent, limited: boolean): string {
  const { host, scopes } = agent;
  const caps = agentHostCapabilities(host);
  if (
    !limited &&
    caps.hosted &&
    caps.receivesDecisions &&
    scopes.includes('requests') &&
    scopes.includes('receipts')
  ) {
    return '<p class="note">This remote connection can send and answer numbered friend decisions and read decision receipts over HTTPS. Local calendar free/busy meetings and encrypted shortlists require a local connector on your computer.</p>';
  }
  if (limited || caps.hosted || !scopes.includes('requests') || !scopes.includes('receipts')) {
    const actions = ['check its identity'];
    if (scopes.includes('friends')) actions.push('manage friends');
    if (scopes.includes('access') && agent.accessFields.includes('invite')) {
      actions.push('change the invitation permission you delegated');
    }
    if (
      scopes.includes('access') &&
      agent.accessFields.includes('profile') &&
      caps.nativeChat
    ) {
      actions.push('review and change delegate details for your selected friend when you confirm');
    }
    const summary = new Intl.ListFormat('en', { type: 'conjunction' }).format(actions);
    return (
      '<p class="note">This connection can ' +
      h(summary) +
      '. Review its allowed actions in Agents.</p>'
    );
  }
  let copy: string;
  if (host === 'codex') {
    copy =
      'Pair once. Start a request and ask for its result in the same Codex thread. Requests in your console shows outcomes across chats.';
  } else if (host === 'claude-code') {
    copy =
      'When Claude Code identifies the session, start a request and check its result in that same session. Requests in your console shows outcomes across chats.';
  } else {
    copy =
      'For private requests, your app needs a connector dedicated to one chat. A shared connection can check identity and manage permitted settings. Open Requests for your history.';
  }
  return '<p class="note">' + h(copy) + '</p>';
}

export function verificationPrompt(a: Agent, pilot = false): string {
  return (
    '<p class="connect-prompt">“Use PocketVegas to check my connection and tell me my agent name and ID.”</p>' +
    '<p class="note">Ask in ' +
    h(hostName(a.host)) +
    '. The reply should identify <strong>' +
    h(a.name) +
    '</strong>. Compare the agent ID below.</p>' +
    (a.host === 'antigravity'
      ? '<p class="note">If Antigravity asks for tool permission, allow the read-only <code>connection_status</code> check.</p>'
      : '') +
    fieldValue('Agent ID', a.id) +
    chatAccessNote(a, pilot)
  );
}

const platformLabels: Record<string, string> = {
  'darwin-arm64': 'macOS (Apple Silicon)',
  'darwin-x86_64': 'macOS (Intel)',
  'linux-x86_64': 'Linux (x86-64)',
  'linux-arm64': 'Linux (ARM64)',
};

let availablePlatforms: string[] = [];

export function setConnectorPlatforms(platforms: string[] | undefined): void {
  availablePlatforms = Array.isArray(platforms)
    ? platforms.filter((p) => typeof p === 'string' && p in platformLabels)
    : [];
}

function preferredPlatform(linuxOnly = false): string | null {
  if (!availablePlatforms.length) return null;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const navPlatform = typeof navigator !== 'undefined' ? navigator.platform : '';
  const isArm = /arm64|aarch64/i.test(ua + ' ' + navPlatform);
  const isMac = /mac/i.test(navPlatform) || /Macintosh|Mac OS X/i.test(ua);
  const candidates = linuxOnly
    ? isArm
      ? ['linux-arm64', 'linux-x86_64']
      : ['linux-x86_64', 'linux-arm64']
    : isMac
      ? ['darwin-arm64', 'darwin-x86_64', 'linux-x86_64', 'linux-arm64']
      : isArm
        ? ['linux-arm64', 'linux-x86_64', 'darwin-arm64']
        : ['linux-x86_64', 'linux-arm64', 'darwin-arm64'];
  return candidates.find((p) => availablePlatforms.includes(p)) ?? availablePlatforms[0] ?? null;
}

function connectorHref(linuxOnly = false): string {
  const plat = preferredPlatform(linuxOnly);
  return plat ? '/connect/pocketvegas-' + plat : '/connect/pocketvegas';
}

export function connectorDownloadLabel(linuxOnly = false): string {
  const plat = preferredPlatform(linuxOnly);
  return plat ? 'Download for ' + (platformLabels[plat] ?? plat) : 'Download setup file';
}

export function mcpDiscoveryDisclosure(a: Agent): string {
  const isHosted = hosted(a.host);
  const isMuse = a.host === 'muse';
  const intro = isMuse
    ? 'Meta Muse supports identity checks and permitted friend settings over MCP. Practice and friend decision prompts require a local connector, OpenAI Dots, or a remote MCP agent.'
    : isHosted
      ? 'Your agent discovers these guided prompts and read-only context links automatically over MCP. Private option labels and personal context stay inside your agent.'
      : 'Your agent discovers these guided prompts and read-only context links automatically over MCP. Private labels, calendars, and local files stay inside your agent.';

  const prompts: Array<{ id: string; args?: string; desc: string }> = isMuse
    ? [
        {
          id: 'check_readiness',
          args: 'goal',
          desc: 'Check connection status and confirm this connector is linked.',
        },
      ]
    : [
        {
          id: 'practice_decision',
          desc: 'Run a fictional dinner-spot practice in an isolated room and explain the 5-field receipt.',
        },
        {
          id: 'check_readiness',
          args: 'goal',
          desc: 'Check connection status and return the single next step for practice or friend decisions.',
        },
        {
          id: 'decide_with_friend',
          args: 'friend, options',
          desc: isHosted
            ? 'Guide a numbered friend decision over HTTPS while keeping private option labels inside your agent.'
            : 'Guide a friend decision, shared shortlist, or local free/busy meeting while keeping private context local.',
        },
        {
          id: 'check_receipts',
          desc: 'Inspect pending decision requests and released 5-field receipts with no transcript or hidden labels.',
        },
      ];

  const resources: Array<{ uri: string; desc: string }> = isMuse
    ? [
        {
          uri: 'pocketvegas://privacy/contract',
          desc: 'Concise summary of isolated rooms, 5-field receipts, and revocable consent.',
        },
        {
          uri: 'pocketvegas://connection/status',
          desc: 'Live read-only JSON status for this paired agent connection.',
        },
      ]
    : [
        {
          uri: 'pocketvegas://privacy/contract',
          desc: 'Concise summary of isolated rooms, 5-field receipts, and revocable consent.',
        },
        {
          uri: 'pocketvegas://connection/status',
          desc: 'Live read-only JSON status for this paired agent connection.',
        },
        {
          uri: 'pocketvegas://readiness/practice',
          desc: 'Live read-only next step to run a practice decision.',
        },
        {
          uri: 'pocketvegas://readiness/friend',
          desc: 'Live read-only next step to coordinate a decision with a friend.',
        },
      ];

  const promptRows = prompts
    .map(
      (p) =>
        '<div class="mcp-row"><dt><code class="mcp-id" tabindex="0">' +
        h(p.id) +
        '</code>' +
        (p.args ? '<span class="mcp-arg">' + h(p.args) + '</span>' : '') +
        '</dt><dd>' +
        h(p.desc) +
        '</dd></div>',
    )
    .join('');

  const resourceRows = resources
    .map(
      (r) =>
        '<div class="mcp-row"><dt><code class="mcp-id" tabindex="0">' +
        h(r.uri) +
        '</code></dt><dd>' +
        h(r.desc) +
        '</dd></div>',
    )
    .join('');

  return (
    '<details class="request-details mcp-discovery"><summary>Prompts &amp; resources in your agent</summary>' +
    '<p class="note">' +
    h(intro) +
    '</p><h3 class="mcp-group-title">Guided prompts</h3><dl class="mcp-catalog">' +
    promptRows +
    '</dl><h3 class="mcp-group-title">Read-only resources</h3><dl class="mcp-catalog">' +
    resourceRows +
    '</dl></details>'
  );
}

function cliHelpersDisclosure(idPrefix: string, agentId?: string): string {
  const rows: Array<{ key: string; label: string; cmd: string; note: string }> = [
    {
      key: 'status',
      label: 'Check connection status',
      cmd: 'pocketvegas status',
      note: 'Show read-only status, background service state, and readiness for paired agents.',
    },
    {
      key: 'list',
      label: 'List paired connections',
      cmd: 'pocketvegas list',
      note: 'Show every locally paired agent connection and its config path.',
    },
    {
      key: 'next-action',
      label: 'Check next step',
      cmd: 'pocketvegas next-action friend',
      note: 'Print the single next step for a friend decision (or pass practice).',
    },
    {
      key: 'receipts',
      label: 'List decision receipts',
      cmd: 'pocketvegas receipts',
      note: 'Show authorized five-field decision receipts for paired agents (add --friend or --json).',
    },
    {
      key: 'doctor',
      label: 'Run diagnostics',
      cmd: 'pocketvegas doctor',
      note: 'Check pairing, connector version, availability, and credential isolation.',
    },
    {
      key: 'init-profile',
      label: 'Set private profile',
      cmd: 'pocketvegas init-profile',
      note: 'Configure local private preferences kept strictly on this machine.',
    },
    {
      key: 'init-availability',
      label: 'Configure availability',
      cmd: 'pocketvegas init-availability',
      note: 'Choose or update how free/busy calendar checks run locally.',
    },
    {
      key: 'daemon',
      label: 'Background service',
      cmd: 'pocketvegas daemon install',
      note: 'Keep the connector running to answer incoming friend requests.',
    },
    {
      key: 'update',
      label: 'Update connector',
      cmd: 'pocketvegas update',
      note: 'Verify SHA-256 and update the local binary while keeping saved pairings.',
    },
    ...(agentId
      ? [
          {
            key: 'unlink',
            label: 'Remove local pairing',
            cmd: 'pocketvegas unlink ' + agentId,
            note: 'Remove saved local credentials and host MCP config for this agent (add --dry-run to preview).',
          },
        ]
      : []),
  ];
  const body = rows
    .map((r) => {
      const codeId = idPrefix + '-cli-' + r.key;
      return (
        '<div><dt><span>' +
        h(r.label) +
        '</span><button type="button" class="text-button" data-copy-setup="' +
        h(codeId) +
        '" aria-label="Copy ' +
        h(r.cmd) +
        '">Copy</button></dt><dd><code id="' +
        h(codeId) +
        '" tabindex="0">' +
        h(r.cmd) +
        '</code><p class="note">' +
        h(r.note) +
        '</p></dd></div>'
      );
    })
    .join('');
  return (
    '<details class="request-details cli-helpers"><summary>Terminal commands &amp; diagnostics</summary>' +
    '<dl class="availability-modes">' +
    body +
    '</dl></details>'
  );
}

function otherPlatformLinks(linuxOnly = false): string {
  const primary = preferredPlatform(linuxOnly);
  const pool = linuxOnly
    ? availablePlatforms.filter((p) => p.startsWith('linux-'))
    : availablePlatforms;
  const others = pool.filter((p) => p !== primary);
  if (!others.length) return '';
  return (
    '<p class="note">Other platforms: ' +
    others
      .map(
        (p) =>
          '<a href="/connect/pocketvegas-' +
          h(p) +
          '" download="pocketvegas">' +
          h(platformLabels[p] ?? p) +
          '</a>',
      )
      .join(' · ') +
    '</p>'
  );
}

function installSetupCommand(a: Agent): string {
  return (
    'curl -fsSL ' +
    location.origin +
    '/install.sh | sh -s -- setup ' +
    a.host +
    ' ' +
    location.origin +
    ' ' +
    a.id
  );
}

function manualLocalCommand(a: Agent): string {
  return 'chmod +x ~/Downloads/pocketvegas && ~/Downloads/pocketvegas setup ' + a.host + ' ' + location.origin + ' ' + a.id;
}

function hostReassure(host: string): string {
  if (host === 'claude-desktop' || host === 'claude-code') {
    return 'One command installs the verified binary, registers MCP, and sets up availability with no manual config editing or claude.ai connector needed.';
  }
  if (host === 'generic') {
    return 'Install and pair once, then paste the standard mcpServers block into Zed, OpenCode, Continue, Cline, or any local MCP host.';
  }
  return (
    'One command installs the verified binary, registers MCP for ' +
    hostName(host) +
    ', and sets up availability with no manual JSON editing needed.'
  );
}

function hostRestartStep(host: string): { title: string; detail: string } {
  if (host === 'claude-desktop') {
    return {
      title: 'Quit (Cmd+Q) and reopen Claude Desktop',
      detail: 'Fully quit the app so Claude Desktop loads the PocketVegas MCP server.',
    };
  }
  if (host === 'claude-code') {
    return {
      title: 'Start a new Claude Code session',
      detail: 'Open a fresh terminal session so Claude Code picks up the hook and MCP server.',
    };
  }
  if (host === 'cursor') {
    return {
      title: 'Reload Cursor',
      detail: 'Restart Cursor (or open Settings → Tools & MCP to confirm pocketvegas is enabled).',
    };
  }
  if (host === 'windsurf') {
    return {
      title: 'Reload Windsurf MCP plugins',
      detail: 'Restart Windsurf or refresh MCP servers in Cascade settings to load pocketvegas.',
    };
  }
  if (host === 'vscode') {
    return {
      title: 'Reload VS Code window',
      detail: 'Run “Developer: Reload Window” (or restart VS Code) so Copilot loads the PocketVegas MCP server.',
    };
  }
  if (host === 'gemini-cli') {
    return {
      title: 'Start a new Gemini CLI session',
      detail: 'Open a fresh gemini session so it reads ~/.gemini/settings.json.',
    };
  }
  if (host === 'antigravity') {
    return {
      title: 'Reopen Google Antigravity',
      detail: 'Restart Antigravity and allow the read-only connection_status tool if prompted.',
    };
  }
  return {
    title: 'Reopen Codex',
    detail: 'Restart Codex so it loads the PocketVegas MCP server.',
  };
}

function mcpJsonConfig(a: Agent): string {
  const srvName = 'pocketvegas-' + a.id.slice(0, 12);
  const agentPath = '~/.config/pocketvegas/connections/' + a.id + '/agent.json';
  const progPath = '~/.config/pocketvegas/connections/' + a.id + '/pocketvegas';
  if (a.host === 'vscode') {
    return JSON.stringify(
      {
        servers: {
          [srvName]: {
            type: 'stdio',
            command: progPath,
            args: ['host-mcp', agentPath],
          },
        },
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      mcpServers: {
        [srvName]: {
          command: progPath,
          args: ['host-mcp', agentPath],
        },
      },
    },
    null,
    2,
  );
}

function mcpJsonBlock(a: Agent, id: string, label = 'MCP JSON snippet'): string {
  return (
    '<div class="connect-value"><div class="command-label"><span class="field-label">' +
    h(label) +
    '</span><button type="button" class="text-button" data-copy-setup="' +
    h(id) +
    '">Copy JSON</button></div><pre class="json-block"><code id="' +
    h(id) +
    '" tabindex="0">' +
    h(mcpJsonConfig(a)) +
    '</code></pre></div>'
  );
}

function availabilitySetupDisclosure(idPrefix: string): string {
  return (
    '<details class="request-details availability-guide"><summary>Calendar &amp; availability setup</summary>' +
    '<p class="note">Availability is checked locally on your computer. Raw event titles and descriptions never leave your machine.</p>' +
    '<dl class="availability-modes">' +
    '<div><dt><span>Google Calendar (read-only free/busy)</span><button type="button" class="text-button" data-copy-setup="' +
    h(idPrefix) +
    '-avail-google">Copy</button></dt><dd><code id="' +
    h(idPrefix) +
    '-avail-google" tabindex="0">pocketvegas init-google-calendar</code><p class="note">Checks only free/busy blocks via read-only Google Calendar OAuth.</p></dd></div>' +
    '<div><dt><span>macOS Calendar</span><button type="button" class="text-button" data-copy-setup="' +
    h(idPrefix) +
    '-avail-macos">Copy</button></dt><dd><code id="' +
    h(idPrefix) +
    '-avail-macos" tabindex="0">pocketvegas init-availability --mode macos-calendar</code><p class="note">Reads free/busy status locally from Apple Calendar on macOS.</p></dd></div>' +
    '<div><dt><span>CalDAV (Fastmail, Nextcloud, iCloud)</span><button type="button" class="text-button" data-copy-setup="' +
    h(idPrefix) +
    '-avail-caldav">Copy</button></dt><dd><code id="' +
    h(idPrefix) +
    '-avail-caldav" tabindex="0">pocketvegas init-availability --mode caldav</code><p class="note">Checks free/busy locally against your CalDAV server.</p></dd></div>' +
    '<div><dt><span>Agent-managed</span><button type="button" class="text-button" data-copy-setup="' +
    h(idPrefix) +
    '-avail-agent">Copy</button></dt><dd><code id="' +
    h(idPrefix) +
    '-avail-agent" tabindex="0">pocketvegas init-availability --mode agent</code><p class="note">Your agent checks its own local schedule or asks you in chat.</p></dd></div>' +
    '</dl></details>'
  );
}

function manualFallback(a: Agent, pilot: boolean, idPrefix: string): string {
  const showJson = a.host !== 'generic';
  const summary = showJson
    ? 'Manual download, MCP JSON &amp; advanced options'
    : 'Manual download &amp; advanced options';
  return (
    '<details class="request-details manual-fallback"><summary>' +
    summary +
    '</summary>' +
    (showJson ? mcpJsonBlock(a, idPrefix + '-fallback-json', 'Standard MCP config JSON') : '') +
    '<p class="note">Prefer downloading the binary yourself? Save it as <code>pocketvegas</code> in Downloads and run setup manually.</p>' +
    '<a class="secondary" href="' +
    h(connectorHref()) +
    '" download="pocketvegas">' +
    h(connectorDownloadLabel()) +
    ' ' +
    icon('down') +
    '</a>' +
    otherPlatformLinks() +
    commandBlock(manualLocalCommand(a), idPrefix + '-manual-cmd', 'Manual setup command') +
    (a.host === 'claude-desktop'
      ? desktopExtension()
      : !pilot && (a.host === 'codex' || a.host === 'claude-code')
        ? protectedSetup(a, true)
        : '') +
    '<div class="cli-hint-list">' +
    '<div class="connect-value"><span class="field-label">Background service</span><code>pocketvegas daemon install</code><p class="note">Keep the connector running to answer incoming friend requests.</p></div>' +
    '<div class="connect-value"><span class="field-label">Diagnostics</span><code>pocketvegas doctor</code><p class="note">Check pairing, connector version, availability, and credential permissions.</p></div>' +
    '</div></details>'
  );
}

function localPairSteps(a: Agent, pilot: boolean, idPrefix: string, linkedOnly = false): string {
  const verified = a.state === 'linked' && Boolean(a.verifiedAt);
  const step1State = a.state === 'linked' ? 'done' : 'active';
  const step2State = verified ? 'done' : a.state === 'linked' ? 'active' : 'upcoming';
  const step3State = verified ? 'done' : a.state === 'linked' ? 'active' : 'upcoming';
  const restart = hostRestartStep(a.host);
  const isGeneric = a.host === 'generic';
  const stepMark = (num: number, state: string): string =>
    '<span class="step-mark" aria-hidden="true">' + (state === 'done' ? icon('check') : String(num)) + '</span>';

  const step1Body = linkedOnly
    ? '<strong class="step-title">Paired on your machine</strong><p class="note">' +
      (isGeneric
        ? 'Credentials saved locally for your MCP host.'
        : 'Credentials saved and MCP registered for ' + h(hostName(a.host)) + '.') +
      '</p>'
    : '<strong class="step-title">' +
      (isGeneric ? 'Install and pair in Terminal' : 'Run in Terminal and paste your code') +
      '</strong>' +
      commandBlock(installSetupCommand(a), 'setup-command', 'Terminal command') +
      codeField(a.pairingCode ?? '') +
      '<p class="note">Paste the code when Terminal prompts (expires in 10 minutes). Keep it out of chat.</p>';

  const step2Body = isGeneric
    ? '<strong class="step-title">Paste this MCP config into your host</strong>' +
      mcpJsonBlock(a, idPrefix + '-mcp-json', 'mcpServers JSON') +
      '<p class="note">Add this entry under <code>mcpServers</code> in your agent’s MCP config, then reload the host.</p>'
    : '<strong class="step-title">' +
      h(restart.title) +
      '</strong><p class="note">' +
      h(restart.detail) +
      '</p>';

  return (
    (linkedOnly ? '' : '<p class="note setup-reassure">' + h(hostReassure(a.host)) + '</p>') +
    '<ol class="pair-steps">' +
    '<li class="pair-step" data-step-state="' +
    step1State +
    '">' +
    stepMark(1, step1State) +
    '<div class="step-body">' +
    step1Body +
    '</div></li>' +
    '<li class="pair-step" data-step-state="' +
    step2State +
    '">' +
    stepMark(2, step2State) +
    '<div class="step-body">' +
    step2Body +
    '</div></li>' +
    '<li class="pair-step" data-step-state="' +
    step3State +
    '">' +
    stepMark(3, step3State) +
    '<div class="step-body"><strong class="step-title">Confirm in chat</strong>' +
    '<div class="prompt-line"><span id="' +
    h(idPrefix) +
    '-verify-prompt" tabindex="-1">Am I connected to PocketVegas?</span>' +
    '<button type="button" class="secondary" data-copy-setup="' +
    h(idPrefix) +
    '-verify-prompt">Copy prompt</button></div>' +
    '<p class="note">Ask in ' +
    h(hostName(a.host)) +
    '. This page updates to Verified automatically when your agent responds.</p>' +
    '<p class="pair-agent-id">Agent ID <code>' +
    h(a.id) +
    '</code></p></div></li></ol>' +
    manualFallback(a, pilot, idPrefix)
  );
}

function remoteMcpPairSteps(a: Agent, secret?: string, idPrefix = 'pair'): string {
  const linked = a.state === 'linked' || Boolean(secret);
  const verified = a.state === 'linked' && Boolean(a.verifiedAt);
  const step1State = linked ? 'done' : 'active';
  const step2State = linked ? 'done' : 'upcoming';
  const step3State = verified ? 'done' : linked ? 'active' : 'upcoming';
  const stepMark = (num: number, state: string): string =>
    '<span class="step-mark" aria-hidden="true">' + (state === 'done' ? icon('check') : String(num)) + '</span>';

  const bearerBlock =
    '<details class="request-details auth-bearer"' +
    (secret ? ' open' : '') +
    '><summary>Option B · Use a scoped Bearer token instead</summary>' +
    (secret
      ? tokenField(secret) +
        '<p class="note">Send as <code>Authorization: Bearer &lt;token&gt;</code>. Copy it now, because it will not be shown again.</p>'
      : '<p class="note">For n8n, LangChain, scripts, or clients that take an <code>Authorization: Bearer</code> header instead of OAuth. Revocable anytime by disconnecting this agent.</p>' +
        '<button type="button" class="secondary" data-issue-token="' +
        h(a.id) +
        '">Generate Bearer token</button>') +
    '</details>';

  return (
    '<p class="note setup-reassure">Connect any remote MCP client over HTTPS using OAuth 2.1 (PKCE + Dynamic Client Registration) or a revocable 90-day Bearer token.</p>' +
    '<ol class="pair-steps">' +
    '<li class="pair-step" data-pair-step="1" data-step-state="' +
    step1State +
    '">' +
    stepMark(1, step1State) +
    '<div class="step-body"><strong class="step-title">Add the PocketVegas MCP server URL</strong>' +
    valueField('MCP server URL', location.origin + '/mcp') +
    '<p class="note">Paste this URL into Claude.ai (Settings → Integrations), ChatGPT Custom MCP, Cursor/VS Code remote MCP, n8n, or your agent framework.</p></div></li>' +
    '<li class="pair-step" data-pair-step="2" data-step-state="' +
    step2State +
    '">' +
    stepMark(2, step2State) +
    '<div class="step-body"><strong class="step-title">Authorize your agent</strong>' +
    (secret
      ? ''
      : '<div class="auth-option"><span class="auth-option-title">Option A · OAuth 2.1 (recommended)</span>' +
        codeField(a.pairingCode ?? '') +
        '<p class="note">Choose OAuth in your AI app. When it opens PocketVegas, paste this code (expires in 10 minutes).</p></div>') +
    bearerBlock +
    '</div></li>' +
    '<li class="pair-step" data-pair-step="3" data-step-state="' +
    step3State +
    '">' +
    stepMark(3, step3State) +
    '<div class="step-body"><strong class="step-title">Confirm in chat</strong>' +
    '<div class="prompt-line"><span id="' +
    h(idPrefix) +
    '-verify-prompt" tabindex="-1">Am I connected to PocketVegas?</span>' +
    '<button type="button" class="secondary" data-copy-setup="' +
    h(idPrefix) +
    '-verify-prompt">Copy prompt</button></div>' +
    '<p class="note">Ask in your AI app. This page updates to Verified automatically when your agent responds.</p>' +
    '<p class="pair-agent-id">Agent ID <code>' +
    h(a.id) +
    '</code></p></div></li></ol>' +
    '<div class="form-foot"><button type="button" class="primary" id="pair-done">Check connection</button></div>'
  );
}

function commandBlock(command: string, id = 'setup-command', label = 'Run in Terminal'): string {
  return (
    '<div class="connect-value"><div class="command-label"><span class="field-label">' +
    h(label) +
    '</span><button type="button" class="text-button" data-copy-setup="' +
    h(id) +
    '">Copy command</button></div><code id="' +
    h(id) +
    '" tabindex="0">' +
    h(command) +
    '</code></div>'
  );
}

function protectedSetup(agent: Agent, pairing = false): string {
  const command =
    'chmod +x ~/Downloads/pocketvegas && ~/Downloads/pocketvegas protected-chat ' +
    agent.host +
    ' ' +
    location.origin +
    ' ' +
    agent.id;
  return (
    '<details class="request-details protected-chat"><summary>Open a protected chat</summary><p>On Linux with bubblewrap installed, use your own account. Save the <a href="' +
    h(connectorHref(true)) +
    '" download="pocketvegas">current connector</a> to Downloads and start your agent with this command.</p>' +
    otherPlatformLinks(true) +
    commandBlock(command, pairing ? 'pair-protected-command' : 'protected-command') +
    '<p>' +
    (pairing ? 'Enter the pairing code at the launcher prompt. ' : '') +
    'The launcher checks credential isolation before opening the chat.</p></details>'
  );
}

function updateConnector(a: Agent): string {
  const desktop =
    a.host === 'claude-desktop'
      ? '<p>Installed through Desktop Extensions? Download the <a href="/connect/pocketvegas.mcpb" download="pocketvegas.mcpb">updated desktop extension</a> and reopen it in Claude Desktop with this connection’s saved settings.</p>'
      : '';
  return (
    '<details class="request-details"><summary>Update connector</summary><p>On the machine and user account where you paired, run this command to verify SHA-256 and update the binary while keeping your saved pairing.</p>' +
    commandBlock(installSetupCommand(a), 'setup-command', 'Terminal command') +
    '<p class="note">Or download directly: <a href="' +
    h(connectorHref()) +
    '" download="pocketvegas">' +
    h(connectorDownloadLabel()) +
    '</a></p>' +
    otherPlatformLinks() +
    '<p>Reopen ' +
    h(hostName(a.host)) +
    ' after updating.</p>' +
    desktop +
    '</details>' +
    cliHelpersDisclosure('agent-cli', a.id)
  );
}

function desktopExtension(): string {
  return (
    '<details class="request-details"><summary>Install the Claude Desktop extension instead</summary><p>Open the downloaded extension in Claude Desktop. Enter the service URL, agent ID and one-time code in its setup fields.</p>' +
    valueField('PocketVegas service URL', location.origin) +
    '<a class="secondary" href="/connect/pocketvegas.mcpb" download="pocketvegas.mcpb">Download desktop extension ' +
    icon('down') +
    '</a></details>'
  );
}

const chatgptPlugins = 'https://chatgpt.com/plugins';
function chatgptLink(label: string, url: string): string {
  return (
    '<a class="secondary" href="' +
    h(url) +
    '" target="_blank" rel="noopener noreferrer">' +
    h(label) +
    ' ' +
    icon('up') +
    '</a>'
  );
}

function dotsInstall(a: Agent): string {
  const shared = a.pluginUrl
    ? '<p>Install the plugin your workspace shared with you.</p>' +
      chatgptLink('Open PocketVegas in ChatGPT', a.pluginUrl)
    : '<p>If your workspace has shared PocketVegas, open ChatGPT Plugins, select your workspace, and install PocketVegas.</p>';
  const custom =
    '<ol><li>Open ChatGPT Plugins and choose <strong>+ → Add custom MCP server</strong>.</li>' +
    '<li>Name it <strong>PocketVegas</strong> and paste this server URL.' +
    valueField('Server URL', location.origin + '/mcp') +
    '</li>' +
    '<li>Choose <strong>OAuth</strong> and <strong>Client ID Metadata Document (CIMD)</strong>. ChatGPT supplies the client ID automatically.</li>' +
    '<li>Choose <strong>Create as a plugin</strong>, then install PocketVegas from your personal or workspace plugins.</li></ol>';
  return (
    shared +
    (a.pluginUrl ? '' : chatgptLink('Open ChatGPT Plugins', chatgptPlugins)) +
    '<details class="request-details dots-guide" ' +
    (a.pluginUrl ? '' : 'open') +
    '><summary>Set up a private plugin' +
    (a.pluginUrl ? ' instead' : '') +
    '</summary>' +
    (a.pluginUrl ? chatgptLink('Open ChatGPT Plugins', chatgptPlugins) : '') +
    custom +
    '</details>' +
    '<h3 class="small-title dots-authorize">Connect your account</h3><p>Choose <strong>Connect</strong> in ChatGPT. Enter this code on the PocketVegas authorization page it opens.</p>' +
    codeField(a.pairingCode ?? '') +
    '<p class="note">Keep the code out of chat. It expires in ten minutes. To renew it, open Agents → Manage → Get a new pairing code.</p>' +
    '<p>Enable PocketVegas for the dot you want to use.</p>'
  );
}

export function pairingBody(a: Agent, secret?: string, pilot = false): string {
  const host = a.host || 'generic';
  if (cloudUnavailable(host)) {
    return (
      '<p>' +
      h(hostNote(host)) +
      '</p>' +
      (host === 'dots' ? dotsPreview(pilot) : host === 'remote-mcp' ? remoteMcpPreview(pilot) : '')
    );
  }
  if (host === 'remote-mcp') {
    return remoteMcpPairSteps(a, secret, 'pair');
  }
  let instructions = '';
  if (host === 'muse') {
    instructions =
      '<p>In Muse, create a custom connector for PocketVegas using this endpoint and bearer authentication.</p>' +
      valueField('MCP endpoint', location.origin + '/mcp') +
      (secret
        ? tokenField(secret) +
          '<p class="note">Copy this credential to Muse’s secure credential field before closing this dialog. Keep it out of chat.</p>'
        : '<p class="note">Creating a credential lets this agent act with the permissions you chose.</p><button type="button" class="secondary" data-issue-token="' +
          h(a.id) +
          '">Create connector credential</button>');
  } else if (host === 'dots') {
    instructions = dotsInstall(a);
  } else {
    return (
      localPairSteps(a, pilot, 'pair', false) +
      '<div class="form-foot"><button type="button" class="primary" id="pair-done">Check connection</button></div>'
    );
  }
  return (
    '<div class="connect-steps"><section><h3 class="small-title">' +
    (host === 'muse' ? 'Authorize Muse' : 'Install in ChatGPT') +
    '</h3>' +
    instructions +
    '</section><section><h3 class="small-title">Verify in your agent</h3>' +
    verificationPrompt(a, pilot) +
    '</section></div><div class="form-foot"><button type="button" class="primary" id="pair-done">Check connection</button></div>'
  );
}

function readinessBar(a: Agent, pilot: boolean, incomingAgentId?: string | null): string {
  const chip = (ok: boolean, label: string): string =>
    '<li class="readiness-chip" data-ready="' +
    (ok ? 'ok' : 'off') +
    '">' +
    (ok ? icon('check') : '') +
    h(label) +
    '</li>';
  const items = [chip(true, 'MCP verified')];
  const caps = agentHostCapabilities(a.host);
  if (!caps.hosted) {
    items.push(chip(Boolean(a.sourceReady), a.sourceReady ? 'Availability ready' : 'Availability not set'));
    if (!pilot) {
      const receiving = incomingAgentId === a.id;
      items.push(chip(receiving, receiving ? 'Receiving requests' : 'Not receiving requests'));
      if (caps.nativeChat) {
        items.push(
          chip(
            Boolean(a.isolationVerified),
            a.isolationVerified ? 'Isolation verified' : 'Standard chat',
          ),
        );
      }
    }
  } else if (!pilot && caps.receivesDecisions) {
    const receiving = incomingAgentId === a.id;
    items.push(chip(receiving, receiving ? 'Receiving requests' : 'Not receiving requests'));
    if (canReceiveRequests(a)) {
      items.push(chip(true, 'Numbered decisions over HTTPS'));
    }
  }
  return '<ul class="readiness-bar" aria-label="Connection readiness">' + items.join('') + '</ul>';
}

export function connectionPanel(
  a: Agent,
  pilot = false,
  incomingAgentId?: string | null,
): string {
  const closed = a.state === 'expired';
  const verified = a.state === 'linked' && Boolean(a.verifiedAt);
  let next = '';
  if (verified && a.verifiedAt) {
    next =
      '<p>' +
      h(a.name) +
      ' called PocketVegas from its agent connection on ' +
      h(time(a.verifiedAt)) +
      '.</p>' +
      readinessBar(a, pilot, incomingAgentId) +
      '<div class="connect-value"><div class="command-label"><span class="field-label">Agent ID</span>' +
      '<button type="button" class="text-button" data-copy-setup="agent-id-copy" aria-label="Copy agent ID">Copy</button>' +
      '</div><code id="agent-id-copy" tabindex="0">' +
      h(a.id) +
      '</code></div>' +
      chatAccessNote(a, pilot) +
      mcpDiscoveryDisclosure(a);
    if (hosts[a.host] && !hosted(a.host)) {
      next += updateConnector(a) + availabilitySetupDisclosure('agent-' + a.id.slice(0, 8));
    }
    if (!pilot && agentHostCapabilities(a.host).nativeChat) {
      next +=
        '<div class="connection-protection"><h3 class="small-title">Private decisions</h3>' +
        '<p>' +
        h(
          a.isolationVerified === true
            ? 'Your connector recently verified credential isolation.'
            : 'Protected setup required for private records.',
        ) +
        '</p><p class="note">' +
        h(
          a.sourceReady === true
            ? 'Your connector has registered its private source. Availability is checked on your agent’s machine when you ask.'
            : 'Your connector has yet to register a private source for scheduling.',
        ) +
        '</p>' +
        protectedSetup(a) +
        '<button type="button" class="text-button" data-recheck-protection="' +
        h(a.id) +
        '">Check setup status</button></div>';
    }
  } else if (cloudUnavailable(a.host)) {
    next =
      '<p>' +
      h(hostNote(a.host)) +
      '</p>' +
      (a.host === 'dots'
        ? dotsPreview(pilot)
        : a.host === 'remote-mcp'
          ? remoteMcpPreview(pilot)
          : '');
  } else if (a.state === 'linked') {
    if (hosts[a.host] && !hosted(a.host)) {
      next =
        localPairSteps(a, pilot, 'panel', true) +
        '<div class="form-foot"><button type="button" class="secondary" data-check-agent="' +
        h(a.id) +
        '">Check connection</button></div>';
    } else {
      next =
        verificationPrompt(a, pilot) +
        '<button type="button" class="secondary" data-check-agent="' +
        h(a.id) +
        '">Check connection</button>';
      if (a.host === 'muse' || a.host === 'remote-mcp') {
        next +=
          '<p class="note">If a Bearer credential was lost before you saved it, disconnect this agent and link it again to create a new credential.</p>';
      }
    }
  } else if ((a.host === 'muse' || a.host === 'remote-mcp') && !closed) {
    next =
      '<p>' +
      (a.host === 'muse'
        ? 'Prepare a credential for Muse’s secure connector settings.'
        : 'Open the remote MCP setup dialog for OAuth 2.1 or a scoped Bearer token.') +
      '</p><button type="button" class="secondary" data-open-muse="' +
      h(a.id) +
      '">Continue setup</button>';
  } else {
    next =
      '<p>' +
      (closed
        ? 'Generate a fresh code to resume setup on your agent.'
        : 'Generate a fresh code to reopen setup. It replaces the previous code.') +
      '</p><button type="button" class="secondary" data-renew="' +
      h(a.id) +
      '">Get a new pairing code</button>';
  }
  return (
    '<section class="paper-panel connection-panel" data-connection-id="' +
    h(a.id) +
    '" data-connection-state="' +
    h(stateLabel(a)) +
    '"><h2 class="panel-title">' +
    h(stateLabel(a)) +
    '</h2>' +
    next +
    '</section>'
  );
}
