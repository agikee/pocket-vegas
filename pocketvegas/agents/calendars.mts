type CalendarEvent = Readonly<{ date: string; start: string; end: string; title: string }>;
type EventInput = readonly [day: number, start: string, end: string, title: string];

const year = 2026;
const month = 11;
const monthKey = `${year}-${String(month).padStart(2, '0')}`;
const dayCount = new Date(Date.UTC(year, month, 0)).getUTCDate();
const dateOf = (day: number) => `${monthKey}-${String(day).padStart(2, '0')}`;

export const calendarMonth = Object.freeze({
  year,
  month,
  timeZone: 'Pacific time',
  selectedDate: dateOf(25),
});

export const reviewTimes = Object.freeze({
  WED: Object.freeze({ label: 'Wednesday at 10 AM', date: dateOf(25), start: '10:00', end: '10:30' }),
  THU: Object.freeze({ label: 'Thursday at 3 PM', date: dateOf(26), start: '15:00', end: '15:30' }),
});
export const slots = Object.freeze({ WED: reviewTimes.WED.label, THU: reviewTimes.THU.label });
type Slot = keyof typeof reviewTimes;

function calendar(...entries: EventInput[]): readonly CalendarEvent[] {
  return Object.freeze(entries
    .map(([day, start, end, title]) => Object.freeze({ date: dateOf(day), start, end, title }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start)));
}

function owner(name: string, role: string, events: readonly CalendarEvent[]) {
  const available = (Object.keys(reviewTimes) as Slot[]).filter(id => {
    const slot = reviewTimes[id];
    return !events.some(event => event.date === slot.date && event.start < slot.end && event.end > slot.start);
  });
  return { name, role, events, available: Object.freeze(available) };
}

export const owners = Object.freeze({
  maya: Object.freeze({
    ...owner('Maya', 'Requester', calendar(
      [2, '09:00', '10:00', 'Design team planning'],
      [3, '14:00', '15:00', 'Product discovery interview'],
      [4, '13:30', '14:30', 'Dentist appointment'],
      [5, '10:00', '11:30', 'Design system working session'],
      [6, '16:00', '17:00', 'One-on-one with design lead'],
      [9, '10:30', '12:00', 'Prototype feedback session'],
      [10, '09:00', '10:00', 'Portfolio review'],
      [12, '17:30', '19:00', 'Family dinner'],
      [13, '12:00', '13:00', 'Lunch with a former teammate'],
      [16, '09:30', '11:00', 'Roadmap review'],
      [17, '09:30', '10:30', 'New client kickoff'],
      [18, '11:00', '12:00', 'Apartment maintenance visit'],
      [19, '14:00', '15:00', 'Accessibility review'],
      [20, '14:00', '15:00', 'Design critique'],
      [23, '10:00', '11:30', 'Portfolio mentoring'],
      [24, '13:00', '15:00', 'Prototype usability testing'],
      [25, '13:00', '14:00', 'Physical therapy appointment'],
      [26, '11:30', '13:00', 'Family lunch'],
      [27, '15:00', '16:00', 'Travel planning call'],
      [30, '09:00', '10:00', 'Expense and budget review'],
    )),
    preference: 'WED' as const,
  }),
  alex: Object.freeze(owner('Alex', 'Recipient', calendar(
    [2, '13:00', '14:00', 'Architecture review'],
    [3, '09:30', '11:00', 'Sprint planning'],
    [4, '10:00', '11:00', 'School conference'],
    [5, '15:00', '16:00', 'Financial planning call'],
    [6, '11:00', '12:30', 'Release planning workshop'],
    [7, '10:00', '12:00', 'Community garden volunteer shift'],
    [10, '13:00', '14:30', 'Customer research session'],
    [11, '15:00', '16:00', 'Renew driver’s license'],
    [12, '14:30', '16:00', 'School pickup and appointment'],
    [16, '11:00', '12:00', 'Engineering sync'],
    [17, '13:00', '14:00', 'Backend pairing session'],
    [19, '09:00', '10:00', 'Car service'],
    [20, '09:00', '10:30', 'Incident review'],
    [23, '14:00', '15:30', 'Project handoff'],
    [24, '15:00', '16:00', 'Home repair estimate'],
    [25, '09:30', '11:00', 'Job interview'],
    [25, '16:30', '17:00', 'Dog vaccination appointment'],
    [26, '09:00', '10:30', 'Family brunch'],
    [27, '10:00', '11:30', 'Travel pickup'],
    [30, '13:30', '15:00', 'Professional development workshop'],
  ))),
});

