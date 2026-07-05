// ============================================================
// PATCHBAY client — vanilla JS SPA, no build step.
// The client mod API lives at the bottom (window.Patchbay).
// ============================================================
import { icon, actionIcon, ICONS } from '/icons.js';

// ------------------------------------------------ state
const S = {
  me: null,
  users: new Map(),           // id -> user
  channels: new Map(),        // id -> channel (member channels)
  publicChannels: new Map(),  // id -> channel (all public)
  messages: new Map(),        // channelId -> array of messages (top-level)
  ephemerals: new Map(),      // channelId -> array of {content, ts}
  online: new Set(),
  typing: new Map(),          // channelId -> Map(userId -> expiresAt)
  activeChannelId: null,
  panel: null,                // {kind:'thread', messageId} | {kind:'profile', userId} | {kind:'members'} | {kind:'pins'}
  thread: null,               // {parent, replies}
  commands: [],
  mods: [],
  hasMore: new Map(),
  pendingFiles: [],
  newMarker: new Map(),       // channelId -> last_read ts at time of open
  editing: null,
  loaded: false,
};

const $ = (sel, el = document) => el.querySelector(sel);
const app = $('#app');

// ------------------------------------------------ tiny dom helper
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(c));
  }
  return el;
}
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// replaceChildren coerces false/null to text nodes — this filters them like h() does
const setChildren = (el, ...kids) => el.replaceChildren(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body instanceof Blob ? opts.headers : { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
    body: opts.body instanceof Blob ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function toast(text, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, text);
  $('#toasts').append(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 300); }, 3800);
}

// ------------------------------------------------ formatting
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = (ts) => {
  const d = new Date(ts), today = new Date();
  const yest = new Date(today); yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
};
const fmtSize = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? Math.round(n / 1024) + ' KB' : n + ' B';

// markdown-lite: code blocks, inline code, bold, italic, strike, links, quotes, mentions
function formatContent(raw) {
  let text = esc(raw);
  const stash = [];
  text = text.replace(/```([\s\S]*?)```/g, (_, code) => {
    stash.push(`<pre><code>${code.replace(/^\n/, '')}</code></pre>`); return `\x00${stash.length - 1}\x00`;
  });
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    stash.push(`<code>${code}</code>`); return `\x00${stash.length - 1}\x00`;
  });
  text = text
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, '$1<b>$2</b>')
    .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1<i>$2</i>')
    .replace(/~~([^~\n]+)~~/g, '<s>$1</s>')
    .replace(/^&gt; ?(.*)$/gm, '<blockquote>$1</blockquote>');
  text = text.replace(/@([a-zA-Z0-9._-]+)/g, (m, uname) => {
    if (uname === 'channel' || uname === 'here') return `<span class="mention">@${uname}</span>`;
    const u = [...S.users.values()].find(u => u.username === uname.toLowerCase());
    if (!u) return m;
    const me = u.id === S.me.id ? ' me' : '';
    return `<span class="mention${me}">@${esc(u.display_name)}</span>`;
  });
  text = text.replace(/\x00(\d+)\x00/g, (_, i) => stash[i]);
  return text;
}

const userName = (id) => S.users.get(id)?.display_name || 'Unknown';
const initials = (name) => name.split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();

function avatarEl(user, size = '') {
  const u = typeof user === 'number' ? S.users.get(user) : user;
  return h('div', { class: `avatar ${size}`, style: `background:${u?.avatar_color || '#555'}` }, u ? initials(u.display_name) : '?');
}

function channelLabel(ch) {
  if (ch.kind !== 'dm') return ch.name;
  const others = (ch.dm_user_ids || []).map(id => userName(id));
  return others.join(', ') || 'You';
}

// ------------------------------------------------ websocket
let ws, wsRetry = 0;
function connectWS() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => { wsRetry = 0; };
  ws.onclose = () => { setTimeout(connectWS, Math.min(1000 * 2 ** wsRetry++, 15000)); };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    handleEvent(msg);
  };
}
const wsSend = (obj) => { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); };

function handleEvent(ev) {
  switch (ev.event) {
    case 'message.new': onNewMessage(ev.message); break;
    case 'message.updated': onUpdatedMessage(ev.message); break;
    case 'message.deleted': onDeletedMessage(ev); break;
    case 'channel.new': {
      const ch = ev.channel;
      ch.unread = 0;
      S.channels.set(ch.id, ch);
      if (ch.kind === 'public') S.publicChannels.set(ch.id, ch);
      renderSidebar(); break;
    }
    case 'channel.updated': {
      const existing = S.channels.get(ev.channel.id);
      if (existing) Object.assign(existing, ev.channel);
      if (S.activeChannelId === ev.channel.id) renderHeader();
      break;
    }
    case 'channel.member': {
      for (const map of [S.channels, S.publicChannels]) {
        const ch = map.get(ev.channelId);
        if (!ch) continue;
        ch.member_ids = ch.member_ids || [];
        if (ev.joined && !ch.member_ids.includes(ev.userId)) ch.member_ids.push(ev.userId);
        if (!ev.joined) ch.member_ids = ch.member_ids.filter(id => id !== ev.userId);
      }
      if (!ev.joined && ev.userId === S.me.id) {
        S.channels.delete(ev.channelId);
        if (S.activeChannelId === ev.channelId) switchChannel(firstChannelId());
        renderSidebar();
      }
      if (S.activeChannelId === ev.channelId) renderHeader();
      break;
    }
    case 'user.new': case 'user.updated':
      S.users.set(ev.user.id, ev.user);
      renderSidebar();
      if (ev.user.id === S.me.id) { S.me = ev.user; renderMeBar(); }
      break;
    case 'presence':
      ev.online ? S.online.add(ev.userId) : S.online.delete(ev.userId);
      renderSidebar(); break;
    case 'typing': onTyping(ev); break;
    case 'notify': onNotify(ev); break;
    case 'ephemeral': {
      (S.ephemerals.get(ev.channelId) || S.ephemerals.set(ev.channelId, []).get(ev.channelId)).push({ content: ev.content, ts: Date.now() });
      if (S.activeChannelId === ev.channelId) renderMessages();
      break;
    }
    case 'mod.event': Patchbay._dispatch(ev.mod, ev.type, ev.payload); break;
    case 'mods.reloaded':
      toast('Mods updated — reloading…', 'accent');
      setTimeout(() => location.reload(), 700);
      break;
  }
}

function onNewMessage(m) {
  const chId = m.channel_id;
  if (m.parent_id) {
    if (S.panel?.kind === 'thread' && S.thread?.parent.id === m.parent_id) {
      S.thread.replies = S.thread.replies.filter(r => r.id !== m.id).concat(m);
      renderPanel();
    }
  } else {
    const list = S.messages.get(chId);
    if (list && !list.some(x => x.id === m.id)) { list.push(m); }
    if (S.activeChannelId === chId) {
      appendMessageToDOM(m);
      maybeMarkRead();
    }
  }
  const ch = S.channels.get(chId);
  if (ch && !(S.activeChannelId === chId && document.hasFocus()) && m.user_id !== S.me.id && !m.parent_id && m.type !== 'system') {
    ch.unread = (ch.unread || 0) + 1;
    renderSidebar();
  }
  updateTitle();
}

function onUpdatedMessage(m) {
  const list = S.messages.get(m.channel_id);
  if (list) {
    const i = list.findIndex(x => x.id === m.id);
    if (i >= 0) list[i] = m;
  }
  if (S.activeChannelId === m.channel_id) {
    const el = $(`.msg[data-id="${m.id}"]`);
    if (el && !m.parent_id) {
      const grouped = el.classList.contains('grouped');
      el.replaceWith(messageEl(m, grouped));
    }
  }
  if (S.thread) {
    if (S.thread.parent.id === m.id) { S.thread.parent = m; renderPanel(); }
    const j = S.thread.replies.findIndex(x => x.id === m.id);
    if (j >= 0) { S.thread.replies[j] = m; renderPanel(); }
  }
}

