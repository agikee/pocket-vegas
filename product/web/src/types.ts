export type AppMode = 'full' | 'onboarding';

export type AgentHost =
  | 'codex'
  | 'claude-desktop'
  | 'claude-code'
  | 'cursor'
  | 'windsurf'
  | 'vscode'
  | 'gemini-cli'
  | 'antigravity'
  | 'generic'
  | 'remote-mcp'
  | 'dots'
  | 'muse';

export type AgentScope = 'friends' | 'access' | 'requests' | 'receipts';
export type AccessField = 'invite' | 'profile';

export interface Notice {
  version: string;
  termsVersion: string;
  privacyVersion: string;
  termsText: string;
  privacyParagraphs: string[];
  text: string;
  processor?: string;
  mode: AppMode;
  googleLogin?: boolean;
  emailSignup?: boolean | 'unavailable';
  signupInvitation?: boolean;
  accountEmailAvailable?: boolean;
  connectorPlatforms?: string[];
}

export interface OwnerConsent {
  version: string;
  allowed: boolean;
  revision: number;
  effectiveAt?: string | null;
}

export interface OwnerAgreement {
  termsVersion: string;
  privacyVersion: string;
  acceptedAt: string;
}

export interface DefaultSharingPolicy {
  invite: boolean;
  fields: string[];
  revision: number;
}

export interface Owner {
  id: string;
  name: string;
  email: string;
  handle: string;
  handleClaimed?: boolean;
  shareCode: string;
  incomingAgentId?: string | null;
  consent: OwnerConsent;
  agreement?: OwnerAgreement | null;
  defaults?: DefaultSharingPolicy;
}

export interface PeerInfo {
  name: string;
  handle?: string | null;
}

export interface DirectionGrant {
  invite: boolean;
  revision: number;
}

export interface Friend {
  id: string;
  state: 'pending' | 'accepted' | 'declined';
  direction?: 'sent' | 'received';
  revision: number;
  peer: PeerInfo;
  outgoing: DirectionGrant;
  incoming: DirectionGrant;
  canRouteMeeting?: boolean;
}

export interface Agent {
  id: string;
  name: string;
  host: AgentHost | string;
  state: 'pending' | 'linked' | 'expired';
  revision: number;
  scopes: string[];
  accessFriend?: string | null;
  accessFields: string[];
  verifiedAt?: string | null;
  isolationVerified?: boolean;
  sourceReady?: boolean;
  pairingCode?: string;
  pluginUrl?: string | null;
}

export interface MeetingRow {
  id: string;
  friend: string;
  friendId?: string;
  direction?: 'sent' | 'received';
  status: string;
  findTime?: boolean;
  releaseAt?: string | null;
  expiresAt?: string | null;
}

export interface RequestRow {
  id: string;
  friend: string;
  proposal: string;
  optionCount: number;
  status: string;
  direction?: 'sent' | 'received';
  revision: number;
  kind?: string;
  releaseAt?: string | null;
  expiresAt?: string | null;
}

export interface Receipt {
  id: string;
  friend: string;
  proposal: string;
  option: number | null;
  outcome: 'agreed' | 'no_agreement' | 'unavailable';
  kind?: string;
}

export interface DelegateProfilePolicy {
  revision: number;
  fields: string[];
  dailyLimit: number;
  inheritsDefault?: boolean;
}

export interface GooglePending {
  draftId: string;
  email: string;
  name?: string;
  link?: boolean;
  destination?: string;
}

export interface EmailPending {
  draftId: string;
  email: string;
  destination?: string;
}

export interface DecisionTags {
  requests: string[];
  receipts: string[];
}

export interface DecisionPatch<T> {
  order: number[];
  changed: Array<{ tag: string; row: T }>;
}

export interface DecisionChangesResponse {
  requests: DecisionPatch<RequestRow> | null;
  receipts: DecisionPatch<Receipt> | null;
}

export interface AppState {
  me?: Owner | null;
  notice?: Notice;
  agents?: Agent[];
  friends?: Friend[];
  meetings?: MeetingRow[];
  requests?: RequestRow[];
  receipts?: Receipt[];
  tags?: DecisionTags;
  profile?: DelegateProfilePolicy | null;
  google?: GooglePending | null;
  verifiedEmail?: EmailPending | null;
  directoryDelegated?: boolean;
}

export interface SignedInState {
  me: Owner;
  notice: Notice;
  agents: Agent[];
  friends: Friend[];
  meetings: MeetingRow[];
  requests: RequestRow[];
  receipts: Receipt[];
  tags?: DecisionTags;
  profile?: DelegateProfilePolicy | null;
  directoryDelegated?: boolean;
}

export interface ApiError extends Error {
  status?: number;
}

export interface CommandStatusResponse {
  id: string;
  operation: 'grant' | 'inspect' | 'friends' | 'receipt';
  outcome: 'pending' | 'done' | 'denied' | 'conflict' | 'expired' | 'unavailable';
  reference?: string | null;
  friend?: string;
  field?: string;
  enabled?: boolean;
}

export interface HostedMintResponse {
  agent: Agent;
  token: string;
}
