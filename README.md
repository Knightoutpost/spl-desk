# SPL Desk

**Player or captain? [Open SPL Desk](https://knightoutpost.github.io/spl-desk/).** This page is for developers.

Lineups, time slots, results and the league table for the Shatranj Premier League (Armageddon team format).
Static web pages on GitHub Pages. Shared data and logins in Supabase (free plan). A Telegram bot posts reminders in the league group and reads results from it.

## What it does

| Role | Can do |
|---|---|
| Visitor (not signed in) | See fixtures, lineups once every lineup of the round is in, results, rules, league table, board coverage, all past seasons (entrant list hidden while signed out; League home shows **About SPL** and a check-back notice when registration is closed) |
| Player | Sign in with email & password (email link for password reset); see entrant names and registration timestamps only; use post-auction team rename and vice-captain right away; enter 3 time slots; submit Lichess game links for finished games played on day 1 or day 2 (verified against Lichess); seeding highlights Pot A S-tier players (`s_tier_count`), optional per-player base-price overrides, and host atomic bulk rating overrides |
| Captain | Submit and change the own team's lineup until the deadline (checked against the Joker, 3 C/D option and board rules); substitute after the deadline; enter slots for own players |
| Host | Everything above, plus: create and start seasons, import the roster, set captains, generate fixtures, set playing days and colour codes, close rounds, team-battle bonus, complete a season, correct any lineup or result, download a season backup |

Rules: `js/rules.js` (lineups, scoring, standings, slots). Permissions and locks: `supabase/schema.sql`.

## Seasons and rounds

- One season is played at a time. **Start season** completes the season in progress. The database allows only one season in progress.
- Season status: upcoming → in progress → completed. Only a host can change it.
- The season menu opens on the season in progress, or on the newest season when none is in progress.
- Each season keeps its own teams, roster, fixtures, lineups, slots, results, bonus and rule settings. A player is one record across all seasons, matched by Lichess username.
- Each round has two playing days. Round colours: green = completed, wood = in progress, outline = upcoming. The selected round has a dark bar.
- Lineups are due by 23:30 IST on the day before the round's first playing day. Until then a lineup is visible only to its own team and the hosts. After 23:30 a team sees other lineups only after it has sent its own, and a match's lineups only when both are in. Changes need a substitution. A late lineup is accepted and costs the team 2 team points by default (season setting); a host can waive it.
- Results close at 23:00 IST on playing day 2; the Telegram bot ignores result messages after that. Boards without a result when the host closes the round are discarded (0 for both).
- Only a team's own captain or vice-captain (players on that team) or a host can change the team's lineup.
- Vice-captain (migration 018): a player on the team volunteers on **My team**; the captain or a host confirms one volunteer, or the captain names any eligible teammate. The captain or a host can replace or clear the vice-captain; the vice-captain can only step down. A host or organizer cannot be vice-captain. Open until the season is completed.
- Team points = board points + team-battle bonus − late penalties (2 per late lineup). A league team with no lineup at 13:00 IST on playing day 1 forfeits; a host can undo it.
- The host closes a round when it is over (**Close Round N** on the Fixtures tab). Captains and players cannot change lineups, slots or results of a closed round or of a completed season. The database enforces this. A host can still correct them.
- A completed season cannot be deleted.
- **Setup → Copy roster from that season** fills the roster box from an earlier season. **Download season backup (JSON)** saves a full copy of a season.

## Mock rounds

Before the league starts, hosts get a post-auction nudge to run optional practice rounds (no hard cap; especially helpful when many new entrants join).

- The host adds them on **Setup → Mock rounds** (**Add mock round N**). Teams are paired at random. The host sets the two playing days and colour codes as for league rounds.
- Mock rounds show as dashed chips **M1**, **M2** before **R1** on the Fixtures and My team games tabs.
- Taking part is optional. A captain may field 1 to the league boards (default `team_size - 2`, minimum `4`; any even count `4..team_size` with equal White/Black board points) players from any pots. When league boards equal team size, Jokers, 3 C/D options, and substitutions are turned off. With an odd number of teams one team rests in each mock round. A board with no player on either side has no game.
- Captains and players can use mock rounds while the season is upcoming.
- The deadline, reveal, time slots, results cutoff, round close and Telegram bot work as in the league.
- Mock rounds never count in the league table, board coverage, the Joker and 3 C/D sequence, late penalties or the substitution limit. Mock substitutions have no limit and may cross pool groups.
- The **Mock rounds** tab shows each mock match score and a mock table from mock results only. Board points of matches in play count at once; win, draw or loss counts when the match is finished.
- **Start season** closes all mock rounds.
- In the database, Mock round 1 is round -100, Mock round 2 is round -99.

## Hosts

- The 3 organizers (`hosts.permanent = true`, `season_id` null) have host rights in every season. Organizers add and remove season hosts on the Seasons tab. At least one organizer remains.
- An organizer cannot be removed in the app. Only the database owner can add, change or remove one, in the Supabase SQL Editor:
  ```sql
  insert into hosts (email, permanent) values ('name@example.com', true)
    on conflict (email) do update set permanent = true;
  ```
  To remove one: `update hosts set permanent = false where email = '...';` then delete the row.

## Season rules

- Each season shows the standard rules, built from its settings (Jokers, 3 C/D options, substitutions, late penalty).
- A host can replace them: **Rules** tab → **Edit rules**. Copy the rules from Word or Google Docs and paste them. The editor keeps headings, paragraphs, bulleted and numbered lists, bold, italic, underline, strikethrough, links and tables.
- The editor removes fonts, sizes, colours, images, scripts and every other attribute (`js/sanitize.js`). The app cleans the rules again each time it shows them.
- **Use the standard rules again** removes the custom text.

## Phones

- Every tab works on a phone, from 360 px wide. The tab bar stays at the top of the screen while the page scrolls.
- A host can create and set up a season on a phone. The **Setup** tab has buttons that jump to each section.
- To paste the roster, copy the rows from Google Sheets or Excel. Columns separated by tabs or by commas both work.

## Telegram bot

The bot works only in the league's Telegram group, and only for active seasons where a host turns it on under **Setup → Telegram bot** (off by default, and reset to off automatically when a season completes). It runs 4 times a day, at 09:00, 13:00, 17:00 and 21:00 IST, as a GitHub Actions job (`bot/bot.mjs`).

On the two playing days of the round in progress, each run:

1. Posts the scorecard at 09:00, 17:00 and 21:00 IST: every match, board results so far and the match score, as the app shows it (a forfeited match shows its forfeit score and no board lines; only results the database accepted are shown) (09:00 Day 1 posts full fixtures with player tags; 09:00 Day 2 highlights overnight updates and pending games; 13:00 IST skips the scorecard and posts upcoming windows only). The 09:00 run on the day after day 2 posts it again only if it recorded new results.
2. Posts "Starting within 4 hours": games with an agreed time in the next 4 hours (240 minutes). At 17:00 and 21:00 IST it also tags overdue scheduled games that passed without a result, and on Day 2 at 21:00 IST it sends a final reminder for the 23:00 IST cutoff. It tags each player with their Telegram username (their name if they have none), skips finished games, and reminds each upcoming window once (a game with a new agreed time gets a new reminder, marked `Rescheduled: now HH:MM IST`).
3. Reads the group messages of those two days (and later messages while a playoff tiebreak is open) for Lichess game links (e.g. `https://lichess.org/abcd1234`), fetches the game from Lichess, matches the players to an open board or tiebreak game, checks colours, time control and playing-day 1/2 IST window, and records the result through the verified RPC.
4. Replies `Recorded: …` for each saved result, or explains why a link did not match. Text scores without a link receive a reply asking for the Lichess game link; unknown Telegram senders are asked to link their Telegram username.

Verified results show a Lichess check mark in the app. Hosts record forfeits, swapped colours, both-absent games and disrupted games directly in the app; the bot never overwrites a host result or changes closed rounds.

## Run it locally

Without Supabase keys the app runs in demo mode: sample data in this browser only, with an "act as" menu to try each role.

```powershell
node tools/serve.mjs
```

Open http://localhost:5173. Run all tests (rules, bot, and the database in memory with PGlite):

```powershell
npm install
npm test
```

Try the bot logic without sending or saving anything: set the four secrets below as environment variables, set `DRY_RUN=1`, and run `node bot/bot.mjs`.

## Set up production (one time)

Use a shared hosts' email address for every account, not a personal one.

### 1. Supabase

1. Create a project at https://supabase.com (free plan). Region: Mumbai (`ap-south-1`).
2. Open **SQL Editor**, paste all of `supabase/schema.sql`, and run it. A project that already has an older schema runs only the new files in `supabase/migrations/`, in number order (for Season 1 alignment, apply `027_season1_alignment.sql` and redeploy Edge Function `report-result` so updated balanced `board_points` and play-day 1/2 checks go live).
3. In the SQL Editor, add each host's sign-in email:
   ```sql
   insert into hosts (email) values ('hosts-email@example.com');
   ```
4. Open **Authentication → Providers → Email** and ensure **Email** sign-up/password login and **Confirm email** are enabled (magic link login is replaced by email + password sign-up/sign-in and email password-reset links). Then open **Authentication → URL Configuration**, set **Site URL** to `https://knightoutpost.github.io/spl-desk/`, and add the same address under **Redirect URLs**.
5. Open **Project Settings → API**. Copy the **Project URL** and the **anon public** key into `js/config.js`.

The anon key is public by design. Row level security in `schema.sql` protects the data. The **service_role** key is secret: put it only in GitHub secrets, never in a file.

### 2. GitHub Pages

1. Sign in to GitHub as `Knightoutpost`. Create a public repository named `spl-desk` with no README.
2. Push this folder:
   ```powershell
   git remote add origin https://github.com/Knightoutpost/spl-desk.git
   ```
   ```powershell
   git push -u origin main
   ```
3. In the repository, open **Settings → Pages**. Source: **Deploy from a branch**, branch `main`, folder `/ (root)`.
4. After about one minute the app is at https://knightoutpost.github.io/spl-desk/.

### 3. Telegram bot

1. In Telegram, open **@BotFather**, send `/newbot`, and copy the bot token.
2. Send `/setprivacy` to @BotFather, choose the bot, then **Disable**. Without this the bot cannot read group messages.
3. Add the bot to the league group.
4. Get the group's chat id: post any message in the group, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `chat.id` (a negative number).

### 4. GitHub secrets

In the repository, open **Settings → Secrets and variables → Actions** and add:

| Secret | Value | Used by |
|---|---|---|
| `SUPABASE_URL` | Supabase Project URL | both jobs |
| `SUPABASE_ANON_KEY` | Supabase anon public key | keepalive |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service_role key | Telegram bot |
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather | Telegram bot |
| `TELEGRAM_CHAT_ID` | Group chat id | Telegram bot |

Then open **Actions**, select each workflow, and click **Run workflow** once to test it.

- A free Supabase project pauses after about 7 days without activity. `keepalive.yml` reads one row every 3 days.
- GitHub may delay scheduled jobs by several minutes. Reminders can arrive late.
- GitHub stops scheduled workflows after 60 days without a commit. Re-enable them on the Actions tab if that happens.

## Season entries (migration 014)

- An organizer creates a season with the planned teams (required) and players per team. The form also takes an optional season host email.
- **Setup → Entries** (hosts): **Open entries** / **Close entries**. Closing fixes the team count and the players. The counts line reads "48 in · 6 pending · 2 waiting · 4 more for one more team".
- A registered player taps **Join** on Home while entries are open. He reads the season rules and the auction rules, ticks "I have read and accept the rules", and may volunteer as captain or as host (not both; a host cannot be captain). The app stores a hash of the rules text he saw. When the rules change, he accepts again and keeps his place.
- The first teams × players entrants are **in**. Each further full block of players is **pending**: a host taps **Approve one more team** or **Decline**. Later entrants are **waiting** (the waitlist). With fewer entrants than planned, a host can **Reduce teams** (minimum 4).
- A player withdraws until the teams are set. A waitlisted entrant is first in line for a mid-season replacement (**Setup → Replace a player** lists the waitlist in entry order).
- **Download entries (TSV)**: the first 7 columns follow the roster import order (team, player, Lichess, pot, email, role, Telegram). The auction puts the players into teams. Only for a season without the in-app auction: fill team and pot, then paste the rows into the roster import.
- The entrant list is on **More → Seasons**. The demo has Season 4 with 56 entrants (8 teams × 6 players planned): act as Demo Player 1, 49 or 55 to see the in, pending and waiting states.

## Seeding (migration 016, auction phase 2)

- **Setup → Seeding** (hosts): **Fetch ratings** reads Lichess (one call for up to 300 players) and Chess.com (one player at a time) for every entrant who is "in". **Freeze ratings** needs closed entries and a rating for every player; it stores the offsets. **Unfreeze** needs a public reason.
- True rating on the Lichess rapid scale: the first rating that is not provisional, in this order: Lichess rapid; Chess.com rapid + offset; Lichess blitz + offset; Chess.com blitz + offset. No bullet. None firm: the first provisional one, marked P. Chess.com provisional = rating deviation 110 or more. A host override with a public reason wins.
- Offset = median of (Lichess rapid − other rating) over the "in" entrants with both ratings firm, rounded to 10. Fewer than 8 pairs: Chess.com rapid +250, Lichess blitz +200, Chess.com blitz +400. The screens show the pair count.
- Rank: true rating high to low; equal rating, earlier entry first. Pots A to D by rank (default sizes: top half A/B, rest C/D; hosts can edit). Base price by rank band (default 2026 bands; shown in lakh, 8L = 8,00,000). Wallets A/B and C/D per team; a captain pays base price × the group's market multiplier (teams × group wallet ÷ group base-price total, rounded to a bid step; capped at group wallet − start reserve, never below base) out of his group wallet (migration 037).
- Captains: hosts pick from the "in" entrants. A volunteer is captain at once; anyone else sees **Accept** / **Decline** on Home. A host or organizer cannot be captain.
- **Start check** (7 lines) and the team table (wallets, start reserves) show on Setup and on More → Seasons. Every host action goes to the public seeding log (time IST, by, action, detail, reason).
- The demo has Season 4 with sample ratings (some provisional, some blitz only, one with none: use **Override**). Demo Player 1 is asked to captain. The demo key is now `spl-desk-demo-v12`.
- Server: `supabase/migrations/016_seeding.sql`; the rules are mirrored in `js/rules.js` (`seedTable`, `seedTeams`, `startCheck`).

## Auction (migration 017, phases 3 and 4)

- **Create teams** (Setup → Seeding, hosts): needs a passing start check. One team per accepted captain, "Team A" … in captain rank order. The captain joins his team in his pot. Seeding is then fixed. The server makes a secret seed and shows its SHA-256 hash. **Undo teams** (public reason) works until the auction starts.
- **More → Auction**: four tabs (Lot, Teams, Pots, Log) and the seed hash on each tab. Signed-out visitors see everything read-only. A host starts, pauses and resumes the auction. A host can undo the last sale before the next lot, with a public reason; the same player then comes up again at his base price.
- Lots come in batches of 5: A/B, then C/D. Inside a group, the pot with the larger share left comes first. Lot n = SHA-256(`seed:n:close time in ms of lot n−1`), first 48 bits, mod the unsold players of the pot in rank order.
- Bids are open. The first bid is the base price, then +25,000 (A/B) or +20,000 (C/D). The 15 s clock runs on the server and each bid resets it. A bid must keep a legal team and stay within the max bid (wallet − safe reserve after the purchase). When only one team can take a player, the server sells him at base price (auto-sale).
- Spill-over: a full group moves the rest of its wallet to the other wallet. Round 2 offers the lots that had no bid. Then the pick round runs: a seeded team order, 60 s per pick, base price; when the time runs out, the app picks the cheapest legal player.
- At the end the seed is revealed. **Check draw** recomputes every lot in the browser.
- The teams and players of a season with an auction change only through the auction. After the auction they cannot be deleted (a roster import is refused); renames and replacements still work. The season starts only after the auction is done.
- Screens refresh through Realtime on the `auctions` row, plus a poll: 2 s for captains and hosts, 5 s for others. The demo runs the same auction in the browser (key `spl-desk-demo-v13`).

## Player stats (migration 040)

- **Setup → Seeding → Fetch player stats** (hosts): the host's browser reads the public Lichess and Chess.com APIs for every entrant and saves each player as it finishes. It skips players fetched in the last 24 hours (**Fetch again** reads them all) and can be stopped. Leave the tab open while it runs.
- Games: the 500 most recent rated rapid and blitz standard games per player across both sites (Chess.com: at most the newest 36 monthly archives). Requests to one site go one at a time; after a 429 the app waits 60 s and tries once more.
- Bidders see a card under the bid box on **More → Auction → Lot**: ratings, last 10 results, record, up to 4 tags, last 5 games and **All stats**. The same card opens from a player's name on the Teams and Pots tabs. The app loads the stats once per season, so reload the page to see a later fetch.
- The definitions of every number are at the top of `js/chess-stats.js`. A tag needs at least 20 games in that phase, 30 games for a whole-record tag, or 10 games with opposite-side castling.
- Server: run `supabase/migrations/040_player_stats.sql` in the SQL editor. Until then the app works as before. The demo makes up stats (`sampleStats`).

## Start a season

1. Sign in with a host email. The sign-in link arrives by email.
2. **Seasons** tab → **Start a new season**: name, Joker / 3 C/D / substitution limits, number of teams (4–30, odd or even), players per team (even, 4–12: half from pots A/B, half from C/D), league boards (4, or players − 2 from 8 players), league legs (1 = single, 2 = double round robin with home and away swapped in leg 2) and the board minimum. The form shows the highest possible minimum: each team plays M = legs × (teams − 1) league matches, and the minimum cannot be above floor(M / players per team). The number of teams, players per team, league boards and legs change on **Setup** while the season is upcoming, and are fixed once it starts. League matches have the season's league boards (4 by default); playoff matches have one board per player. With an odd number of teams one team rests (a bye) in each round: n rounds per leg instead of n − 1, nothing is scored for the rest, and the Fixtures tab shows "Rests: team". A 4-player season has no Joker, no 3 C/D option and no substitutions (replacements still work). Lineup split with B league boards and h = B/2: normal h + h; Joker (h+1) + (h−1) then (h−1) + (h+1); 3 C/D option (h−1) + (h+1), earning one (h+1) + (h−1) lineup. Default league board points: board k = B − 0.5 (k − 1). Default playoff points: board k = players − 0.5 (k − 1), with +0.5 on the last board for 6 and 10 players so White and Black board points are equal (4 players: 4, 3.5, 3, 2.5, sum 13; 6 players: 6, 5.5, 5, 4.5, 4, 4, sum 29; 8 players: 8 down to 4.5, sum 50; 10 players: 10 down to 6, 6, sum 78; 12 players: 12 down to 6.5, sum 111). Playoff format, team count, Destiny Swaps and playoff board points lock once the first playoff match is created. Changing the players or the league boards on Setup resets the default points. The app fills in the short name from the name.
3. **Setup** tab → paste the roster, one player per line:
   `team, player, lichess username, pot (A–D), email, role, @telegram, chess.com username` — Telegram and Chess.com are optional; role `c` = captain, `vc` = vice-captain, `host` = host of this season (organizers only), or empty. **Download template** gives the headings. Rows copied from a spreadsheet with these columns also work.
4. **Check roster**, fix any line it names, then **Import**. Every player needs an email. The number of teams must equal the season's number of teams. Each team needs exactly the season's players per team (6 by default: 3 A/B and 3 C/D; for 4: 2 and 2; for 8: 4 and 4).
5. **Generate fixtures** (legs × (teams − 1) rounds; leg 2 repeats leg 1 with home and away swapped). Set the two playing days of each round, and each match's colour code from the colour table.
6. Optional: **Add mock round 1** and **Add mock round 2**, set their playing days, and announce them. Captains and players can now sign in and play them.
7. **Start season**. It refuses when the roster does not fit the season, or when the board minimum is above the highest possible one. It closes the mock rounds. This completes the season in progress. Captains and players can now sign in with the email in the roster.
7a. Before the start: **Setup → Lichess ratings → Fetch Lichess ratings**. The app stores each player's Lichess rapid rating. **Table → Players → Hot form** lists players who score more board points than the rating predicts (no marker for players below it). After the start a fetch fills only players without a rating.
8. After each round: **Fixtures → Close Round N**.
9. After the last round and the bonus places: **Complete season**.

## Auction board (the big screen)

`board.html` is a public, read-only page for the live auction. Nobody signs in, and it never bids or runs a host action. The Auction screen links to it (**Open live board**).

- `board.html?season=<short name or id>`: one season. Without it, the board shows the running auction, else a ready one, else the latest finished one.
- `board.html?mode=tv`: the TV view, 16:9 without scrolling, with a full screen button that hides with the cursor. The screen stays awake where the browser supports it.
- `board.html?demo=play` (demo mode only, `DEMO=1 node tools/serve.mjs`): a scripted auction with made-up players and real clocks, held in memory. `&teams=4..12`, `&size=4..12`, `&auto=0` (no script; drive it with `window.boardDemo` in the console).

It needs migration `supabase/migrations/041_auction_board.sql` (`auction_board`, read-only). Until that runs, the page says that the board is not available. The page follows Realtime and also polls every 10 s (every 3 s while Realtime is down). It does not close lots: a lot closes when an app screen asks the server (`auction_state`), so keep the Auction screen open for the hosts. The player stats panel shows only when the store has `playerStats` and it returns a row.

## Files

| Path | Content |
|---|---|
| `index.html`, `css/app.css` | Page shell and styles |
| `js/app.js` | Entry point: global listeners, click and submit dispatch to the modules, start-up |
| `js/modules/<module>.js` | Screens and user actions, one file per module (map: `.claude/MODULES.md`). `core.js` holds shared helpers; `state.js` holds shared state and its setters |
| `board.html`, `js/board*.js`, `css/board.css` | The auction board: page, live updates, views and the demo script |
| `js/rules.js` | League rules: lineups, substitutions, scoring, standings, coverage, slots, round status, roster checks |
| `js/data.js` | Supabase store and the browser-only demo store |
| `js/chess-stats.js` | Player stats: PGN analysis, tags, Lichess and Chess.com fetchers, sample data. No DOM |
| `js/sanitize.js` | Cleans rules pasted from Word or Google Docs to safe HTML |
| `js/config.js` | Supabase URL and anon key |
| `supabase/migrations/` | Incremental SQL changes. 008 adds the number of teams, players per team and league legs; 009 adds odd team counts, 4-player teams and league boards; 010 adds the vice-captain and roster roles; 011 makes team points = board points (late penalty 2) and the automatic forfeit at 13:00 IST on playing day 1; 012 adds playing hosts; 013 adds Lichess ratings for Hot form and "last saved by" on lineups; 014 adds season entries; 015 adds the time control; 016 adds seeding (ratings, true rating, pots, base prices, wallets, captains, start check); 017 adds the auction (teams from captains, live auction, Check draw); 018 adds vice-captain volunteering; 019 adds team renames; 020 locks playoff board points; 021 adds the Chess.com roster column; 022 adds Lichess-verified board results; 023 adds Lichess-verified tiebreaks; 024 balances playoff colours by board points; 025 adds host-marked disruption claims; 026 locks playoff format settings; 027 adds entrant-list privacy, S-tier/base-price/bulk seeding overrides, default `league_boards = max(4, team_size - 2)`, balanced White/Black league points, `jokersOff` when all players play, and `seasons.bot_enabled` start/stop control; 038 guards season shape, entry reopening and undo of the auction teams; 039 locks a board that has a result against substitutions, Destiny Swaps and host lineup corrections (a host deletes the result first); 040 adds player stats (`player_stats`, `save_player_stats`); 041 adds the public auction board (`auction_board`) |
| `supabase/functions/` | Edge Function `report-result` and shared Lichess game verification (play-day 1/2 IST check + balanced `board_points` support) + fetcher with timeout and `429` retry |
| `supabase/schema.sql` | Tables, one-season rule, season and round locks, row level security, write functions |
| `bot/bot.mjs`, `bot/parse.mjs` | Telegram bot: reminders and result reading |
| `tests/` | Rules, bot and database tests |
| `.github/workflows/telegram-bot.yml` | Runs the bot at 09:00, 13:00, 17:00 and 21:00 IST |
| `.github/workflows/keepalive.yml` | Keeps the free Supabase project awake |

## Playoffs and disruption claims

- Playoffs are built (knockout, step ladder, IPL/Page formats; 4–12 players, balanced White/Black board points, Destiny Swap within 2 hours of reveal, Lichess-checked 5+5 tiebreaks).
- Disruption claims are settled manually by hosts in the league Telegram group (max 3 claims per team per tournament; under 10 full moves = replay; 10+ moves = ±3.0 evaluation rule), and hosts mark disrupted games on board or tiebreak results in the app (`X/3` tally on the team table).

## Time control

Each season plays 10+5 or 15+10 (migration 015). The organizer picks it when creating the season; hosts can change it until the season starts. The standard rules, the game card and the Guide show it.