function onDeletedMessage(ev) {
  const list = S.messages.get(ev.channelId);
  if (list) {
    const m = list.find(x => x.id === ev.messageId);
    if (m) { m.deleted = 1; m.content = ''; m.payload = null; }
  }
  if (S.activeChannelId === ev.channelId && !ev.parentId) renderMessages();
  if (S.thread) {
    S.thread.replies = S.thread.replies.filter(r => r.id !== ev.messageId);
    if (S.thread.parent.id === ev.messageId) closePanel();
    else if (S.panel?.kind === 'thread') renderPanel();
  }
}

function onTyping(ev) {
  if (ev.userId === S.me.id) return;
  if (!S.typing.has(ev.channelId)) S.typing.set(ev.channelId, new Map());
  S.typing.get(ev.channelId).set(ev.userId, Date.now() + 4000);
  renderTyping();
  setTimeout(renderTyping, 4200);
}

let notifPermAsked = false;
function onNotify(ev) {
  if (document.hasFocus() && S.activeChannelId === ev.channelId) return;
  if (Notification.permission === 'granted') {
    const n = new Notification(ev.title, { body: ev.body, icon: '/favicon.ico' });
    n.onclick = () => { window.focus(); switchChannel(ev.channelId); };
  }
}

function updateTitle() {
  const unread = [...S.channels.values()].reduce((a, c) => a + (c.unread || 0), 0);
  document.title = unread ? `(${unread}) Patchbay` : 'Patchbay';
}

// ------------------------------------------------ boot
async function boot() {
  let data;
  try { data = await api('/api/boot'); }
  catch { renderAuth(); return; }
  S.me = data.user;
  S.users = new Map(data.users.map(u => [u.id, u]));
  S.channels = new Map(data.channels.map(c => [c.id, c]));
  S.publicChannels = new Map(data.publicChannels.map(c => [c.id, c]));
  S.online = new Set(data.online);
  S.mods = data.mods;
  S.commands = data.commands;
  S.loaded = true;
  connectWS();
  renderShell();
  await loadClientMods();
  const first = firstChannelId();
  if (first) switchChannel(first);
  if (Notification.permission === 'default' && !notifPermAsked) {
    notifPermAsked = true;
    setTimeout(() => Notification.requestPermission(), 4000);
  }
  window.addEventListener('focus', maybeMarkRead);
}

const firstChannelId = () => {
  const general = [...S.channels.values()].find(c => c.name === 'general');
  return general?.id ?? [...S.channels.keys()][0] ?? null;
};

// ------------------------------------------------ auth view
function renderAuth(mode = 'login', error = null) {
  const isLogin = mode === 'login';
  app.replaceChildren(h('div', { class: 'auth-screen' },
    h('div', { class: 'auth-card' },
      h('div', { class: 'auth-logo' }, logoSvg(34), h('h1', {}, 'Patchbay')),
      h('div', { class: 'auth-tag' }, 'the ', h('b', {}, 'moddable'), ' team chat — rewire it live'),
      h('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          const f = new FormData(e.target);
          try {
            await api(isLogin ? '/api/login' : '/api/register', {
              method: 'POST',
              body: { username: f.get('username'), password: f.get('password'), display_name: f.get('display_name') },
            });
            await boot();
          } catch (err) { renderAuth(mode, err.message); }
        },
      },
        !isLogin && h('div', {}, h('label', {}, 'Display name'), h('input', { name: 'display_name', placeholder: 'Ada Lovelace', autocomplete: 'name' })),
        h('label', {}, 'Username'),
        h('input', { name: 'username', placeholder: 'ada', required: true, autocomplete: 'username', autofocus: true }),
        h('label', {}, 'Password'),
        h('input', { name: 'password', type: 'password', required: true, autocomplete: isLogin ? 'current-password' : 'new-password' }),
        error && h('div', { class: 'auth-error' }, error),
        h('button', { class: 'auth-submit' }, isLogin ? 'Sign in' : 'Create workspace account'),
      ),
      h('div', { class: 'auth-switch' },
        isLogin ? 'New here? ' : 'Already have an account? ',
        h('button', { onclick: () => renderAuth(isLogin ? 'register' : 'login') }, isLogin ? 'Create an account' : 'Sign in'),
      ),
    ),
  ));
}

function logoSvg(size = 28) {
  const el = h('span', { html: `<svg width="${size}" height="${size}" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#0A0D0F" stroke="#242C31"/><circle cx="30" cy="35" r="9" fill="#B8E63D"/><circle cx="70" cy="35" r="9" fill="#343B40"/><circle cx="30" cy="68" r="9" fill="#343B40"/><circle cx="70" cy="68" r="9" fill="#B8E63D"/><path d="M30 35 Q50 55 70 68" stroke="#B8E63D" stroke-width="5" fill="none"/></svg>` });
  return el.firstChild;
}

// ------------------------------------------------ shell
function renderShell() {
  app.replaceChildren(h('div', { class: 'shell', id: 'shell' },
    h('div', { class: 'sidebar' },
      h('div', { class: 'ws-head' },
        logoSvg(30),
        h('div', { class: 'ws-name' }, 'Patchbay', h('small', {}, 'moddable · v1.0')),
        h('button', { class: 'icon-btn', title: 'Search (⌘⇧F)', onclick: openSearch }, icon('search', 19)),
        h('button', { class: 'icon-btn accent', title: 'Mod Studio', onclick: openStudio }, icon('bolt', 19)),
      ),
      h('div', { class: 'sidebar-scroll', id: 'side-scroll' }),
      h('div', { class: 'me-bar', id: 'me-bar' }),
    ),
    h('div', { class: 'main' },
      h('div', { class: 'chan-head', id: 'chan-head' }),
      h('div', { class: 'msg-scroll', id: 'msg-scroll', onscroll: onScrollMessages }),
      h('div', { class: 'typing-bar', id: 'typing-bar' }),
      h('div', { class: 'composer-wrap', id: 'composer-wrap' }),
    ),
    h('div', { class: 'panel', id: 'panel', style: 'display:none' }),
  ));
  renderSidebar();
  renderMeBar();
  renderComposer();
}

// ------------------------------------------------ sidebar
function renderSidebar() {
  const scroll = $('#side-scroll');
  if (!scroll) return;
  const channels = [...S.channels.values()].filter(c => c.kind !== 'dm').sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const dms = [...S.channels.values()].filter(c => c.kind === 'dm');

  const chanRow = (ch) => {
    const active = ch.id === S.activeChannelId;
    return h('button', {
      class: `chan-item ${active ? 'active' : ''} ${ch.unread ? 'unread' : ''}`,
      onclick: () => switchChannel(ch.id),
    },
      h('span', { class: 'chan-hash' }, ch.kind === 'private' ? icon('lock', 13) : '#'),
      h('span', { class: 'chan-label' }, ch.name),
      ch.unread ? h('span', { class: 'chan-badge' }, String(ch.unread)) : null,
    );
  };
  const dmRow = (ch) => {
    const others = ch.dm_user_ids || [];
    const anyOnline = others.some(id => S.online.has(id));
    const active = ch.id === S.activeChannelId;
    return h('button', { class: `chan-item ${active ? 'active' : ''} ${ch.unread ? 'unread' : ''}`, onclick: () => switchChannel(ch.id) },
      h('span', { class: `presence-dot ${anyOnline ? 'on' : ''}` }),
      h('span', { class: 'chan-label' }, channelLabel(ch)),
      ch.unread ? h('span', { class: 'chan-badge' }, String(ch.unread)) : null,
    );
  };

  scroll.replaceChildren(
    h('div', { class: 'side-section' },
      h('div', { class: 'side-title' }, h('span', {}, 'Channels'),
        h('span', {},
          h('button', { title: 'Browse channels', onclick: openBrowse }, icon('list', 13)),
          h('button', { title: 'Create channel', onclick: openCreateChannel }, icon('plus', 13)),
        )),
      ...channels.map(chanRow),
    ),
    h('div', { class: 'side-section' },
      h('div', { class: 'side-title' }, h('span', {}, 'Direct messages'),
        h('button', { title: 'New DM', onclick: openNewDM }, icon('plus', 13))),
      ...dms.map(dmRow),
    ),
    h('div', { class: 'side-section', id: 'mod-sidebar-sections' }, ...Patchbay._sidebarSections.map(fn => { try { return fn(); } catch { return null; } })),
  );
  updateTitle();
}

