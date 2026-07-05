// synthwave — client-only theme mod. Toggles a body class; the CSS overrides the --pb-* tokens.
export default function (mod) {
  const KEY = 'pb-synthwave';
  const apply = (on) => document.body.classList.toggle('theme-synthwave', on);
  apply(localStorage.getItem(KEY) === '1');

  mod.addHeaderAction({
    icon: 'sunset', // names from the Bay icon set resolve to icons; any other string renders as-is
    title: 'Toggle synthwave theme',
    onClick: () => {
      const on = !document.body.classList.contains('theme-synthwave');
      apply(on);
      localStorage.setItem(KEY, on ? '1' : '0');
      mod.toast(on ? 'Welcome to 1986' : 'Back to the workshop');
    },
  });
}
