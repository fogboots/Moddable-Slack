// Patchbay mod loader — scans mods/, loads server entries, exposes the Mod API,
// watches for file changes and hot-reloads.
//
// A mod is a folder under mods/ with a mod.json:
//   { "name": "polls", "description": "...", "server": "server.js",
//     "client": "client.js", "styles": "style.css" }
// All entry fields are optional — a mod can be pure CSS (a theme), pure client,
// pure server, or all three.

import fs from 'fs';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';
import { db, q, now } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MODS_DIR = path.join(__dirname, '..', 'mods');

export class ModLoader {
  /**
   * @param {object} core — capabilities injected by server.js:
   *   createMessage({channelId, userId, parentId, type, content, payload}) -> full message
   *   updateMessagePayload(messageId, payload) -> rebroadcasts message.updated
   *   ensureBot(name) -> bot user row
   *   broadcast(event, payload, channelId?) -> push WS event
   *   sendToUser(userId, event, payload)
   *   getChannelByName(name), log(...)
   */
  constructor(core) {
    this.core = core;
    this.mods = new Map();        // name -> { manifest, dir, api, disposers, error }
    this.commands = new Map();    // command name -> { mod, description, usage, handler }
    this.hooks = new Map();       // event -> [{ mod, fn }]
    this.httpRoutes = [];         // { mod, method, pattern, fn }
    this.watchTimer = null;
  }

  async loadAll() {
    fs.mkdirSync(MODS_DIR, { recursive: true });
    for (const entry of fs.readdirSync(MODS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) await this.loadMod(entry.name);
    }
    this.watch();
  }

  async loadMod(dirName) {
    const dir = path.join(MODS_DIR, dirName);
    const manifestPath = path.join(dir, 'mod.json');
    if (!fs.existsSync(manifestPath)) return;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      this.mods.set(dirName, { manifest: { name: dirName }, dir, error: `mod.json parse error: ${e.message}` });
      return;
    }
    const name = manifest.name || dirName;
    this.unloadMod(name);

    const record = { manifest: { ...manifest, name }, dir, dirName, disposers: [], error: null };
    this.mods.set(name, record);

    if (manifest.enabled === false) return;

