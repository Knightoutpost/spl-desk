// In-app user guide. Static text only. No user data.
const PLAYERS = `
<h3>Sign in</h3>
<ol>
<li>Open https://knightoutpost.github.io/spl-desk/.</li>
<li>Type your email and password, then select <b>Sign in</b>.</li>
<li>If you forgot your password, select <b>Forgot password?</b> to get a password reset email link and set a new password.</li>
<li>If you are new, select <b>New player? Register</b>. Enter your name, email, a password (at least 8 characters) and Lichess ID. The Chess.com ID and the Telegram username are optional.</li>
<li>If email verification is enabled, open the confirmation link in your email before signing in.</li>
</ol>
<h3>Play your game</h3>
<ol>
<li>Open <b>My team</b>. It shows the previous and the selected round of your team: both lineups, every player's time windows and the agreed times.</li>
<li>Open <b>Your game</b> in the round card. Find your board, your colour and your opponent. Open the opponent's Lichess link.</li>
<li>Give up to 3 start windows. Each window is 40 minutes. Use either playing day. Each window must start before 23:00 IST.</li>
<li>A changed time, result, day or colour is not saved at once. It is outlined, and a bar at the bottom shows the unsaved changes. Select <b>Save changes</b> in the bar.</li>
<li>The app sets the agreed start at the earliest overlap of both players' windows.</li>
<li>Play a game on Lichess at the season&#39;s time control ({TC}; see <b>Rules</b>).</li>
<li>When the game ends, paste the Lichess game link in <b>Your game</b> under <b>My team</b> (or under <b>Fixtures</b>). The app reads the game on Lichess and saves the result.</li>
<li>Or post the Lichess game link in the Telegram group (link your Telegram username on registration or via a host so the bot knows who posted). For a forfeit, swapped colours, neither player turning up, or a disruption claim, ask a host.</li>
</ol>
<h3>Join a season</h3>
<ol>
<li>Sign in. Register first if you are new.</li>
<li>When a season is open for entries, select <b>Join</b> on <b>Home</b>.</li>
<li>Read the season rules and the auction rules. Tick <b>I have read and accept the rules</b>.</li>
<li>Tick <b>Volunteer as captain</b> or <b>Volunteer as host</b> if you want. You cannot tick both. A host cannot be a captain.</li>
<li>Select <b>Join</b>. Home shows your place and your status.</li>
<li>Select <b>Withdraw</b> to leave. You can withdraw until the teams are set.</li>
</ol>
<h3>The waitlist</h3>
<ul>
<li><b>In</b>: your place is inside the planned teams.</li>
<li><b>Pending</b>: enough players joined for one more team. A host decides.</li>
<li><b>Waiting</b>: you are on the waitlist. You get a place if enough players join to fill one more team. A host may also pick you as a mid-season replacement. Waitlisted players come first, in entry order.</li>
<li>When the rules change, the app asks you to accept them again. You keep your place.</li>
<li>The entrant list is on <b>More → Seasons</b> for signed-in players only (players see names and registration times; hosts see full registration details).</li>
</ul>
<h3>Seeding</h3>
<ul>
<li>After entries close, the hosts seed the players. <b>More → Seasons → Seeding</b> shows the table to everyone.</li>
<li>Your <b>true rating</b> is on the Lichess rapid scale. The app uses your Lichess rapid rating. If it is provisional or missing, the app uses your Chess.com rapid rating, your Lichess blitz rating or your Chess.com blitz rating, each plus an offset. A rating that is not provisional comes first. <b>P</b> marks a provisional rating.</li>
<li>Rank = true rating, high to low. Equal rating: the earlier entry ranks higher. Rank sets your pot (A to D, with an optional <b>S</b> tier tag inside Pot A) and your base price.</li>
<li>A host can override a rating (reason is public in the seeding log) or a player&#39;s base price (reason and public log entry are optional).</li>
<li>If a host asks you to captain, a card on <b>Home</b> shows <b>Accept</b> and <b>Decline</b>. You can answer until the teams are set.</li>
</ul>
<h3>Facts</h3>
<ul>
<li>Games must be played on play day 1 or play day 2 of that round (IST) and submitted before 23:00 IST on playing day 2. After that time, ask a host.</li>
<li>A board with no result at round close scores 0 for both players.</li>
<li>Mock rounds are optional practice. They do not count in the league.</li>
<li>Resting players get no reminders.</li>
<li>With an odd number of teams, one team rests in each round (a bye). <b>Fixtures</b> shows <b>Rests: team</b>. A rest scores nothing.</li>
<li>A host can fix a wrong result at any time.</li>
</ul>`;

