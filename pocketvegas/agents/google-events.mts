type CalendarTime = { date?: string; dateTime?: string; timeZone?: string };
export type GoogleCalendarEvent = {
  summary?: string;
  status?: string;
  start?: CalendarTime;
  end?: CalendarTime;
  description?: string;
  location?: string;
  transparency?: string;
};

export async function* listGoogleCalendarEvents(
  calendarId: string, token: string, range: { start: string; end: string },
  fields: string, timeZone: string, signal: AbortSignal, fetchCalendar: typeof fetch = fetch,
): AsyncGenerator<GoogleCalendarEvent> {
  const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
  url.search = new URLSearchParams({
    timeMin: range.start, timeMax: range.end, timeZone,
    singleEvents: 'true', orderBy: 'startTime', showDeleted: 'false',
    fields: `items(${fields}),nextPageToken`,
  }).toString();

  const pages = new Set<string>();
  while (true) {
    const response = await fetchCalendar(url, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal,
    });
    if (!response.ok) throw new Error('Google Calendar appointments are unavailable.');
    const page = await response.json() as { items?: GoogleCalendarEvent[]; nextPageToken?: string };
    if (page.items !== undefined && !Array.isArray(page.items)) throw new Error('Calendar appointments are incomplete.');
    for (const event of page.items ?? []) {
      if (event.status !== 'cancelled') yield event;
    }
    if (!page.nextPageToken) return;
    if (typeof page.nextPageToken !== 'string' || pages.has(page.nextPageToken)) {
      throw new Error('Calendar appointments are incomplete.');
    }
    pages.add(page.nextPageToken);
    url.searchParams.set('pageToken', page.nextPageToken);
  }
}

export async function googleCalendarEventDetails(
  calendarId: string, token: string, range: { start: string; end: string }, signal: AbortSignal,
  fetchCalendar: typeof fetch = fetch,
) {
  const fields = 'summary,status,description,location,transparency,start(date,dateTime,timeZone),end(date,dateTime,timeZone)';
  const events = [];
  for await (const event of listGoogleCalendarEvents(calendarId, token, range, fields, 'America/Los_Angeles', signal, fetchCalendar)) {
    const start = event.start?.dateTime ?? event.start?.date;
    const end = event.end?.dateTime ?? event.end?.date;
    if (!start || !end) throw new Error('Calendar appointment times are incomplete.');
    events.push({
      title: event.summary?.trim() || 'Untitled event',
      start,
      end,
      timeZone: event.start?.timeZone ?? 'America/Los_Angeles',
      allDay: event.start?.date !== undefined,
      status: event.status ?? 'confirmed',
      showAs: event.transparency === 'transparent' ? 'free' : 'busy',
      description: event.description,
      location: event.location,
    });
  }
  return events;
}