export type Agent = keyof typeof owners;
export const peer = Object.freeze({ maya: 'alex', alex: 'maya' } as const);

export function isCalendarDate(date: string): boolean {
  const day = Number(date.slice(-2));
  return day >= 1 && day <= dayCount && date === dateOf(day);
}

function freeWindows(agent: Agent, date: string): [string, string][] {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) return [];
  const events = owners[agent].events.filter(event => event.date === date && event.start < '17:00' && event.end > '09:00');
  const free: [string, string][] = [];
  let nextFree = '09:00';
  for (const event of events) {
    if (nextFree < event.start) free.push([nextFree, event.start]);
    if (event.end > nextFree) nextFree = event.end;
  }
  if (nextFree < '17:00') free.push([nextFree, '17:00']);
  return free;
}

export function calendarContext(agent: Agent, selectedDate: string): string {
  const busy = owners[agent].events.map(({ date, start, end }) => `${date} ${start}–${end}`).join('; ');
  const free = freeWindows(agent, selectedDate).map(times => times.join('–'));
  return [
    `November ${calendarMonth.year} calendar (Pacific time, meeting hours 09:00–17:00 weekdays)`,
    `Busy windows: ${busy}`,
    `Calendar focus: ${selectedDate}. Free windows: ${free.join(', ') || 'none'}.`,
    reviewAvailability(agent),
  ].join('\n');
}

export function reviewAvailability(agent: Agent): string {
  const owner = owners[agent];
  const times = (Object.keys(reviewTimes) as Slot[]).map(slot =>
    `${reviewTimes[slot].label} (${reviewTimes[slot].date}): ${owner.available.includes(slot) ? 'available' : 'unavailable'}`);
  if ('preference' in owner) times.push(`Preferred review slot: ${slots[owner.preference]}`);
  return times.join('\n');
}

const dateLabel = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
const timeLabel = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
const listLabel = new Intl.ListFormat('en-US');
const timeOf = (date: string, time: string) => timeLabel.format(new Date(`${date}T${time}:00Z`));
const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function clockTimes(text: string): string[] {
  return [...text.matchAll(/\b(?:(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?|([01]\d|2[0-3]):([0-5]\d))\b/gi)]
    .map(time => {
      const hour = time[3] ? Number(time[1]) % 12 + (time[3].toLowerCase() === 'p' ? 12 : 0) : Number(time[4]);
      return `${String(hour).padStart(2, '0')}:${time[2] ?? time[5] ?? '00'}`;
    });
}

const otherMonths = 'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Dec(?:ember)?';
const otherMonth = new RegExp(`\\b(?:(?:${otherMonths})\\.?\\s+\\d|(?:in|during|of)\\s+(?:${otherMonths})\\b|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${otherMonths})\\b)`, 'i');

function explicitDates(text: string): string[] {
  const dates = new Set<string>();
  const withoutNamedDates = text
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, date => { dates.add(date); return ''; })
    .replace(/\bNov(?:ember)?\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/gi,
      (_match, day: string, namedYear?: string) => { dates.add(`${namedYear ?? year}-11-${day.padStart(2, '0')}`); return ''; })
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?Nov(?:ember)?\b(?:,?\s+(\d{4}))?/gi,
      (_match, day: string, namedYear?: string) => { dates.add(`${namedYear ?? year}-11-${day.padStart(2, '0')}`); return ''; })
    .replace(/\b11\/(\d{1,2})(?:\/(\d{4}))?\b/g,
      (_match, day: string, namedYear?: string) => { dates.add(`${namedYear ?? year}-11-${day.padStart(2, '0')}`); return ''; });
  for (const day of withoutNamedDates.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi)) dates.add(dateOf(Number(day[1])));
  return [...dates];
}

