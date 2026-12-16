// Edge Function report-result. A member posts a Lichess game link for a board, or (body field "tiebreak", the 0-based game number) for a tiebreak game.
// The function reads the game on Lichess and saves the result only if the game matches the board.
// Deploy: supabase functions deploy report-result --project-ref bdhrjdgeaxwppefdfoen
// Secrets: none to set. SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY exist inside Edge Functions.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { reportCore, buildBoard, reportTiebreakCore, buildTiebreak } from '../_shared/report-core.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ ok: false, reason: 'Use POST.' }, 405);
  let input: { fixtureId?: string; board?: number; tiebreak?: number; url?: string };
  try { input = await req.json(); } catch { return reply({ ok: false, reason: 'The request is not valid JSON.' }, 400); }

  const url = Deno.env.get('SUPABASE_URL')!;
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const user = await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!).auth.getUser(jwt);
  const email = user.data?.user?.email?.toLowerCase();
  if (!email) return reply({ ok: false, reason: 'Sign in first.' }, 401);

  const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  // Same mapping as my_person_id() in the database.
  const pc = await db.from('person_contacts').select('person_id').eq('email', email).maybeSingle();
  const personId = pc.data?.person_id || null;

  const fetchGame = async (id: string) => {
    const res = await fetch(`https://lichess.org/game/export/${id}`, { headers: { Accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('lichess ' + res.status);
    return await res.json();
  };

  // Tiebreak game of a level playoff match (migration 023).
  if (typeof input.tiebreak === 'number') {
    const out = await reportTiebreakCore({ fixtureId: String(input.fixtureId || ''), game: input.tiebreak, url: String(input.url || '') }, {
      personId,
      async loadTiebreak(fixtureId: string, game: number) {
        const f = (await db.from('fixtures').select('id, season_id, round').eq('id', fixtureId).maybeSingle()).data;
        if (!f) return { error: 'Match not found.' };
        const [s, r, pr, pv] = await Promise.all([
          db.from('seasons').select('team_size').eq('id', f.season_id).single(),
          db.from('rounds').select('day1, day2').eq('season_id', f.season_id).eq('round', f.round).maybeSingle(),
          db.rpc('tiebreak_pair', { p_fixture: fixtureId, p_game: game }),
          game > 0 ? db.from('tiebreaks').select('game_at').eq('fixture_id', fixtureId).eq('game', game - 1).maybeSingle() : Promise.resolve({ data: null }),
        ]);
        const pair = (pr.data || [])[0] || null;
        const ids = pair ? [pair.home_person, pair.away_person].filter(Boolean) : [];
        const p = ids.length ? (await db.from('people').select('id, lichess').in('id', ids)).data : [];
        const prevAt = pv.data?.game_at ? Date.parse(pv.data.game_at) : null;
        return buildTiebreak({ fixture: f, season: s.data, round: r.data, pair, people: p || [], prevAt }, game);
      },
      fetchGame,
      async record(a: { fixtureId: string; game: number; outcome: string; url: string; gameId: string; gameAt: number; personId: string }) {
        const { error } = await db.rpc('record_checked_tiebreak', { p_fixture: a.fixtureId, p_game: a.game, p_outcome: a.outcome, p_url: a.url, p_game_id: a.gameId, p_game_at: new Date(a.gameAt).toISOString(), p_person: a.personId });
        return error ? { error: error.message } : {};
      },
    });
    return reply(out, out.ok ? 200 : 400);
  }

  const out = await reportCore({ fixtureId: String(input.fixtureId || ''), board: Number(input.board), url: String(input.url || '') }, {
    personId,
    async loadBoard(fixtureId: string, board: number) {
      const f = (await db.from('fixtures').select('id, season_id, round, colour, home_team, away_team').eq('id', fixtureId).maybeSingle()).data;
      if (!f) return { error: 'Match not found.' };
      const [s, r, l] = await Promise.all([
        db.from('seasons').select('time_control, team_size, league_boards, playoff_board_points').eq('id', f.season_id).single(),
        db.from('rounds').select('day1, day2').eq('season_id', f.season_id).eq('round', f.round).maybeSingle(),
        db.from('lineups').select('team_id, boards').eq('fixture_id', fixtureId),
      ]);
      const ids = (l.data || []).flatMap((x: { boards: string[] }) => x.boards).filter(Boolean);
      const p = ids.length ? (await db.from('people').select('id, lichess').in('id', ids)).data : [];
      return buildBoard({ fixture: f, season: s.data, round: r.data, lineups: l.data || [], people: p || [] }, board);
    },
    fetchGame,
    async record(a: { fixtureId: string; board: number; outcome: string; url: string; gameId: string; personId: string }) {
      const { error } = await db.rpc('record_checked_result', { p_fixture: a.fixtureId, p_board: a.board, p_outcome: a.outcome, p_url: a.url, p_game_id: a.gameId, p_person: a.personId });
      return error ? { error: error.message } : {};
    },
  });
  return reply(out, out.ok ? 200 : 400);
});
