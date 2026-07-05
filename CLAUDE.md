# Patchbay — the moddable Slack

Self-hosted team chat. Node + SQLite + WebSockets, zero build step. Run with `npm start` (port 4880).

**Most tasks in this repo are "write a mod".** Mods live in `mods/<name>/` and hot-reload on save — never restart the server or touch core files (`server.js`, `lib/`, `public/`) to add a feature. If a mod can't do it, extend the mod API in `lib/modloader.js` + `public/app.js` (bottom), then write the mod.

## Anatomy of a mod

```
mods/mymod/
  mod.json     — manifest (required)
  server.js    — Node side (optional)
  client.js    — browser side (optional)
  style.css    — styles, loaded globally (optional)
```

`mod.json`:
```json
{ "name": "mymod", "description": "…", "server": "server.js", "client": "client.js", "styles": "style.css", "enabled": true }
```

Saving any file under `mods/` hot-reloads all mods and refreshes every connected client automatically.

## Server API (`server.js` default-exports `function (api) {}`)

```js
export default function (api) {
  // Slash commands — ctx = { user, channel, channelId, args, ephemeral(text), post(contentOrOpts) }
  api.command('remind', { description: '…', usage: '/remind me in 10m …' }, async (ctx, args) => {});

  // Lifecycle hooks
  api.on('message', (msg, { channel, user }) => {});       // after every message
  api.on('message:before', (draft) => { /* mutate draft or return false to veto */ });
  api.on('reaction', ({ message, emoji, user }) => {});
  api.on('user:new', (user) => {});
  api.on('channel:join', (info) => {});

  // Events from this mod's client half: mod.send('vote', payload) → here
  api.on('client:vote', (payload, { user }) => {});

  // Bots — persistent bot identity that can post
  const bot = api.bot('ReminderBot');
  await bot.post(channelId, 'text', { parentId, type, payload });

  // Custom message types: post type+payload, render it in client.js
  await bot.post(channelId, '', { type: 'poll', payload: { … } });
  api.updatePayload(messageId, newPayload);   // live-updates the message for everyone
  api.getMessage(id);                          // raw row (payload is a JSON string)

  api.post({ channelId, userId, content, type, payload, parentId }); // post as a real user

  // Persistence — namespaced JSON key-value store
  api.kv.set('key', anything); api.kv.get('key', fallback); api.kv.del('key'); api.kv.all();
  api.db; // raw better-sqlite3 escape hatch

  // Realtime push to this mod's client halves
  api.broadcast('type', payload, channelId /* optional: scope to channel members */);
  api.sendToUser(userId, 'type', payload);

  // HTTP endpoint at /api/mods/<modname>/path — handler gets ({ user, body, query })
  api.http('POST', '/vote', async ({ user, body }) => ({ ok: true }));

  api.every(60_000, fn);                       // interval, auto-cleared on reload
  api.users(); api.channels(); api.getChannelByName('general');
  api.log('…');
}
```

## Client API (`client.js` default-exports `function (mod) {}`)

```js
export default function (mod) {
  // Render custom message types (message.payload is already parsed JSON)
  mod.registerMessageType('poll', (el, message, helpers) => { el.append(…); });
  // helpers = { h, api, toast, esc, formatContent, avatarEl, userName, fmtTime, fmtDay }

  mod.onMessageRender((el, message) => {});    // decorate every message element

  // icon: a Bay-icon name from public/icons.js (search, bolt, plus, lock, users, flag,
  // smile, reply, trash, clip, file, send, message, radio, chart, sunset, bot, gear, …)
  // or any literal string/emoji. Prefer icon names — the UI is icon-based, not emoji-based.
  mod.addComposerAction({ icon: 'chart', title: '…', onClick: ({ input, channel }) => {} });
  mod.addHeaderAction({ icon: 'sunset', title: '…', onClick: ({ channel }) => {} });
  mod.addSidebarSection(() => domNode);
  mod.icon('bolt', 18);                        // returns an <svg> element for your own UI

  mod.on('type', payload => {});               // from api.broadcast()/sendToUser()
  mod.send('type', payload);                   // to api.on('client:type')

  mod.css('.my-class { … }');                  // or use style.css
  mod.h('div', { class: 'x', onclick }, …children); // DOM helper
  mod.api('/api/boot');                         // authed fetch (JSON in/out)
  mod.post('hello', { parentId });              // post to active channel as current user
  mod.me(); mod.users(); mod.channels(); mod.activeChannel();
  mod.toast('…'); mod.switchChannel(id); mod.openThread(messageId);
  mod.log('…');
}
```

## Theming

All colors/spacing are CSS custom properties (`--pb-bg`, `--pb-accent`, …) defined in `public/style.css` `:root`. A theme mod just overrides them (see `mods/synthwave/`).

## Conventions

- One vote per feature: study `mods/polls/` (full-stack interactive message), `mods/confetti/` (server hook → client effect), `mods/synthwave/` (pure theme) before writing a new mod.
- Prefix your CSS classes with the mod name; styles load globally.
- `api.kv` for state, not module-level variables (reloads wipe them).
- Timestamps are epoch milliseconds everywhere.
- Mod Studio (⚡ in the sidebar, admin-only) edits these same files in-app.
