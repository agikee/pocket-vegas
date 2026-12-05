import type { Agent, AppState } from './types.ts';

export interface HostCapabilities {
  hosted: boolean;
  nativeChat: boolean;
  practice: boolean;
  privateDecisions: boolean;
  receivesDecisions: boolean;
  receivesLocalMeetings: boolean;
}

export function agentHostCapabilities(host: string | undefined): HostCapabilities {
  const hosted = host === 'remote-mcp' || host === 'dots' || host === 'muse';
  const nativeChat = host === 'codex' || host === 'claude-code';
  const practice = Boolean(host) && host !== 'muse';
  return {
    hosted,
    nativeChat,
    practice,
    privateDecisions: !hosted,
    receivesDecisions: practice,
    receivesLocalMeetings: Boolean(host) && !hosted,
  };
}

export function supportsAgentAction(host: string | undefined, key: string): boolean {
  if (host === 'remote-mcp' || host === 'dots') {
    return key === 'friends' || key === 'access' || key === 'requests' || key === 'receipts';
  }
  return !agentHostCapabilities(host).hosted || key === 'friends' || key === 'access';
}

export type OwnerNextStep =
  | { title: string; detail: string; label: string; href: string; agentId?: string; prompt?: undefined }
  | { title: string; detail: string; prompt: string; agentId: string; label?: undefined; href?: undefined };

const hasDecisionScopes = (agent: Agent): boolean =>
  ['requests', 'receipts'].every((key) => agent.scopes.includes(key));
const native = (agent: Agent): boolean => agentHostCapabilities(agent.host).nativeChat;
const canPractice = (agent: Agent): boolean => agentHostCapabilities(agent.host).practice;
const verified = (agent: Agent): boolean => agent.state === 'linked' && Boolean(agent.verifiedAt);

function action(
  title: string,
  detail: string,
  label: string,
  href: string,
  agent?: Agent,
): OwnerNextStep {
  return { title, detail, label, href, agentId: agent?.id };
}

