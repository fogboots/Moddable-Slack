// confetti — server half. Fires a channel-wide confetti event on 🎉 reactions or /celebrate.
export default function (api) {
  api.on('reaction', ({ message, emoji }) => {
    if (emoji === '🎉' || emoji === '🥳') {
      api.broadcast('boom', { intensity: 1 }, message.channel_id);
    }
  });

  api.command('celebrate', {
    description: 'Rain confetti on the whole channel',
    usage: '/celebrate [message]',
  }, async (ctx, args) => {
    if (args.trim()) {
      await ctx.post({ content: `🎉 ${args.trim()}` });
    }
    api.broadcast('boom', { intensity: 2 }, ctx.channelId);
  });
}

