import type { Agent, AppState } from './types.ts';
import { h, icon, link, time } from './ui.ts';
import { agentHostCapabilities, ownerNextAction, supportsAgentAction } from './readiness.ts';

interface HostEntry {
  name: string;
  setup: string;
}

const hosts: Record<string, HostEntry> = {
  codex: { name: 'Codex', setup: 'Register the PocketVegas connector with your Codex app.' },
  'claude-desktop': {
    name: 'Claude Desktop',
    setup: 'Install the PocketVegas connector on the computer that runs Claude Desktop.',
  },
  'claude-code': {
    name: 'Claude Code',
    setup: 'Register the connector with the Claude Code CLI on your agent’s computer.',
  },
  antigravity: {
    name: 'Google Antigravity',
    setup: 'Add PocketVegas to the MCP configuration on your agent’s computer.',
  },
  dots: {
    name: 'OpenAI Dots',
    setup:
      'Install PocketVegas in ChatGPT, then connect your dot. Your dot can verify its identity, run practice decisions, and manage permitted friends and settings.',
  },
  muse: {
    name: 'Meta Muse',
    setup: 'Create a custom connector in Muse using a scoped PocketVegas credential.',
  },
};

export const hostName = (host: string | undefined): string =>
  (host ? hosts[host]?.name : undefined) ?? 'Your agent';

export const hosted = (host: string | undefined): boolean => agentHostCapabilities(host).hosted;
export const supportsAction = supportsAgentAction;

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
  return (
    '<label class="field">Agent app<select name="host">' +
    Object.entries(hosts)
      .map(
        ([slug, host]) =>
          '<option value="' +
          slug +
          '" ' +
          (slug === selected ? 'selected' : '') +
          '>' +
          host.name +
          '</option>',
      )
      .join('') +
    '</select></label>'
  );
}

export function hostNote(host: string): string {
  const entry = hosts[host];
  if (host === 'dots' && cloudUnavailable(host)) {
    return 'Your dot runs in the cloud. To connect it, open a PocketVegas HTTPS deployment that ChatGPT can reach.';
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
    (host === 'muse' ? ' The PocketVegas integration is awaiting a live host test.' : '')
  );
}

export function hostSubmitLabel(host: string): string {
  return host === 'muse'
    ? 'Prepare connector'
    : host === 'dots'
      ? 'Connect OpenAI Dots'
      : 'Create pairing code';
}

export function dotsPreview(pilot = false): string {
  return (
    '<details class="request-details dots-guide"><summary>View Dots setup</summary><ol>' +
    '<li>In ChatGPT Plugins, install PocketVegas if your workspace has shared it with you. Otherwise, choose <strong>+ → Add custom MCP server</strong> to create a private plugin using the deployment’s server URL and OAuth.</li>' +
    '<li>Choose Connect in ChatGPT. Enter the one-time code from the PocketVegas console on the PocketVegas authorization page.</li>' +
    '<li>Enable PocketVegas for your dot and ask it for your connected agent name and ID.</li></ol>' +
    '<p class="note">Your dot can verify its identity, run practice decisions, and manage permitted friends and settings.' +
    (pilot ? '' : ' Private friend meetings currently require a local agent.') +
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
    !hosted(agent.host) &&
    agent.scopes.includes('requests') &&
    agent.scopes.includes('receipts')
  );
}