function renderMeBar() {
  const bar = $('#me-bar');
  if (!bar || !S.me) return;
  bar.replaceChildren(
    avatarEl(S.me),
    h('div', { class: 'me-info', onclick: openProfileEditor },
      h('div', { class: 'me-name' }, S.me.display_name),
      h('div', { class: 'me-status' }, S.me.status_emoji || S.me.status_text ? `${S.me.status_emoji} ${S.me.status_text}`.trim() : '@' + S.me.username),
    ),
    h('button', { class: 'icon-btn', title: 'Edit profile', onclick: openProfileEditor }, icon('pencil', 17)),
    h('button', {
      class: 'icon-btn', title: 'Sign out',
      onclick: async () => { await api('/api/logout', { method: 'POST' }); location.reload(); },
    }, icon('power', 17)),
  );
}

// ------------------------------------------------ channel switching + header
async function switchChannel(channelId) {
  if (!channelId) return;
  if (!S.channels.has(channelId)) {
    // public channel we're not in → join it
    try { await api(`/api/channels/${channelId}/join`, { method: 'POST' }); }
    catch (e) { toast(e.message, 'error'); return; }
    const pub = S.publicChannels.get(channelId);
    if (pub) S.channels.set(channelId, { ...pub, unread: 0, last_read: 0 });
  }
  S.activeChannelId = channelId;
  const ch = S.channels.get(channelId);
  S.newMarker.set(channelId, ch.last_read || 0);
  closePanel();
  renderSidebar();
  renderHeader();
  renderComposer();
  if (!S.messages.has(channelId)) {
    const { messages } = await api(`/api/channels/${channelId}/messages`);
    S.messages.set(channelId, messages);
    S.hasMore.set(channelId, messages.length >= 60);
  }
  renderMessages();
  maybeMarkRead();
  $('#composer-input')?.focus();
}

function maybeMarkRead() {
  const ch = S.channels.get(S.activeChannelId);
  if (!ch || !document.hasFocus()) return;
  if (ch.unread || ch.last_read < Date.now()) {
    ch.unread = 0;
    ch.last_read = Date.now();
    api(`/api/channels/${ch.id}/read`, { method: 'POST', body: { ts: ch.last_read } }).catch(() => {});
    renderSidebar();
  }
}

function renderHeader() {
  const head = $('#chan-head');
  const ch = S.channels.get(S.activeChannelId);
  if (!head || !ch) return;
  const memberCount = (ch.member_ids || []).length;
  setChildren(head,
    h('div', { class: 'chan-head-name' },
      ch.kind === 'dm'
        ? [h('span', { class: `presence-dot ${(ch.dm_user_ids || []).some(id => S.online.has(id)) ? 'on' : ''}` }), channelLabel(ch)]
        : [h('span', { class: 'chan-hash' }, ch.kind === 'private' ? icon('lock', 15) : '#'), ch.name],
    ),
    ch.kind !== 'dm' && h('div', {
      class: 'chan-topic', title: 'Click to edit topic',
      onclick: () => {
        const t = prompt('Channel topic:', ch.topic || '');
        if (t !== null) sendMessage(`/topic ${t}`);
      },
    }, ch.topic || 'Add a topic…'),
    ch.kind === 'dm' && h('div', { class: 'chan-topic' }, (ch.dm_user_ids || []).map(id => S.users.get(id)?.title).filter(Boolean).join(' · ') || ''),
    h('div', { class: 'head-actions' },
      ch.kind !== 'dm' && h('button', { class: 'chan-members-btn', title: 'Members', onclick: () => openPanel({ kind: 'members' }) }, icon('users', 18), ' ' + memberCount),
      h('button', { class: 'icon-btn', title: 'Pinned messages', onclick: () => openPanel({ kind: 'pins' }) }, icon('flag', 19)),
      ...Patchbay._headerActions.map(a => h('button', { class: 'icon-btn', title: a.title || '', onclick: () => a.onClick({ channel: ch }) }, actionIcon(a.icon, 19))),
      ch.kind !== 'dm' && ch.name !== 'general' && h('button', {
        class: 'icon-btn', title: 'Leave channel',
        onclick: async () => { if (confirm(`Leave #${ch.name}?`)) await api(`/api/channels/${ch.id}/leave`, { method: 'POST' }); },
      }, icon('exit', 19)),
    ),
  );
}

// ------------------------------------------------ messages
function onScrollMessages() {
  const scroll = $('#msg-scroll');
  if (scroll.scrollTop < 60 && S.hasMore.get(S.activeChannelId) && !scroll.dataset.loading) {
    loadOlder();
  }
}
async function loadOlder() {
  const chId = S.activeChannelId;
  const list = S.messages.get(chId) || [];
  if (!list.length) return;
  const scroll = $('#msg-scroll');
  scroll.dataset.loading = '1';
  const { messages } = await api(`/api/channels/${chId}/messages?before=${list[0].id}`);
  S.hasMore.set(chId, messages.length >= 60);
  const prevHeight = scroll.scrollHeight;
  S.messages.set(chId, [...messages, ...list]);
  renderMessages(false);
  scroll.scrollTop = scroll.scrollHeight - prevHeight;
  delete scroll.dataset.loading;
}

function renderMessages(scrollToBottom = true) {
  const scroll = $('#msg-scroll');
  if (!scroll) return;
  const list = S.messages.get(S.activeChannelId) || [];
  const eph = S.ephemerals.get(S.activeChannelId) || [];
  scroll.replaceChildren();
  if (!list.length && !eph.length) {
    const ch = S.channels.get(S.activeChannelId);
    scroll.append(h('div', { class: 'empty-state' },
      h('div', { class: 'big' }, icon(ch?.kind === 'dm' ? 'message' : 'radio', 42)),
      h('div', {}, ch?.kind === 'dm' ? `This is the beginning of your conversation.` : `This is the very beginning of ${ch ? '#' + ch.name : 'this channel'}.`),
    ));
  }
  let prev = null;
  const marker = S.newMarker.get(S.activeChannelId) || 0;
  let markerPlaced = false;
  for (const m of list) {
    if (!prev || fmtDay(prev.created_at) !== fmtDay(m.created_at)) {
      scroll.append(h('div', { class: 'day-divider' }, h('span', {}, fmtDay(m.created_at))));
      prev = null;
    }
    if (!markerPlaced && marker > 0 && m.created_at > marker && m.user_id !== S.me.id) {
      scroll.append(h('div', { class: 'new-divider' }, h('span', {}, 'new')));
      markerPlaced = true;
    }
    const grouped = prev && prev.user_id === m.user_id && prev.type === m.type && m.type !== 'system'
      && m.created_at - prev.created_at < 5 * 60 * 1000 && !m.pinned;
    scroll.append(messageEl(m, grouped));
    prev = m;
  }
  for (const e of eph) scroll.append(ephemeralEl(e));
  if (scrollToBottom) scroll.scrollTop = scroll.scrollHeight;
}

function appendMessageToDOM(m) {
  const scroll = $('#msg-scroll');
  if (!scroll) return;
  const list = S.messages.get(S.activeChannelId) || [];
  const prev = list[list.length - 2];
  const nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
  if (!prev || fmtDay(prev.created_at) !== fmtDay(m.created_at)) {
    scroll.append(h('div', { class: 'day-divider' }, h('span', {}, fmtDay(m.created_at))));
  }
  const grouped = prev && prev.user_id === m.user_id && prev.type === m.type && m.type !== 'system'
    && m.created_at - prev.created_at < 5 * 60 * 1000;
  scroll.append(messageEl(m, grouped));
  if (nearBottom || m.user_id === S.me.id) scroll.scrollTop = scroll.scrollHeight;
}

function ephemeralEl(e) {
  return h('div', { class: 'msg ephemeral' },
    h('div', { class: 'msg-gutter' }, h('div', { class: 'avatar', style: 'background:var(--pb-panel-2);color:var(--pb-text-dim)' }, icon('bolt', 16))),
    h('div', { class: 'msg-body' },
      h('div', { class: 'eph-tag' }, 'only visible to you'),
      h('div', { class: 'msg-content', html: formatContent(e.content) }),
    ),
  );
}

