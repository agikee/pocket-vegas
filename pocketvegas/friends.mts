import { requireThat } from './protocol.mts';

export type Sharing = 'private' | 'busy' | 'titles';
export type CalendarAccess = Exclude<Sharing, 'private'>;
export type Friendship = { requester: string; accepted: boolean; firstShares: Sharing; secondShares: Sharing };
export type Appointment = { date: string; time: string; title: string };
export type CalendarSource = (owner: string, month: string, access: CalendarAccess) => Promise<Appointment[]>;

export function pair(a: string, b: string): [string, string] {
  requireThat(a !== b, 400, 'choose_another_person');
  return a < b ? [a, b] : [b, a];
}

export function friendView(owner: string, peer: string, state?: Friendship) {
  const [first] = pair(owner, peer);
  const status = !state ? 'none' : state.accepted ? 'friends' : state.requester === owner ? 'outgoing' : 'incoming';
  return {
    peer, status,
    sharing: state?.accepted ? (first === owner ? state.firstShares : state.secondShares) : 'private',
    sharedWithMe: state?.accepted ? (first === owner ? state.secondShares : state.firstShares) : 'private',
  };
}

export function updateFriend(owner: string, peer: string, state: Friendship | undefined, raw: unknown): Friendship | undefined {
  const [first] = pair(owner, peer);
  requireThat(raw && typeof raw === 'object' && 'action' in raw);
  if (raw.action === 'share') {
    requireThat(Object.keys(raw).length === 2 && 'level' in raw &&
      (raw.level === 'private' || raw.level === 'busy' || raw.level === 'titles'));
    requireThat(state?.accepted, 403, 'friendship_required');
    return { ...state, [first === owner ? 'firstShares' : 'secondShares']: raw.level };
  }
  requireThat(Object.keys(raw).length === 1);
  if (raw.action === 'remove') return undefined;
  if (raw.action === 'request') {
    requireThat(!state || state.accepted || state.requester === owner, 409, 'accept_incoming_request');
    return state ?? { requester: owner, accepted: false, firstShares: 'private', secondShares: 'private' };
  }
  requireThat(raw.action === 'accept');
  requireThat(state && (state.accepted || state.requester === peer), 403, 'incoming_request_required');
  return { ...state, accepted: true };
}

export async function sharedCalendar(viewer: string, owner: string, month: string,
  current: () => Friendship | undefined | Promise<Friendship | undefined>, source: CalendarSource) {
  requireThat(/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/.test(month) && month !== '9999-12', 400, 'invalid_calendar_month');
  async function authorized() {
    const access = friendView(viewer, owner, await current()).sharedWithMe;
    requireThat(access !== 'private', 403, 'calendar_private');
    return access;
  }
  const access = await authorized();
  const events = await source(owner, month, access);
  // A downgrade invalidates the in-flight read, including an event list fetched at title scope.
  requireThat(await authorized() === access, 403, 'sharing_changed');
  return { month, access, events: events.map(({ date, time, title }) => access === 'titles' ? { date, time, title } : { date, time }) };
}
