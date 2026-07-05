// Patchbay — the moddable Slack. Single-process server: HTTP API + static + WebSocket + mods.
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { db, q, now, pickColor } from './lib/db.js';
import { ModLoader, MODS_DIR } from './lib/modloader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOADS_DIR = path.join(__dirname, 'data', 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const PORT = process.env.PORT || 4880;
const MAX_UPLOAD = 25 * 1024 * 1024;

const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

// ---------------------------------------------------------------- auth
const hashPassword = (pw) => {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
};
const checkPassword = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), crypto.scryptSync(pw, salt, 32));
};
const parseCookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=').map(decodeURIComponent)).filter(p => p[0]));
const sessionUser = (req) => {
  const token = parseCookies(req).pb_token;
  if (!token) return null;
  const s = q.sessionByToken.get(token);
  return s ? q.userById.get(s.user_id) : null;
};

// ---------------------------------------------------------------- realtime
const sockets = new Map(); // ws -> { userId }
const wss = new WebSocketServer({ noServer: true });

function channelAudience(channelId) {
  const ch = q.channelById.get(channelId);
  if (!ch) return new Set();
  return new Set(q.members.all(channelId).map(r => r.user_id));
}
function broadcast(event, payload, channelId = null) {
  const audience = channelId ? channelAudience(channelId) : null;
  const data = JSON.stringify({ event, ...payload });
  for (const [ws, meta] of sockets) {
    if (ws.readyState !== 1) continue;
    if (audience && !audience.has(meta.userId)) continue;
    ws.send(data);
  }
}
function sendToUser(userId, event, payload) {
  const data = JSON.stringify({ event, ...payload });
  for (const [ws, meta] of sockets) if (meta.userId === userId && ws.readyState === 1) ws.send(data);
}
const onlineUserIds = () => new Set([...sockets.values()].map(m => m.userId));

// ---------------------------------------------------------------- message helpers
function publicUser(u) {
  const { password_hash, ...rest } = u;
  return rest;
}
function enrichMessage(m) {
  if (!m) return null;
  const reactions = {};
  for (const r of q.reactionsFor.all(m.id)) (reactions[r.emoji] ||= []).push(r.user_id);
  const out = { ...m, payload: m.payload ? JSON.parse(m.payload) : null, reactions };
  if (!m.parent_id) {
    const meta = q.threadMeta.get(m.id);
    if (meta.count > 0) {
      out.thread = { count: meta.count, last_at: meta.last_at, repliers: q.threadRepliers.all(m.id).map(r => r.user_id) };
    }
  }
  out.pinned = !!q.isPinned.get(m.channel_id, m.id);
  return out;
}

async function createMessage({ channelId, userId, parentId = null, type = 'text', content = '', payload = null }) {
  const draft = { channelId, userId, parentId, type, content, payload };
  const ok = await mods.runFilterHook('message:before', draft);
  if (ok === false) return null;
  const info = q.insertMessage.run({
    channel_id: draft.channelId, user_id: draft.userId, parent_id: draft.parentId,
    type: draft.type, content: draft.content,
    payload: draft.payload ? JSON.stringify(draft.payload) : null, created_at: now(),
  });
  const msg = enrichMessage(q.messageById.get(info.lastInsertRowid));
  broadcast('message.new', { message: msg }, draft.channelId);
  if (draft.parentId) {
    const parent = enrichMessage(q.messageById.get(draft.parentId));
    broadcast('message.updated', { message: parent }, draft.channelId);
  }
  notifyMentions(msg);
  mods.runHook('message', msg, { channel: q.channelById.get(draft.channelId), user: publicUser(q.userById.get(draft.userId)) });
  return msg;
}

function updateMessagePayload(messageId, payload) {
  const m = q.messageById.get(messageId);
  if (!m) return null;
  q.updatePayload.run(JSON.stringify(payload), messageId);
  const msg = enrichMessage(q.messageById.get(messageId));
  broadcast('message.updated', { message: msg }, m.channel_id);
  return msg;
}