function messageEl(m, grouped = false) {
  const user = S.users.get(m.user_id);
  const mentionedMe = !m.deleted && m.content && (new RegExp(`@(${S.me.username}|channel|here)\\b`).test(m.content));

  if (m.type === 'system') {
    return h('div', { class: 'msg system', dataset: { id: m.id } },
      h('div', { class: 'msg-gutter' }),
      h('div', { class: 'msg-body' },
        h('div', { class: 'msg-content' },
          h('span', { class: 'sys-author' }, user?.display_name || '?'), ' ',
          h('span', { html: formatContent(m.content) }), ' ',
          h('span', { class: 'msg-ts' }, fmtTime(m.created_at)),
        ),
      ),
    );
  }

  const body = h('div', { class: 'msg-body' });
  if (m.pinned) body.append(h('div', { class: 'msg-pin-flag' }, icon('flag', 11), ' pinned'));
  if (!grouped) {
    body.append(h('div', { class: 'msg-head' },
      h('span', { class: 'msg-author', onclick: () => openPanel({ kind: 'profile', userId: m.user_id }) }, user?.display_name || 'Unknown'),
      user?.is_bot ? h('span', { class: 'bot-tag' }, 'bot') : null,
      h('span', { class: 'msg-ts' }, fmtTime(m.created_at)),
    ));
  }

  if (m.deleted) {
    body.append(h('div', { class: 'msg-deleted' }, 'This message was deleted.'));
  } else if (S.editing === m.id) {
    body.append(editBox(m));
  } else if (m.type !== 'text' && m.type !== 'action' && Patchbay._messageTypes.has(m.type)) {
    const custom = h('div', { class: `mod-msg mod-msg-${m.type}` });
    try { Patchbay._messageTypes.get(m.type)(custom, m, Patchbay._helpers); }
    catch (e) { custom.textContent = `[mod message failed to render: ${e.message}]`; }
    body.append(custom);
    if (m.content) body.append(h('div', { class: 'msg-content', html: formatContent(m.content) }));
  } else {
    const content = h('div', { class: 'msg-content', html: formatContent(m.content) });
    if (m.edited_at) content.append(h('span', { class: 'msg-edited' }, '(edited)'));
    body.append(content);
  }

  // attachments
  const atts = m.payload?.attachments;
  if (atts?.length && !m.deleted) {
    body.append(h('div', { class: 'msg-attachments' }, ...atts.map(a =>
      a.mime?.startsWith('image/')
        ? h('img', { src: a.url, alt: a.name, loading: 'lazy', onclick: () => window.open(a.url, '_blank') })
        : h('a', { href: a.url, target: '_blank', class: 'file-chip' },
            h('span', { class: 'f-icon' }, icon('file', 22)),
            h('span', {}, h('div', { class: 'f-name' }, a.name), h('div', { class: 'f-size' }, fmtSize(a.size || 0))),
          ),
    )));
  }

  // reactions
  if (Object.keys(m.reactions || {}).length && !m.deleted) {
    body.append(h('div', { class: 'msg-reactions' },
      ...Object.entries(m.reactions).map(([emoji, uids]) =>
        h('button', {
          class: `reaction ${uids.includes(S.me.id) ? 'mine' : ''}`,
          title: uids.map(userName).join(', '),
          onclick: () => api(`/api/messages/${m.id}/reactions`, { method: 'POST', body: { emoji, remove: uids.includes(S.me.id) } }),
        }, emoji, h('span', { class: 'count' }, String(uids.length))),
      ),
      h('button', { class: 'reaction add', onclick: (e) => openEmojiPicker(e.currentTarget, (emoji) => api(`/api/messages/${m.id}/reactions`, { method: 'POST', body: { emoji } })) }, icon('plus', 12)),
    ));
  }

  // thread teaser
  if (m.thread && !m.parent_id) {
    body.append(h('button', { class: 'thread-teaser', onclick: () => openThread(m.id) },
      h('span', { class: 'faces' }, ...m.thread.repliers.slice(0, 3).map(id => avatarEl(id, 'xs'))),
      `${m.thread.count} ${m.thread.count === 1 ? 'reply' : 'replies'}`,
    ));
  }

  const el = h('div', {
    class: `msg ${grouped ? 'grouped' : ''} ${m.type === 'action' ? 'action' : ''} ${mentionedMe ? 'mentioned' : ''}`,
    dataset: { id: m.id },
  },
    h('div', { class: 'msg-gutter' },
      grouped ? h('div', { class: 'ts-hover' }, fmtTime(m.created_at)) : avatarEl(user),
    ),
    body,
    !m.deleted && messageActions(m),
  );
  for (const fn of Patchbay._messageDecorators) { try { fn(el, m); } catch {} }
  return el;
}

function messageActions(m) {
  const inThread = !!m.parent_id;
  return h('div', { class: 'msg-actions' },
    h('button', { title: 'React', onclick: (e) => openEmojiPicker(e.currentTarget, (emoji) => api(`/api/messages/${m.id}/reactions`, { method: 'POST', body: { emoji } })) }, icon('smile', 16)),
    !inThread && h('button', { title: 'Reply in thread', onclick: () => openThread(m.id) }, icon('reply', 16)),
    h('button', { title: m.pinned ? 'Unpin' : 'Pin', onclick: () => api(`/api/messages/${m.id}/pin`, { method: 'POST', body: { remove: m.pinned } }) }, icon('flag', 16)),
    m.user_id === S.me.id && m.type === 'text' && h('button', { title: 'Edit', onclick: () => { S.editing = m.id; onUpdatedMessage(m); } }, icon('pencil', 16)),
    (m.user_id === S.me.id || S.me.is_admin) && h('button', {
      title: 'Delete', onclick: () => { if (confirm('Delete this message?')) api(`/api/messages/${m.id}`, { method: 'DELETE' }); },
    }, icon('trash', 16)),
  );
}

function editBox(m) {
  const ta = h('textarea', { rows: 2 }, m.content);
  const save = async () => {
    S.editing = null;
    const v = ta.value.trim();
    if (v && v !== m.content) await api(`/api/messages/${m.id}`, { method: 'PATCH', body: { content: v } });
    else onUpdatedMessage(m);
  };
  const box = h('div', { class: 'edit-box' }, ta,
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn', onclick: () => { S.editing = null; onUpdatedMessage(m); } }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: save }, 'Save'),
    ));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); }
    if (e.key === 'Escape') { S.editing = null; onUpdatedMessage(m); }
  });
  setTimeout(() => { ta.focus(); ta.selectionStart = ta.value.length; }, 0);
  return box;
}

// ------------------------------------------------ typing bar
function renderTyping() {
  const bar = $('#typing-bar');
  if (!bar) return;
  const map = S.typing.get(S.activeChannelId);
  const nowTs = Date.now();
  const names = map ? [...map.entries()].filter(([, exp]) => exp > nowTs).map(([id]) => userName(id)) : [];
  bar.textContent = names.length === 0 ? '' : names.length === 1 ? `${names[0]} is typing…` : `${names.join(', ')} are typing…`;
}

