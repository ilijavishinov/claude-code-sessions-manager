'use strict';
/* Loaded in <head> so the saved colours are in place before anything is drawn.
   A theme is five colours; app.css derives every other shade from them. */
const Theme = (() => {
  const KEYS = ['accent', 'bg', 'side', 'ink', 'mine'];
  const set = (...c) => Object.fromEntries(KEYS.map((k, i) => [k, c[i]]));
  const PRESETS = {
    pine: { name: 'Pine', light: set('#1f6f5c', '#fbfcfb', '#eff2f0', '#1b211e', '#e2eeea'), dark: set('#74c9b0', '#141816', '#191e1b', '#e2e8e4', '#22332d') },
    ocean: { name: 'Ocean', light: set('#1f5fa8', '#fafbfd', '#edf1f6', '#18202a', '#e0eaf6'), dark: set('#82b6f2', '#12161c', '#171c24', '#e0e6ee', '#1f2e42') },
    plum: { name: 'Plum', light: set('#7a3d8c', '#fcfafc', '#f3eef4', '#231b26', '#f0e3f3'), dark: set('#d3a0e0', '#171318', '#1d181f', '#ebe3ec', '#35253a') },
    ember: { name: 'Ember', light: set('#a8451c', '#fdfbf9', '#f5efea', '#271e19', '#f7e6dc'), dark: set('#f0a07a', '#181412', '#1f1916', '#ede5e0', '#3b281e') },
    graphite: { name: 'Graphite', light: set('#3c4650', '#fafafa', '#efefef', '#1c1c1c', '#e4e7ea'), dark: set('#c3ccd5', '#131313', '#191919', '#e6e6e6', '#2a2e32') },
    contrast: { name: 'High contrast', light: set('#0000c8', '#ffffff', '#ffffff', '#000000', '#e6e6ff'), dark: set('#ffe14d', '#000000', '#000000', '#ffffff', '#2e2b00') },
  };
  const KEY = 'hub:theme', system = matchMedia('(prefers-color-scheme: dark)');
  const HEX = /^#[0-9a-f]{6}$/i;
  const lum = hex => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b;
  };
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };

  function load() {
    let t = {};
    try { t = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { /* unreadable: use the defaults */ }
    const custom = t.custom && KEYS.every(k => HEX.test(t.custom[k])) ? set(...KEYS.map(k => t.custom[k])) : null;
    return {
      preset: PRESETS[t.preset] || (t.preset === 'custom' && custom) ? t.preset : 'pine',
      mode: ['light', 'dark'].includes(t.mode) ? t.mode : 'system', custom,
    };
  }
  let state = load();
  const isDark = () => state.preset === 'custom' ? lum(state.custom.bg) < .18 : state.mode === 'system' ? system.matches : state.mode === 'dark';
  const colours = () => state.preset === 'custom' ? state.custom : PRESETS[state.preset][isDark() ? 'dark' : 'light'];
  function apply() {
    const c = colours(), root = document.documentElement.style;
    root.colorScheme = isDark() ? 'dark' : 'light';
    KEYS.forEach(k => root.setProperty('--' + k, c[k]));
    root.setProperty('--on-accent', contrast(c.accent, '#ffffff') >= contrast(c.accent, '#101413') ? '#ffffff' : '#101413');
  }
  function update(change) {
    state = { ...state, ...change };
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* storage full: applies until reload */ }
    apply();
  }
  const watchers = [];
  const changed = () => { apply(); watchers.forEach(f => f()); };
  system.addEventListener('change', changed);
  addEventListener('storage', e => { if (e.key === KEY) { state = load(); changed(); } });
  apply();
  return { KEYS, PRESETS, get state() { return state; }, colours, isDark, update, contrast, watch: f => watchers.push(f) };
})();