function notifyMentions(msg) {
  if (msg.deleted || !msg.content) return;
  const sender = q.userById.get(msg.user_id);
  const channel = q.channelById.get(msg.channel_id);
  const memberIds = channelAudience(msg.channel_id);
  const mentioned = new Set();
  if (/@(channel|here)\b/.test(msg.content)) {
    for (const id of memberIds) if (id !== msg.user_id) mentioned.add(id);
  }
  for (const [, uname] of msg.content.matchAll(/@([a-zA-Z0-9._-]+)/g)) {
    const u = q.userByName.get(uname.toLowerCase());
    if (u && u.id !== msg.user_id && memberIds.has(u.id)) mentioned.add(u.id);
  }
  if (channel.kind === 'dm') for (const id of memberIds) if (id !== msg.user_id) mentioned.add(id);
  for (const id of mentioned) {
    sendToUser(id, 'notify', {
      title: channel.kind === 'dm' ? sender.display_name : `${sender.display_name} in #${channel.name}`,
      body: msg.content.slice(0, 140), channelId: msg.channel_id, messageId: msg.id,
    });
  }
}

function ensureBot(displayName) {
  const username = 'bot-' + displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  let u = q.userByName.get(username);
  if (!u) {
    const info = q.insertUser.run({
      username, password_hash: 'x:x', display_name: displayName,
      avatar_color: pickColor(username.length), is_admin: 0, is_bot: 1, created_at: now(),
    });
    u = q.userById.get(info.lastInsertRowid);
    broadcast('user.new', { user: publicUser(u) });
  }
  return u;
}

// ---------------------------------------------------------------- mods
const mods = new ModLoader({
  createMessage, updateMessagePayload, ensureBot, broadcast, sendToUser, log,
  getChannelByName: (name) => q.channelByName.get(name),
});

// ---------------------------------------------------------------- built-in slash commands
const BUILTIN_COMMANDS = {
  me: { description: 'Post an action, e.g. /me is deploying', usage: '/me <does something>' },
  shrug: { description: 'Append ¯\\_(ツ)_/¯', usage: '/shrug [message]' },
  tableflip: { description: 'Append (╯°□°)╯︵ ┻━┻', usage: '/tableflip [message]' },
  topic: { description: 'Set the channel topic', usage: '/topic <new topic>' },
};

async function handleSlashCommand(user, channel, content) {
  const match = content.match(/^\/(\S+)\s*([\s\S]*)$/);
  const [, cmd, args] = match;
  const name = cmd.toLowerCase();
  const ctx = {
    user: publicUser(user), channel, channelId: channel.id, args,
    ephemeral: (text) => sendToUser(user.id, 'ephemeral', { channelId: channel.id, content: text }),
    post: (contentOrOpts) => {
      const opts = typeof contentOrOpts === 'string' ? { content: contentOrOpts } : contentOrOpts;
      return createMessage({ channelId: channel.id, userId: user.id, ...opts });
    },
  };
  if (name === 'me') return createMessage({ channelId: channel.id, userId: user.id, type: 'action', content: args || '...' });
  if (name === 'shrug') return createMessage({ channelId: channel.id, userId: user.id, content: (args ? args + ' ' : '') + '¯\\_(ツ)_/¯' });
  if (name === 'tableflip') return createMessage({ channelId: channel.id, userId: user.id, content: (args ? args + ' ' : '') + '(╯°□°)╯︵ ┻━┻' });
  if (name === 'topic') {
    q.setTopic.run(args, channel.id);
    broadcast('channel.updated', { channel: q.channelById.get(channel.id) }, channel.id);
    return createMessage({ channelId: channel.id, userId: user.id, type: 'system', content: `set the topic: ${args}` });
  }
  const modCmd = mods.commands.get(name);
  if (modCmd) {
    try { await modCmd.handler(ctx, args); }
    catch (e) { ctx.ephemeral(`\`/${name}\` failed: ${e.message}`); log(`[mod:${modCmd.mod}] /${name} error:`, e); }
    return;
  }
  ctx.ephemeral(`Unknown command \`/${name}\`. Type \`/\` to see available commands.`);
}