// ------------------------------------------------ composer
let lastTypingSent = 0;
function renderComposer(target = '#composer-wrap', threadId = null) {
  const wrap = $(target);
  if (!wrap) return;
  const ch = S.channels.get(S.activeChannelId);
  const placeholder = threadId ? 'Reply in thread…' : ch ? (ch.kind === 'dm' ? `Message ${channelLabel(ch)}` : `Message #${ch.name}`) : 'Pick a channel';

  const ta = h('textarea', { id: threadId ? 'thread-input' : 'composer-input', placeholder, rows: 1 });
  const sendBtn = h('button', { class: 'send-btn', title: 'Send', disabled: true }, icon('send', 16));
  const pendingWrap = h('div', { class: 'pending-files', style: 'display:none' });
  const acWrap = h('div', { class: 'autocomplete', style: 'display:none' });

  const composer = h('div', { class: 'composer' }, acWrap, pendingWrap, ta,
    h('div', { class: 'composer-bar' },
      h('button', { class: 'icon-btn', title: 'Attach file', onclick: () => filePick(threadId) }, icon('clip', 18)),
      h('button', { class: 'icon-btn', title: 'Emoji', onclick: (e) => openEmojiPicker(e.currentTarget, (emoji) => { ta.value += emoji; ta.dispatchEvent(new Event('input')); ta.focus(); }) }, icon('smile', 18)),
      ...(!threadId ? Patchbay._composerActions.map(a => h('button', { class: 'icon-btn', title: a.title || '', onclick: () => a.onClick({ input: ta, channel: ch }) }, actionIcon(a.icon, 18))) : []),
      h('span', { class: 'spacer' }),
      h('span', { class: 'composer-hint' }, '↵ send · ⇧↵ newline'),
      sendBtn,
    ));
  wrap.replaceChildren(composer);

  const doSend = async () => {
    const text = ta.value.trim();
    const files = threadId ? [] : S.pendingFiles;
    if (!text && !files.length) return;
    ta.value = ''; ta.style.height = 'auto'; sendBtn.disabled = true;
    if (!threadId) { S.pendingFiles = []; renderPendingFiles(pendingWrap); }
    try { await sendMessage(text, threadId, files); }
    catch (e) { toast(e.message, 'error'); ta.value = text; }
  };
  sendBtn.onclick = doSend;

  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
    sendBtn.disabled = !ta.value.trim() && !S.pendingFiles.length;
    if (Date.now() - lastTypingSent > 2500 && ta.value) {
      lastTypingSent = Date.now();
      wsSend({ t: 'typing', channelId: S.activeChannelId, threadId });
    }
    updateAutocomplete(ta, acWrap);
  });
  ta.addEventListener('keydown', (e) => {
    if (acWrap.style.display !== 'none' && handleAcKeys(e, ta, acWrap)) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); }
  });
  ta.addEventListener('paste', async (e) => {
    const items = [...(e.clipboardData?.items || [])].filter(i => i.kind === 'file');
    if (items.length && !threadId) {
      e.preventDefault();
      for (const item of items) await uploadFile(item.getAsFile(), pendingWrap, sendBtn);
    }
  });
  composer._pendingWrap = pendingWrap;
  composer._sendBtn = sendBtn;
}

async function sendMessage(content, parentId = null, files = []) {
  const attachments = files.map(f => ({ name: f.name, mime: f.mime, size: f.size, url: f.url }));
  await api(`/api/channels/${S.activeChannelId}/messages`, {
    method: 'POST', body: { content, parentId, attachments: attachments.length ? attachments : null },
  });
}

function filePick(threadId) {
  const input = h('input', { type: 'file', multiple: true, style: 'display:none' });
  input.onchange = async () => {
    const composer = $(threadId ? '#panel .composer' : '#composer-wrap .composer');
    for (const f of input.files) await uploadFile(f, composer._pendingWrap, composer._sendBtn);
  };
  document.body.append(input); input.click(); setTimeout(() => input.remove(), 60000);
}

async function uploadFile(file, pendingWrap, sendBtn) {
  if (!file) return;
  toast(`Uploading ${file.name}…`);
  try {
    const { file: rec } = await api('/api/upload', {
      method: 'POST', body: new Blob([await file.arrayBuffer()]),
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
    });
    S.pendingFiles.push(rec);
    renderPendingFiles(pendingWrap);
    if (sendBtn) sendBtn.disabled = false;
  } catch (e) { toast(`Upload failed: ${e.message}`, 'error'); }
}

function renderPendingFiles(wrap) {
  if (!wrap) return;
  wrap.style.display = S.pendingFiles.length ? 'flex' : 'none';
  wrap.replaceChildren(...S.pendingFiles.map((f, i) =>
    h('div', { class: 'pending-file' }, icon('clip', 13), ' ', f.name,
      h('button', { onclick: () => { S.pendingFiles.splice(i, 1); renderPendingFiles(wrap); } }, icon('x', 12))),
  ));
}

// ------------------------------------------------ autocomplete (/ commands and @ mentions)
let acState = null;
function updateAutocomplete(ta, acWrap) {
  const val = ta.value.slice(0, ta.selectionStart);
  const cmdMatch = val.match(/^\/(\w*)$/);
  const atMatch = val.match(/@([a-zA-Z0-9._-]*)$/);
  let items = [];
  if (cmdMatch) {
    const term = cmdMatch[1].toLowerCase();
    items = S.commands.filter(c => c.command.startsWith(term)).map(c => ({
      kind: 'cmd', label: '/' + c.command, desc: c.description, mod: c.mod,
      insert: () => { ta.value = '/' + c.command + ' '; },
    }));
  } else if (atMatch) {
    const term = atMatch[1].toLowerCase();
    items = [...S.users.values()].filter(u => !u.is_bot && (u.username.includes(term) || u.display_name.toLowerCase().includes(term))).slice(0, 8).map(u => ({
      kind: 'user', label: u.display_name, desc: '@' + u.username, user: u,
      insert: () => { ta.value = val.slice(0, atMatch.index) + '@' + u.username + ' ' + ta.value.slice(ta.selectionStart); },
    }));
    if ('channel'.includes(term)) items.push({ kind: 'cmd', label: '@channel', desc: 'Notify everyone in this channel', insert: () => { ta.value = val.slice(0, atMatch.index) + '@channel ' + ta.value.slice(ta.selectionStart); } });
  }
  if (!items.length) { acWrap.style.display = 'none'; acState = null; return; }
  acState = { items, sel: 0, ta };
  renderAc(acWrap);
}
function renderAc(acWrap) {
  acWrap.style.display = 'block';
  acWrap.replaceChildren(...acState.items.map((it, i) =>
    h('button', {
      class: `ac-item ${i === acState.sel ? 'sel' : ''}`,
      onmousedown: (e) => { e.preventDefault(); pickAc(acWrap, i); },
    },
      it.user ? avatarEl(it.user, 'sm') : h('span', { class: 'ac-cmd' }, it.label),
      it.user ? h('span', { class: 'ac-cmd' }, it.label) : null,
      h('span', { class: 'ac-desc' }, it.desc || ''),
      it.mod ? h('span', { class: 'ac-mod' }, it.mod) : null,
    )));
}
function pickAc(acWrap, i) {
  const it = acState.items[i];
  it.insert();
  acWrap.style.display = 'none';
  const ta = acState.ta;
  acState = null;
  ta.focus();
  ta.dispatchEvent(new Event('input'));
}
function handleAcKeys(e, ta, acWrap) {
  if (!acState) return false;
  if (e.key === 'ArrowDown') { e.preventDefault(); acState.sel = (acState.sel + 1) % acState.items.length; renderAc(acWrap); return true; }
  if (e.key === 'ArrowUp') { e.preventDefault(); acState.sel = (acState.sel - 1 + acState.items.length) % acState.items.length; renderAc(acWrap); return true; }
  if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); pickAc(acWrap, acState.sel); return true; }
  if (e.key === 'Escape') { acWrap.style.display = 'none'; acState = null; return true; }
  return false;
}

// ------------------------------------------------ emoji picker
const EMOJI = {
  'Reactions': ['👍', '👎', '❤️', '🎉', '😂', '😮', '😢', '🙏', '👀', '🔥', '✅', '❌', '💯', '🚀', '👏', '🤝'],
  'Faces': ['😀', '😅', '😊', '😍', '🤔', '😬', '🥲', '😴', '🤯', '🥳', '😎', '🫠', '😇', '😤', '🤗', '🙃'],
  'Things': ['⚡', '💡', '📌', '🐛', '🛠️', '📞', '☕', '🍕', '🎧', '🏆', '⏰', '📈', '🧵', '🔒', '🎨', '🤖'],
};
let emojiPop = null;
function openEmojiPicker(anchor, onPick) {
  closeEmojiPicker();
  const rect = anchor.getBoundingClientRect();
  emojiPop = h('div', { class: 'emoji-pop' },
    ...Object.entries(EMOJI).flatMap(([cat, list]) => [
      h('h5', {}, cat),
      h('div', { class: 'emoji-grid' }, ...list.map(em =>
        h('button', { onclick: () => { onPick(em); closeEmojiPicker(); } }, em))),
    ]));
  document.body.append(emojiPop);
  const w = 320, hgt = Math.min(emojiPop.scrollHeight, 340);
  emojiPop.style.left = Math.max(8, Math.min(rect.left, innerWidth - w - 8)) + 'px';
  emojiPop.style.top = (rect.top > hgt + 12 ? rect.top - hgt - 6 : rect.bottom + 6) + 'px';
  setTimeout(() => document.addEventListener('mousedown', emojiOutside), 0);
}
function emojiOutside(e) { if (emojiPop && !emojiPop.contains(e.target)) closeEmojiPicker(); }
function closeEmojiPicker() { emojiPop?.remove(); emojiPop = null; document.removeEventListener('mousedown', emojiOutside); }

