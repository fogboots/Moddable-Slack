# ⚡ Patchbay — the moddable Slack

A full-featured, self-hosted team chat where **every workspace can vibe-code its own features**. Mods are plain JS folders that hot-reload while the app is running — no build step, no restart, no SDK to install.

## Run it

```bash
npm install
npm start          # http://localhost:4880
```

The **first account registered becomes admin** (gets Mod Studio access). `#general` and `#random` are created automatically.

## What's in the box (Slack parity)

- Public & private channels, browse/join/leave/invite, topics
- DMs and group DMs (up to 9 people)
- Threads with reply counts and participant avatars
- Emoji reactions, message editing, deleting, pinning
- @mentions (+ `@channel`/`@here`) with highlights and desktop notifications
- Unread badges, "new" divider, full-text search (SQLite FTS5)
- File & image uploads (drag-paste too), presence dots, typing indicators
- Profiles with custom status, quick switcher (⌘K), search (⌘⇧F)
- Slash commands: `/topic`, `/me`, `/shrug`, `/tableflip` + whatever mods add

## What makes it Patchbay: mods

A mod is a folder in `mods/`:

```
mods/standup/
  mod.json      { "name": "standup", "server": "server.js", "client": "client.js", "styles": "style.css" }
  server.js     Node side: slash commands, bots, hooks, storage, HTTP routes, realtime events
  client.js     Browser side: custom message types, UI buttons, panels, effects
  style.css     Styles (can retheme the whole app via CSS tokens)
```

**Save a file → every client hot-reloads.** Three ways to build mods:

1. **Mod Studio** — the ⚡ button in the app. In-app code editor, admin-only.
2. **Your editor** — just edit files in `mods/`.
3. **Vibe-code it** — open this repo in Claude Code and say "make a mod that…". The whole mod API is documented in `CLAUDE.md`, so the agent knows exactly what to do.

### Bundled example mods

| Mod | Shows off |
|---|---|
| `polls` | `/poll "Q" "A" "B"` — interactive custom message type, live vote updates, client↔server events |
| `confetti` | React 🎉 or `/celebrate` — server hooks triggering channel-wide client effects |
| `synthwave` | 🌆 header toggle — retheming the entire app by overriding CSS design tokens |

### Mod API in 20 seconds

```js
// mods/kudos/server.js
export default function (api) {
  api.command('kudos', { description: 'Give someone kudos' }, async (ctx, args) => {
    const count = api.kv.get('total', 0) + 1;
    api.kv.set('total', count);
    await api.bot('KudosBot').post(ctx.channelId, `🏆 ${args} — kudos #${count}!`);
  });
}
```

That's a working feature. Full reference: [`CLAUDE.md`](./CLAUDE.md).

## Stack

Node 18+, `better-sqlite3`, `ws`. Everything else is hand-rolled vanilla JS — the entire client is one file (`public/app.js`) with no framework, which is exactly why mods can reach into anything.

Data lives in `data/` (SQLite + uploads). Back that folder up and you've backed up the workspace.