const CAPTAINS = `
<p>The vice-captain has the same rights as the captain, except renaming the team (captains can rename the team once, and appoint/change the vice-captain, on <b>My team</b> as soon as the auction ends). Either can save lineups; the last save counts.</p>
<p>Vice-captain: a player on the team can volunteer in <b>My team</b>. The captain or a host confirms one volunteer. The captain can also name any teammate. The captain or a host can replace or clear the vice-captain. The vice-captain can step down but cannot name another. A host or organizer cannot be vice-captain.</p>
<h3>Lineup deadline</h3>
<ul>
<li>Send your lineup before 23:30 IST on the day before playing day 1.</li>
<li>Other teams cannot see your lineup before the deadline.</li>
<li>After the deadline, a team sees the other lineups only after it sends its own.</li>
<li>A late lineup costs your team points. The season setting sets the number. The default is 2.</li>
<li>No lineup at 13:00 IST on playing day 1 = forfeit. Your opponent scores every board point; your team scores 0.</li>
<li>A host can waive the penalty.</li>
</ul>
<h3>Lineup rules</h3>
<ul>
<li>A league match defaults to players per team − 2 boards (4 boards for 4- and 6-player teams), and allows any even count from 4 up to the team size. The number of boards is B. Half of B is h. <b>Captain tools</b> under My team show the numbers of your season.</li>
<li>A normal lineup has h A/B players and h C/D players. With 4 boards: 2 A/B + 2 C/D.</li>
<li>The Joker is a lineup with h+1 A/B players and h−1 C/D players. With 4 boards: 3 A/B + 1 C/D. Use it by your second-last league match.</li>
<li>The lineup after the Joker must have h−1 A/B players and h+1 C/D players. With 4 boards: 1 A/B + 3 C/D.</li>
<li>The 3 C/D option is a lineup with h−1 A/B players and h+1 C/D players, by choice. It earns one later lineup with h+1 A/B players.</li>
<li>When all players play in the league (team of 4 players, or league boards equal to team size), there is no Joker, no 3 C/D option and no substitution.</li>
<li>A round in which your team rests (odd number of teams) needs no lineup. An owed lineup carries to your next match.</li>
<li><b>Captain tools</b> under <b>My team</b> show your season path and what is left. Set the lineup, make substitutions and fill in time windows for your players there.</li>
</ul>
<h3>Substitutions and games</h3>
<ul>
<li>After the deadline, you can substitute a player. The season limit applies. The default is 2.</li>
<li>The substitute must come from the same pool group. One exception: the lineup becomes h+1 A/B (with 4 boards: 3 A/B + 1 C/D) through the Joker or an earned lineup.</li>
<li>Substitutions are off when all players play in the league (4-player teams, or league boards = team size).</li>
<li>You can fill time slots for your players and submit Lichess game links for finished games.</li>
</ul>
<h3>Board coverage</h3>
<ul>
<li>Every player plays each league board a minimum number of times in the league phase. The organizers set the minimum when they create the season (normally once). Check the <b>Board coverage</b> tab.</li>
<li>A replacement takes over the boards that the player he replaced already played. Example: the player played boards 1 and 3, so the replacement still needs boards 2 and 4. Each player keeps his own games.</li>
</ul>
<h3>Playoffs</h3>
<ul>
<li>All players of your team play, one on each board. The number of players per team (4 to 12) is a season setting, so a playoff match has that many boards. Default board points start at the number of players and fall by 0.5 for each board, with +0.5 on the last board for 6 and 10 players (for example 6, 5.5, 5, 4.5, 4, 4 for 6 players; a forfeit scores the sum, 29).</li>
<li>Playoff colours are balanced by board points: the board points of a team's White boards equal the board points of its Black boards. Colour code 1 gives the first-listed team White on the balanced White boards and Black on the rest; colour code 2 reverses them.</li>
<li>A Destiny Swap swaps the boards of two of your players. Do it within 2 hours after the lineups show.</li>
<li>A tiebreak uses the player with the fewest league games. If several players share that number, you pick one.</li>
<li>Play the tiebreak game as 5+5 on Lichess. When it is finished, paste the Lichess game link under the tiebreak. The app reads the game and saves the result. Either player may play White.</li>
</ul>
<h3>If a player leaves</h3>
<ol>
<li>Tell a host if a player is disqualified or leaves for an emergency.</li>
<li>The host adds the replacement.</li>
<li>Pick lineups as usual.</li>
</ol>
<h3>Auction (captains)</h3>
<ol>
<li>Open <b>More → Auction</b>. Anyone can watch. Sign in as a captain to bid.</li>
<li>The <b>Lot</b> tab shows the player, the pot, the base price, the price now, the leader and a 15-second clock. Each bid resets the clock.</li>
<li>Select <b>Bid</b>. The button shows the next price: base price first, then +0.25L (A/B) or +0.20L (C/D). A button that is grey shows the reason.</li>
<li>Your max bid is on the screen. It is your wallet minus the money the app reserves for your open slots. <b>Pots</b> shows the numbers, so you can check it.</li>
<li>When the clock ends, the server sells to the leader. <b>Sold</b> shows for 5 seconds. When only one team can take a player, the app sells him to that team at base price (auto-sale).</li>
<li>A player without a bid comes up again in <b>Round 2</b>.</li>
<li>Then the pick round runs. On your turn, select <b>Pick</b> on a legal player. You have 60 seconds. After that the app picks the cheapest legal player for you.</li>
<li>Under the bid box, <b>Player stats</b> shows the player's ratings, last results and games from Lichess and Chess.com, when the hosts fetched them. Reload the page to see a new fetch.</li>
<li><b>Teams</b> shows every team: pot counts, both wallets, reserves, max bid, average rating and players. <b>Log</b> shows every step and a TSV download.</li>
<li>The seed hash is on every tab. After the auction, the seed shows and anyone can select <b>Check draw</b>.</li>
</ol>
`;

