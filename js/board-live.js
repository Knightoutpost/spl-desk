// Live data for the auction board: one fetch in flight, Realtime triggers, a fallback poll, and the server clock.
// No DOM. The timers are injected, so the tests can run it with fake time.
export const POLL_MS = 10000, POLL_DOWN_MS = 3000, FETCH_TIMEOUT_MS = 8000, ZERO_GRACE_MS = 600;

const clockEnd = d => {
  const a = d?.auction;
  if (!a || !['live', 'paused'].includes(a.status)) return null;
  const end = a.phase === 'pick' ? a.pick_ends_at : a.lot_state === 'bidding' ? a.lot_ends_at : null;
  return end ? Date.parse(end) : null;
};

// The running clock of the state, or null. serverNow = local time + offset. A paused clock stands still.
export function clockOf(data, serverNow) {
  const end = clockEnd(data);
  if (end == null) return null;
  const a = data.auction, paused = a.status === 'paused';
  const left = Math.max(0, (end - (paused && a.paused_at ? Date.parse(a.paused_at) : serverNow)) / 1000);
  return { total: a.phase === 'pick' ? 60 : 15, left, paused, closing: !paused && left <= 0 };
}

// fetch() gives the board state or null. listen(changed, status) subscribes and returns an unsubscribe function, or null
// while there is nothing to subscribe to. change(state) runs after every answer, good or bad.
export function createLive({ fetch, listen, change, now = () => Date.now(), timers = globalThis }) {
  const st = { data: null, offset: 0, okAt: 0, failing: false, connected: false, error: null, loaded: false };
  let poll = null, zero = null, guard = null, unsub = null, busy = false, again = false, gen = 0, stopped = true, sub = 0;
  const later = (fn, ms) => timers.setTimeout(fn, ms);
  const clear = t => { if (t != null) timers.clearTimeout(t); };
  const srvNow = () => now() + st.offset;

  function subscribe() {
    if (unsub || stopped || !listen) return;
    const mine = ++sub;
    try {
      unsub = listen(() => refresh(), ok => {
        if (stopped || mine !== sub || ok === st.connected) return;
        st.connected = ok;
        refresh();   // after a reconnect, something can be missing; after a disconnect, the fast poll starts
      });
    } catch { unsub = null; }
  }
  function unsubscribe() {
    sub++;
    try { unsub?.(); } catch { /* the channel is gone */ }
    unsub = null; st.connected = false;
  }

  function schedule() {
    clear(poll); clear(zero); poll = zero = null;
    if (stopped) return;
    const c = clockOf(st.data, srvNow());
    poll = later(refresh, !st.connected || st.failing || c?.closing ? POLL_DOWN_MS : POLL_MS);
    // One extra look when the clock ends, so the result shows at once.
    if (c && !c.paused && c.left > 0) zero = later(refresh, c.left * 1000 + ZERO_GRACE_MS);
  }

  // Bursts of triggers give one request in flight and at most one more after it.
  async function refresh() {
    if (stopped) return;
    if (busy) { again = true; return; }
    busy = true; again = false;
    const mine = ++gen, sent = now();
    try {
      const data = await Promise.race([
        fetch(),
        new Promise((_, no) => { guard = later(() => no(new Error('No answer from the server.')), FETCH_TIMEOUT_MS); }),
      ]);
      if (stopped || mine !== gen) return;
      const got = now();
      st.data = data; st.okAt = got; st.failing = false; st.error = null; st.loaded = true;
      if (data?.now) st.offset = Date.parse(data.now) - (sent + got) / 2;
      subscribe();
    } catch (e) {
      if (stopped || mine !== gen) return;
      st.failing = true; st.error = e;
    }
    clear(guard); guard = null; busy = false;
    try { change(st); } catch (e) { console.error(e); }
    if (again) refresh(); else schedule();
  }

  return {
    state: st,
    srvNow,
    refresh,
    start() { if (!stopped) return Promise.resolve(); stopped = false; subscribe(); return refresh(); },
    // The season changed: drop the old subscription.
    resubscribe() { unsubscribe(); subscribe(); },
    // Back from sleep or a lost network: a dead channel is replaced, a dead request is given up.
    kick() {
      if (stopped) return;
      gen++; busy = false; clear(guard); guard = null;
      if (!st.connected) unsubscribe();
      subscribe();
      return refresh();
    },
    stop() {
      stopped = true; gen++; busy = false;
      clear(poll); clear(zero); clear(guard); poll = zero = guard = null;
      unsubscribe();
    },
  };
}
