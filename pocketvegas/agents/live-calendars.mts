import { requireThat } from '../protocol.mts';
import { calendarIdFor, readGoogleGrant, refreshGoogleAccess } from '../hosted/google-oauth.mts';
import type { Agent } from './calendars.mts';
import { googleBusyIntervals } from '../hosted/calendar.mts';
import type { CalendarAccess } from '../friends.mts';
import { listGoogleCalendarEvents } from './google-events.mts';
import type { GoogleCalendarEvent } from './google-events.mts';

const timeZone = 'America/Los_Angeles';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const clockFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const hourFormat = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
const dayMs = 86_400_000;

type Appointment = { date: string; title: string; time: string };

function pacificMidnight(day: string) {
  const midnight = Date.parse(`${day}T00:00:00Z`);
  const wallTime = (instant: number) => Date.parse(`${dayFormat.format(instant)}T${clockFormat.format(instant)}Z`);
  const guess = midnight + (midnight - wallTime(midnight));
  return new Date(guess + (midnight - wallTime(guess))).toISOString();
}

function dayTime(date: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) return NaN;
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(date) ? time : NaN;
}

function eventDays(event: GoogleCalendarEvent, first: string, next: string): Appointment[] {
  const allDay = event.start?.date !== undefined;
  const start = allDay ? dayTime(event.start!.date!) : Date.parse(event.start?.dateTime ?? '');
  const end = allDay ? dayTime(event.end?.date ?? '') : Date.parse(event.end?.dateTime ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || (allDay && end === start)) {
    throw new Error('Calendar appointment times are incomplete.');
  }

  const eventDay = (instant: number) => allDay ? new Date(instant).toISOString().slice(0, 10) : dayFormat.format(instant);
  const firstDay = eventDay(start);
  const lastDay = eventDay(Math.max(start, end - 1));
  const endDay = eventDay(end);
  const title = event.summary?.trim() || 'Untitled event';
  const firstVisibleDay = Math.max(dayTime(first), dayTime(firstDay));
  const lastVisibleDay = Math.min(dayTime(next) - dayMs, dayTime(lastDay));
  const entries: Appointment[] = [];
  for (let day = firstVisibleDay; day <= lastVisibleDay; day += dayMs) {
    const date = new Date(day).toISOString().slice(0, 10);
    let time = 'All day';
    if (!allDay) {
      if (firstDay === lastDay) time = `${hourFormat.format(start)} – ${hourFormat.format(end)}`;
      else if (date === firstDay) time = `From ${hourFormat.format(start)}`;
      else if (date === endDay) time = `Until ${hourFormat.format(end)}`;
      else time = 'Continues';
    }
    entries.push({ date, title, time });
  }
  return entries;
}

export async function googleMonthAppointments(
  month: string, calendarId: string, token: string, signal: AbortSignal, fetchCalendar: typeof fetch = fetch, access: CalendarAccess = 'titles',
): Promise<Appointment[]> {
  const first = `${month}-01`;
  const nextMonth = new Date(dayTime(first));
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const next = nextMonth.toISOString().slice(0, 10);
  const range = { start: pacificMidnight(first), end: pacificMidnight(next) };
  if (access === 'busy') {
    const busy = await googleBusyIntervals(Date.parse(range.start), Date.parse(range.end), calendarId, token, signal, fetchCalendar);
    return busy.flatMap(({ start, end }) => eventDays({
      start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(end).toISOString() },
    }, first, next));
  }
  const fields = 'summary,status,start(date,dateTime),end(date,dateTime)';
  const appointments: Appointment[] = [];
  for await (const event of listGoogleCalendarEvents(calendarId, token, range, fields, timeZone, signal, fetchCalendar)) {
    appointments.push(...eventDays(event, first, next));
  }
  return appointments;
}

export async function liveEvents(agent: Agent, month: string, signal: AbortSignal, access: CalendarAccess = 'titles') {
  const owner = agent === 'maya' ? 'MAYA' : 'ALEX';
  const calendarId = calendarIdFor(owner);
  const grant = await readGoogleGrant(owner, calendarId);
  requireThat(grant, 503, 'calendar_unavailable');
  const token = await refreshGoogleAccess(grant);
  return googleMonthAppointments(month, calendarId, token, signal, fetch, access);
}
