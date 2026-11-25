const showFriends = (() => {
  const find = id => document.getElementById(id);
  const page = find('friends-view');
  const owner = find('friend-owner');
  const list = find('friend-list');
  const status = find('friends-status');
  const calendar = find('friend-calendar');
  const month = find('friend-month');
  const calendarStatus = find('friend-calendar-status');
  const agenda = find('friend-agenda');
  const levels = { private: 'Private', busy: 'Busy times', titles: 'Event titles and times' };
  const names = { maya: 'Maya', alex: 'Alex', sam: 'Sam' };
  const provider = document.body.dataset.provider;
  month.value = provider === 'hermes'
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).format(new Date())
    : '2026-11';
  let version = 0;
  let readVersion = 0;
  let viewing;
  async function request(path, body) {
    const headers = { 'X-PocketVegas-Provider': provider };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch('/api/demo/friends/' + owner.value + path, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(22000),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    return data;
  }
  function element(tag, value, className) {
    const node = document.createElement(tag);
    node.textContent = value;
    if (className) node.className = className;
    return node;
  }
  function hideCalendar() {
    readVersion++;
    viewing = undefined;
    calendar.hidden = true;
    agenda.replaceChildren();
    calendarStatus.textContent = '';
  }
  async function loadCalendar(peer) {
    const id = ++readVersion;
    viewing = peer;
    calendar.hidden = false;
    find('friend-calendar-heading').textContent = names[peer] + '’s shared calendar';
    agenda.replaceChildren();
    calendarStatus.textContent = 'Loading calendar…';
    try {
      const data = await request('/' + peer + '/calendar?month=' + encodeURIComponent(month.value));
      if (id !== readVersion) return;
      calendarStatus.textContent = data.events.length ? levels[data.access] + ' · Pacific time' : 'No entries shared for this month.';
      agenda.replaceChildren(...data.events.map(e => element('li', e.date + ' · ' + e.time + ' · ' + (e.title ?? 'Busy'))));
    } catch (e) {
      if (id !== readVersion) return;
      calendarStatus.textContent = e.message === 'calendar_private' || e.message === 'sharing_changed'
        ? 'Calendar access has changed. Reopen Friends to see current permissions.'
        : e.message === 'calendar_unconnected' ? 'This person has no connected calendar.' : 'Calendar unavailable. Try again.';
    }
  }
  function render(rows) {
    list.replaceChildren();
    for (const row of rows) {
      const card = element('article', '', 'friend-card');
      card.dataset.peer = row.peer;
      const heading = element('h3', row.name);
      const actions = element('div', '', 'friend-actions');
      card.append(heading, actions);
      function button(label, click) {
        const btn = element('button', label, 'secondary-button');
        btn.type = 'button';
        btn.addEventListener('click', click);
        actions.append(btn);
      }
      async function mutate(action, level) {
        const id = ++version;
        list.inert = true;
        hideCalendar();
        status.textContent = '';
        try {
          const data = await request('/' + row.peer, level ? { action, level } : { action });
          if (id !== version) return;
          render(data.friends);
          const notice = { accept: 'Friend request accepted.', request: 'Friend request sent.', remove: 'Connection removed.',
            share: 'Your calendar setting for ' + row.name + ' is now ' + levels[level] + '.' };
          status.textContent = notice[action];
        } catch {
          if (id === version) await refresh('Could not confirm the change. Check the current settings.');
        } finally {
          if (id === version) list.inert = false;
        }
      }
      if (row.status === 'friends') {
        const label = element('label', 'My calendar for ' + row.name + ' ');
        const select = document.createElement('select');
        for (const [value, text] of Object.entries(levels)) select.add(new Option(text, value));
        select.value = row.sharing;
        select.addEventListener('change', () => mutate('share', select.value));
        label.append(select);
        card.insertBefore(label, actions);
        card.insertBefore(element('p', row.name + ' shares with me · ' + levels[row.sharedWithMe]), actions);
        if (row.sharedWithMe !== 'private') button('View calendar', () => loadCalendar(row.peer));
        button('Remove friend', () => mutate('remove'));
      } else if (row.status === 'incoming') {
        card.insertBefore(element('p', 'Sent you a friend request.'), actions);
        button('Accept request', () => mutate('accept'));
        button('Decline', () => mutate('remove'));
      } else if (row.status === 'outgoing') {
        card.insertBefore(element('p', 'Friend request pending.'), actions);
        button('Cancel request', () => mutate('remove'));
      } else {
        button('Add friend', () => mutate('request'));
      }
      list.append(card);
    }
  }
  async function refresh(notice = '') {
    const id = ++version;
    hideCalendar();
    list.inert = false;
    list.replaceChildren();
    status.textContent = 'Loading friends…';
    try {
      const data = await request('');
      if (id !== version) return;
      render(data.friends);
      status.textContent = notice;
    } catch {
      if (id === version) status.textContent = 'Could not load friends. Reopen Friends to retry.';
    }
  }
  owner.addEventListener('change', () => refresh());
  month.addEventListener('change', () => { if (viewing) void loadCalendar(viewing); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideCalendar(); });
  return visible => {
    page.hidden = !visible;
    find('friends-tab').setAttribute('aria-pressed', String(visible));
    if (visible) void refresh();
    else { version++; hideCalendar(); }
  };
})();