    if (manifest.server) {
      try {
        const url = pathToFileURL(path.join(dir, manifest.server)).href + '?v=' + Date.now();
        const module = await import(url);
        const setup = module.default;
        if (typeof setup === 'function') {
          const api = this.makeApi(name, record);
          await setup(api);
        }
      } catch (e) {
        record.error = e.stack || String(e);
        this.core.log(`[mod:${name}] load error:`, e.message);
      }
    }
    this.core.log(`[mods] loaded ${name}${record.error ? ' (with errors)' : ''}`);
  }

  unloadMod(name) {
    const old = this.mods.get(name);
    if (!old) return;
    for (const d of old.disposers || []) { try { d(); } catch {} }
    for (const [cmd, info] of this.commands) if (info.mod === name) this.commands.delete(cmd);
    for (const [event, list] of this.hooks) this.hooks.set(event, list.filter(h => h.mod !== name));
    this.httpRoutes = this.httpRoutes.filter(r => r.mod !== name);
    this.mods.delete(name);
  }

  // The server-side Mod API — everything a mod's server.js gets to play with.
  makeApi(modName, record) {
    const core = this.core;
    const self = this;
    return {
      name: modName,
      log: (...args) => core.log(`[mod:${modName}]`, ...args),

      /** Register a slash command: api.command('poll', {description, usage}, handler(ctx, argString)) */
      command(cmd, opts, handler) {
        if (typeof opts === 'function') { handler = opts; opts = {}; }
        self.commands.set(cmd.toLowerCase(), { mod: modName, description: opts.description || '', usage: opts.usage || `/${cmd}`, handler });
      },

      /** Hook lifecycle events: 'message' | 'message:before' | 'reaction' | 'channel:join' | 'user:new' */
      on(event, fn) {
        if (!self.hooks.has(event)) self.hooks.set(event, []);
        self.hooks.get(event).push({ mod: modName, fn });
      },

      /** Get/create a bot identity this mod can post as. Returns { id, post(channelId, content, extra) } */
      bot(displayName) {
        const user = core.ensureBot(displayName);
        return {
          id: user.id,
          user,
          post: (channelId, content, extra = {}) =>
            core.createMessage({
              channelId, userId: user.id, content: content || '',
              parentId: extra.parentId || null,
              type: extra.type || 'text',
              payload: extra.payload || null,
            }),
        };
      },

      /** Post as a real user (used by command handlers to post on behalf of the invoker). */
      post: ({ channelId, userId, content = '', type = 'text', payload = null, parentId = null }) =>
        core.createMessage({ channelId, userId, content, type, payload, parentId }),

      /** Update a mod-typed message's payload (e.g. poll votes) and push to clients. */
      updatePayload: (messageId, payload) => core.updateMessagePayload(messageId, payload),
      getMessage: (id) => q.messageById.get(id),

      /** Namespaced persistent key-value store. Values are JSON round-tripped. */
      kv: {
        get(key, fallback = null) {
          const row = q.kvGet.get(modName, key);
          return row ? JSON.parse(row.value) : fallback;
        },
        set(key, value) { q.kvSet.run(modName, key, JSON.stringify(value)); },
        del(key) { q.kvDel.run(modName, key); },
        all() {
          const out = {};
          for (const row of q.kvList.all(modName)) out[row.key] = JSON.parse(row.value);
          return out;
        },
      },

      /** Raw db escape hatch for power mods (read-only recommended). */
      db,

      /** Register an HTTP endpoint at /api/mods/<modname><path>. Handler gets (req, res, ctx). */
      http(method, routePath, fn) {
        self.httpRoutes.push({ mod: modName, method: method.toUpperCase(), path: `/api/mods/${modName}${routePath}`, fn });
      },

      /** Push a realtime event to clients. Client mods receive it via mod.on(type, fn). */
      broadcast: (type, payload, channelId = null) =>
        core.broadcast('mod.event', { mod: modName, type, payload }, channelId),
      sendToUser: (userId, type, payload) =>
        core.sendToUser(userId, 'mod.event', { mod: modName, type, payload }),

      /** Run fn every ms milliseconds (auto-cleaned on reload). */
      every(ms, fn) {
        const t = setInterval(fn, ms);
        record.disposers.push(() => clearInterval(t));
        return t;
      },

      users: () => q.allUsers.all(),
      getChannelByName: (name) => core.getChannelByName(name),
      channels: () => q.publicChannels.all(),
    };
  }

  async runHook(event, ...args) {
    for (const { mod, fn } of this.hooks.get(event) || []) {
      try { await fn(...args); }
      catch (e) { this.core.log(`[mod:${mod}] ${event} hook error:`, e.message); }
    }
  }

  /** For 'message:before' — hooks may mutate or veto. Returns false if vetoed. */
  async runFilterHook(event, payload) {
    for (const { mod, fn } of this.hooks.get(event) || []) {
      try {
        const result = await fn(payload);
        if (result === false) return false;
      } catch (e) { this.core.log(`[mod:${mod}] ${event} hook error:`, e.message); }
    }
    return true;
  }

  matchHttp(method, urlPath) {
    return this.httpRoutes.find(r => r.method === method && r.path === urlPath);
  }

  /** Manifest sent to clients: which mods exist, their client/style asset URLs. */
  clientManifest() {
    const out = [];
    for (const [name, rec] of this.mods) {
      const m = rec.manifest;
      out.push({
        name,
        description: m.description || '',
        enabled: m.enabled !== false,
        error: rec.error ? String(rec.error).split('\n')[0] : null,
        client: m.client && m.enabled !== false ? `/mods-assets/${rec.dirName}/${m.client}` : null,
        styles: m.styles && m.enabled !== false ? `/mods-assets/${rec.dirName}/${m.styles}` : null,
      });
    }
    return out;
  }

  commandList() {
    return [...this.commands.entries()].map(([cmd, c]) => ({ command: cmd, mod: c.mod, description: c.description, usage: c.usage }));
  }

  // ---- Mod Studio (in-app editing) ----
  listFiles(dirName) {
    const dir = path.join(MODS_DIR, dirName);
    if (!this.safeDir(dir)) return [];
    const walk = (d, prefix = '') => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => {
      if (e.name.startsWith('.')) return [];
      if (e.isDirectory()) return walk(path.join(d, e.name), prefix + e.name + '/');
      return [prefix + e.name];
    });
    return walk(dir);
  }
  readFile(dirName, file) {
    const p = path.join(MODS_DIR, dirName, file);
    if (!this.safeDir(p)) throw new Error('bad path');
    return fs.readFileSync(p, 'utf8');
  }
  writeFile(dirName, file, content) {
    const p = path.join(MODS_DIR, dirName, file);
    if (!this.safeDir(p)) throw new Error('bad path');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  createMod(dirName, manifest) {
    const p = path.join(MODS_DIR, dirName);
    if (!this.safeDir(p)) throw new Error('bad path');
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'mod.json'), JSON.stringify(manifest, null, 2));
  }
  deleteMod(dirName) {
    const p = path.join(MODS_DIR, dirName);
    if (!this.safeDir(p) || p === MODS_DIR) throw new Error('bad path');
    const rec = [...this.mods.values()].find(r => r.dirName === dirName);
    if (rec) this.unloadMod(rec.manifest.name);
    fs.rmSync(p, { recursive: true, force: true });
  }
  safeDir(p) {
    const resolved = path.resolve(p);
    return resolved.startsWith(path.resolve(MODS_DIR));
  }

  watch() {
    try {
      fs.watch(MODS_DIR, { recursive: true }, () => {
        clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => this.reloadAll(), 400);
      });
    } catch (e) {
      this.core.log('[mods] watch unavailable:', e.message);
    }
  }

  async reloadAll() {
    this.core.log('[mods] change detected — reloading all mods');
    for (const name of [...this.mods.keys()]) this.unloadMod(name);
    for (const entry of fs.readdirSync(MODS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) await this.loadMod(entry.name);
    }
    this.core.broadcast('mods.reloaded', { mods: this.clientManifest(), commands: this.commandList() });
  }
}
