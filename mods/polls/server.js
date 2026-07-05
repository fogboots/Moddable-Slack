// polls — server half. Creates poll messages, tallies votes sent from the client half.
export default function (api) {
  const bot = () => api.bot('Pollster');

  api.command('poll', {
    description: 'Start a live poll',
    usage: '/poll "Question" "Option A" "Option B" …',
  }, async (ctx, args) => {
    // Accept: quoted parts, or segments split by "/" or "|"
    let parts = [...args.matchAll(/"([^"]+)"/g)].map(m => m[1].trim()).filter(Boolean);
    if (parts.length < 3) parts = args.split(/[|/]/).map(s => s.trim()).filter(Boolean);
    if (parts.length < 3) {
      return ctx.ephemeral('Usage: `/poll "Question" "Option A" "Option B"` (or separate with `|`). Need a question + at least 2 options.');
    }
    const [question, ...options] = parts;
    await bot().post(ctx.channelId, '', {
      type: 'poll',
      payload: {
        question,
        options: options.slice(0, 10).map(text => ({ text, votes: [] })),
        creator: ctx.user.id,
        closed: false,
      },
    });
  });

  // client half sends: mod.send('vote', { messageId, optionIndex })
  api.on('client:vote', (payload, ctx) => {
    const msg = api.getMessage(payload.messageId);
    if (!msg || msg.type !== 'poll') return;
    const p = JSON.parse(msg.payload);
    if (p.closed) return;
    const idx = Number(payload.optionIndex);
    if (!p.options[idx]) return;
    const uid = ctx.user.id;
    const already = p.options[idx].votes.includes(uid);
    for (const opt of p.options) opt.votes = opt.votes.filter(v => v !== uid); // one vote per person
    if (!already) p.options[idx].votes.push(uid);
    api.updatePayload(msg.id, p);
  });

  api.on('client:close', (payload, ctx) => {
    const msg = api.getMessage(payload.messageId);
    if (!msg || msg.type !== 'poll') return;
    const p = JSON.parse(msg.payload);
    if (p.creator !== ctx.user.id && !ctx.user.is_admin) return;
    p.closed = true;
    api.updatePayload(msg.id, p);
  });
}
