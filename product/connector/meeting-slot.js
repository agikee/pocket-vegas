// Resolve a local civil time on the owner's host. The service never receives it.
function localParts(format, instant) {
  const values = Object.fromEntries(format.formatToParts(instant).map(({type,value}) => [type,value]));
  return Date.UTC(+values.year, +values.month - 1, +values.day, +values.hour, +values.minute);
}

function checkedDay(year, month, day) {
  const value = new Date(Date.UTC(year, month - 1, day));
  if (value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 || value.getUTCDate() !== day)
    throw Error('Use a valid local date.');
  return value.getTime();
}

export function resolveSlot(when, timeZone, durationMinutes, now = Date.now()) {
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440)
    throw Error('Choose a duration between 1 and 1440 minutes.');
  const format = new Intl.DateTimeFormat('en-US', {timeZone, hourCycle:'h23', year:'numeric',
    month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'});
  let instant;
  const explicit = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::00(?:\.000)?)?(Z|[+-]\d\d:\d\d)$/i.exec(when.trim());
  if (explicit) {
    checkedDay(+explicit[1], +explicit[2], +explicit[3]);
    if (+explicit[4] > 23 || +explicit[5] > 59) throw Error('Use a valid start time.');
    instant = Date.parse(when.trim());
  } else {
    const match = /^(today|tomorrow|\d{4}-\d\d-\d\d)(?: at |\s+)(\d{1,2})(?::(\d\d))?\s*(am|pm)?$/i.exec(when.trim());
    if (!match) throw Error('Give a local date and time, such as tomorrow at 3 PM.');
    const day = match[1].toLowerCase(), minute = Number(match[3] || 0);
    let hour = Number(match[2]);
    if (match[4]) {
      if (hour < 1 || hour > 12) throw Error('Use an hour from 1 to 12 with AM or PM.');
      hour = hour % 12 + (match[4].toLowerCase() === 'pm' ? 12 : 0);
    } else if (!match[3] && hour >= 1 && hour <= 12) {
      throw Error('Which time did you mean, AM or PM?');
    }
    if (hour > 23 || minute > 59) throw Error('Use a valid start time.');
    const localNow = new Date(localParts(format, new Date(now)));
    const midnight = day === 'today' || day === 'tomorrow'
      ? Date.UTC(localNow.getUTCFullYear(),localNow.getUTCMonth(),localNow.getUTCDate() + Number(day === 'tomorrow'))
      : checkedDay(...day.split('-').map(Number));
    const wall = midnight + (hour * 60 + minute) * 60000;
    const offsets = new Set([-36, 0, 36].map(hours => {
      const sample = wall + hours * 3600000;
      return localParts(format, new Date(sample)) - sample;
    }));
    const candidates = [...offsets].map(offset => wall - offset)
      .filter(candidate => localParts(format, new Date(candidate)) === wall);
    if (!candidates.length) throw Error('That local time does not exist on this date.');
    if (candidates.length > 1) throw Error('That local time occurs twice. Specify the UTC offset.');
    [instant] = candidates;
  }
  if (!Number.isFinite(instant) || instant <= now) throw Error('Choose a future start time.');
  return {start:new Date(instant).toISOString(), durationMinutes};
}
