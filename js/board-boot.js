// Start of board.html: the live database, or the demo data when js/config.js is empty.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import { supabaseStore, demoStore } from './data.js';
import { mountBoard } from './board.js';

const params = new URLSearchParams(location.search), root = document.getElementById('board');
try {
  let store = SUPABASE_URL && SUPABASE_ANON_KEY ? await supabaseStore(SUPABASE_URL, SUPABASE_ANON_KEY) : demoStore();
  // ?demo=play: a scripted auction in its own memory. Demo mode only.
  if (store.demo && params.get('demo') === 'play') {
    const { playDemo } = await import('./board-demo.js');
    store = await playDemo(params, window);
  }
  window.board = mountBoard(root, { store, params });
} catch (e) {
  root.textContent = 'The board did not start: ' + (e.message || e);
}