// ---------------------------------------------------------------- HTTP helpers
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req, limit = 1024 * 512) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});
const readJson = async (req) => { const b = await readBody(req); return b.length ? JSON.parse(b.toString()) : {}; };

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.json': 'application/json', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/plain' };
function serveFile(res, filePath, downloadName = null) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return json(res, 404, { error: 'not found' });
  const ext = path.extname(filePath).toLowerCase();
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
  if (downloadName && !MIME[ext]) headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(downloadName)}"`;
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function channelForUser(ch, userId) {
  const out = { ...ch };
  const memberIds = q.members.all(ch.id).map(r => r.user_id);
  out.member_ids = memberIds;
  if (ch.kind === 'dm') {
    const others = memberIds.filter(id => id !== userId);
    out.dm_user_ids = others.length ? others : [userId];
  }
  return out;
}

function bootPayload(user) {
  const memberChannels = q.memberChannels.all(user.id).map(ch => {
    const c = channelForUser(ch, user.id);
    c.unread = q.unreadCount.get(ch.id, ch.last_read || 0, user.id).n;
    c.last_read = ch.last_read || 0;
    return c;
  });
  return {
    user: publicUser(user),
    users: q.allUsers.all(),
    channels: memberChannels,
    publicChannels: q.publicChannels.all().map(c => ({ ...c, member_ids: q.members.all(c.id).map(r => r.user_id) })),
    online: [...onlineUserIds()],
    mods: mods.clientManifest(),
    commands: [...Object.entries(BUILTIN_COMMANDS).map(([command, c]) => ({ command, ...c, mod: 'built-in' })), ...mods.commandList()],
  };
}

const requireMember = (user, channelId) => !!q.isMember.get(channelId, user.id);

