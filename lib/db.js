// Patchbay database layer — better-sqlite3, synchronous, single file.
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'patchbay.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_color TEXT NOT NULL,
  status_emoji TEXT DEFAULT '',
  status_text TEXT DEFAULT '',
  title TEXT DEFAULT '',
  is_admin INTEGER DEFAULT 0,
  is_bot INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  topic TEXT DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'public',   -- public | private | dm
  created_by INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_members (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read INTEGER DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  parent_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'text',     -- text | system | or a mod-defined type
  content TEXT NOT NULL DEFAULT '',
  payload TEXT,                           -- JSON blob for mod message types / attachments
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);
CREATE TABLE IF NOT EXISTS reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE TABLE IF NOT EXISTS pins (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  pinned_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, message_id)
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  disk_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mod_kv (
  mod TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT,
  PRIMARY KEY (mod, key)
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content, content='messages', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
`);

export const now = () => Date.now();

const AVATAR_COLORS = ['#B8E63D', '#5EC8D8', '#E8A03D', '#D86A8A', '#9A7BD8', '#5ED89A', '#E8D53D', '#D8785E'];
export const pickColor = (seed) => AVATAR_COLORS[seed % AVATAR_COLORS.length];

// ---- prepared statement helpers ----
export const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  allUsers: db.prepare('SELECT id, username, display_name, avatar_color, status_emoji, status_text, title, is_admin, is_bot FROM users ORDER BY display_name'),
  insertUser: db.prepare(`INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, is_bot, created_at)
                          VALUES (@username, @password_hash, @display_name, @avatar_color, @is_admin, @is_bot, @created_at)`),
  insertSession: db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'),
  sessionByToken: db.prepare('SELECT s.*, u.id as uid FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),

  channelById: db.prepare('SELECT * FROM channels WHERE id = ?'),
  channelByName: db.prepare("SELECT * FROM channels WHERE name = ? AND kind != 'dm'"),
  publicChannels: db.prepare("SELECT * FROM channels WHERE kind = 'public' ORDER BY name"),
  insertChannel: db.prepare('INSERT INTO channels (name, topic, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?)'),
  memberChannels: db.prepare(`SELECT c.*, m.last_read FROM channels c JOIN channel_members m ON m.channel_id = c.id WHERE m.user_id = ?`),
  members: db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?'),
  isMember: db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?'),
  addMember: db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at, last_read) VALUES (?, ?, ?, ?)'),
  removeMember: db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?'),
  setLastRead: db.prepare('UPDATE channel_members SET last_read = ? WHERE channel_id = ? AND user_id = ?'),
  setTopic: db.prepare('UPDATE channels SET topic = ? WHERE id = ?'),

  insertMessage: db.prepare(`INSERT INTO messages (channel_id, user_id, parent_id, type, content, payload, created_at)
                             VALUES (@channel_id, @user_id, @parent_id, @type, @content, @payload, @created_at)`),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  updateMessage: db.prepare('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?'),
  updatePayload: db.prepare('UPDATE messages SET payload = ? WHERE id = ?'),
  softDelete: db.prepare("UPDATE messages SET deleted = 1, content = '', payload = NULL WHERE id = ?"),
  channelMessages: db.prepare(`SELECT * FROM messages WHERE channel_id = ? AND parent_id IS NULL AND id < ? ORDER BY id DESC LIMIT ?`),
  threadMessages: db.prepare('SELECT * FROM messages WHERE parent_id = ? ORDER BY id ASC'),
  threadMeta: db.prepare(`SELECT COUNT(*) as count, MAX(created_at) as last_at FROM messages WHERE parent_id = ? AND deleted = 0`),
  threadRepliers: db.prepare('SELECT DISTINCT user_id FROM messages WHERE parent_id = ? AND deleted = 0 LIMIT 5'),
  unreadCount: db.prepare(`SELECT COUNT(*) as n FROM messages WHERE channel_id = ? AND parent_id IS NULL AND deleted = 0 AND created_at > ? AND user_id != ?`),

  reactionsFor: db.prepare('SELECT emoji, user_id FROM reactions WHERE message_id = ? ORDER BY created_at'),
  addReaction: db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)'),
  removeReaction: db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'),

  addPin: db.prepare('INSERT OR IGNORE INTO pins (channel_id, message_id, pinned_by, created_at) VALUES (?, ?, ?, ?)'),
  removePin: db.prepare('DELETE FROM pins WHERE channel_id = ? AND message_id = ?'),
  pinsFor: db.prepare('SELECT message_id FROM pins WHERE channel_id = ? ORDER BY created_at DESC'),
  isPinned: db.prepare('SELECT 1 FROM pins WHERE channel_id = ? AND message_id = ?'),

  insertFile: db.prepare('INSERT INTO files (user_id, name, mime, size, disk_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  fileById: db.prepare('SELECT * FROM files WHERE id = ?'),

  search: db.prepare(`SELECT m.* FROM messages_fts f JOIN messages m ON m.id = f.rowid
                      WHERE messages_fts MATCH ? AND m.deleted = 0 ORDER BY m.id DESC LIMIT 50`),

  kvGet: db.prepare('SELECT value FROM mod_kv WHERE mod = ? AND key = ?'),
  kvSet: db.prepare('INSERT INTO mod_kv (mod, key, value) VALUES (?, ?, ?) ON CONFLICT(mod, key) DO UPDATE SET value = excluded.value'),
  kvDel: db.prepare('DELETE FROM mod_kv WHERE mod = ? AND key = ?'),
  kvList: db.prepare('SELECT key, value FROM mod_kv WHERE mod = ?'),

  dmChannelFor: db.prepare(`
    SELECT c.id FROM channels c WHERE c.kind = 'dm' AND
      (SELECT COUNT(*) FROM channel_members m WHERE m.channel_id = c.id) = @count AND
      NOT EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id NOT IN (SELECT value FROM json_each(@ids))) AND
      NOT EXISTS (SELECT 1 FROM json_each(@ids) j WHERE j.value NOT IN (SELECT user_id FROM channel_members m WHERE m.channel_id = c.id))
  `),
};
