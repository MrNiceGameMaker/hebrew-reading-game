(() => {
  'use strict';
  const cloud = window.learnToReadCloud;
  const language = window.learnToReadLanguage;
  const t = language?.t ?? (value => value);
  const playable = new Set(['home', 'round']);
  const eventKinds = new Set(['screen', 'room', 'object', 'move', 'activity_start', 'activity_end',
    'round_start', 'round_end', 'round_leave', 'answer']);
  const ends = new Set(['pagehide', 'profile', 'idle']);
  const maxIdle = 30000;
  const visitGap = 1800000;
  const visitLimit = 14400000;
  const batchSize = 48;
  const reportDays = 30;
  const token = /^(?:_|[A-Za-z][A-Za-z0-9]{0,39})$/;
  const locale = language?.english ? 'en' : 'he';
  let permission, profileId = '', player = '', generation = 0;
  let screen = 'profiles', game = '_', room = '_';
  let lastInput = performance.now(), session = null, queue = [], sending = false;

  const visible = () => !document.hidden && !document.querySelector('dialog[open]');
  const now = () => performance.now();

  function tick() {
    if (!session || session.closed) return;
    const time = now();
    if (session.active) session.ms += Math.max(0, Math.min(time, lastInput + maxIdle) - session.tick);
    session.tick = time;
    session.active = visible() && playable.has(screen);
  }

  function start() {
    if (session || !player || !playable.has(screen) || !visible()) return;
    const time = now();
    const startedAt = Date.now();
    session = { id: crypto.randomUUID().replace(/-/g, ''), seq: 0, startedAt, lastActionAt: startedAt,
      ms: 0, tick: time, active: true, events: [], lastTime: -1, closed: false };
    lastInput = time;
    log('screen', screen, game);
    if (screen === 'home' && room !== '_') log('room', room);
  }

  function log(kind, subject = '_', detail = '_', value = 0, context = 0) {
    if (!session || session.closed || !eventKinds.has(kind) || !token.test(subject) || !token.test(detail) ||
        !Number.isInteger(value) || value < 0 || value > 1500 ||
        !Number.isInteger(context) || context < 0 || context > 1500) return;
    tick();
    const wall = Math.min(visitLimit, Math.max(0, Date.now() - session.startedAt));
    if (session.events.length >= batchSize) return;
    session.events.push([wall, Math.min(visitLimit, Math.floor(session.ms)), kind, subject, detail, value, context].join(','));
    if (session.events.length >= batchSize) checkpoint('periodic');
  }

  function checkpoint(reason) {
    if (!session || session.closed || !permission) return;
    tick();
    const ms = Math.min(visitLimit, Math.floor(session.ms));
    const urgent = reason !== 'periodic';
    if (!urgent && !session.events.length && session.lastTime === ms) return;
    // Keep a stable document ID and payload on retry. Very long offline sessions have a bounded queue.
    if (queue.length >= 120) return;
    const seq = session.seq++;
    const activity = { owner: permission.owner, code: permission.code, player, visit: session.id, seq,
      startedAt: session.startedAt, updatedAt: Math.max(session.lastActionAt, Date.now()), lastActionAt: session.lastActionAt, activeMs: ms,
      language: locale, reason, screen, room, game, events: session.events.splice(0, batchSize).join(';') };
    queue.push({ path: 'pilotActivity/' + session.id + '-' + seq, activity });
    session.lastTime = ms;
    if (ends.has(reason)) session.closed = true;
    void drain(urgent);
  }

  async function drain(keepalive = false) {
    if (sending || !queue.length || !permission) return;
    sending = true;
    const authorized = permission;
    try {
      while (queue.length && permission) {
        const item = queue[0];
        if (cloud.pilotAccount() !== item.activity.owner) break;
        await cloud.pilotDocument(item.path, item.activity, keepalive);
        if (queue[0] === item) queue.shift();
      }
    } catch (error) {
      if (error.httpStatus === 403 && authorized === permission) window.learnToReadActivity.authorize(null);
      // On network failure the next checkpoint or online event retries the same document.
    } finally { sending = false; }
  }

  async function connect() {
    const request = ++generation;
    if (!permission || !/^[0-9a-f]{32}$/.test(profileId)) return;
    const scoped = new TextEncoder().encode(permission.code + ':' + profileId);
    const digest = await crypto.subtle.digest('SHA-256', scoped).catch(() => null);
    if (!digest || request !== generation) return;
    player = [...new Uint8Array(digest).slice(0, 16)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    start();
  }

  function input() {
    if (!visible()) return;
    if (session?.closed || session && now() - lastInput >= visitGap) {
      checkpoint('idle');
      session = null;
    }
    tick();
    lastInput = now();
    start();
    if (session) session.lastActionAt = Math.max(session.lastActionAt, Date.now());
  }

  function visitFrom(documents) {
    const visits = new Map();
    for (const document of documents) {
      const data = Object.fromEntries(Object.entries(document.fields).map(([key, value]) =>
        [key, value.stringValue ?? Number(value.integerValue)]));
      if (!visits.has(data.visit)) visits.set(data.visit, []);
      visits.get(data.visit).push(data);
    }
    return [...visits.values()].map(chunks => {
      chunks.sort((a, b) => a.seq - b.seq);
      const last = chunks.at(-1);
      const events = chunks.flatMap(chunk => chunk.events ? chunk.events.split(';').map(line => line.split(',')) : []);
      const durations = new Map();
      let place = '', activity = '', currentRoom = '', previous = 0;
      for (const [, active, kind, subject, detail] of events) {
        const elapsed = Number(active);
        if (place) durations.set(place, (durations.get(place) ?? 0) + Math.max(0, elapsed - previous));
        if (activity) durations.set(activity, (durations.get(activity) ?? 0) + Math.max(0, elapsed - previous));
        previous = elapsed;
        if (kind === 'screen') {
          if (subject === 'home') place = currentRoom;
          else place = subject === 'round' ? 'round:' + detail : '';
          if (subject !== 'home') activity = '';
        } else if (kind === 'room') {
          currentRoom = subject;
          if (!place.startsWith('round:')) place = subject;
          activity = '';
        } else if (kind === 'activity_start') activity = 'activity:' + subject;
        else if (kind === 'activity_end') activity = '';
      }
      if (place) durations.set(place, (durations.get(place) ?? 0) + Math.max(0, last.activeMs - previous));
      if (activity) durations.set(activity, (durations.get(activity) ?? 0) + Math.max(0, last.activeMs - previous));
      return { ...last, events, durations };
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function report(target, status, current) {
    const cutoff = Date.now() - reportDays * 86400000;
    const documents = [];
    let pageToken = '';
    do {
      const query = new URLSearchParams({ pageSize: '100', orderBy: 'updatedAt desc' });
      if (pageToken) query.set('pageToken', pageToken);
      const page = await cloud.pilotDocument('pilotActivity?' + query);
      if (!current()) return;
      const entries = page?.documents ?? [];
      documents.push(...entries.filter(doc => Number(doc.fields.updatedAt.integerValue) >= cutoff));
      pageToken = Number(entries.at(-1)?.fields.updatedAt.integerValue) >= cutoff ? page?.nextPageToken : '';
    } while (pageToken && documents.length < 4000);
    const visits = visitFrom(documents);
    const players = new Map();
    for (const visit of visits) {
      const key = visit.code + '/' + visit.player;
      if (!players.has(key)) players.set(key, []);
      players.get(key).push(visit);
    }
    const el = (type, value) => {
      const node = document.createElement(type);
      if (value !== undefined) node.textContent = value;
      return node;
    };
    const date = new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'he-IL',
      { dateStyle: 'short', timeStyle: 'medium' });
    const duration = ms => {
      const seconds = Math.max(0, Math.round(ms / 1000));
      return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    };
    const names = { screen: t('מסך'), room: t('כניסה לחדר'), object: t('שימוש בחפץ'), move: t('הזזת חפץ'),
      activity_start: t('פתיחת פעילות'), activity_end: t('סיום פעילות'),
      round_start: t('תחילת משחקון'), round_end: t('סיום משחקון'), round_leave: t('יציאה ממשחקון'), answer: t('תשובה') };
    const reasons = { pagehide: t('יציאה מהדף נקלטה'), profile: t('החלפת פרופיל'), idle: t('סיום מחוסר פעילות'),
      hidden: t('מעבר לרקע'), periodic: t('עדכון אחרון שנשמר') };
    target.replaceChildren();
    for (const history of players.values()) {
      const latest = history[0];
      const group = el('details');
      const total = history.reduce((ms, visit) => ms + visit.activeMs, 0);
      group.append(el('summary', [latest.code, latest.player.slice(0, 8), history.length + ' ' + t('ביקורים'),
        duration(total), date.format(latest.lastActionAt ?? latest.updatedAt)].join(' · ')));
      const practice = new Map();
      let rounds = 0;
      for (const visit of history) {
        for (const [, , kind, , letter, value] of visit.events) {
          if (kind === 'round_end') rounds++;
          if (kind !== 'answer' || !/^L[1-9][0-9]{1,3}$/.test(letter)) continue;
          if (!practice.has(letter)) practice.set(letter, [0, 0]);
          const totals = practice.get(letter);
          totals[0] += Number(value === '1');
          totals[1]++;
        }
      }
      group.append(el('p', [t('משחקונים שהושלמו') + ' ' + rounds, ...[...practice.entries()]
        .sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1)))
        .map(([letter, [correct, attempts]]) => String.fromCharCode(Number(letter.slice(1))) + ' ' + correct + '/' + attempts)]
        .join(' · ')));
      for (const visit of history) {
        const item = el('details');
        const answers = visit.events.filter(event => event[2] === 'answer');
        const score = answers.filter(event => event[5] === '1').length;
        item.append(el('summary', [date.format(visit.startedAt), duration(visit.activeMs),
          reasons[visit.reason], visit.room === '_' ? visit.screen : visit.room].join(' · ')));
        const lastAction = date.format(visit.lastActionAt ?? visit.updatedAt);
        const exitedAt = visit.reason === 'pagehide' ? ' · ' + t('יציאה מהדף') + ' ' + date.format(visit.updatedAt) : '';
        item.append(el('p', t('פעילות אחרונה') + ' ' + lastAction + exitedAt + ' · ' +
          t('תשובות נכונות') + ' ' + score + '/' + answers.length));
        if (visit.durations.size) item.append(el('p', [...visit.durations].map(([place, ms]) =>
          place + ' ' + duration(ms)).join(' · ')));
        const list = el('ol');
        for (const [time, , kind, subject, detail, value, context] of visit.events) {
          const letter = /^(?:round_|answer)/.test(kind) && /^L([1-9][0-9]{1,3})$/.test(detail)
            ? String.fromCharCode(Number(detail.slice(1))) : detail;
          const result = kind === 'answer' ? (value === '1' ? t('נכון') : t('טעות')) + ' · ' + t('רמה') + ' ' + context
            : kind === 'round_start' || kind === 'round_end' ? t('רמה') + ' ' + value : '';
          list.append(el('li', [duration(Number(time)), names[kind], subject, letter, result]
            .filter(value => value && value !== '_').join(' · ')));
        }
        item.append(list);
        group.append(item);
      }
      target.append(group);
    }
    status.textContent = [players.size + ' ' + t('שחקנים'), visits.length + ' ' + t('ביקורים'),
      t('30 הימים האחרונים'), ...(pageToken ? [t('מוצגים הנתונים האחרונים עד מגבלת הדוח')] : [])].join(' · ');
  }

  window.learnToReadActivity = {
    authorize(settings) {
      if (permission?.owner === settings?.owner && permission?.code === settings?.code) return;
      permission = settings;
      player = '';
      session = null;
      queue = [];
      void connect();
    },
    profile(id) {
      if (id === profileId) return;
      checkpoint('profile');
      profileId = id;
      player = '';
      room = '_';
      session = null;
      // Wait for the current screen or room to be reported for this player.
      screen = 'profiles';
      game = '_';
      void connect();
    },
    stage(next, mode) {
      if (!token.test(next) || mode && !token.test(mode)) return;
      tick();
      const changed = next !== screen || (mode || '_') !== game;
      screen = next;
      game = mode || '_';
      if (!session) start();
      else if (changed) log('screen', screen, game);
    },
    event(kind, subject, detail, value, context) {
      if (kind === 'room') room = subject;
      if (kind === 'round_start') this.stage('round', subject);
      if (!permission || !player || !visible()) return;
      input();
      log(kind, subject, detail || '_', value, context);
    },
    report
  };

  document.addEventListener('pointerdown', input, { capture: true, passive: true });
  document.addEventListener('keydown', input, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) checkpoint('hidden');
    else tick();
  });
  for (const dialog of document.querySelectorAll('dialog'))
    new MutationObserver(tick).observe(dialog, { attributes: true, attributeFilter: ['open'] });
  window.addEventListener('pagehide', () => checkpoint('pagehide'));
  window.addEventListener('pageshow', () => {
    if (session?.closed) session = null;
    tick();
    start();
  });
  window.addEventListener('online', () => void drain());
  setInterval(() => {
    if (session && now() - lastInput >= visitGap) checkpoint('idle');
    else if (session && Date.now() - session.startedAt >= visitLimit) {
      checkpoint('idle');
      session = null;
      start();
    } else checkpoint('periodic');
    void drain();
  }, 30000);
})();