const HOSTS = `
<h3>First sign-in</h3>
<ol>
<li>Being in the hosts list does not create a login. If you have never registered, select <b>New player? Register</b> with the email in the hosts list, then open the confirmation link.</li>
<li>Sign in with that email and your password. <b>Forgot password?</b> works only after you register.</li>
</ol>
<h3>Organizers and season hosts</h3>
<ul>
<li>The 3 organizers have host rights in every season. The top bar shows <b>· organizer</b>.</li>
<li>Only organizers create or delete a season.</li>
<li>An organizer adds a season host for one season with <b>Add season host</b> under <b>More → Seasons</b>. The season host has host rights only in that season. The top bar shows <b>· host</b>.</li>
<li>In this guide, "host" means an organizer or a season host.</li>
</ul>
<h3>Start a new season</h3>
<ol>
<li>Open <b>Seasons</b>. Set the number of teams (4 to 30, odd or even), the players per team (4, 6, 8, 10 or 12), the league boards (even, 4 to players per team; default players − 2, min 4) and the league legs (1 = single round robin, 2 = double round robin). Select <b>Create season</b>. These four settings and the board minimum are fixed once the season starts. The form shows the highest possible board minimum. Board points follow board k = boards − 0.5 × (k − 1) (with +0.5 on the last board for 6 and 10 boards so White and Black have equal board points). A forfeit gives the opponent the sum of all board points.</li>
<li>With an odd number of teams the app adds a phantom team when it generates the fixtures. The team that meets the phantom team rests in that round. Each team rests once per leg. A rest scores nothing.</li>
<li>Open <b>Setup</b>. Complete <b>Season rules</b>.</li>
<li>Optional manual roster import (under <b>Advanced: manual roster import</b> on Setup, only if skipping entries and the auction): paste team, player, Lichess, pot, email, role, Telegram, Chess.com (Telegram and Chess.com are optional). Role: <b>c</b> captain, <b>vc</b> vice-captain, <b>host</b> host of this season. Every player needs an email. Select <b>Check roster</b>. Fix any line the check names. Select <b>Import</b>.</li>
<li>Open <b>Captains and vice-captains</b>. Check one captain and one vice-captain for each team. Select <b>Save captains</b>.</li>
<li>Open <b>Lichess ratings</b>. Select <b>Fetch Lichess ratings</b> just before the start. The app stores each player's Lichess rapid rating for <b>Hot form</b> (Table → Players; shown from round 3 onwards). After the start a fetch fills only players without a rating.</li>
<li>Open <b>Fixtures</b>. Select <b>Generate fixtures</b>. Set the playing days and the colour codes.</li>
<li>Open <b>Mock rounds</b>. Optionally add practice rounds after the auction (preferred when many new entrants join; no hard cap).</li>
<li>Set up the <b>Telegram bot</b> (<b>Start bot</b> / <b>Stop bot</b> on Setup; posts at 09:00, 13:00, 17:00 and 21:00 IST on playing days, and stops automatically when the season completes).</li>
<li>Select <b>Start season</b>.</li>
</ol>
<h3>Entries &amp; player pool</h3>
<ol>
<li>Open <b>Setup → Entries &amp; player pool</b>. Optionally set a <b>Closing date (IST)</b> (and time, default 23:59 IST) and select <b>Open entries</b>. Self-registration closes automatically once the closing date passes.</li>
<li>Hosts can extend or change the closing date at any time, or use <b>+ Add player (host)</b> to register late players directly after entries close.</li>
<li>The registered players table shows every entrant with a selection checkbox (first planned teams × players checked by default, later entrants unchecked), Reg #, Name, SPL rating (Lichess/Chess.com), Seeding/Pot, Lichess, Chess.com, Telegram and Email.</li>
<li>Select <b>Fetch ratings (all entrants)</b> to see SPL ratings across both checked and waitlisted players, toggle individual checkboxes if needed, or use the team-expansion banner when enough players register to form extra teams (even or odd).</li>
<li>With fewer entrants than planned, use <b>Reduce teams</b>. The minimum is 4 teams.</li>
<li>Select <b>Close entries</b> (or let the closing date pass) before freezing ratings in Seeding. Checked players enter seeding and the auction; unchecked players stay on the waitlist.</li>
<li>Select <b>Download entries (TSV)</b> for a list of every entrant with contacts.</li>
<li>A season host can be added when the season is created, or later under <b>More → Seasons</b>.</li>
<li>A host or organizer cannot volunteer as captain.</li>
</ol>
<h3>Seeding</h3>
<ol>
<li>Close the entries. Open <b>Setup → Seeding</b>.</li>
<li>Select <b>Fetch ratings</b>. The app reads Lichess and Chess.com for each player who is in. Chess.com is read one player at a time, so this takes time. Fetch again at any time before the freeze.</li>
<li>Select <b>Fetch player stats</b> before the auction, so captains see each player's games. It takes some minutes: keep the tab open. <b>Fetch again</b> also reads players fetched in the last 24 hours.</li>
<li>Read the offsets line. With fewer than 8 pairs the app uses the default: Chess.com rapid +250, Lichess blitz +200, Chess.com blitz +400.</li>
<li>Use <b>Override</b> on a player for a single rating override (reason ≥ 5 characters) or base price override (reason &amp; public log toggle optional), or <b>Bulk rating override</b> for several players at once.</li>
<li>Select <b>Freeze ratings</b>. The freeze stores the offsets. <b>Unfreeze</b> needs a public reason.</li>
<li>Set the pot sizes (empty = default), optional S-tier count in Pot A, the base price bands and the wallets A/B and C/D. <b>Suggest split</b> divides a purse by the base prices of each group.</li>
<li>Select <b>Pick captain</b> for each team. A volunteer is captain at once. Any other player is asked and must accept on <b>Home</b>. A host or organizer cannot be a captain.</li>
<li>Read <b>Start check</b>. Every line must pass before the auction can start. A red wallet is below its start reserve.</li>
</ol>
<ul>
<li>After the teams are set, seeding is fixed.</li>
<li>Every host action is in the public seeding log.</li>
</ul>
<h3>Regular work</h3>
<ul>
<li><b>Fixtures</b>: close each round with <b>Close Round N</b>. A league match with a missing lineup at 13:00 IST on playing day 1 becomes a forfeit on its own; select <b>Undo forfeit</b> only for a genuine reason. In the playoffs, select <b>Confirm forfeit</b>.</li>
<li><b>Fixtures</b>: record late results. Fix a wrong result at any time.</li>
<li><b>Fixtures</b> and <b>Playoffs</b>: when a host records or changes a result for a disrupted game, tick <b>Disrupted game</b> and pick the claiming team (10 full moves minimum; ±3.0 evaluation rule settled manually in Telegram). You can also mark a saved Lichess replay without removing the check mark. <b>Table</b> lists each team's count (up to 3).</li>
<li><b>My team games</b>: pick the team, open <b>Captain tools</b>, correct any lineup. Select <b>Save correction (host)</b>. Handle substitutions.</li>
<li><b>League table</b>: select <b>Waive penalty</b>. Set the team-battle bonus places.</li>
<li><b>Playoffs</b>: select <b>Create match</b>. Set the days and the colours.</li>
<li><b>Rules</b>: select <b>Edit rules</b>. Paste the rulebook.</li>
<li><b>Setup</b>: select <b>Download season backup (JSON)</b> after each round.</li>
</ul>
<h3>A host who plays</h3>
<ul>
<li>In a match of your own team you are a player, or the captain if you are one. You see the opponent's lineup only after 23:30 IST on the deadline day, once your team's lineup is in.</li>
<li>In your own match you make no host corrections: no lineup correction, no result correction, no forfeit change, no penalty waiver. Another host does these.</li>
<li>In every other match you keep all host rights.</li>
</ul>
<h3>Replace a player</h3>
<ol>
<li>Open <b>Setup</b>. Open <b>Replace a player</b>.</li>
<li>Pick the team and the player who leaves.</li>
<li>To use a waitlisted entrant, pick him in <b>Waitlisted entrants come first</b>. The list is in entry order.</li>
<li>Pick the reason: Disqualified or Withdrew.</li>
<li>Pick the first round the player misses. The replacement plays from that round.</li>
<li>Enter the replacement's name and Lichess ID. The email is optional.</li>
<li>Tick the check box. Select <b>Replace player</b>. The app cannot undo a replacement.</li>
</ol>
<ul>
<li>The replacement takes the pot of the player who leaves.</li>
<li>Past games and results stay.</li>
<li>In lineups of that round and later, the replacement takes the board of the leaving player.</li>
<li>A replacement does not use a substitution.</li>
<li>Captains cannot pick the leaving player.</li>
<li>If the leaving player was captain, pick a new captain on <b>Setup</b> then <b>Captains</b>.</li>
<li>The replacement registers with the same Lichess ID to sign in.</li>
<li>If you do not know the replacement yet, leave the replacement fields empty. The player leaves the team. Lineups that are already in keep the player: the captain or a host changes them.</li>
<li>Add the replacement later with the same form.</li>
</ul>
<h3>Playoffs and ties</h3>
<ul>
<li>Playoff format, team count, Destiny Swap limit and playoff board points can be edited on <b>Setup</b> until the first playoff match is created. White and Black board points must be equal; a save with no exact White/Black split is refused.</li>
<li>Captains can use a Destiny Swap within 2 hours after the lineups show.</li>
<li>In a tiebreak, a host can pick the player if several players share the fewest league games.</li>
<li>A tiebreak result is posted with the Lichess game link. A host can record a tiebreak result without a link, for a forfeit or a dispute.</li>
</ul>
<h3>Auction (hosts)</h3>
<ol>
<li>Open <b>Setup → Seeding</b>. When every start check line passes, select <b>Create teams</b>. The app makes one team per captain and shows the seed hash. Seeding is then fixed.</li>
<li>Before the start you can undo the teams. Enter a public reason of at least 5 characters. Select <b>Undo teams</b>.</li>
<li>Select <b>Start auction</b>. Open <b>More → Auction</b> to run it.</li>
<li><b>Pause</b> stops the clock. <b>Resume</b> gives the lot its remaining time.</li>
<li><b>Undo last sale</b> works after a sale (not an auto-sale), before the next lot. Pause first, so the form stays. Enter a public reason. The same player comes up again at his base price.</li>
<li>You can bid or pick for any team. Choose the team. The log shows your name.</li>
<li>After the auction, select <b>Check draw</b>. The app recomputes every lot from the revealed seed.</li>
</ol>
`;

export function guideHtml(role, tc = '10+5') {
  const open = (r) => (role === r || (role !== 'captain' && role !== 'host' && r === 'player') ? ' open' : '');
  return `<p class="sub">SPL Desk manages lineups, time slots and results for the chess league. Open it at https://knightoutpost.github.io/spl-desk/.</p>
<p class="sub">Five buttons: <b>Home</b> (your tasks and deadlines), <b>My team</b> (your team's games, your game, captain tools), <b>Fixtures</b> (League, Mock rounds, Playoffs), <b>Table</b> (Teams, Players, Board coverage), <b>More</b> (Rules, Guide, Seasons, Setup for hosts).</p>
<details${open('player')}><summary><b>Players</b></summary>${PLAYERS.replace('{TC}', tc)}</details>
<details${open('captain')}><summary><b>Captains</b></summary>${CAPTAINS}</details>
<details${open('host')}><summary><b>Organizers and hosts</b></summary>${HOSTS}</details>`;
}
