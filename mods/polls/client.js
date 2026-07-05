// polls — client half. Renders the interactive poll card for messages with type 'poll'.
export default function (mod) {
  mod.registerMessageType('poll', (el, message, helpers) => {
    const { h, userName, icon } = helpers;
    const p = message.payload;
    const me = mod.me();
    const total = p.options.reduce((a, o) => a + o.votes.length, 0);
    const leader = Math.max(...p.options.map(o => o.votes.length), 1);

    el.append(h('div', { class: 'poll-card' },
      h('div', { class: 'poll-q' }, icon('chart', 16), ' ', p.question, p.closed ? h('span', { class: 'poll-closed-tag' }, 'closed') : null),
      ...p.options.map((opt, i) => {
        const mine = opt.votes.includes(me.id);
        const pct = total ? Math.round((opt.votes.length / total) * 100) : 0;
        return h('button', {
          class: `poll-opt ${mine ? 'mine' : ''} ${p.closed && opt.votes.length === leader && total ? 'winner' : ''}`,
          disabled: p.closed,
          title: opt.votes.map(userName).join(', '),
          onclick: () => mod.send('vote', { messageId: message.id, optionIndex: i }),
        },
          h('span', { class: 'poll-bar', style: `width:${pct}%` }),
          h('span', { class: 'poll-opt-text' }, mine ? '● ' : '', opt.text),
          h('span', { class: 'poll-count' }, `${opt.votes.length} · ${pct}%`),
        );
      }),
      h('div', { class: 'poll-foot' },
        `${total} vote${total === 1 ? '' : 's'}`,
        (p.creator === me.id || me.is_admin) && !p.closed
          ? h('button', { class: 'poll-close-btn', onclick: () => mod.send('close', { messageId: message.id }) }, 'close poll')
          : null,
      ),
    ));
  });
}
