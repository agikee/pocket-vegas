import { fingerprint, newCredential } from '../../pocketvegas/client.mts';
import type { Candidate } from '../../pocketvegas/contract.mts';
import { meeting } from '../../pocketvegas/fixtures.mts';
import { googlePrimaryCalendar, googleRoomCalendar } from '../../pocketvegas/hosted/calendar.mts';
import { calendarIdFor, readGoogleGrant, refreshGoogleAccess } from '../../pocketvegas/hosted/google-oauth.mts';
import type { CalendarOwner } from '../../pocketvegas/hosted/google-oauth.mts';
import { meetingHorizon, parseTerms } from '../../pocketvegas/protocol.mts';
import { parseRoomInput } from '../../pocketvegas/room/dialogue.mts';

export interface CalendarRound {
  slots: Extract<Candidate, { start: string }>[];
  maya: { available: string[]; context: string };
  alex: { available: string[]; context: string };
}

async function source(owner: CalendarOwner) {
  const id = calendarIdFor(owner);
  const grant = await readGoogleGrant(owner, id);
  const shortToken = process.env[`POCKETVEGAS_${owner}_CALENDAR_TOKEN`]?.trim();
  if (!grant && !shortToken) throw new Error(`Set up ${owner}’s Google Calendar with npm run calendars:authorize.`);
  return { owner, id, grant, shortToken };
}

async function accessToken(account: Awaited<ReturnType<typeof source>>): Promise<string> {
  if (account.grant) {
    try {
      return await refreshGoogleAccess(account.grant);
    } catch {
      throw new Error(`Could not renew ${account.owner}’s Google access. Run npm run calendars:authorize again if access was revoked or expired.`);
    }
  }
  return account.shortToken!;
}

function candidateSlots() {
  const slots = process.argv.slice(2).map((start, index) => ({ id: `SLOT_${index + 1}`, start }));
  const now = Date.now();
  const cutoff = now + 240_000;
  try {
    if (slots.some(slot => Date.parse(slot.start) > now + meetingHorizon)) throw new Error();
    parseTerms({
      owners: [fingerprint(newCredential()), fingerprint(newCredential())],
      cutoff: new Date(cutoff).toISOString(),
      release: new Date(cutoff + 2000).toISOString(),
      decision: meeting(slots),
    });
  } catch {
    throw new Error('Supply one to three distinct UTC slots on quarter-hour boundaries, after the room window and within the next 90 days.');
  }
  return slots;
}

try {
  const slots = candidateSlots();
  const [maya, alex] = await Promise.all([source('MAYA'), source('ALEX')]);
  if (maya.id === alex.id || (maya.grant && alex.grant && maya.grant.clientId === alex.grant.clientId)) {
    throw new Error('Use two different Gmail accounts and their separate read-only authorizations.');
  }
  const [mayaToken, alexToken] = await Promise.all([accessToken(maya), accessToken(alex)]);
  if (mayaToken === alexToken) {
    throw new Error('Use two different Gmail accounts and their separate read-only authorizations.');
  }
  const [mayaPrimary, alexPrimary] = await Promise.all([
    googlePrimaryCalendar(mayaToken), googlePrimaryCalendar(alexToken),
  ]);
  if (mayaPrimary !== maya.id || alexPrimary !== alex.id || mayaPrimary === alexPrimary) {
    throw new Error('The Google authorizations must match the two configured primary Gmail calendars.');
  }
  let calendars;
  try {
    calendars = await Promise.all([
      googleRoomCalendar(slots, maya.id, async () => mayaToken),
      googleRoomCalendar(slots, alex.id, async () => alexToken),
    ]);
  } catch {
    throw new Error('Could not read both test calendars. Check the calendar IDs, read-only scopes and token expiry.');
  }
  const round: CalendarRound = {
    slots,
    maya: { ...calendars[0], context: `You are Maya. Your calendar:\n${calendars[0].context}` },
    alex: { ...calendars[1], context: `You are Alex. Your calendar:\n${calendars[1].context}` },
  };
  try {
    parseRoomInput(Buffer.from(JSON.stringify({
      question: 'Review these approved meeting slots.',
      requester: round.maya.context, recipient: round.alex.context,
      cutoff: new Date(Date.now() + 240_000).toISOString(),
    })));
  } catch {
    throw new Error('The scoped calendar snapshots exceed the room limit. Approve fewer slots and retry.');
  }
  process.stdout.write(JSON.stringify(round) + '\n');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not prepare the calendar test.');
  process.exitCode = 1;
}