// ------------------------------------------------ right panel (thread / profile / members / pins)
function openPanel(panel) {
  S.panel = panel;
  renderPanel();
}
function closePanel() {
  S.panel = null; S.thread = null;
  const p = $('#panel');
  if (p) p.style.display = 'none';
  $('#shell')?.classList.remove('with-panel');
}
async function openThread(messageId) {
  const { parent, replies } = await api(`/api/messages/${messageId}/thread`);
  S.thread = { parent, replies };
  openPanel({ kind: 'thread', messageId });
}

function renderPanel() {
  const panel = $('#panel');
  if (!panel || !S.panel) return;
  panel.style.display = 'flex';
  $('#shell').classList.add('with-panel');
  const closeBtn = h('button', { class: 'icon-btn', onclick: closePanel }, icon('x', 17));

  if (S.panel.kind === 'thread' && S.thread) {
    const ch = S.channels.get(S.thread.parent.channel_id);
    const body = h('div', { class: 'panel-body' },
      h('div', { class: 'thread-root' }, messageEl(S.thread.parent)),
      S.thread.replies.length ? h('div', { class: 'thread-reply-count' }, `${S.thread.replies.length} ${S.thread.replies.length === 1 ? 'REPLY' : 'REPLIES'}`) : null,
      ...S.thread.replies.map((r, i) => {
        const prev = S.thread.replies[i - 1];
        const grouped = prev && prev.user_id === r.user_id && r.created_at - prev.created_at < 5 * 60 * 1000;
        return messageEl(r, grouped);
      }),
    );
    panel.replaceChildren(
      h('div', { class: 'panel-head' }, h('h3', {}, 'Thread'), h('small', {}, ch ? (ch.kind === 'dm' ? channelLabel(ch) : '#' + ch.name) : ''), closeBtn),
      body,
      h('div', { class: 'composer-wrap', id: 'thread-composer' }),
    );
    renderThreadComposer(S.thread.parent.id);
    body.scrollTop = body.scrollHeight;
    return;
  }

  if (S.panel.kind === 'profile') {
    const u = S.users.get(S.panel.userId);
    if (!u) return closePanel();
    panel.replaceChildren(
      h('div', { class: 'panel-head' }, h('h3', {}, 'Profile'), closeBtn),
      h('div', { class: 'panel-body' },
        h('div', { class: 'profile-pane' },
          h('div', { class: 'avatar lg', style: `background:${u.avatar_color}` }, initials(u.display_name)),
          h('h2', {}, u.display_name, u.is_bot ? h('span', { class: 'bot-tag', style: 'margin-left:8px;vertical-align:middle' }, 'bot') : ''),
          h('div', { class: 'p-title' }, u.title || '@' + u.username),
          h('div', { class: 'p-presence' }, h('span', { class: `presence-dot ${S.online.has(u.id) ? 'on' : ''}` }), S.online.has(u.id) ? 'online' : 'away'),
          (u.status_emoji || u.status_text) && h('div', { class: 'p-status' }, `${u.status_emoji} ${u.status_text}`.trim()),
          u.id !== S.me.id && !u.is_bot && h('div', { class: 'p-row' },
            h('button', { onclick: async () => { const { channel } = await api('/api/dms', { method: 'POST', body: { userIds: [u.id] } }); if (!S.channels.has(channel.id)) S.channels.set(channel.id, { ...channel, unread: 0 }); switchChannel(channel.id); } }, icon('message', 15), ' Message'),
          ),
          u.id === S.me.id && h('div', { class: 'p-row' }, h('button', { onclick: openProfileEditor }, icon('pencil', 15), ' Edit profile')),
        ),
      ),
    );
    return;
  }

  if (S.panel.kind === 'members') {
    const ch = S.channels.get(S.activeChannelId);
    const members = (ch?.member_ids || []).map(id => S.users.get(id)).filter(Boolean);
    panel.replaceChildren(
      h('div', { class: 'panel-head' }, h('h3', {}, `Members`), h('small', {}, String(members.length)), closeBtn),
      h('div', { class: 'panel-body list-pane' },
        h('button', { class: 'member-row', onclick: () => openInvite(ch) },
          h('div', { class: 'avatar', style: 'background:var(--pb-panel-2);color:var(--pb-accent)' }, icon('plus', 17)),
          h('div', {}, h('div', { class: 'm-name' }, 'Add people')),
        ),
        ...members.map(u => h('button', { class: 'member-row', onclick: () => openPanel({ kind: 'profile', userId: u.id }) },
          avatarEl(u),
          h('div', {},
            h('div', { class: 'm-name' }, u.display_name, u.is_bot ? h('span', { class: 'bot-tag', style: 'margin-left:6px' }, 'bot') : ''),
            h('div', { class: 'm-sub' }, h('span', { class: `presence-dot ${S.online.has(u.id) ? 'on' : ''}`, style: 'display:inline-block;margin-right:5px' }), S.online.has(u.id) ? 'online' : 'away'),
          ),
        )),
      ),
    );
    return;
  }

  if (S.panel.kind === 'pins') {
    panel.replaceChildren(
      h('div', { class: 'panel-head' }, h('h3', {}, 'Pinned'), closeBtn),
      h('div', { class: 'panel-body', id: 'pins-body' }, h('div', { class: 'empty-state' }, 'Loading…')),
    );
    api(`/api/channels/${S.activeChannelId}/pins`).then(({ pins }) => {
      const body = $('#pins-body');
      if (!body) return;
      body.replaceChildren(pins.length
        ? h('div', {}, ...pins.map(p => messageEl(p)))
        : h('div', { class: 'empty-state' }, h('div', { class: 'big' }, icon('flag', 38)), 'Nothing pinned yet. Hover a message and hit the flag.'));
    });
  }
}

function renderThreadComposer(parentId) {
  const wrap = $('#thread-composer');
  if (!wrap) return;
  const ta = h('textarea', { placeholder: 'Reply…', rows: 1 });
  const sendBtn = h('button', { class: 'send-btn', disabled: true }, icon('send', 16));
  const doSend = async () => {
    const text = ta.value.trim();
    if (!text) return;
    ta.value = ''; sendBtn.disabled = true;
    await sendMessage(text, parentId);
  };
  sendBtn.onclick = doSend;
  ta.addEventListener('input', () => { sendBtn.disabled = !ta.value.trim(); ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 160) + 'px'; });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); } });
  wrap.replaceChildren(h('div', { class: 'composer' }, ta,
    h('div', { class: 'composer-bar' }, h('span', { class: 'spacer' }), sendBtn)));
  ta.focus();
}

// ------------------------------------------------ modals
function modal(title, ...children) {
  const overlay = h('div', { class: 'overlay', onclick: (e) => { if (e.target === overlay) overlay.remove(); } },
    h('div', { class: 'modal' },
      h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', onclick: () => overlay.remove() }, icon('x', 17))),
      h('div', { class: 'modal-body' }, ...children),
    ));
  document.body.append(overlay);
  overlay.close = () => overlay.remove();
  const esc = (e) => { if (e.key === 'Escape') { overlay.remove(); document.removeEventListener('keydown', esc); } };
  document.addEventListener('keydown', esc);
  return overlay;
}