export function requestedCalendar(message: string): Agent | undefined {
  const [question = ''] = message.split('?');
  const owner = /\b(maya|alex)\s+(?:(?:still|currently|actually|not)\s+)?(?:available|free|busy|open|meet|make|attend|have time)\b/i.exec(question)?.[1] ??
    /\b(maya|alex)['’]s\s+(?:availability|calendar|schedule)\b/i.exec(question)?.[1];
  return owner?.toLowerCase() as Agent | undefined;
}

export type CheckedSlot = { date: string; time: string; available: boolean };
type AvailabilityLookup = { facts: string; date?: string; slot?: CheckedSlot; alternative?: CheckedSlot };

function describeSlot({ date, time }: CheckedSlot): string {
  return `${dateLabel.format(new Date(`${date}T00:00:00Z`))} at ${timeOf(date, time)}`;
}

export function checkedReply(slot: CheckedSlot, alternative?: CheckedSlot): string {
  const answer = `I’m ${slot.available ? 'available' : 'unavailable'} on ${describeSlot(slot)}.`;
  return alternative ? `${answer} ${describeSlot(alternative)} works for me.` : answer;
}

export function matchesAvailabilityReply(reply: string, slot: CheckedSlot, alternative?: CheckedSlot): boolean {
  const busyPattern = /\b(?:unavailable|busy|not (?:currently )?(?:available|free|open)|(?:cannot|can['’]t|won['’]t|unable to) (?:meet|make|attend|do|be)|(?:doesn['’]t|does not|won['’]t) work|(?:a|have) conflict|booked)\b/gi;
  const freePattern = /\b(?:available|free|can (?:meet|make|attend|do)|works? for me|works?)\b/i;
  const weekdays = /\b(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\b/gi;
  const clauses = reply.split(/(?<=[!?])\s+|(?<=\.)\s+(?=[A-Z])|[;\n]+|\s+[Bb]ut\s+/);
  let statedSlot = false;
  for (const clause of clauses) {
    const times = clockTimes(clause);
    const busy = [...clause.matchAll(busyPattern)].length > 0;
    const free = freePattern.test(clause.replace(busyPattern, ''));
    if (!busy && !free && times.length === 0) continue;
    const expected = !statedSlot || times.includes(slot.time) ? slot : alternative;
    if (!expected || busy === free || free !== expected.available || !times.length || times.some(time => time !== expected.time)) return false;
    const dayName = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${expected.date}T00:00:00Z`));
    if (otherMonth.test(clause) || explicitDates(clause).some(date => date !== expected.date) ||
      [...clause.matchAll(weekdays)].some(day => day[0].slice(0, 3).toLowerCase() !== dayName.slice(0, 3).toLowerCase())) return false;
    if (expected === slot) statedSlot = true;
  }
  return statedSlot;
}

export function lookupAvailability(agent: Agent, selectedDate: string, message: string): AvailabilityLookup | undefined {
  const [question = ''] = message.split('?');
  const dates = explicitDates(question);
  const times = clockTimes(question);
  if (!/\b(?:availability|available|free|meet|busy|works?|open|time)\b/i.test(question) && !(dates.length && times.length)) return undefined;
  if (otherMonth.test(question)) return { facts: `Only November ${year} is available to check. The requested month is outside this calendar.` };

  const weekdays = new Set([...question.matchAll(/\b(Wednesday|Thursday)\b/gi)].map(match => match[0].toLowerCase()));
  if (dates.length > 1 || weekdays.size > 1) return undefined;
  const explicit = dates[0];
  const weekday = [...weekdays][0];
  const reviewDate = weekday === 'wednesday' ? reviewTimes.WED.date : weekday === 'thursday' ? reviewTimes.THU.date : undefined;
  const date = explicit ?? (/\bselected date\b/i.test(question) ? selectedDate : reviewDate ?? selectedDate);
  if (!isCalendarDate(date)) return { facts: `The requested date ${date} is outside this calendar. Only November ${year} is available to check.` };
  if (!explicit && !weekday && /\b(?:Monday|Tuesday|Friday|Saturday|Sunday|tomorrow|next week)\b/i.test(question)) {
    return undefined;
  }

  if (times.length > 1 || /\b(?:minutes?|hours?)\b/i.test(question)) return undefined;
  const label = dateLabel.format(new Date(`${date}T00:00:00Z`));
  const free = freeWindows(agent, date);
  const wallTime = times[0];

  if (wallTime) {
    const start = minuteOf(wallTime);
    const available = free.some(([from, to]) => minuteOf(from) <= start && start + 30 <= minuteOf(to));
    const slot = { date, available, time: wallTime };
    const alternative = !available && date === reviewTimes.WED.date && /\bThursday\b/i.test(message) && owners[agent].available.includes('THU')
      ? { date: reviewTimes.THU.date, time: reviewTimes.THU.start, available: true }
      : undefined;
    const scheduled = `${describeSlot(slot)}: ${available ? 'AVAILABLE' : 'UNAVAILABLE'} for a 30-minute meeting.`;
    return { date, slot, alternative, facts: scheduled + (alternative ? ` ${describeSlot(alternative)} is AVAILABLE.` : '') };
  }

  if (!/\b(?:when|what times?|which times?|availability|available times)\b/i.test(question)) return undefined;
  const windows = free.map(([start, end]) => `${timeOf(date, start)} to ${timeOf(date, end)}`);
  return { date, facts: `${label} verified free windows: ${listLabel.format(windows) || 'none'} (Pacific time).` };
}
