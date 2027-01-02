// Formatting shared by the app and the auction board (board.html). No imports, no DOM.
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const lakh = v => (v == null ? '–' : `${+(v / 1e5).toFixed(2)}L`);   // 800000 = 8L, 725000 = 7.25L
// Team colour 0 to 11: the position of the team id among the sorted ids.
export const colorIdx = (key, ids) => {
  const pos = (ids || []).filter(Boolean).slice().sort().indexOf(key);
  return pos >= 0 ? pos % 12 : (((Number(key) || 0) % 12) + 12) % 12;
};