// ---------------------------------------------------------------- routes
async function handleApi(req, res, urlPath, query) {
  const method = req.method;

  // ---- auth (no session required) ----
  if (method === 'POST' && urlPath === '/api/register') {
    const { username, password, display_name } = await readJson(req);
    const uname = String(username || '').toLowerCase().trim();
    if (!/^[a-z0-9._-]{2,24}$/.test(uname)) return json(res, 400, { error: 'Username: 2–24 chars, letters/numbers/dots/dashes.' });
    if (!password || password.length < 6) return json(res, 400, { error: 'Password must be at least 6 characters.' });
    if (q.userByName.get(uname)) return json(res, 409, { error: 'That username is taken.' });
    const isFirst = db.prepare('SELECT COUNT(*) as n FROM users WHERE is_bot = 0').get().n === 0;
    const info = q.insertUser.run({
      username: uname, password_hash: hashPassword(password),
      display_name: (display_name || uname).trim().slice(0, 40) || uname,
      avatar_color: pickColor(uname.split('').reduce((a, c) => a + c.charCodeAt(0), 0)),
      is_admin: isFirst ? 1 : 0, is_bot: 0, created_at: now(),
    });
    const user = q.userById.get(info.lastInsertRowid);
    // auto-join default channels
    for (const chName of ['general', 'random']) {
      const ch = q.channelByName.get(chName);
      if (ch) q.addMember.run(ch.id, user.id, now(), now());
    }
    broadcast('user.new', { user: publicUser(user) });
    mods.runHook('user:new', publicUser(user));
    const token = crypto.randomBytes(32).toString('hex');
    q.insertSession.run(token, user.id, now());
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `pb_token=${token}; HttpOnly; Path=/; Max-Age=31536000; SameSite=Lax` });
    return res.end(JSON.stringify({ ok: true, isFirst }));
  }
  if (method === 'POST' && urlPath === '/api/login') {
    const { username, password } = await readJson(req);
    const user = q.userByName.get(String(username || '').toLowerCase().trim());
    if (!user || user.is_bot || !checkPassword(password || '', user.password_hash)) return json(res, 401, { error: 'Wrong username or password.' });
    const token = crypto.randomBytes(32).toString('hex');
    q.insertSession.run(token, user.id, now());
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `pb_token=${token}; HttpOnly; Path=/; Max-Age=31536000; SameSite=Lax` });
    return res.end(JSON.stringify({ ok: true }));
  }

  // ---- everything below requires a session ----
  const user = sessionUser(req);
  if (!user) return json(res, 401, { error: 'not authenticated' });

  if (method === 'POST' && urlPath === '/api/logout') {
    q.deleteSession.run(parseCookies(req).pb_token);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'pb_token=; HttpOnly; Path=/; Max-Age=0' });
    return res.end('{"ok":true}');
  }

  if (method === 'GET' && urlPath === '/api/boot') return json(res, 200, bootPayload(user));

  if (method === 'POST' && urlPath === '/api/profile') {
    const { display_name, status_emoji, status_text, title } = await readJson(req);
    db.prepare('UPDATE users SET display_name = COALESCE(?, display_name), status_emoji = COALESCE(?, status_emoji), status_text = COALESCE(?, status_text), title = COALESCE(?, title) WHERE id = ?')
      .run(display_name?.trim().slice(0, 40) ?? null, status_emoji ?? null, status_text?.slice(0, 100) ?? null, title?.slice(0, 60) ?? null, user.id);
    const updated = publicUser(q.userById.get(user.id));
    broadcast('user.updated', { user: updated });
    return json(res, 200, { user: updated });
  }

  // ---- channels ----
  if (method === 'POST' && urlPath === '/api/channels') {
    const { name, topic = '', kind = 'public' } = await readJson(req);
    const cname = String(name || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').slice(0, 40);
    if (!cname) return json(res, 400, { error: 'Channel needs a name.' });
    if (q.channelByName.get(cname)) return json(res, 409, { error: `#${cname} already exists.` });
    if (!['public', 'private'].includes(kind)) return json(res, 400, { error: 'bad kind' });
    const info = q.insertChannel.run(cname, topic, kind, user.id, now());
    q.addMember.run(info.lastInsertRowid, user.id, now(), now());
    const ch = channelForUser(q.channelById.get(info.lastInsertRowid), user.id);
    if (kind === 'public') broadcast('channel.new', { channel: ch });
    else sendToUser(user.id, 'channel.new', { channel: ch });
    await createMessage({ channelId: ch.id, userId: user.id, type: 'system', content: `created ${kind === 'private' ? '🔒' : '#'}${cname}` });
    return json(res, 200, { channel: ch });
  }

  const chMatch = urlPath.match(/^\/api\/channels\/(\d+)(\/.*)?$/);
  if (chMatch) {
    const channelId = Number(chMatch[1]);
    const sub = chMatch[2] || '';
    const channel = q.channelById.get(channelId);
    if (!channel) return json(res, 404, { error: 'no such channel' });
    const member = requireMember(user, channelId);
    if (!member && channel.kind !== 'public') return json(res, 403, { error: 'not a member' });

    if (method === 'POST' && sub === '/join') {
      if (channel.kind !== 'public') return json(res, 403, { error: 'private channel' });
      q.addMember.run(channelId, user.id, now(), now());
      broadcast('channel.member', { channelId, userId: user.id, joined: true });
      await createMessage({ channelId, userId: user.id, type: 'system', content: 'joined the channel' });
      return json(res, 200, { channel: channelForUser(channel, user.id) });
    }
    if (method === 'POST' && sub === '/leave') {
      q.removeMember.run(channelId, user.id);
      await createMessage({ channelId, userId: user.id, type: 'system', content: 'left the channel' });
      broadcast('channel.member', { channelId, userId: user.id, joined: false });
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && sub === '/invite') {
      if (!member) return json(res, 403, { error: 'not a member' });
      const { userId } = await readJson(req);
      const target = q.userById.get(userId);
      if (!target) return json(res, 404, { error: 'no such user' });
      q.addMember.run(channelId, userId, now(), now());
      sendToUser(userId, 'channel.new', { channel: channelForUser(q.channelById.get(channelId), userId) });
      broadcast('channel.member', { channelId, userId, joined: true });
      await createMessage({ channelId, userId: user.id, type: 'system', content: `added @${target.username}` });
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && sub === '/read') {
      const { ts } = await readJson(req);
      q.setLastRead.run(ts || now(), channelId, user.id);
      return json(res, 200, { ok: true });
    }
    if (method === 'GET' && sub === '/messages') {
      const before = Number(query.get('before')) || Number.MAX_SAFE_INTEGER;
      const limit = Math.min(Number(query.get('limit')) || 60, 200);
      const rows = q.channelMessages.all(channelId, before, limit).reverse();
      return json(res, 200, { messages: rows.map(enrichMessage) });
    }
    if (method === 'POST' && sub === '/messages') {
      if (!member) return json(res, 403, { error: 'join the channel to post' });
      const { content = '', parentId = null, attachments = null } = await readJson(req);
      const text = String(content).slice(0, 8000);
      if (!text.trim() && !attachments?.length) return json(res, 400, { error: 'empty message' });
      if (text.startsWith('/') && !text.startsWith('//') && !parentId) {
        await handleSlashCommand(user, channel, text);
        return json(res, 200, { ok: true, command: true });
      }
      const msg = await createMessage({
        channelId, userId: user.id, parentId,
        content: text.startsWith('//') ? text.slice(1) : text,
        payload: attachments?.length ? { attachments } : null,
      });
      return json(res, 200, { message: msg });
    }
    if (method === 'GET' && sub === '/pins') {
      const pins = q.pinsFor.all(channelId).map(p => enrichMessage(q.messageById.get(p.message_id))).filter(Boolean);
      return json(res, 200, { pins });
    }
  }

  // ---- DMs ----
  if (method === 'POST' && urlPath === '/api/dms') {
    const { userIds } = await readJson(req);
    const ids = [...new Set([user.id, ...(userIds || []).map(Number)])];
    if (ids.length < 2 || ids.length > 9) return json(res, 400, { error: 'pick 1–8 people' });
    const existing = q.dmChannelFor.get({ count: ids.length, ids: JSON.stringify(ids) });
    if (existing) return json(res, 200, { channel: channelForUser(q.channelById.get(existing.id), user.id) });
    const info = q.insertChannel.run(null, '', 'dm', user.id, now());
    for (const id of ids) q.addMember.run(info.lastInsertRowid, id, now(), now());
    const ch = q.channelById.get(info.lastInsertRowid);
    for (const id of ids) sendToUser(id, 'channel.new', { channel: channelForUser(ch, id) });
    return json(res, 200, { channel: channelForUser(ch, user.id) });
  }

  // ---- messages ----
  const msgMatch = urlPath.match(/^\/api\/messages\/(\d+)(\/.*)?$/);
  if (msgMatch) {
    const msg = q.messageById.get(Number(msgMatch[1]));
    if (!msg) return json(res, 404, { error: 'no such message' });
    const sub = msgMatch[2] || '';
    if (!requireMember(user, msg.channel_id)) return json(res, 403, { error: 'not a member' });

    if (method === 'PATCH' && sub === '') {
      if (msg.user_id !== user.id) return json(res, 403, { error: 'not your message' });
      const { content } = await readJson(req);
      q.updateMessage.run(String(content).slice(0, 8000), now(), msg.id);
      const updated = enrichMessage(q.messageById.get(msg.id));
      broadcast('message.updated', { message: updated }, msg.channel_id);
      return json(res, 200, { message: updated });
    }
    if (method === 'DELETE' && sub === '') {
      if (msg.user_id !== user.id && !user.is_admin) return json(res, 403, { error: 'not your message' });
      q.softDelete.run(msg.id);
      broadcast('message.deleted', { messageId: msg.id, channelId: msg.channel_id, parentId: msg.parent_id }, msg.channel_id);
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && sub === '/reactions') {
      const { emoji, remove } = await readJson(req);
      if (!emoji || String(emoji).length > 16) return json(res, 400, { error: 'bad emoji' });
      if (remove) q.removeReaction.run(msg.id, user.id, emoji);
      else q.addReaction.run(msg.id, user.id, emoji, now());
      const updated = enrichMessage(q.messageById.get(msg.id));
      broadcast('message.updated', { message: updated }, msg.channel_id);
      if (!remove) mods.runHook('reaction', { message: updated, emoji, user: publicUser(user) });
      return json(res, 200, { message: updated });
    }
    if (method === 'POST' && sub === '/pin') {
      const { remove } = await readJson(req);
      if (remove) q.removePin.run(msg.channel_id, msg.id);
      else q.addPin.run(msg.channel_id, msg.id, user.id, now());
      const updated = enrichMessage(q.messageById.get(msg.id));
      broadcast('message.updated', { message: updated }, msg.channel_id);
      return json(res, 200, { message: updated });
    }
    if (method === 'GET' && sub === '/thread') {
      return json(res, 200, { parent: enrichMessage(msg), replies: q.threadMessages.all(msg.id).map(enrichMessage) });
    }
  }

  // ---- search ----
  if (method === 'GET' && urlPath === '/api/search') {
    const term = (query.get('q') || '').trim();
    if (!term) return json(res, 200, { results: [] });
    let rows = [];
    try { rows = q.search.all(term.replace(/['"]/g, '') + '*'); } catch { rows = []; }
    const visible = rows.filter(m => requireMember(user, m.channel_id) || q.channelById.get(m.channel_id)?.kind === 'public');
    return json(res, 200, { results: visible.slice(0, 30).map(enrichMessage) });
  }

  // ---- uploads ----
  if (method === 'POST' && urlPath === '/api/upload') {
    const name = decodeURIComponent(req.headers['x-filename'] || 'file');
    const mime = req.headers['content-type'] || 'application/octet-stream';
    const body = await readBody(req, MAX_UPLOAD);
    const diskName = crypto.randomBytes(8).toString('hex') + path.extname(name).toLowerCase().slice(0, 10);
    fs.writeFileSync(path.join(UPLOADS_DIR, diskName), body);
    const info = q.insertFile.run(user.id, name.slice(0, 120), mime, body.length, diskName, now());
    return json(res, 200, { file: { id: info.lastInsertRowid, name, mime, size: body.length, url: `/uploads/${diskName}` } });
  }

  // ---- mods: manifest + studio ----
  if (method === 'GET' && urlPath === '/api/mods') {
    return json(res, 200, { mods: mods.clientManifest(), commands: mods.commandList() });
  }
  const studioMatch = urlPath.match(/^\/api\/studio\/mods(\/([^/]+))?(\/file)?$/);
  if (studioMatch) {
    if (!user.is_admin) return json(res, 403, { error: 'Mod Studio is admin-only.' });
    const dirName = studioMatch[2] ? decodeURIComponent(studioMatch[2]) : null;
    if (method === 'GET' && !dirName) {
      const list = [...mods.mods.values()].map(r => ({ ...r.manifest, dirName: r.dirName, error: r.error, files: mods.listFiles(r.dirName) }));
      return json(res, 200, { mods: list });
    }
    if (method === 'POST' && !dirName) {
      const { name, template } = await readJson(req);
      const dir = String(name || '').toLowerCase().trim().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
      if (!dir) return json(res, 400, { error: 'bad name' });
      mods.createMod(dir, { name: dir, description: 'A new Patchbay mod', server: 'server.js', client: 'client.js', styles: 'style.css' });
      mods.writeFile(dir, 'server.js', MOD_TEMPLATE_SERVER(dir));
      mods.writeFile(dir, 'client.js', MOD_TEMPLATE_CLIENT(dir));
      mods.writeFile(dir, 'style.css', `/* ${dir} styles — scoped by your own class names */\n`);
      return json(res, 200, { ok: true, dirName: dir });
    }
    if (method === 'GET' && dirName && studioMatch[3]) {
      try { return json(res, 200, { content: mods.readFile(dirName, query.get('path')) }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (method === 'PUT' && dirName && studioMatch[3]) {
      const { path: filePath, content } = await readJson(req);
      try { mods.writeFile(dirName, filePath, content); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (method === 'DELETE' && dirName) {
      try { mods.deleteMod(dirName); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
  }

  // ---- mod-registered HTTP routes ----
  const modRoute = mods.matchHttp(method, urlPath);
  if (modRoute) {
    let body = {};
    try { body = method === 'GET' ? {} : await readJson(req); } catch {}
    try {
      const result = await modRoute.fn({ user: publicUser(user), body, query: Object.fromEntries(query) });
      return json(res, 200, result ?? { ok: true });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  return json(res, 404, { error: 'no such endpoint' });
}

// ---------------------------------------------------------------- mod templates (used by Mod Studio "new mod")
const MOD_TEMPLATE_SERVER = (name) => `// ${name} — server side. Runs in Node with full access to the Patchbay mod API.
export default function (api) {
  api.command('${name}', { description: 'Say hello from ${name}', usage: '/${name}' }, async (ctx, args) => {
    const bot = api.bot('${name[0].toUpperCase() + name.slice(1)}Bot');
    await bot.post(ctx.channelId, \`👋 Hello from the *${name}* mod! You said: \${args || '(nothing)'}\`);
  });
}
`;
const MOD_TEMPLATE_CLIENT = (name) => `// ${name} — client side. Runs in the browser. \`mod\` is your Patchbay client API.
export default function (mod) {
  mod.log('${name} client loaded');
  // Examples:
  // mod.registerMessageType('${name}', (el, message) => { el.textContent = '...' });
  // mod.on('someEvent', payload => { ... });          // events from api.broadcast() server-side
  // mod.addComposerAction({ icon: 'bolt', title: '${name}', onClick: ctx => { ... } });
  //   icon: a Bay-icon name (see public/icons.js) or any string/emoji
}
`;

// ---------------------------------------------------------------- HTTP server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const urlPath = decodeURIComponent(url.pathname);
  try {
    if (urlPath.startsWith('/api/')) return await handleApi(req, res, urlPath, url.searchParams);

    if (urlPath.startsWith('/uploads/')) {
      const diskName = urlPath.slice('/uploads/'.length);
      if (!/^[a-f0-9]+(\.[a-z0-9]+)?$/.test(diskName)) return json(res, 404, { error: 'not found' });
      const row = db.prepare('SELECT * FROM files WHERE disk_name = ?').get(diskName);
      return serveFile(res, path.join(UPLOADS_DIR, diskName), row?.name);
    }
    if (urlPath.startsWith('/mods-assets/')) {
      const rel = urlPath.slice('/mods-assets/'.length);
      const p = path.join(MODS_DIR, rel);
      if (!mods.safeDir(p)) return json(res, 404, { error: 'not found' });
      res.setHeader('Cache-Control', 'no-cache');
      return serveFile(res, p);
    }
    // static
    let p = path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath);
    if (!path.resolve(p).startsWith(PUBLIC_DIR)) return json(res, 404, { error: 'not found' });
    if (!fs.existsSync(p)) p = path.join(PUBLIC_DIR, 'index.html');
    return serveFile(res, p);
  } catch (e) {
    log('ERR', req.method, urlPath, e.message);
    if (!res.headersSent) json(res, 500, { error: e.message });
  }
});

// ---------------------------------------------------------------- WebSocket
server.on('upgrade', (req, socket, head) => {
  const user = sessionUser(req);
  if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const wasOffline = ![...sockets.values()].some(m => m.userId === user.id);
    sockets.set(ws, { userId: user.id });
    if (wasOffline) broadcast('presence', { userId: user.id, online: true });

    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.t === 'typing') {
        if (requireMember(user, msg.channelId)) broadcast('typing', { channelId: msg.channelId, userId: user.id, threadId: msg.threadId || null }, msg.channelId);
      } else if (msg.t === 'mod.event') {
        // client mod -> server mod. Server mods listen with api.on('client:<type>', fn).
        mods.runHook(`client:${msg.type}`, msg.payload, { user: publicUser(user), mod: msg.mod });
      } else if (msg.t === 'ping') {
        ws.send('{"event":"pong"}');
      }
    });
    ws.on('close', () => {
      sockets.delete(ws);
      const stillOn = [...sockets.values()].some(m => m.userId === user.id);
      if (!stillOn) broadcast('presence', { userId: user.id, online: false });
    });
  });
});

// ---------------------------------------------------------------- seed + start
function seed() {
  if (!q.channelByName.get('general')) {
    const g = q.insertChannel.run('general', 'Company-wide announcements and chatter', 'public', null, now());
    q.insertChannel.run('random', 'Anything goes', 'public', null, now());
    log('seeded #general and #random');
  }
}

seed();
await mods.loadAll();
server.listen(PORT, () => log(`⚡ Patchbay listening on http://localhost:${PORT} — mods dir: ${MODS_DIR}`));