function openCreateChannel() {
  let kind = 'public';
  const nameInput = h('input', { type: 'text', placeholder: 'e.g. engineering', maxlength: 40 });
  const topicInput = h('input', { type: 'text', placeholder: 'What is this channel about?' });
  const kindBtns = h('div', { class: 'kind-row' },
    h('button', { class: 'sel', onclick: (e) => { kind = 'public'; e.currentTarget.classList.add('sel'); e.currentTarget.nextSibling.classList.remove('sel'); } },
      h('b', {}, '# Public'), h('small', {}, 'Anyone can browse & join')),
    h('button', { onclick: (e) => { kind = 'private'; e.currentTarget.classList.add('sel'); e.currentTarget.previousSibling.classList.remove('sel'); } },
      h('b', {}, icon('lock', 12), ' Private'), h('small', {}, 'Invite-only')),
  );
  const m = modal('Create a channel',
    h('label', {}, 'Name'), nameInput,
    h('label', {}, 'Topic'), topicInput,
    h('label', {}, 'Visibility'), kindBtns,
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', {
        class: 'btn primary', onclick: async () => {
          try {
            const { channel } = await api('/api/channels', { method: 'POST', body: { name: nameInput.value, topic: topicInput.value, kind } });
            m.close();
            S.channels.set(channel.id, { ...channel, unread: 0 });
            switchChannel(channel.id);
          } catch (e) { toast(e.message, 'error'); }
        },
      }, 'Create'),
    ));
  nameInput.focus();
}

function openBrowse() {
  const rows = [...S.publicChannels.values()].sort((a, b) => a.name.localeCompare(b.name)).map(ch => {
    const joined = S.channels.has(ch.id);
    return h('div', { class: 'browse-row' },
      h('span', { class: 'chan-hash' }, '#'),
      h('div', { class: 'b-info' },
        h('div', { class: 'b-name' }, ch.name),
        h('div', { class: 'b-topic' }, ch.topic || '')),
      h('span', { class: 'b-members' }, `${(ch.member_ids || []).length} members`),
      h('button', { class: `btn ${joined ? '' : 'primary'}`, onclick: async () => { m.close(); await switchChannel(ch.id); } }, joined ? 'Open' : 'Join'),
    );
  });
  const m = modal('Browse channels', h('div', { class: 'switcher-list' }, ...rows));
}

function openNewDM() {
  const selected = new Set();
  const listWrap = h('div', { class: 'switcher-list' });
  const renderList = (term = '') => {
    listWrap.replaceChildren(...[...S.users.values()]
      .filter(u => u.id !== S.me.id && !u.is_bot && (u.display_name.toLowerCase().includes(term) || u.username.includes(term)))
      .map(u => h('button', {
        class: 'member-row', onclick: () => { selected.has(u.id) ? selected.delete(u.id) : selected.add(u.id); renderList(term); },
      },
        avatarEl(u),
        h('div', {}, h('div', { class: 'm-name' }, u.display_name), h('div', { class: 'm-sub' }, '@' + u.username)),
        h('span', { style: 'margin-left:auto;color:var(--pb-accent)' }, selected.has(u.id) ? icon('check', 17) : ''),
      )));
  };
  const search = h('input', { type: 'search', placeholder: 'Search people…', oninput: (e) => renderList(e.target.value.toLowerCase()) });
  renderList();
  const m = modal('New direct message', search, listWrap,
    h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn primary', onclick: async () => {
          if (!selected.size) return;
          const { channel } = await api('/api/dms', { method: 'POST', body: { userIds: [...selected] } });
          if (!S.channels.has(channel.id)) S.channels.set(channel.id, { ...channel, unread: 0 });
          m.close();
          switchChannel(channel.id);
        },
      }, 'Start conversation')));
  search.focus();
}

function openInvite(ch) {
  const listWrap = h('div', { class: 'switcher-list' });
  const candidates = [...S.users.values()].filter(u => !u.is_bot && !(ch.member_ids || []).includes(u.id));
  setChildren(listWrap, ...candidates.map(u =>
    h('button', {
      class: 'member-row', onclick: async () => {
        await api(`/api/channels/${ch.id}/invite`, { method: 'POST', body: { userId: u.id } });
        toast(`Added ${u.display_name}`);
        m.close();
      },
    }, avatarEl(u), h('div', {}, h('div', { class: 'm-name' }, u.display_name)))),
    candidates.length ? null : h('div', { class: 'empty-state' }, 'Everyone is already here.'));
  const m = modal(`Add people`, listWrap);
}

function openProfileEditor() {
  const f = (name, val, ph) => h('input', { type: 'text', name, value: val || '', placeholder: ph });
  const nameI = f('display_name', S.me.display_name), titleI = f('title', S.me.title, 'e.g. Frontend Engineer');
  const emojiI = f('status_emoji', S.me.status_emoji, '☕'), statusI = f('status_text', S.me.status_text, 'e.g. Deep work until 3pm');
  const m = modal('Edit your profile',
    h('label', {}, 'Display name'), nameI,
    h('label', {}, 'Title'), titleI,
    h('label', {}, 'Status emoji'), emojiI,
    h('label', {}, 'Status'), statusI,
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', {
        class: 'btn primary', onclick: async () => {
          await api('/api/profile', { method: 'POST', body: { display_name: nameI.value, title: titleI.value, status_emoji: emojiI.value, status_text: statusI.value } });
          m.close();
        },
      }, 'Save')));
}

// quick switcher (⌘K)
function openSwitcher() {
  const input = h('input', { type: 'search', placeholder: 'Jump to a channel or person…' });
  const list = h('div', { class: 'switcher-list' });
  const renderList = (term = '') => {
    const chans = [...S.publicChannels.values(), ...[...S.channels.values()].filter(c => c.kind === 'private')]
      .filter((c, i, arr) => arr.findIndex(x => x.id === c.id) === i)
      .filter(c => (c.name || '').includes(term))
      .slice(0, 6).map(c => ({ label: '# ' + c.name, go: () => switchChannel(c.id) }));
    const people = [...S.users.values()].filter(u => u.id !== S.me.id && !u.is_bot && (u.display_name.toLowerCase().includes(term) || u.username.includes(term)))
      .slice(0, 5).map(u => ({
        label: '@ ' + u.display_name, go: async () => {
          const { channel } = await api('/api/dms', { method: 'POST', body: { userIds: [u.id] } });
          if (!S.channels.has(channel.id)) S.channels.set(channel.id, { ...channel, unread: 0 });
          switchChannel(channel.id);
        },
      }));
    list.replaceChildren(...[...chans, ...people].map((it, i) =>
      h('button', { class: `ac-item ${i === 0 ? 'sel' : ''}`, onclick: () => { m.close(); it.go(); } }, h('span', { class: 'ac-cmd' }, it.label))));
  };
  renderList();
  input.oninput = () => renderList(input.value.toLowerCase().trim());
  input.onkeydown = (e) => { if (e.key === 'Enter') { const first = $('.ac-item', list); if (first) first.click(); } };
  const m = modal('Jump to…', input, list);
  input.focus();
}

function openSearch() {
  const input = h('input', { type: 'search', placeholder: 'Search messages…' });
  const list = h('div', { class: 'switcher-list' });
  let timer;
  input.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const term = input.value.trim();
      if (!term) return list.replaceChildren();
      const { results } = await api(`/api/search?q=${encodeURIComponent(term)}`);
      setChildren(list, results.length ? null : h('div', { class: 'empty-state' }, 'No matches.'),
        ...results.map(r => {
          const ch = S.channels.get(r.channel_id) || S.publicChannels.get(r.channel_id);
          return h('div', {
            class: 'search-result', onclick: async () => { m.close(); await switchChannel(r.channel_id); },
          },
            h('div', { class: 'sr-meta' }, `${ch ? (ch.kind === 'dm' ? channelLabel(ch) : '#' + ch.name) : '?'} · ${userName(r.user_id)} · ${fmtDay(r.created_at)} ${fmtTime(r.created_at)}`),
            h('div', { class: 'sr-text', html: formatContent(r.content.slice(0, 160)) }),
          );
        }));
    }, 250);
  };
  const m = modal('Search', input, list);
  input.focus();
}

