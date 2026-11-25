import type { Candidate } from '../contract.mts';

type Slot = Extract<Candidate, { start: string }>;
const meetingLength = 30 * 60_000;

export async function googlePrimaryCalendar(
  token: string,
  fetchCalendar: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchCalendar('https://www.googleapis.com/calendar/v3/calendars/primary?fields=id', {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Could not verify the primary calendar authorization');
  const result = await response.json() as { id?: unknown };
  if (typeof result.id !== 'string' || !result.id) throw new Error('Primary calendar identity is unavailable');
  return result.id.toLowerCase();
}

// The agent host calls this after consent. Calendar credentials and busy
// intervals stay with the host. Only approved slot identifiers come back.
export async function googleAvailability(
  slots: readonly Slot[],
  calendarId: string,
  getToken: () => Promise<string>,
  fetchCalendar: typeof fetch = fetch,
): Promise<string[]> {
  if (slots.length === 0) return [];
  const times = slots.map(slot => Date.parse(slot.start));
  if (times.some(time => !Number.isFinite(time))) throw new Error('Invalid slot time');
  const from = Math.min(...times);
  const to = Math.max(...times) + meetingLength;
  const busy = await googleBusyIntervals(from, to, calendarId, await getToken(), AbortSignal.timeout(8000), fetchCalendar);
  return slots.filter((_, index) => {
    const start = times[index]!;
    return !busy.some(interval => interval.start < start + meetingLength && interval.end > start);
  }).map(slot => slot.id);
}

export async function googleBusyIntervals(from: number, to: number, calendarId: string, token: string,
  signal: AbortSignal, fetchCalendar: typeof fetch = fetch) {
  const response = await fetchCalendar('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), items: [{ id: calendarId }] }),
  });
  if (!response.ok) throw new Error('Calendar availability is unavailable');
  const result = await response.json();
  const calendar = result.calendars?.[calendarId];
  if (!calendar || calendar.errors?.length || !Array.isArray(calendar.busy) ||
      Date.parse(result.timeMin) !== from || Date.parse(result.timeMax) !== to) {
    throw new Error('Calendar availability is incomplete');
  }
  return calendar.busy.map((slot: { start?: string; end?: string } | null) => {
    const start = Date.parse(slot?.start ?? '');
    const end = Date.parse(slot?.end ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Invalid busy interval');
    return { start, end };
  }) as Array<{ start: number; end: number }>;
}

export async function googleRoomCalendar(
  slots: readonly Slot[],
  calendarId: string,
  getToken: () => Promise<string>,
  fetchCalendar: typeof fetch = fetch,
): Promise<{ available: string[]; context: string }> {
  const token = await getToken();
  const available = await googleAvailability(slots, calendarId, async () => token, fetchCalendar);
  const context = await Promise.all(slots.map(async slot => {
    const label = `${slot.id} (${slot.start}, 30 minutes)`;
    if (available.includes(slot.id)) return `${label}: available`;

    // Google filters on event end > timeMin and event start < timeMax.
    // Only look up reasons for the slots the owners approved.
    const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
    url.search = new URLSearchParams({
      timeMin: slot.start,
      timeMax: new Date(Date.parse(slot.start) + meetingLength).toISOString(),
      singleEvents: 'true',
      showDeleted: 'false',
      fields: 'items(summary,status,transparency),nextPageToken',
    }).toString();
    const titles = new Set<string>();
    const pages = new Set<string>();
    do {
      const response = await fetchCalendar(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Calendar appointment details are unavailable');
      const page = await response.json() as {
        items?: { summary?: string; status?: string; transparency?: string }[];
        nextPageToken?: string;
      };
      if (page.items !== undefined && !Array.isArray(page.items)) throw new Error('Calendar appointment details are incomplete');
      for (const item of page.items ?? []) {
        if (item?.status === 'cancelled' || item?.transparency === 'transparent') continue;
        if (typeof item?.summary === 'string' && item.summary.trim()) titles.add(item.summary.trim());
      }
      if (!page.nextPageToken) break;
      if (typeof page.nextPageToken !== 'string' || pages.has(page.nextPageToken)) {
        throw new Error('Calendar appointment details are incomplete');
      }
      pages.add(page.nextPageToken);
      url.searchParams.set('pageToken', page.nextPageToken);
    } while (true);
    const reasons = titles.size ? ` Appointment titles: ${JSON.stringify([...titles])}.` : '';
    return `${label}: busy.${reasons}`;
  }));
  return { available, context: context.join('\n') };
}
