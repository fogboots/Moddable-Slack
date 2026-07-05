// confetti — client half. Pure-DOM confetti burst, no canvas, no deps.
export default function (mod) {
  const COLORS = ['#B8E63D', '#5EC8D8', '#E8A03D', '#D86A8A', '#9A7BD8', '#E8D53D'];

  function boom(intensity = 1) {
    const n = 60 * intensity;
    for (let i = 0; i < n; i++) {
      const p = document.createElement('div');
      p.className = 'confetti-bit';
      const size = 6 + Math.random() * 7;
      p.style.cssText = `
        left:${Math.random() * 100}vw;
        width:${size}px; height:${size * (0.4 + Math.random())}px;
        background:${COLORS[i % COLORS.length]};
        animation-duration:${2 + Math.random() * 2.5}s;
        animation-delay:${Math.random() * 0.7}s;
        --drift:${(Math.random() - 0.5) * 40}vw;
        --spin:${Math.random() > 0.5 ? '' : '-'}${540 + Math.random() * 540}deg;
      `;
      document.body.append(p);
      p.addEventListener('animationend', () => p.remove());
    }
  }

  mod.on('boom', (payload) => boom(payload?.intensity || 1));
}