// ------------------------------------------------ MOD STUDIO
async function openStudio() {
  if (!S.me.is_admin) {
    modal('Mod Studio', h('div', { class: 'empty-state' }, h('div', { class: 'big' }, icon('bolt', 38)), 'Mod Studio is admin-only. Ask your workspace admin.'));
    return;
  }
  let mods = [], selMod = null, selFile = null, dirty = false;
  const side = h('div', { class: 'studio-side' });
  const main = h('div', { class: 'studio-main' });

  const refresh = async () => {
    const data = await api('/api/studio/mods');
    mods = data.mods;
    renderSide();
    if (selMod) renderMain();
  };

  const renderSide = () => {
    setChildren(side,
      h('button', {
        class: 'btn primary', style: 'width:100%;margin-bottom:12px', onclick: async () => {
          const name = prompt('Mod name (lowercase, dashes):');
          if (!name) return;
          try { await api('/api/studio/mods', { method: 'POST', body: { name } }); toast('Mod created — it hot-loads immediately', 'accent'); }
          catch (e) { toast(e.message, 'error'); }
        },
      }, '+ New mod'),
      ...mods.map(mod => h('div', {
        class: `mod-card ${selMod?.dirName === mod.dirName ? 'sel' : ''}`,
        onclick: () => { selMod = mod; selFile = mod.files[0] || null; renderMain(); renderSide(); },
      },
        h('div', { class: 'mc-name' }, h('span', { class: `mod-dot ${mod.error ? 'err' : mod.enabled === false ? 'off' : ''}` }), mod.name),
        h('div', { class: 'mc-desc' }, mod.description || ''),
        mod.error && h('div', { class: 'mc-err' }, mod.error),
      )),
      mods.length ? null : h('div', { class: 'empty-state' }, 'No mods yet.'),
    );
  };

  const renderMain = async () => {
    if (!selMod) {
      main.replaceChildren(h('div', { class: 'studio-empty' },
        h('div', {},
          h('div', { style: 'margin-bottom:14px;color:var(--pb-accent)' }, icon('bolt', 36)),
          h('div', { style: 'max-width:420px;line-height:1.6' },
            'Pick a mod or create one. Mods hot-reload the moment you save — no restart. ',
            'Each mod is a folder in ', h('code', {}, 'mods/'), ' with a ', h('code', {}, 'mod.json'),
            ', an optional ', h('code', {}, 'server.js'), ' (Node), ', h('code', {}, 'client.js'), ' (browser), and ', h('code', {}, 'style.css'), '.',
            h('div', { style: 'margin-top:12px' }, 'Or point Claude Code at the ', h('code', {}, 'mods/'), ' folder and vibe-code away — the mod API is documented in ', h('code', {}, 'CLAUDE.md'), '.'),
          ))));
      return;
    }
    let content = '';
    if (selFile) {
      try { content = (await api(`/api/studio/mods/${selMod.dirName}/file?path=${encodeURIComponent(selFile)}`)).content; }
      catch (e) { content = `// ${e.message}`; }
    }
    const editor = h('textarea', { class: 'studio-editor', spellcheck: 'false' }, content);
    editor.addEventListener('input', () => { dirty = true; saveBtn.textContent = 'Save · ⌘S'; });
    editor.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); save(); }
      if (e.key === 'Tab') { e.preventDefault(); const s = editor.selectionStart; editor.setRangeText('  ', s, editor.selectionEnd, 'end'); }
    });
    const save = async () => {
      await api(`/api/studio/mods/${selMod.dirName}/file`, { method: 'PUT', body: { path: selFile, content: editor.value } });
      dirty = false; saveBtn.textContent = 'Saved ✓';
      toast('Saved — mods reloading', 'accent');
    };
    const saveBtn = h('button', { class: 'btn primary', onclick: save }, 'Save · ⌘S');
    main.replaceChildren(
      h('div', { class: 'studio-tabs' }, ...selMod.files.map(f =>
        h('button', { class: f === selFile ? 'sel' : '', onclick: () => { selFile = f; renderMain(); } }, f))),
      editor,
      h('div', { class: 'studio-bar' },
        h('span', { class: 'hint' }, `mods/${selMod.dirName}/${selFile || ''} — saving hot-reloads every client`),
        h('button', {
          class: 'btn danger', onclick: async () => {
            if (!confirm(`Delete mod "${selMod.name}"? This removes its files.`)) return;
            await api(`/api/studio/mods/${selMod.dirName}`, { method: 'DELETE' });
            selMod = null; selFile = null; refresh();
          },
        }, 'Delete mod'),
        saveBtn,
      ),
    );
  };

  const overlay = h('div', { class: 'overlay', onclick: (e) => { if (e.target === overlay) overlay.remove(); } },
    h('div', { class: 'modal studio' },
      h('div', { class: 'modal-head' },
        h('h2', { style: 'display:flex;align-items:center;gap:9px' }, icon('bolt', 20), 'Mod Studio'),
        h('button', { class: 'icon-btn', onclick: () => overlay.remove() }, icon('x', 17))),
      h('div', { class: 'modal-body' }, side, main),
    ));
  document.body.append(overlay);
  await refresh();
  renderMain();
}

// ------------------------------------------------ keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (!S.loaded) return;
  if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); openSwitcher(); }
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); openSearch(); }
});

// ============================================================
// PATCHBAY CLIENT MOD API
// Every mod's client.js default export receives a `mod` object.
// ============================================================
const Patchbay = {
  _messageTypes: new Map(),
  _messageDecorators: [],
  _composerActions: [],
  _headerActions: [],
  _sidebarSections: [],
  _listeners: new Map(),   // 'modname:type' -> [fns]

  _dispatch(mod, type, payload) {
    for (const fn of this._listeners.get(`${mod}:${type}`) || []) { try { fn(payload); } catch (e) { console.error(e); } }
  },

  _helpers: {
    h, api, toast, esc, formatContent, avatarEl,
    userName, fmtTime, fmtDay, icon,
  },

  makeModApi(name) {
    const self = this;
    return {
      name,
      log: (...a) => console.log(`%c[mod:${name}]`, 'color:#B8E63D', ...a),
      h, api, toast, esc, formatContent, icon, icons: ICONS,

      /** Render custom message types created server-side with type:'<name>' */
      registerMessageType: (type, renderFn) => self._messageTypes.set(type, renderFn),
      /** Decorate every rendered message element */
      onMessageRender: (fn) => self._messageDecorators.push(fn),
      /** Add a button to the composer bar */
      addComposerAction: (a) => { self._composerActions.push(a); renderComposer(); },
      /** Add a button to the channel header */
      addHeaderAction: (a) => { self._headerActions.push(a); if (S.activeChannelId) renderHeader(); },
      /** Add a custom sidebar section (return a DOM node) */
      addSidebarSection: (fn) => { self._sidebarSections.push(fn); renderSidebar(); },
      /** Listen for events sent by this mod's server half via api.broadcast()/sendToUser() */
      on: (type, fn) => {
        const key = `${name}:${type}`;
        if (!self._listeners.has(key)) self._listeners.set(key, []);
        self._listeners.get(key).push(fn);
      },
      /** Send an event to this mod's server half (api.on('client:<type>')) */
      send: (type, payload) => wsSend({ t: 'mod.event', mod: name, type, payload }),
      /** Inject CSS */
      css: (text) => document.head.append(h('style', { dataset: { mod: name } }, text)),

      me: () => S.me,
      users: () => [...S.users.values()],
      channels: () => [...S.channels.values()],
      activeChannel: () => S.channels.get(S.activeChannelId),
      /** Post a message to the active channel as the current user */
      post: (content, extra = {}) => api(`/api/channels/${S.activeChannelId}/messages`, { method: 'POST', body: { content, ...extra } }),
      refreshMessages: () => renderMessages(false),
      openThread, switchChannel,
    };
  },
};
window.Patchbay = Patchbay;

async function loadClientMods() {
  for (const mod of S.mods) {
    if (mod.styles) {
      document.head.append(h('link', { rel: 'stylesheet', href: mod.styles + '?v=' + Date.now() }));
    }
    if (mod.client) {
      try {
        const module = await import(mod.client + '?v=' + Date.now());
        if (typeof module.default === 'function') module.default(Patchbay.makeModApi(mod.name));
      } catch (e) {
        console.error(`[mod:${mod.name}] client load failed`, e);
        toast(`Mod "${mod.name}" client failed: ${e.message}`, 'error');
      }
    }
  }
}

// go
boot();
