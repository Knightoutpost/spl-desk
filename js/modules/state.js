// Module state (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).

// LG = the loaded season (league rounds, with LG.mock = mock rounds).
// S  = the part the current screen shows: LG, or LG.mock when a mock round is selected on a round screen.
export let store, me = null, seasons = [], LG = null, S = null, loadedAt = 0, hosts = [];
// EN = season entries of the loaded season (migration 014): list = entrants in order, mine = own entry, hash = hash of the rules text the player sees.
export let EN = { list: [], mine: null, hash: '', pool: [], unentered: [] };
// SD = seeding of the loaded season (migration 016): table = "in" entrants with true rating, rank, pot, base price; teams, check, offsets (measured now), log.
export let SD = { table: [], teams: [], check: [], offsets: null, log: [] };
// Vice-captain volunteering (migration 018, IH-4). VV = volunteers by team id, for the teams this person may see.
export let VV = {};
// SP = season-by-season participating players cache (sid -> { loading, promise, rows, err }).
export let SP = {};
// AU = the auction state of the loaded season (null = no teams yet), offset = server clock minus local clock, log = auction_log rows, check = Check draw result.
// fail = the last load failed (with st = null the state is unknown, not "no teams yet"). drawn = the sig the screen shows.
// settle = the auction ended and the season (its teams) still has to be loaded again.
export const noAuction = () => ({ st: null, sid: null, sig: '', drawn: null, offset: 0, log: [], logV: -1, check: null, fail: false, perm: null, settle: false });
export let AU = noAuction();

// Other modules read these as live imports and change them only through the setters (an import cannot be assigned).
export const setStore = x => (store = x);
export const setMe = x => (me = x);
export const setSeasons = x => (seasons = x);
export const setLG = x => (LG = x);
export const setS = x => (S = x);
export const setLoadedAt = x => (loadedAt = x);
export const setHosts = x => (hosts = x);
export const setEN = x => (EN = { list: [], mine: null, hash: '', pool: [], unentered: [], ...x });
export const setSD = x => (SD = x);
export const setVV = x => (VV = x);
export const setSP = x => (SP = x);
export const setAU = x => (AU = x);
