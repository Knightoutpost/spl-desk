// Edge Function notify-season-open.
// Called by a host/organizer when opening registration for a season.
// Sends BCC notification emails via Brevo to all registered players (per-batch claimed keys)
// and posts a Telegram group alert (claimed key entries_open_tg:<seasonId>, shared with bot/bot.mjs).
//
// Deploy:  supabase functions deploy notify-season-open --project-ref bdhrjdgeaxwppefdfoen
// Secrets: BREVO_API_KEY (required for email), NOTIFY_SENDER_EMAIL (optional, default shatranjpremierleague@gmail.com),
//          APP_URL (optional, default https://knightoutpost.github.io/spl-desk/),
//          TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID (optional; bot/bot.mjs also posts if omitted here).
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const DEFAULT_APP_URL = 'https://knightoutpost.github.io/spl-desk/';
const DEFAULT_SENDER_EMAIL = 'shatranjpremierleague@gmail.com';
const DEFAULT_SENDER_NAME = 'Shatranj Premier League';
const BATCH_SIZE = 50;

function formatIst(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(Date.parse(iso) + 5.5 * 3600 * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' IST';
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ ok: false, reason: 'Use POST.' }, 405);

  let input: { seasonId?: string };
  try { input = await req.json(); } catch { return reply({ ok: false, reason: 'The request is not valid JSON.' }, 400); }
  const seasonId = String(input.seasonId || '').trim();
  if (!seasonId) return reply({ ok: false, reason: 'Missing seasonId.' }, 400);

  const url = Deno.env.get('SUPABASE_URL')!;
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const user = await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!).auth.getUser(jwt);
  const callerEmail = user.data?.user?.email?.toLowerCase();
  if (!callerEmail) return reply({ ok: false, reason: 'Sign in first.' }, 401);

  const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const hostCheck = await db.from('hosts').select('email, season_id').eq('email', callerEmail);
  if (hostCheck.error) return reply({ ok: false, reason: 'Could not verify host permissions.' }, 500);
  const isHost = (hostCheck.data || []).some((h: { season_id: string | null }) => h.season_id === null || h.season_id === seasonId);
  if (!isHost) return reply({ ok: false, reason: 'Only a host or organizer of this season can send notifications.' }, 403);

  const sRes = await db
    .from('seasons')
    .select('id, name, slug, status, entries_open, entries_closed_at, entries_close_at, time_control, team_size, n_teams')
    .eq('id', seasonId)
    .maybeSingle();
  if (sRes.error) return reply({ ok: false, reason: 'Could not load season.' }, 500);
  const season = sRes.data;
  if (!season) return reply({ ok: false, reason: 'Season not found.' }, 404);
  const expired = !!season.entries_close_at && Date.parse(season.entries_close_at) <= Date.now();
  if (season.status !== 'setup' || !season.entries_open || season.entries_closed_at || expired) {
    return reply({ ok: false, reason: `Registration for ${season.name} is not currently open.` }, 400);
  }

  const brevoKey = Deno.env.get('BREVO_API_KEY') || '';
  const tgToken = Deno.env.get('TELEGRAM_BOT_TOKEN') || '';
  const tgChat = Deno.env.get('TELEGRAM_CHAT_ID') || '';
  if (!brevoKey && !(tgToken && tgChat)) {
    return reply({ ok: false, reason: 'Email and Telegram notification secrets are not configured.' }, 200);
  }

  const appUrl = (Deno.env.get('APP_URL') || DEFAULT_APP_URL).replace(/\/?$/, '/');
  const seasonUrl = `${appUrl}#/${encodeURIComponent(season.slug)}/home`;
  const closeIst = formatIst(season.entries_close_at);

  // Atomic claim helper: insert key first; 23505 (unique violation) means another call already claimed it.
  const claimKey = async (key: string): Promise<'claimed' | 'duplicate' | 'error'> => {
    const { error } = await db.from('bot_log').insert({ key });
    if (!error) return 'claimed';
    if (error.code === '23505') return 'duplicate';
    return 'error';
  };
  const releaseKey = async (key: string) => {
    await db.from('bot_log').delete().eq('key', key);
  };

  let emailsSent = 0;
  let emailError: string | null = null;
  let skippedEmail = false;

  // 1. Email all registered players via Brevo in 50-recipient BCC batches (claimed per batch).
  if (brevoKey) {
    const contactsRes = await db.from('person_contacts').select('email').not('email', 'is', null).order('email');
    if (contactsRes.error) {
      emailError = 'Could not read registered player emails.';
    } else {
      const emails = [...new Set(
        (contactsRes.data || [])
          .map((c: { email: string | null }) => String(c.email || '').trim().toLowerCase())
          .filter((em: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)),
      )];
      const senderEmail = Deno.env.get('NOTIFY_SENDER_EMAIL') || DEFAULT_SENDER_EMAIL;
      const senderName = Deno.env.get('NOTIFY_SENDER_NAME') || DEFAULT_SENDER_NAME;
      const subject = `SPL Registration Open: ${season.name}`;
      const htmlContent = [
        `<p>Hello SPL player,</p>`,
        `<p>Registration is now open for <strong>${escapeHtml(season.name)}</strong> (${escapeHtml(season.time_control || '10+5')}, ${season.team_size || 6} players per team).</p>`,
        closeIst ? `<p><strong>Registration closes:</strong> ${escapeHtml(closeIst)}</p>` : '',
        `<p>Sign in to SPL Desk to review the season &amp; auction rules and join:</p>`,
        `<p><a href="${escapeHtml(seasonUrl)}">${escapeHtml(seasonUrl)}</a></p>`,
        `<p>See you on the boards,<br>Shatranj Premier League</p>`,
      ].filter(Boolean).join('\n');
      const textContent = [
        `Hello SPL player,`,
        ``,
        `Registration is now open for ${season.name} (${season.time_control || '10+5'}, ${season.team_size || 6} players per team).`,
        closeIst ? `Registration closes: ${closeIst}` : '',
        `Sign in to SPL Desk to review the rules and join: ${seasonUrl}`,
        ``,
        `See you on the boards,`,
        `Shatranj Premier League`,
      ].filter(Boolean).join('\n');

      for (let i = 0; i < emails.length; i += BATCH_SIZE) {
        const batchIdx = Math.floor(i / BATCH_SIZE);
        const batchKey = `entries_open_email:${season.id}:b${batchIdx}`;
        const claim = await claimKey(batchKey);
        if (claim === 'duplicate') { skippedEmail = true; continue; }
        if (claim === 'error') { emailError = 'Could not record email batch log.'; break; }
        const batch = emails.slice(i, i + BATCH_SIZE).map(email => ({ email }));
        let r: Response;
        try {
          r = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'api-key': brevoKey, 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              sender: { name: senderName, email: senderEmail },
              to: [{ name: senderName, email: senderEmail }],
              bcc: batch,
              subject,
              htmlContent,
              textContent,
            }),
          });
        } catch (err) {
          await releaseKey(batchKey);
          emailError = `Brevo network error: ${err instanceof Error ? err.message : String(err)}`;
          break;
        }
        if (!r.ok) {
          await releaseKey(batchKey);
          const errBody = await r.text();
          emailError = `Brevo email failed (${r.status}): ${errBody.slice(0, 200)}`;
          break;
        }
        emailsSent += batch.length;
      }
    }
  } else {
    skippedEmail = true;
  }

  // 2. Telegram group announcement (runs independently of email outcome; claimed before send).
  let telegramSent = false;
  let telegramError: string | null = null;
  let skippedTelegram = false;
  if (tgToken && tgChat) {
    const tgKey = `entries_open_tg:${season.id}`;
    const claim = await claimKey(tgKey);
    if (claim === 'duplicate') {
      skippedTelegram = true;
    } else if (claim === 'error') {
      telegramError = 'Could not record Telegram notification log.';
    } else {
      const lines = [
        `Registration is now open for ${season.name}!`,
        `Format: ${season.time_control || '10+5'}, ${season.team_size || 6} players per team.`,
        ...(closeIst ? [`Closes: ${closeIst}.`] : []),
        `Sign in to SPL Desk to read the rules and join: ${seasonUrl}`,
      ];
      try {
        const r = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: tgChat, text: lines.join('\n') }),
        });
        if (r.ok) telegramSent = true;
        else {
          await releaseKey(tgKey);
          telegramError = `Telegram send failed (${r.status}).`;
        }
      } catch (err) {
        await releaseKey(tgKey);
        telegramError = `Telegram network error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  } else {
    skippedTelegram = true;
  }

  const errors = [emailError, telegramError].filter(Boolean);
  if (errors.length && emailsSent === 0 && !telegramSent) {
    return reply({ ok: false, reason: errors.join(' '), emailsSent, telegramSent, skippedEmail, skippedTelegram }, 502);
  }
  return reply({ ok: true, emailsSent, telegramSent, skippedEmail, skippedTelegram, ...(errors.length ? { warning: errors.join(' ') } : {}) });
});
