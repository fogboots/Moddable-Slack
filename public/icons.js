// Bay Icons — Patchbay's own icon family. Stroke-based, round caps, with a
// recurring "patch point" dot motif (the filled center of a jack socket).
// Usage: icon('search', 18) -> <svg> element. Mods get this via mod.icon().

const DOT = (x, y, r = 1.5) => `<circle cx="${x}" cy="${y}" r="${r}" fill="currentColor" stroke="none"/>`;

export const ICONS = {
  // a scope: magnifier with a patch point in the lens
  search: `<circle cx="10.5" cy="10.5" r="6.2"/><path d="M15.3 15.3 20.5 20.5"/>${DOT(10.5, 10.5)}`,
  bolt: `<path d="M13 2.5 5.5 13.5h5.5l-1.5 8L18 10.5h-5.5z"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  x: `<path d="M6 6l12 12M18 6 6 18"/>`,
  check: `<path d="M5 13l4.5 4.5L19 7"/>`,
  // channel list: patch points feeding lines
  list: `${DOT(5, 6)}${DOT(5, 12)}${DOT(5, 18)}<path d="M9.5 6H20M9.5 12H20M9.5 18H20"/>`,
  lock: `<rect x="5" y="10.5" width="14" height="9.5" rx="2.2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>${DOT(12, 15.3)}`,
  pencil: `<path d="M4.5 19.5l.9-3.9L16.6 4.4a2.05 2.05 0 0 1 2.9 2.9L8.4 18.5l-3.9 1z"/><path d="M14.5 6.5l2.9 2.9"/>`,
  power: `<path d="M12 2.8v8.4"/><path d="M6.6 6.4a8 8 0 1 0 10.8 0"/>`,
  users: `<circle cx="9" cy="8.2" r="3.6"/><path d="M3 20c.6-3.6 3-5.6 6-5.6s5.4 2 6 5.6"/><path d="M15.3 5a3.6 3.6 0 0 1 0 6.5"/><path d="M17.3 14.6c2.1.8 3.4 2.7 3.7 5.4"/>`,
  flag: `<path d="M6 21.5V3.5"/><path d="M6 4.5h11.5l-2.2 3.75 2.2 3.75H6"/>`,
  exit: `<path d="M14.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6.5a2 2 0 0 0 2-2v-2.5"/><path d="M9.5 12H20.5M17.5 8.5 21 12l-3.5 3.5"/>`,
  smile: `<circle cx="12" cy="12" r="8.6"/>${DOT(9.3, 9.8, 1.25)}${DOT(14.7, 9.8, 1.25)}<path d="M8.4 14.3c1 1.6 2.3 2.4 3.6 2.4s2.6-.8 3.6-2.4"/>`,
  reply: `<path d="M7 4.5v6.5a4 4 0 0 0 4 4h9.5"/><path d="M16.5 11 20.5 15l-4 4"/>`,
  trash: `<path d="M4.5 7h15"/><path d="M9.5 7V4.8h5V7"/><path d="M6.6 7l.8 13.2h9.2L17.4 7"/><path d="M10.2 11v5.5M13.8 11v5.5"/>`,
  clip: `<path d="M8.2 12.3l6.3-6.3a3.4 3.4 0 0 1 4.8 4.8l-9.2 9.2a5.4 5.4 0 0 1-7.6-7.6L11 4"/>`,
  file: `<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>${DOT(12, 15)}`,
  send: `<path d="M20.5 3.5 3.5 10.8l6.6 2.6L12.7 20z"/><path d="M20.5 3.5 10.1 13.4"/>`,
  message: `<path d="M21 11.6a8.6 8.6 0 0 1-8.6 8.6c-1.5 0-2.9-.4-4.2-1L3 20.2l1-5.1A8.6 8.6 0 1 1 21 11.6z"/>${DOT(8.4, 11.6, 1.2)}${DOT(12.4, 11.6, 1.2)}${DOT(16.4, 11.6, 1.2)}`,
  // broadcast: a patch point radiating — Patchbay's "empty channel" mark
  radio: `${DOT(12, 12, 1.7)}<path d="M8.6 15.4a4.8 4.8 0 0 1 0-6.8M15.4 8.6a4.8 4.8 0 0 1 0 6.8"/><path d="M6 18a8.5 8.5 0 0 1 0-12M18 6a8.5 8.5 0 0 1 0 12"/>`,
  chart: `<path d="M4 20.5h16.5"/><path d="M7.5 16.5v-5M12 16.5V6M16.5 16.5v-3"/>${DOT(7.5, 9, 1.3)}${DOT(12, 3.8, 1.3)}${DOT(16.5, 11, 1.3)}`,
  sunset: `<path d="M3.5 18h17"/><path d="M7 18a5 5 0 0 1 10 0"/><path d="M12 5v2.8M5.4 10.4l2 2M18.6 10.4l-2 2"/>`,
  bot: `<rect x="5" y="8" width="14" height="10.5" rx="2.5"/><path d="M12 8V4.5"/>${DOT(12, 4, 1.3)}${DOT(9.2, 12.5, 1.3)}${DOT(14.8, 12.5, 1.3)}<path d="M9.5 15.8h5"/>`,
  gear: `<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8"/>`,
};

export function icon(name, size = 18, cls = '') {
  const body = ICONS[name];
  if (!body) return document.createTextNode(name);
  const span = document.createElement('span');
  span.innerHTML = `<svg class="pb-icon ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  return span.firstChild;
}

/** For mod-supplied actions: resolve an icon name from the set, else render the string as-is (emoji ok). */
export function actionIcon(name, size = 19) {
  return ICONS[name] ? icon(name, size) : document.createTextNode(name);
}