export function ownerNextAction(state: AppState, intent: 'auto' | 'friend' = 'auto'): OwnerNextStep {
  const agents = state.agents ?? [];
  const friends = state.friends ?? [];
  if (!agents.length) {
    return action(
      'Link your agent',
      'Connect the app where you want to ask your first question.',
      'Link an agent',
      'agents/link',
    );
  }
  const choose = (list: Agent[]): Agent | undefined =>
    list.find((a) => native(a) && a.isolationVerified && hasDecisionScopes(a)) ??
    list.find((a) => native(a) && hasDecisionScopes(a)) ??
    list.find((a) => canPractice(a) && hasDecisionScopes(a)) ??
    list.find(native) ??
    list.find(canPractice) ??
    list[0];

  const connected = agents.filter(verified);
  const agent =
    choose(connected.filter(native)) ??
    choose(connected.filter(canPractice)) ??
    choose(agents.filter(native)) ??
    choose(agents.filter(canPractice)) ??
    choose(connected) ??
    choose(agents);
  if (!agent) {
    return action(
      'Link your agent',
      'Connect the app where you want to ask your first question.',
      'Link an agent',
      'agents/link',
    );
  }

  const manage = 'agent/' + agent.id;
  if (!verified(agent)) {
    if (agent.state === 'linked') {
      return action(
        'Check connection',
        'Ask ' + agent.name + ' to check its PocketVegas identity.',
        'Check connection',
        manage,
        agent,
      );
    }
    const label = agent.state === 'expired' ? 'Renew pairing code' : 'Continue setup';
    return action(label, 'Finish pairing ' + agent.name + ' in its own app.', label, manage, agent);
  }
  if (state.notice?.mode === 'onboarding') {
    if (friends.some((f) => f.state === 'accepted')) {
      return action(
        'Manage permissions',
        'Review who may send you private requests.',
        'Manage permissions',
        'friends',
        agent,
      );
    }
    return action(
      'Find a friend',
      'Look up their PocketVegas handle to send a friend request.',
      'Find a friend',
      'friends',
      agent,
    );
  }
  if (!canPractice(agent)) {
    const available = agentHostCapabilities(agent.host).hosted
      ? ' supports identity and the friend or settings actions you allow.'
      : ' needs a dedicated connector for each private decision chat.';
    return action(
      'Connect a practice chat',
      agent.name +
        available +
        ' Connect any local MCP agent (Codex, Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Gemini CLI, Antigravity) or a remote MCP agent to try a practice decision.',
      'Link an agent',
      'agents/link',
      agent,
    );
  }
  if (!hasDecisionScopes(agent)) {
    return action(
      'Allow decision tools',
      'Give ' + agent.name + ' permission to create and answer requests and to read decision receipts.',
      'Review allowed actions',
      manage,
      agent,
    );
  }
  if (!state.me?.consent?.allowed) {
    return action(
      'Review processing consent',
      'Choose your current processing preference before opening a room.',
      'Review in Settings',
      'settings',
      agent,
    );
  }
  const hasResult = Boolean(state.receipts?.length || state.meetings?.length);
  if (intent === 'friend' || (intent === 'auto' && hasResult)) {
    const caps = agentHostCapabilities(agent.host);
    if (!caps.hosted && native(agent) && !agent.isolationVerified) {
      return action(
        'Finish protected setup',
        'Verify credential isolation on ' + agent.name + ' before using personal records.',
        'Review protected setup',
        manage,
        agent,
      );
    }
    if (friends.some((f) => f.state === 'pending' && f.direction === 'received')) {
      return action(
        'Review your friend requests',
        'Choose who may send you a private request.',
        'Review invitations',
        'friends',
        agent,
      );
    }
    if (state.directoryDelegated === false) {
      return action(
        'Review friendship in your console',
        'Check the friend’s invitation permission in Friends.',
        'Open Friends',
        'friends',
        agent,
      );
    }
    const allowed = friends.find((f) => f.state === 'accepted' && f.incoming?.invite);
    if (!allowed) {
      return action(
        'Connect with a friend',
        'Find a friend by handle. They can allow incoming requests when they accept.',
        'Open Friends',
        'friends',
        agent,
      );
    }
    const name = allowed.peer.handle ? '@' + allowed.peer.handle : allowed.peer.name;
    if (caps.hosted) {
      return action(
        'Ask ' + agent.name,
        'Ask ' +
          agent.name +
          ' to start a numbered friend decision with ' +
          name +
          ' over HTTPS. Link a local connector anytime for shared shortlists and local calendar meetings.',
        'Open Friends',
        'friends',
        agent,
      );
    }
    if (!agent.sourceReady) {
      return action(
        'Set up your private source',
        'For scheduling, register your private source on the machine running ' + agent.name + '.',
        'Review agent setup',
        manage,
        agent,
      );
    }
    if (allowed.canRouteMeeting === true) {
      return {
        title: 'Ask ' + agent.name,
        detail: 'Each agent checks availability on its own machine when you ask.',
        prompt: 'Find a time for dinner with ' + name + ' tomorrow.',
        agentId: agent.id,
      };
    }
    if (allowed.canRouteMeeting === false) {
      return action(
        'Receiving connection unavailable',
        'Ask ' + name + ' to check their receiving agent. Local calendar meetings require a local connector.',
        'Review permissions',
        'friend/' + allowed.id,
        agent,
      );
    }
    return action(
      'Coordinate with ' + allowed.peer.name,
      'Use ' + agent.name + ' to check ' + name + '’s receiving connection before proposing a time.',
      'Review permissions',
      'friend/' + allowed.id,
      agent,
    );
  }
  return {
    title: 'Try a practice decision',
    detail:
      'Ask ' +
      agent.name +
      ' in its usual chat. A fictional partner uses sample preferences to return a real decision receipt.',
    prompt: 'Pick a dinner spot with the practice agent.',
    agentId: agent.id,
  };
}