function chatAccessNote(agent: Agent, limited: boolean): string {
  const { host, scopes } = agent;
  if (limited || hosted(host) || !scopes.includes('requests') || !scopes.includes('receipts')) {
    const actions = ['check its identity'];
    if (scopes.includes('friends')) actions.push('manage friends');
    if (scopes.includes('access') && agent.accessFields.includes('invite')) {
      actions.push('change the invitation permission you delegated');
    }
    if (
      scopes.includes('access') &&
      agent.accessFields.includes('profile') &&
      agentHostCapabilities(host).nativeChat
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

function cliHelpersDisclosure(idPrefix: string): string {
  const installCmd = 'curl -fsSL ' + location.origin + '/install.sh | sh';
  return (
    '<details class="request-details"><summary>Terminal install, daemon &amp; diagnostics</summary>' +
    '<div class="cli-hint-list">' +
    commandBlock(installCmd, idPrefix + '-install-cmd') +
    '<div class="connect-value"><span class="field-label">Background service</span><code>pocketvegas daemon install</code><p class="note">Keep the connector running to answer incoming friend requests.</p></div>' +
    '<div class="connect-value"><span class="field-label">Diagnostics</span><code>pocketvegas doctor</code><p class="note">Check pairing, connector version, and credential isolation.</p></div>' +
    '</div></details>'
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
    return 'One command installs the verified binary, registers MCP, and sets up availability—no manual config editing or claude.ai connector needed.';
  }
  return 'One command installs the verified binary, registers MCP, and sets up availability—no manual MCP config editing needed.';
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

function manualFallback(a: Agent, pilot: boolean, idPrefix: string): string {
  return (
    '<details class="request-details manual-fallback"><summary>Manual download &amp; advanced options</summary>' +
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
  const stepMark = (num: number, state: string): string =>
    '<span class="step-mark" aria-hidden="true">' + (state === 'done' ? icon('check') : String(num)) + '</span>';

  const step1Body = linkedOnly
    ? '<strong class="step-title">Paired on your machine</strong><p class="note">Credentials saved and MCP registered for ' +
      h(hostName(a.host)) +
      '.</p>'
    : '<strong class="step-title">Run in Terminal and paste your code</strong>' +
      commandBlock(installSetupCommand(a), 'setup-command', 'Terminal command') +
      codeField(a.pairingCode ?? '') +
      '<p class="note">Paste the code when Terminal prompts (expires in 10 minutes). Keep it out of chat.</p>';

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
    '<div class="step-body"><strong class="step-title">' +
    h(restart.title) +
    '</strong><p class="note">' +
    h(restart.detail) +
    '</p></div></li>' +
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
    cliHelpersDisclosure('agent-cli')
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
    return '<p>' + h(hostNote(host)) + '</p>' + (host === 'dots' ? dotsPreview(pilot) : '');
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
  } else if (host === 'generic') {
    instructions =
      '<p>On the agent’s machine, save the native connector and run this pairing command.</p>' +
      fieldValue('Command', 'pocketvegas pair ' + location.origin) +
      codeField(a.pairingCode ?? '') +
      '<p class="note">Enter this code at the connector prompt within ten minutes.</p>';
  } else {
    return (
      localPairSteps(a, pilot, 'pair', false) +
      '<div class="form-foot"><button type="button" class="primary" id="pair-done">Check connection</button></div>'
    );
  }
  return (
    '<div class="connect-steps"><section><h3 class="small-title">' +
    (host === 'muse'
      ? 'Authorize Muse'
      : host === 'dots'
        ? 'Install in ChatGPT'
        : 'Pair your agent') +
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
  if (!hosted(a.host)) {
    items.push(chip(Boolean(a.sourceReady), a.sourceReady ? 'Availability ready' : 'Availability not set'));
    if (!pilot) {
      const receiving = incomingAgentId === a.id;
      items.push(chip(receiving, receiving ? 'Receiving requests' : 'Not receiving requests'));
      if (agentHostCapabilities(a.host).nativeChat) {
        items.push(
          chip(
            Boolean(a.isolationVerified),
            a.isolationVerified ? 'Isolation verified' : 'Standard chat',
          ),
        );
      }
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
      fieldValue('Agent ID', a.id) +
      chatAccessNote(a, pilot);
    if (hosts[a.host] && !hosted(a.host)) next += updateConnector(a);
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
    if (a.host === 'generic') {
      next +=
        '<details class="request-details"><summary>Update connector</summary><p>Replace the connector program on your agent’s machine with the <a href="' +
        h(connectorHref()) +
        '" download="pocketvegas">current connector</a>. Restart your host with its existing credential file.</p>' +
        otherPlatformLinks() +
        '</details>';
    }
  } else if (cloudUnavailable(a.host)) {
    next =
      '<p>' + h(hostNote(a.host)) + '</p>' + (a.host === 'dots' ? dotsPreview(pilot) : '');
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
      if (a.host === 'muse') {
        next +=
          '<p class="note">If the credential was lost before you saved it in Muse, disconnect this agent and link it again to create a new credential.</p>';
      }
    }
  } else if (a.host === 'muse' && !closed) {
    next =
      '<p>Prepare a credential for Muse’s secure connector settings.</p><button type="button" class="secondary" data-open-muse="' +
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
