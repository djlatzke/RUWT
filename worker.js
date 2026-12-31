// Tilt on Cloudflare: serves the app, watches live games every minute, and sends push alerts.
// CORE below is lifted from index.html by build.mjs, so alerts always use the app's own ratings.
import { DurableObject } from 'cloudflare:workers';

const CORE = (() => {

// Rename the app in one place: this fills the banner and the browser tab.
const APP_NAME = 'Tilt';

/* =====================================================================
   CONFIG — edit here to change teams, services, or channel numbers
   ===================================================================== */
const TZ = 'America/New_York';

// Favorites. min = rating floor, bonus = points added, mark = icon shown.
const FAVORITES = {
  nfl:   { GB:  {min:92, mark:'⭐'} },   // Packers: always top of the board
  mlb:   { MIL: {min:90, mark:'⭐'} },   // Brewers: same

  nhl:   { CHI: {min:84, mark:'⭐'}, CAR: {min:80, mark:'⭐'} },
  ncaab: { WIS: {min:84, mark:'⭐'}, ILL: {min:72, bonus:10, mark:'✨'} },
  ncaaf: { WIS: {min:84, mark:'⭐'}, ILL: {min:72, bonus:10, mark:'✨'} },
  // Wisconsin hockey is #1 in the country — Dec 2026 — and Dan's alma mater.
  chky:  { WIS: {min:88, mark:'⭐'} },
  // Bucks keep a star, but the NBA is the lowest-priority league on the board.
  nba:   { MIL: {min:70, mark:'⭐'} },
  wvb:   { WIS: {min:88, mark:'⭐'}, ILL: {min:72, bonus:10, mark:'✨'} },
};
// ESPN spells a school differently by sport (college hockey uses WISC). Match on the
// school's location name too, so a new abbreviation can't silently drop a favorite.
const FAV_ALIAS = { WISC:'WIS', WISCO:'WIS', ILLINI:'ILL' };
const FAV_SCHOOL = { 'Wisconsin':'WIS', 'Illinois':'ILL' };
function favFor(L, t){
  const f = FAVORITES[L.key] || {};
  return f[t.abbreviation] || f[FAV_ALIAS[t.abbreviation]] || (L.college || L.key === 'wvb' ? f[FAV_SCHOOL[t.location]] : null) || null;
}

// Big Ten volleyball programs (ESPN abbreviations) — the volleyball feed has no
// conference id, so the list stands in for one.
const B1G_VB = ['WIS','NEB','PSU','PUR','MINN','IU','ILL','MICH','MSU','OSU','ORE','WASH','UCLA','USC','IOWA','MD','NU','RUTG'];

// Tennis tiers. Anything not matched here never reaches the board — that filters out
// challengers, ITF events and qualifying draws. tier 3 needs a seeded player to show.
const TENNIS_TIERS = [
  {tier:1, bonus:30, re:/australian open|roland garros|french open|wimbledon|^us open|us open tennis/i},
  {tier:2, bonus:20, re:/indian wells|bnp paribas|miami open|monte-?carlo|mutua madrid|madrid open|internazionali|italian open|national bank open|canadian open|rogers cup|cincinnati|western & southern|shanghai|rolex paris|paris masters|nitto atp|atp finals|wta finals|laver cup|davis cup|billie jean king cup|united cup|china open|beijing|wuhan open|dubai duty free|qatar open|charleston|credit one|winston-salem/i},
  {tier:3, bonus:8,  re:/queen's|halle|terra wortmann|barcelona open|rio open|acapulco|abierto mexicano|vienna|erste bank|basel|swiss indoors|toray|japan open|tokyo|hamburg|citi open|washington open|eastbourne|stuttgart|adelaide international|brisbane international|auckland|guadalajara open/i},
];
function tennisTier(name){ return TENNIS_TIERS.find(t => t.re.test(name || '')) || null; }

// Which Sunday-afternoon games local FOX and CBS actually carry in Charlotte (28173).
// Nobody publishes this as data — the506.com builds the maps by hand each week — so
// this is a weekly list, keyed by the game's date in ET. Each entry is [away, home].
// Anything not listed falls to Sunday Ticket. Tap a channel logo on any NFL game to
// correct it yourself; that override is remembered and beats this list.
const LOCAL_NFL = {
  '2026-10-18': [['CAR','PHI'], ['CHI','ATL'], ['BUF','LV']],
  '2026-12-27': [['CAR','PIT'], ['CLE','BAL'], ['SF','KC']],
};
// Sunday Ticket only ever holds FOX and CBS games kicking off Sunday 1:00–4:25 ET.
// Everything else (Thu, Fri, Sat, Sun night, Mon, 9:30am overseas) airs nationally.
function sundayAfternoon(g){
  const parts = new Intl.DateTimeFormat('en-US',{timeZone:TZ, weekday:'short', hour:'numeric', hour12:false}).formatToParts(g.start);
  const get = t => parts.find(x => x.type === t)?.value;
  const hr = Number(get('hour')) % 24;
  return get('weekday') === 'Sun' && hr >= 12 && hr < 18;
}

// Wisconsin volleyball's televised matches. Everything not listed is B1G+ streaming,
// which is the league's own rule for conference matches. Keyed by date in ET.
// Source: uwbadgers.com broadcast schedule. Times and networks can still change.
const WVB_TV = {
  '2026-08-22':'FOX', '2026-09-02':'FS1', '2026-09-03':'FS1', '2026-09-17':'BTN',
  '2026-09-27':'BTN', '2026-10-01':'BTN', '2026-10-04':'BTN', '2026-10-08':'BTN',
  '2026-10-10':'FOX', '2026-10-18':'BTN', '2026-10-23':'BTN', '2026-10-25':'FS1',
  '2026-11-08':'FS1',
};
function wvbChannel(net){
  return ({
    BTN: {label:'BTN', ch:610, bg:'#0088ce', dom:'bigten.org'},
    FS1: {label:'FS1', ch:219, bg:'#003a70', dom:'foxsports.com'},
    FS2: {label:'FS2', ch:618, bg:'#003a70', dom:'foxsports.com'},
    FOX: {label:'FOX', ch:46, bg:'#003a70', img:FOX_TILE, noFeedArt:true},
  })[net] || null;
}

// Networks that reach every market: never a Sunday Ticket game.
const CFP_RE = /college football playoff|\bcfp\b|national championship/i;
const NFL_NATIONAL = /NBC|ESPN|ABC|Prime|Netflix|Peacock|NFLN|NFL Network/i;

// Teams Dan watches but doesn't treat as his own — a nudge, not a star.
const SECOND_TIER = { mlb: { CHC: 8 } };   // Cubs interest on top of the NL race weighting

// The NL seeding picture the Brewers are fighting through. Games among these teams
// move the standings that matter, so each side in the race adds weight.
const NL_RACE = ['MIL','CHC','LAD','ATL','PHI','SD','ARI'];

// Packers context: division rivals first, the rest of the conference a nudge behind.
const NFC_NORTH = ['GB','CHI','MIN','DET'];
const NFC = ['ARI','ATL','CAR','CHI','DAL','DET','GB','LAR','MIN','NO','NYG','PHI','SEA','SF','TB','WSH'];
// Second-tier teams get a lift but can never outrank a game with a favorite in it.
const SECOND_TIER_CAP = 86;

// Charlotte-proximity ACC schools — secondary to the Big Ten, per your rules.
const LOCAL_COLLEGE = ['DUKE','UNC','NCST'];

// Events ESPN doesn't carry (LOVB volleyball, padel). Add rows here by hand;
// they render like golf events. Leave empty and nothing shows.
// {label:'LOVB', color:'#7b2d8b', name:'Atlanta vs Omaha', start:'2027-01-12T19:00:00-05:00',
//  channels:['USA Network'], rating:55, venue:'Atlanta'}
const MANUAL_EVENTS = [];

// Leagues pulled from ESPN's public scoreboard feed.
// months = [first, last] in season, 1-12, wrapping across New Year. Out-of-season
// leagues aren't polled, which keeps the 30-second refresh light.
const LEAGUES = [
  {key:'nfl',   label:'NFL',    path:'football/nfl',                      color:'#013369', base:62, months:[8,2], weekly:true},
  {key:'ncaaf', label:'CFB',    path:'football/college-football',         color:'#7a1f1f', base:44, college:true, qs:'groups=80', months:[8,1], weekly:true},
  {key:'mlb',   label:'MLB',    path:'baseball/mlb',                      color:'#041E42', base:42, months:[2,11]},
  {key:'wbc',   label:'WBC',    path:'baseball/world-baseball-classic',   color:'#1a4d9e', base:62, months:[2,3]},
  {key:'nhl',   label:'NHL',    path:'hockey/nhl',                        color:'#3a3d42', base:48, months:[9,6]},
  {key:'chky',  label:'CHKY',   path:'hockey/mens-college-hockey',        color:'#1d3557', base:42, college:true, months:[10,4]},
  {key:'ncaab', label:'CBB',    path:'basketball/mens-college-basketball',color:'#c45a10', base:44, college:true, qs:'groups=50', months:[11,4]},
  {key:'nba',   label:'NBA',    path:'basketball/nba',                    color:'#1d428a', base:20, watchableOnly:true, months:[10,6]},
  {key:'wvb',   label:'VB',     path:'volleyball/womens-college-volleyball', color:'#c5050c', base:50, months:[8,12]},
  {key:'golf',  label:'PGA',    path:'golf/pga',                          color:'#7ec87a', base:55, event:true, darkText:true},
  {key:'eur',   label:'DPWT',   path:'golf/eur',                          color:'#0b5394', base:46, event:true},
  {key:'lpga',  label:'LPGA',   path:'golf/lpga',                         color:'#b5179e', base:44, event:true},
  // Slug I'm less sure of — marked optional so a 404 doesn't show as a broken feed.
  {key:'champ', label:'CHAMPS', path:'golf/champions-tour',               color:'#6b705c', base:38, event:true, optional:true},
  // F1: every session lives in one event; Race, Sprint and Qualifying each get a row.
  {key:'f1',    label:'F1',     path:'racing/f1',                         color:'#e10600', base:58, event:true, racing:true, months:[2,12]},
  {key:'atp',   label:'TENNIS', path:'tennis/atp',                        color:'#f5d800', base:42, tennis:true, darkText:true},
  {key:'wta',   label:'TENNIS', path:'tennis/wta',                        color:'#f5d800', base:40, tennis:true, darkText:true},
];
const inSeason = L => {
  if(!L.months) return true;
  const m = Number(new Intl.DateTimeFormat('en-US',{timeZone:TZ, month:'numeric'}).format(new Date()));
  const [a,b] = L.months;
  return a <= b ? (m >= a && m <= b) : (m >= a || m <= b);
};

// Logos come from public favicon endpoints — real brand marks, no key, no build step.
// Two providers so one outage doesn't blank the column; a wordmark pill is the last resort.
const sqLogo = (bg, text, size) => '' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="13" fill="${bg}"/>` +
  `<text x="32" y="${38 + (size > 15 ? 2 : 0)}" font-family="Helvetica,Arial,sans-serif" font-size="${size}" font-weight="700" fill="#fff" text-anchor="middle">${text}</text></svg>`);
const ESPN_PLUS  = sqLogo('#c8102e', 'ESPN+', 14);
const ESPN_TILE  = sqLogo('#c8102e', 'ESPN', 15);
const ESPN2_TILE = sqLogo('#c8102e', 'ESPN2', 13);
const ESPNU_TILE = sqLogo('#c8102e', 'ESPNU', 13);
const ESPNN_TILE = sqLogo('#c8102e', 'NEWS', 14);
const MLBTV_SQ   = sqLogo('#041E42', 'MLB.TV', 12);
// Official Sunday Ticket mark, embedded so it never depends on an outside host.
const SUNDAY_TKT = '';
// Fox rebranded: both ESPN's artwork and fox.com's favicon now serve the FOX One
// mark, so the broadcast network gets a wordmark of its own.
const FOX_TILE = '';

const LOGO1 = d => `https://www.google.com/s2/favicons?sz=64&domain=${d}`;
const LOGO2 = d => `https://icons.duckduckgo.com/ip3/${d}.ico`;

// DirecTV Stream MySports channels (Charlotte). ch = guide number. dom = logo lookup.
// Each entry: regex on ESPN broadcast name → how Dan watches it.
const SOURCES = [
  [/^espn ?unl|^espn\+|^espn app|nhl power play/i, {caption:'ESPN+', label:'ESPN+', bg:'#c8102e', svc:'ESPN+', img:ESPN_PLUS, stream:true}],
  [/b1g\+|btn\+|big ?ten\+/i,  {caption:'BTN+', label:'BTN+', bg:'#0088ce', svc:'BTN+', dom:'bigtenplus.com', alt2:'bigten.org', stream:true}],
  [/fox ?one/i,              {label:'FOX', ch:46, bg:'#003a70', img:FOX_TILE, noFeedArt:true}],
  [/^espn2$/i,               {caption:'ESPN2', label:'ESPN2', ch:209, bg:'#c8102e', img:ESPN2_TILE}],
  [/^espnu$/i,               {caption:'ESPNU', label:'ESPNU', ch:208, bg:'#c8102e', img:ESPNU_TILE}],
  [/^espnews$/i,             {caption:'ESPNews', label:'ESPNEWS', ch:207, bg:'#c8102e', img:ESPNN_TILE}],
  [/^espn$/i,                {caption:'ESPN', label:'ESPN', ch:206, bg:'#c8102e', img:ESPN_TILE}],
  [/^abc$/i,                 {label:'ABC', ch:9, bg:'#000', also:'ESPN app', dom:'abc.com'}],
  [/^cbs$/i,                 {label:'CBS', ch:3, bg:'#0033a0', dom:'cbs.com'}],
  [/^nbc$/i,                 {label:'NBC', ch:36, bg:'#6c2dc7', also:'Peacock', dom:'nbc.com'}],
  [/^fox$/i,                 {label:'FOX', ch:46, bg:'#003a70', img:FOX_TILE, noFeedArt:true}],
  [/sec ?net|^secn/i,        {label:'SECN', ch:611, bg:'#004b8d', also:'ESPN app', dom:'espn.com'}],
  [/^acc ?n|acc network/i,   {label:'ACCN', ch:612, bg:'#013ca6', also:'ESPN app', dom:'espn.com'}],
  [/big ?ten|^btn/i,         {caption:'BTN', label:'BTN', ch:610, bg:'#0088ce', dom:'bigten.org'}],
  [/cbs ?sports ?net|^cbssn/i,{label:'CBSSN', ch:221, bg:'#0033a0', dom:'cbssports.com'}],
  [/^fs ?1$|fox sports 1/i,  {caption:'FS1', label:'FS1', ch:219, bg:'#003a70', dom:'foxsports.com'}],
  [/^fs ?2$|fox sports 2/i,  {caption:'FS2', label:'FS2', ch:618, bg:'#003a70', dom:'foxsports.com'}],
  [/golf/i,                  {label:'Golf', ch:218, bg:'#1b5e20', also:'Peacock', dom:'golfchannel.com'}],
  [/tennis ?ch|^tennis$/i,   {label:'Tennis Ch', ch:217, bg:'#2e7d32', dom:'tennischannel.com'}],
  [/nhl ?net/i,              {label:'NHLN', ch:215, bg:'#000', dom:'nhl.com'}],
  [/mlb ?net(work)?|^mlbn$/i, {caption:'MLB Net', label:'MLB Network', ch:213, bg:'#041E42', dom:'mlb.com'}],
  [/nfl ?net/i,              {label:'NFLN', ch:212, bg:'#013369', dom:'nfl.com'}],
  [/nba ?tv/i,               {label:'NBA TV', ch:216, bg:'#1d428a', dom:'nba.com'}],
  [/league ?pass|nba ?lp/i,  {label:'League Pass', bg:'#1d428a', dom:'nba.com', notMine:true}],
  [/^nbcsn$|nbc sports network/i, {label:'Peacock', bg:'#000', svc:'Peacock', dom:'peacocktv.com'}],
  [/^tbs$/i,                 {label:'TBS', ch:247, bg:'#222', also:'HBO Max', dom:'tbs.com'}],
  [/^tnt|tnt sports/i,       {label:'TNT', ch:245, bg:'#222', also:'HBO Max', dom:'tntdrama.com'}],
  [/trutv/i,                 {label:'truTV', ch:246, bg:'#222', also:'HBO Max', dom:'trutv.com'}],
  [/^usa/i,                  {label:'USA', ch:242, bg:'#1c3f94', also:'Peacock', dom:'usanetwork.com'}],
  [/peacock|nbcsn/i,         {label:'Peacock', bg:'#000', svc:'Peacock', dom:'peacocktv.com'}],
  [/prime/i,                 {label:'Prime', bg:'#00a8e1', svc:'Prime Video', dom:'primevideo.com'}],
  [/apple/i,                 {label:'Apple TV', bg:'#000', svc:'Apple TV', dom:'tv.apple.com'}],
  [/netflix/i,               {label:'Netflix', bg:'#e50914', svc:'Netflix', dom:'netflix.com'}],
  [/hbo|^max$/i,             {label:'HBO Max', bg:'#002be7', svc:'HBO Max', dom:'max.com'}],
  [/disney/i,                {label:'Disney+', bg:'#113ccf', svc:'Disney+', dom:'disneyplus.com'}],
  [/hulu/i,                  {label:'Hulu', bg:'#1ce783', svc:'Hulu', dark:true, dom:'hulu.com'}],
  [/mlb\.?tv/i,              {caption:'MLB.TV', label:'MLB.TV', bg:'#041E42', svc:'MLB.TV', mlbtv:true, dom:'mlb.com'}],
  [/tubi/i,                  {label:'Tubi', bg:'#7408ff', svc:'free', dom:'tubitv.com'}],
  [/victory/i,               {label:'Victory+', bg:'#333', svc:'free', dom:'victoryplus.com'}],
];

/* =====================================================================
   STATE
   ===================================================================== */
const state = {
  games: [], filters: loadJSON('ruwt.filters', {day:'today', status:'all', sport:'all', sort:'rating', show:'all'}),
  lastOk: null, error: null, prevScores: new Map(), oddsCache: loadJSON('ruwt.odds', {}),
  timer: null, loading: false, feeds: {}, oddsFetched: {}, peakMargin: {}, seenNames: {}, unmatched: {},
  wp: {}, wpFetched: {}, buzz: {}, buzzFetched: {},
  localFix: loadJSON('ruwt.localfix', {}),
  netArt: loadJSON('ruwt.netart', {}),
};
function loadJSON(k, d){ try{ const v = localStorage.getItem(k); return v ? {...d, ...JSON.parse(v)} : d; }catch{ return d; } }
function saveJSON(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch{} }
function getSetting(k, d=''){ try{ return localStorage.getItem(k) ?? d; }catch{ return d; } }
function setSetting(k, v){ try{ localStorage.setItem(k, v); }catch{} }

/* =====================================================================
   DATES (always Eastern)
   ===================================================================== */
const fmtKey  = new Intl.DateTimeFormat('en-CA',{timeZone:TZ, year:'numeric', month:'2-digit', day:'2-digit'});
const fmtTime = new Intl.DateTimeFormat('en-US',{timeZone:TZ, hour:'numeric', minute:'2-digit'});
const fmtDay  = new Intl.DateTimeFormat('en-US',{timeZone:TZ, weekday:'short'});
const fmtLong = new Intl.DateTimeFormat('en-US',{timeZone:TZ, weekday:'long', month:'short', day:'numeric'});
const dayKey = d => fmtKey.format(d);                 // 2026-09-16
const shiftDay = (d, n) => new Date(d.getTime() + n*86400000);
const ymd = d => dayKey(d).replace(/-/g,'');

/* =====================================================================
   FETCH
   ===================================================================== */
async function getJSON(url, ms=12000){
  const ctl = new AbortController(); const t = setTimeout(()=>ctl.abort(), ms);
  try{
    const r = await fetch(url, {signal:ctl.signal, cache:'no-store'});
    if(!r.ok) throw new Error(r.status + ' ' + r.statusText);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function fetchLeague(L){
  const base = `https://site.api.espn.com/apis/site/v2/sports/${L.path}/scoreboard`;
  const q = L.qs ? '?' + L.qs : '';
  const parse = data => {
    const lg = (data.leagues || [])[0];
    const art = (lg?.logos || []).find(x => (x.rel || []).includes('default')) || (lg?.logos || [])[0];
    if(art?.href) L.logo = art.href;          // MLB, NFL, PGA TOUR etc. ship their own mark
    return (data.events || []).flatMap(ev => normalizeEvent(L, ev)).filter(Boolean);
  };

  // Football, golf and tennis have no usable date parameter: their default view is
  // the current week / current tournaments, which is what we want anyway.
  if(L.weekly || L.event || L.tennis) return parse(await getJSON(base + q));

  // Everything else: one request per day. A date RANGE is rejected by these endpoints.
  const now = new Date();
  const days = [-1, 0, 1].map(n => ymd(shiftDay(now, n)));
  const res = await Promise.allSettled(days.map(d => getJSON(base + (q ? q + '&' : '?') + 'dates=' + d)));
  const ok = res.filter(r => r.status === 'fulfilled').map(r => r.value);
  if(!ok.length) return parse(await getJSON(base + q));   // fall back to today's default view
  const seen = new Set();
  return ok.flatMap(parse).filter(g => seen.has(g.id) ? false : seen.add(g.id));
}

// ESPN's per-tour golf scoreboard often omits holes played. The general golf
// leaderboard endpoint carries it, so live events get a second lookup keyed by name.
async function enrichGolf(games){
  const live = games.filter(g => g.isEvent && !g.racing && g.state === 'in' && (g.board || []).length);
  if(!live.length) return;
  const tries = [
    'https://site.api.espn.com/apis/site/v2/sports/golf/leaderboard',
    'https://site.web.api.espn.com/apis/site/v2/sports/golf/leaderboard',
  ];
  const key = n => (n || '').toLowerCase().replace(/[^a-z]/g,'');
  for(const url of tries){
    try{
      const data = await getJSON(url);
      const evs = data.events || data.leaderboard || [];
      let hits = 0;
      for(const g of live){
        // Match on event id first; fall back to a loose name match.
        const ev = evs.find(e => String(e.id) === String(g.eventId))
                || evs.find(e => key(e.name || e.shortName).includes(key(g.name).slice(0,14)));
        const players = (ev?.competitions?.[0] || ev)?.competitors || [];
        if(!players.length) continue;
        // ONLY holes played come from here. Scores and positions stay with the tour
        // scoreboard, so the two feeds can never disagree on the leaderboard itself.
        const byName = new Map(players.map(pl => [key(pl.athlete?.shortName || pl.athlete?.displayName), golfThru(pl)]));
        g.board.forEach(row => { const t = byName.get(key(row.name)); if(t) row.thru = t; });
        if(g.board.some(r => r.thru)) hits++;
      }
      state.feeds['golf holes'] = hits ? `${hits} event(s) from ${new URL(url).host}` : 'no holes in leaderboard feed';
      if(hits) return;
    }catch(err){ state.feeds['golf holes'] = `failed: ${String(err.message).slice(0,30)}`; }
  }
}

// ESPN's core API carries full pregame prices — spread juice, moneylines, total juice —
// that the scoreboard summary leaves out. One call per game, cached, top games only.
const CORE_PATHS = {nfl:['football','nfl'], ncaaf:['football','college-football'], mlb:['baseball','mlb'],
  nhl:['hockey','nhl'], ncaab:['basketball','mens-college-basketball'], nba:['basketball','nba']};
async function enrichOdds(games){
  const stale = id => !state.oddsFetched[id] || Date.now() - state.oddsFetched[id] > 20*60000;
  const need = games.filter(g => g.state === 'pre' && CORE_PATHS[g.league.key] && stale(g.id)
                 && (!g.odds || g.odds.spreadOdds?.home == null || g.odds.total == null)).slice(0, 14);
  if(!need.length) return;
  let filled = 0;
  await Promise.allSettled(need.map(async g => {
    const [sport, lg] = CORE_PATHS[g.league.key];
    const id = g.id.split(':')[1];
    const url = `https://sports.core.api.espn.com/v2/sports/${sport}/leagues/${lg}/events/${id}/competitions/${id}/odds`;
    const d = await getJSON(url, 9000);
    state.oddsFetched[g.id] = Date.now();
    const items = d.items || [];
    const pick = items.find(x => /espn bet|draftkings|consensus|caesars/i.test(x.provider?.name || '')) || items[0];
    if(!pick) return;
    const merged = parseOdds({odds:[pick]});
    if(merged){
      g.odds = {...(g.odds || {}), ...Object.fromEntries(Object.entries(merged).filter(([,v]) => v != null))};
      state.oddsCache[g.id] = {...g.odds, at: Date.now()};
      filled++;
    }
  }));
  state.feeds['odds detail'] = `${filled}/${need.length} games priced`;
}

/* =====================================================================
   LIVE SIGNALS — win probability and social buzz for games in progress
   ===================================================================== */
// ESPN's game summary carries a play-by-play win-probability series for football,
// basketball and baseball. That tells a real comeback or upset apart from a lucky
// bounce, and it survives a page reload, which the score-margin tracker doesn't.
const WP_LEAGUES = ['nfl','ncaaf','nba','ncaab','mlb','nhl'];
async function enrichWinProb(games){
  const live = games.filter(g => g && g.state === 'in' && WP_LEAGUES.includes(g.league.key)
    && !(g.league.watchableOnly && !hasFav(g) && !g.nbaCup)).slice(0, 16);
  const due = live.filter(g => !state.wpFetched[g.id] || Date.now() - state.wpFetched[g.id] > 75000);
  await Promise.allSettled(due.map(async g => {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${g.league.path}/summary?event=${g.id.split(':')[1]}`;
    const d = await getJSON(url, 9000);
    state.wpFetched[g.id] = Date.now();
    const series = (d.winprobability || []).map(x => x.homeWinPercentage).filter(v => typeof v === 'number');
    if(series.length < 4) return;
    const recent = series.slice(-25);
    state.wp[g.id] = {
      now: series[series.length - 1], min: Math.min(...series), max: Math.max(...series),
      swing: Math.max(...recent) - Math.min(...recent),
    };
  }));
}

// Social buzz from Bluesky's public search (Reddit and X block browser requests).
// Counts posts naming both teams in the last 15 minutes. Only live games, at most
// 10, each re-checked every 3 minutes — enough to spot a game blowing up.
async function enrichBuzz(games){
  if(getSetting('ruwt.buzz', 'on') === 'off') return;
  const live = games.filter(g => g && g.state === 'in' && !g.isEvent && !g.league.tennis
    && !(g.league.watchableOnly && !hasFav(g) && !g.nbaCup)
    && !(g.league.college && !collegeRelevant(g)));
  live.sort((a,b) => (hasFav(b) - hasFav(a)) || (b.league.base - a.league.base));
  const due = live.slice(0, 10).filter(g => !state.buzzFetched[g.id] || Date.now() - state.buzzFetched[g.id] > 180000);
  await Promise.allSettled(due.map(async g => {
    const q = `${g.away.name} ${g.home.name}`.replace(/[^\w\s.'-]/g, ' ');
    const d = await getJSON(`https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(q)}&limit=100&sort=latest`, 8000);
    state.buzzFetched[g.id] = Date.now();
    const cut = Date.now() - 15 * 60000;
    const n = (d.posts || []).filter(x => Date.parse(x.indexedAt || x.record?.createdAt) >= cut).length;
    const prev = state.buzz[g.id];
    state.buzz[g.id] = {n, prev: prev ? prev.n : null, at: Date.now()};
  }));
  const ns = Object.values(state.buzz).map(b => b.n).sort((a,b) => a - b);
  state.buzzMedian = ns.length ? ns[Math.floor(ns.length / 2)] : 0;
  state.feeds['buzz (Bluesky)'] = `${Object.keys(state.buzz).length} live games checked`;
}

async function refresh(){
  if(state.loading) return;
  state.loading = true; setPulse('busy', 'Updating…');
  const active = LEAGUES.filter(inSeason);
  const results = await Promise.allSettled(active.map(fetchLeague));
  const games = manualGames(); const failed = [];
  state.feeds = {}; state.seenNames = {}; state.unmatched = {};
  results.forEach((r,i) => {
    const L = active[i];
    if(r.status === 'fulfilled'){
      games.push(...r.value);
      state.feeds[L.label + '/' + L.key] = `${r.value.length} event${r.value.length === 1 ? '' : 's'}`;
    } else {
      state.feeds[L.label + '/' + L.key] = `failed: ${String(r.reason?.message || r.reason).slice(0,40)}`;
      if(!L.optional) failed.push(L.key);
    }
  });
  state.loading = false;
  if(failed.length === active.length){
    state.error = 'all';
    setPulse('err', 'Feed unreachable');
    showNotice(`Couldn't reach ESPN's score feed. If you opened this inside the Claude app, that's expected: Claude's viewer blocks outside data. Open the hosted copy (GitHub Pages) or the file in Safari/Chrome instead.`);
    scheduleNext(); return;
  }
  state.error = failed.length ? failed : null;
  showNotice('');
  await Promise.allSettled([enrichGolf(games), enrichOdds(games), enrichWinProb(games), enrichBuzz(games)]);
  state.mlbRace = mlbRace(games);
  games.forEach(scoreGame);
  state.games = games;
  state.lastOk = Date.now();
  saveJSON('ruwt.odds', state.oddsCache);
  render();
  scheduleNext();
}

function scheduleNext(){
  clearTimeout(state.timer);
  const anyLive = state.games.some(g => g.state === 'in');
  const soon = state.games.some(g => g.state === 'pre' && g.start - Date.now() < 20*60000 && g.start > Date.now() - 5*60000);
  const ms = state.error === 'all' ? 60000 : (anyLive || soon) ? 30000 : 300000;
  if(!document.hidden) state.timer = setTimeout(refresh, ms);
}

/* =====================================================================
   NORMALIZE ESPN → game objects
   ===================================================================== */
function normalizeEvent(L, ev){
  if(L.tennis){
    const comps = [...(ev.competitions||[]), ...((ev.groupings||[]).flatMap(g => g.competitions||[]))];
    return comps.map(c => normalizeComp(L, ev, c));
  }
  if(L.racing) return normalizeF1(L, ev);
  if(L.event) return [normalizeGolf(L, ev)];
  return (ev.competitions||[]).map(c => normalizeComp(L, ev, c));
}

function statusOf(obj){
  const t = obj?.status?.type || {};
  return { state: t.state || 'pre', detail: t.shortDetail || t.detail || '', completed: !!t.completed, name: t.name || '' };
}

function broadcastNames(c, ev){
  const out = [];
  const push = (name, market, logo) => {
    const hit = out.find(o => o.name === name);
    if(hit){ if(logo && !hit.logo) hit.logo = logo; return; }
    if(name) out.push({name, market:(market||'national').toLowerCase(), logo: logo || ''});
  };
  (c.broadcasts||[]).forEach(b => (b.names||[]).forEach(n => push(n, b.market)));
  (c.geoBroadcasts||[]).forEach(g => push(g.media?.shortName, g.market?.type, g.media?.logo));
  (ev?.broadcasts||[]).forEach(b => (b.names||[]).forEach(n => push(n, b.market)));
  if(!out.length && typeof c.broadcast === 'string') c.broadcast.split('/').forEach(n => push(n.trim(),'national'));
  return out;
}

function sideFrom(L, comp){
  const t = comp.team || {};
  const a = comp.athlete || (comp.athletes && comp.athletes[0]) || null;
  const rank = comp.curatedRank?.current;
  const abbr = t.abbreviation || (a?.shortName || a?.displayName || '').split(' ').pop();
  const fav = favFor(L, t);
  return {
    abbr,
    name: t.shortDisplayName || t.displayName || a?.shortName || a?.displayName || comp.displayName || 'TBD',
    full: t.displayName || a?.displayName || '',
    logo: t.logo || t.logos?.[0]?.href || '',
    flag: a?.flag?.href || '',
    color: t.color ? '#' + t.color : '#555',
    alt: t.alternateColor ? '#' + t.alternateColor : '#999',
    score: comp.score != null ? String(comp.score?.displayValue ?? comp.score) : '',
    sets: (comp.linescores||[]).map(l => l.displayValue ?? l.value).join(' '),
    line: (comp.linescores||[]).map(l => l.displayValue ?? l.value),
    hits: comp.hits, errors: comp.errors,
    rank: rank && rank < 26 ? rank : null,   // college AP rank or tennis seed
    record: comp.records?.[0]?.summary || '',
    conf: t.conferenceId || comp.team?.conferenceId || null,
    winner: !!comp.winner,
    fav,
  };
}

function normalizeComp(L, ev, c){
  const comps = c.competitors || [];
  if(comps.length < 2) return null;
  const home = comps.find(x => x.homeAway === 'home') || comps[0];
  const away = comps.find(x => x.homeAway === 'away') || comps[1];
  const st = statusOf(c.status ? c : ev);
  const g = {
    id: `${L.key}:${c.id || ev.id}`,
    league: L, start: new Date(c.date || c.startDate || ev.date),
    state: st.state, detail: st.detail, completed: st.completed,
    home: sideFrom(L, home), away: sideFrom(L, away),
    venue: [c.venue?.fullName, c.venue?.address?.city].filter(Boolean)[0] || '',
    city: c.venue?.address ? [c.venue.address.city, c.venue.address.state].filter(Boolean).join(', ') : '',
    tournament: L.tennis ? (ev.name || ev.shortName || '') : '',
    round: c.round?.displayName || c.type?.text || '',
    notes: (c.notes||[]).map(n => n.headline).filter(Boolean).join(' '),
    seasonType: ev.season?.type,
    series: c.series ? {summary: c.series.summary || '',
      total: c.series.totalCompetitions || 0,
      wins: (c.series.competitors || []).map(x => x.wins ?? 0)} : null,
    week: ev.week?.number ?? c.week?.number ?? null,
    // The NBA Cup's knockout games say "Championship" in their notes but count as
    // regular season. Only real playoff games get the postseason treatment there.
    // Bowls outside the College Football Playoff are exhibitions, not playoff games.
    bowl: L.key === 'ncaaf' && ev.season?.type === 3 && !CFP_RE.test((c.notes||[]).map(n=>n.headline).join(' ')),
    postseason: L.key === 'ncaaf' ? CFP_RE.test((c.notes||[]).map(n=>n.headline).join(' ')) : (ev.season?.type === 3) || (L.key !== 'nba' && !L.tennis && /playoff|bowl|championship|final|regional|tournament/i.test((c.notes||[]).map(n=>n.headline).join(' '))),
    nbaCup: L.key === 'nba' && /nba cup|in-season/i.test((c.notes||[]).map(n=>n.headline).join(' ')),
    leaders: leadersOf(c),
    broadcasts: broadcastNames(c, ev),
    odds: parseOdds(c),
    link: (ev.links||[]).find(l => (l.rel||[]).includes('summary'))?.href || '',
    period: c.status?.period || 0, clock: c.status?.displayClock || '',
    regPeriods: c.format?.regulation?.periods || null,
    situation: c.situation || null,
  };
  // ESPN often gives the spread only as text ("BUF -4.5"); convert it to a number
  // stated from the home side, which is what the odds grid expects.
  if(g.odds && g.odds.spread == null && g.odds.details){
    const m = /([A-Z]{2,4})\s*([+-]\d+(?:\.\d+)?)/.exec(g.odds.details);
    if(m){
      const n = parseFloat(m[2]);
      g.odds.spread = m[1] === g.home.abbr ? n : m[1] === g.away.abbr ? -n : null;
      if(g.odds.spread != null) g.odds.spreadNum = Math.abs(n);
    } else if(/even|pk/i.test(g.odds.details)) g.odds.spread = 0;
  }

  // remember pregame odds so live games keep a line
  if(g.odds) state.oddsCache[g.id] = {...g.odds, at: Date.now()};
  else if(state.oddsCache[g.id]) g.odds = {...state.oddsCache[g.id], stale:true};
  return g;
}

// Stat leaders, flattened. NFL puts them on the game; other sports on each team.
function leadersOf(c){
  const out = [];
  const take = (arr, team) => (Array.isArray(arr) ? arr : []).forEach(cat => {
    const top = (cat.leaders || [])[0]; if(!top) return;
    let v = typeof top.value === 'number' ? top.value : null;
    if(v == null){ const m = /(\d+)\s*(YDS|PTS)?/i.exec(top.displayValue || ''); if(m) v = +m[1]; }
    if(/YDS/.test(top.displayValue || '')){ const m = /(\d+)\s*YDS/.exec(top.displayValue); if(m) v = +m[1]; }
    out.push({stat: cat.name, value: v, name: top.athlete?.shortName || top.athlete?.displayName || '', team});
  });
  take(c.leaders, null);
  (c.competitors || []).forEach(t => take(t.leaders, t.team?.abbreviation));
  return out;
}

// F1: one row per Race / Sprint / Qualifying session; practice is skipped.
function normalizeF1(L, ev){
  const SESS = {Race:'Race', Sprint:'Sprint', Qual:'Qualifying', SS:'Sprint Shootout', SQ:'Sprint Qualifying'};
  const gp = (ev.shortName || ev.name || 'Grand Prix').replace(/^(.*?)\s*(Airways|Airlines|Etihad|Heineken|Qatar|Aramco|Pirelli|Crypto\.com|MSC Cruises|Lenovo|Louis Vuitton|AWS|Rolex|Gulf Air|STC|Singapore Airlines)\s+/i, '').trim();
  return (ev.competitions || []).map(c => {
    const kind = SESS[c.type?.abbreviation] || (/race/i.test(c.type?.text || '') ? 'Race' : null);
    if(!kind) return null;
    const st = statusOf(c.status ? c : ev);
    const start = new Date(c.date || ev.date);
    const drivers = (c.competitors || []).slice().sort((a,b) => (a.order ?? 99) - (b.order ?? 99));
    const board = st.state === 'pre' ? [] : drivers.slice(0, 6).map((d,i) => ({
      pos: String(d.order ?? i + 1), name: d.athlete?.shortName || d.athlete?.displayName || '',
      score: d.team?.shortDisplayName || d.team?.displayName || '', thru: ''}));
    return {
      id: `f1:${ev.id}:${c.type?.abbreviation || kind}`, league: L, isEvent: true, racing: true, session: kind,
      start, end: new Date(start.getTime() + (kind === 'Race' ? 2.5 : 1.25) * 3600000),
      state: st.state, detail: st.state === 'pre' ? kind : `${kind} · ${st.detail}`, completed: st.completed,
      name: `${gp} — ${kind}`, board, venue: c.venue?.fullName || ev.circuit?.fullName || '',
      finale: /abu dhabi/i.test(ev.name || ''), broadcasts: broadcastNames(c, ev), home: {}, away: {},
    };
  }).filter(Boolean);
}

// "-15", "E", "+3" → a number we can sort on. Anything unreadable sorts last.
function toPar(v){
  if(v == null) return null;
  const t = String(v).trim();
  if(/^e(ven)?$/i.test(t)) return 0;
  const m = /^[+-]?\d+(\.\d+)?$/.exec(t.replace('−','-'));
  return m ? parseFloat(t.replace('−','-')) : null;
}
// Score and position must come from the same record, or the board contradicts itself.
function golfScore(pl){
  const stat = (pl.statistics || []).find(x => /scoretopar|toPar|score/i.test(x.name || ''));
  const raw = pl.score?.displayValue ?? (typeof pl.score === 'object' ? pl.score?.value : pl.score) ?? stat?.displayValue;
  return raw == null ? '' : String(raw).replace('-','−');
}
// Positions are recomputed from the scores we display, so ties and order always agree.
function buildBoard(players, limit){
  const rows = players.map(pl => ({
    name: pl.athlete?.shortName || pl.athlete?.displayName || pl.team?.displayName || '',
    scoreText: golfScore(pl),
    par: toPar(golfScore(pl)),
    thru: golfThru(pl),
  })).filter(r => r.name);
  const scored = rows.filter(r => r.par != null).sort((a,b) => a.par - b.par);
  const rest = rows.filter(r => r.par == null);
  const ordered = [...scored, ...rest];
  ordered.forEach((r,i) => {
    const tied = ordered.filter(x => x.par != null && x.par === r.par).length > 1;
    const firstIdx = ordered.findIndex(x => x.par === r.par);
    r.pos = r.par == null ? '' : (tied ? 'T' : '') + (firstIdx + 1);
  });
  return ordered.slice(0, limit).map(r => ({pos:r.pos, name:r.name, score:r.scoreText, thru:r.thru}));
}

// ESPN reports holes played in several shapes depending on the tour and round state.
function golfThru(pl){
  const st = pl.status || {};
  const n = [st.thru, pl.thru, st.holesPlayed, st.hole != null ? st.hole - 1 : null]
    .find(v => typeof v === 'number' && v >= 0);
  if(n != null) return n >= 18 ? 'F' : String(n);
  const dv = st.displayValue || st.type?.shortDetail || '';
  const m = /(\d{1,2})/.exec(dv);
  if(/^f$|finish|complete/i.test(dv)) return 'F';
  if(m) return m[1];
  const tee = st.teeTime || pl.teeTime;
  return tee ? fmtTime.format(new Date(tee)) : '';
}

function normalizeGolf(L, ev){
  const c = (ev.competitions||[])[0] || {};
  const st = statusOf(c.status ? c : ev);
  const players = (c.competitors||[]).slice().sort((a,b) => (a.sortOrder ?? a.order ?? 999) - (b.sortOrder ?? b.order ?? 999));
  const name = ev.name || ev.shortName || L.label;
  const isCup = /ryder cup|presidents cup|solheim cup|walker cup|curtis cup|junior ryder cup/i.test(name);
  const board = isCup
    ? players.slice(0,2).map(pl => ({
        pos:'', thru:'',
        name: pl.team?.displayName || pl.team?.shortDisplayName || pl.athlete?.displayName || '',
        score: String(pl.score?.displayValue ?? pl.score ?? ''),
      })).filter(x => x.name)
    : buildBoard(players, 4);
  const lead = players[0];
  const leadName = lead?.athlete?.shortName || lead?.athlete?.displayName || '';
  const leadScore = lead?.score?.displayValue ?? lead?.score ?? '';
  return {
    id: `golf:${ev.id}`, eventId: ev.id, league: L, isEvent: true,
    start: new Date(ev.date), end: ev.endDate ? new Date(ev.endDate) : null,
    state: st.state, detail: st.detail, completed: st.completed,
    name, board, cup: isCup, lead: leadName ? `${leadName} ${leadScore}` : '',
    major: /masters|pga championship|u\.?s\.? open|open championship|the open|players championship|tour championship|ryder cup|solheim cup|presidents cup|chevron championship|evian|women's open|women's pga|race to dubai|dp world tour championship/i.test(name),
    venue: c.venue?.fullName || ev.venues?.[0]?.fullName || '',
    broadcasts: broadcastNames(c, ev),
    home: {}, away: {},
  };
}

function manualGames(){
  const now = Date.now();
  return MANUAL_EVENTS.map((m,i) => {
    const start = new Date(m.start);
    const end = m.end ? new Date(m.end) : new Date(start.getTime() + 3*3600000);
    return {
      id: 'manual:' + i, isEvent: true, manualRating: m.rating,
      league: {key:'manual', label:m.label, color:m.color || '#555', base:m.rating || 50, event:true, darkText:!!m.darkText},
      start, state: now > end ? 'post' : now >= start ? 'in' : 'pre',
      detail: now > end ? 'Final' : now >= start ? 'Live' : '',
      name: m.name, lead: m.note || '', venue: m.venue || '',
      broadcasts: (m.channels||[]).map(n => ({name:n, market:'national'})),
      home: {}, away: {},
    };
  });
}

function parseOdds(c){
  const o = (c.odds||[])[0];
  if(!o) return null;
  const px = v => (v == null || v === '' ? null : (typeof v === 'number' ? (v > 0 ? '+' + v : String(v)) : String(v)));
  const numOr = v => (typeof v === 'number' ? v : (v != null && /-?\d+(\.\d+)?/.test(String(v)) ? parseFloat(String(v).match(/-?\d+(\.\d+)?/)[0]) : null));

  const ml = {
    home: px(o.homeTeamOdds?.moneyLine ?? o.moneyline?.home?.close?.odds ?? o.moneyline?.home?.open?.odds),
    away: px(o.awayTeamOdds?.moneyLine ?? o.moneyline?.away?.close?.odds ?? o.moneyline?.away?.open?.odds),
  };
  // ESPN states the spread from the home team's side: -1.5 means the home side lays it.
  let spread = numOr(o.spread ?? o.pointSpread?.home?.close?.line ?? o.pointSpread?.home?.open?.line);
  const spreadOdds = {
    home: px(o.homeTeamOdds?.spreadOdds ?? o.pointSpread?.home?.close?.odds),
    away: px(o.awayTeamOdds?.spreadOdds ?? o.pointSpread?.away?.close?.odds),
  };
  const total = numOr(o.overUnder ?? o.total?.over?.close?.line);
  const totalOdds = {
    over:  px(o.overOdds  ?? o.total?.over?.close?.odds),
    under: px(o.underOdds ?? o.total?.under?.close?.odds),
  };
  if(ml.home == null && ml.away == null && spread == null && total == null) return null;
  return { ml, spread, spreadOdds, total, totalOdds, spreadNum: spread == null ? null : Math.abs(spread),
           details: o.details || null, book: o.provider?.name || '' };
}

/* =====================================================================
   WHERE TO WATCH
   ===================================================================== */
// Charlotte market: these four are routinely blacked out on MLB.TV.
const MLB_BLACKOUT = ['ATL','CIN','WSH','BAL'];
function blackoutList(){ return MLB_BLACKOUT; }

// Stable across refreshes and weeks: week + the two teams.
function nflKey(g){ return `${dayKey(g.start)}:${g.away.abbr}@${g.home.abbr}`; }

function resolveWatch(g){
  let found = [];
  for(const b of g.broadcasts){
    const hit = SOURCES.find(([re]) => re.test(b.name.trim()));
    state.seenNames[b.name] = (state.seenNames[b.name] || 0) + 1;
    if(hit){
      const src = hit[1];
      const same = b.name.replace(/[^a-z0-9]/gi,'').toLowerCase() === (src.label||'').replace(/[^a-z0-9]/gi,'').toLowerCase();
      if(same && b.logo && !src.noFeedArt && state.netArt[src.label] !== b.logo){
        state.netArt[src.label] = b.logo;
        saveJSON('ruwt.netart', state.netArt);
      }
      found.push({...src, raw:b.name, market:b.market, logo:b.logo || ''});
    }
    else { state.unmatched[b.name] = (state.unmatched[b.name] || 0) + 1;
           found.push({label:b.name, raw:b.name, market:b.market, unknown:true}); }
  }
  const L = g.league.key;
  const teams = [g.home?.abbr, g.away?.abbr].filter(Boolean);
  const blacked = L === 'mlb' && teams.some(t => blackoutList().includes(t));

  // Collapse duplicates that resolve to the same channel (FOX + FOX One, ESPN + ESPN Unlmtd).
  const seenCh = new Set();
  found = found.filter(f => { if(!f.ch) return true; if(seenCh.has(f.ch)) return false; seenCh.add(f.ch); return true; });

  // Usable = a DTV channel or a service Dan actually has.
  let usable = found.filter(f => !f.unknown && !f.notMine);

  // League fallbacks when the feed only lists regional networks
  if(!usable.length){
    if(L === 'mlb') usable = [{caption:'MLB.TV', label:'MLB.TV', bg:'#041E42', svc:'MLB.TV', dom:'mlb.com', mlbtv:true}];
    else if(L === 'nhl' && !teams.includes('CAR')) usable = [{label:'ESPN+', bg:'#c8102e', svc:'ESPN+', img:ESPN_PLUS, guess:true}];
    else if(L === 'wvb'){
      // On the televised schedule? Use the real channel. Otherwise it's B1G+ streaming.
      const net = wvbChannel(WVB_TV[dayKey(g.start)]);
      usable = net ? [net]
        : [{label:'BTN+', bg:'#0088ce', svc:'BTN+', dom:'bigtenplus.com', alt2:'bigten.org', guess:true}];
    }
    else if(L === 'chky') usable = [{label:'ESPN+', bg:'#c8102e', svc:'ESPN+', img:ESPN_PLUS, guess:true}];
    else if(L === 'wbc') usable = [{label:'Netflix', bg:'#e50914', svc:'Netflix', guess:true, dom:'netflix.com'}];
    else if(g.league.tennis && found.length === 0) usable = [{label:'Tennis Ch', ch:217, bg:'#2e7d32', guess:true, dom:'tennischannel.com'}];
    else if(g.league.event && found.length === 0) usable = [{label:'Golf', ch:218, bg:'#1b5e20', guess:true, dom:'golfchannel.com'}];
  }
  const dtv = usable.filter(u => u.ch).sort((a,b) => (a.market === 'national' ? 0 : 1) - (b.market === 'national' ? 0 : 1));
  const streams = usable.filter(u => !u.ch)
    .sort((a,b) => (b.svc === 'ESPN+') - (a.svc === 'ESPN+'));

  // DTV leads by default. Exception: a live event whose linear window hasn't opened yet
  // (early golf rounds) leads with the stream that is actually carrying it right now.
  let ranked = linearOnAir(g) ? [...dtv, ...streams] : [...streams, ...dtv];

  // If it's on an ESPN channel, the ESPN+ simulcast adds nothing.
  if(ranked.some(u => u.ch && /ESPN/.test(u.label))) ranked = ranked.filter(u => u.svc !== 'ESPN+');

  // NFL Sunday afternoons: local FOX and CBS carry only the games assigned to this
  // market; everything else regional is a Sunday Ticket game here.
  if(L === 'nfl'){
    const regional = sundayAfternoon(g) && !ranked.some(u => NFL_NATIONAL.test(u.label))
      && ranked.some(u => /^(FOX|CBS)$/.test(u.label));
    if(regional){
      const panthers = teams.includes('CAR');        // always the local carry
      const listed = (LOCAL_NFL[dayKey(g.start)] || [])
        .some(([a,h]) => a === g.away.abbr && h === g.home.abbr);
      const override = state.localFix[nflKey(g)];    // a tap beats the list
      const local = override ? override === 'local' : (panthers || listed);
      // One or the other, never both: local channel here, or Sunday Ticket.
      ranked = local ? ranked.filter(u => /^(FOX|CBS)$/.test(u.label))
        : [{label:'Sunday Ticket', bg:'#013369', img:SUNDAY_TKT, svc:'Sunday Ticket', st:true, noFeedArt:true}];
    }
    g.canFix = regional;
  }

  // On baseball, MLB.TV covers whatever ESPN+ would have carried — one mark is enough.
  if(L === 'mlb' && ranked.some(u => u.mlbtv)) ranked = ranked.filter(u => u.svc !== 'ESPN+');

  // Blackout: the mark stays, greyed out.
  if(blacked) ranked = ranked.map(u => u.mlbtv ? {...u, blackout:true} : u);

  const show = ranked.slice(0,2);
  const primary = show[0] || null;
  const regional = found.filter(f => f.unknown || f.notMine).map(f => f.label);
  return {
    primary, show, ok: !!primary,
    note: primary ? (primary.ch ? `DTV ${primary.ch}` : (primary.blackout ? 'blackout — VPN via ESPN' : 'streaming'))
                  : (regional[0] ? `${regional[0]}, not in your lineup` : 'no listing'),
  };
}

// Early golf rounds stream before the TV window opens; weekend coverage starts earlier.
function linearOnAir(g){
  if(!g.isEvent || g.state !== 'in') return true;
  const parts = new Intl.DateTimeFormat('en-US',{timeZone:TZ, hour:'numeric', hour12:false, weekday:'short'}).formatToParts(new Date());
  const hour = Number(parts.find(x => x.type === 'hour')?.value ?? 12);
  const wd = parts.find(x => x.type === 'weekday')?.value || '';
  return hour >= ((wd === 'Sat' || wd === 'Sun') ? 13 : 15);
}

/* =====================================================================
   RATING (0–100)
   ===================================================================== */
const POWER_CFB = [1,4,5,8];      // ACC, Big 12, Big Ten, SEC (ESPN conference ids)
const POWER_CBB = [2,4,7,8,23];   // ACC, Big East, Big Ten, Big 12, SEC
const BIG_TEN = {ncaaf:5, ncaab:7}, ACC = {ncaaf:1, ncaab:2};

const MLB_LEAGUES = {
  AL:['BAL','BOS','NYY','TB','TOR','CHW','CLE','DET','KC','MIN','ATH','HOU','LAA','SEA','TEX'],
  NL:['ATL','MIA','NYM','PHI','WSH','CHC','CIN','MIL','PIT','STL','ARI','COL','LAD','SD','SF'],
};
// Late-season: who is actually playing for something. Six spots per league; anyone
// within ~5 games of the cut counts as chasing.
function mlbRace(games){
  const pct = {};
  games.filter(g => g.league.key === 'mlb').forEach(g => [g.home, g.away].forEach(t => {
    const m = /(\d+)\s*-\s*(\d+)/.exec(t.record || '');
    if(m){ const w = +m[1], l = +m[2]; if(w + l > 20) pct[t.abbr] = w / (w + l); }
  }));
  const ctx = {};
  for(const teams of Object.values(MLB_LEAGUES)){
    const rows = teams.filter(t => pct[t] != null).map(t => ({t, p:pct[t]})).sort((a,b) => b.p - a.p);
    if(rows.length < 8) continue;
    const cut = rows[5].p;
    rows.forEach((r,i) => { ctx[r.t] = i < 6 ? 'in' : (cut - r.p) <= 0.035 ? 'chasing' : 'out'; });
  }
  return ctx;
}
function isStretchRun(){
  const m = Number(new Intl.DateTimeFormat('en-US',{timeZone:TZ, month:'numeric'}).format(new Date()));
  return m >= 8 && m <= 11;
}

function scoreGame(g){
  const L = g.league; const why = [];
  let r = L.base; why.push(`${L.label} base ${L.base}`);
  g.watch = resolveWatch(g);
  g.tags = []; g.tuneIn = false;

  if(g.isEvent){
    if(g.manualRating){ g.watch = resolveWatch(g); g.rating = g.manualRating; g.why = 'set by hand'; return; }
    if(g.racing){
      const b = {Race:16, Sprint:6, Qualifying:2}[g.session] ?? 0;
      if(b){ r += b; why.push(`${g.session} +${b}`); }
      if(g.finale && g.session === 'Race'){ r += 10; why.push('season finale +10'); g.tags.push(['Finale','info']); }
    }
    if(g.cup){ r = Math.max(r + 35, 84); why.push('team cup, floor 84'); }
    else if(g.major){ r += 28; why.push('major +28'); }
    if(g.state === 'in'){ r += 8; why.push('live +8'); }
    if(/final round|round 4|rd 4/i.test(g.detail)){ r += 8; why.push('final round +8'); }
    return finish(g, r, why);
  }

  if(L.tennis){
    const tier = tennisTier(g.tournament);
    if(tier){ r += tier.bonus; why.push(`${tier.tier === 1 ? 'Slam' : tier.tier === 2 ? 'top event' : 'tour event'} +${tier.bonus}`); }
    const seeds = [g.home.rank, g.away.rank].filter(Boolean);
    if(seeds.length){ const b = Math.round((10 - Math.min(...seeds)) / 2); if(b > 0){ r += b; why.push(`seed #${Math.min(...seeds)} +${b}`); } }
    if(/^final/i.test(g.round)){ r += 20; why.push('final +20'); }
    else if(/semi/i.test(g.round)){ r += 12; why.push('semi +12'); }
    else if(/quarter/i.test(g.round)){ r += 6; why.push('QF +6'); }
  }

  // Ranked matchups (college)
  if(L.college){
    for(const s of [g.home, g.away]) if(s.rank){ const b = Math.round((26 - s.rank)/2.5); r += b; why.push(`#${s.rank} ${s.abbr} +${b}`); }
    if(g.home.rank && g.away.rank){ r += 14; why.push('ranked vs ranked +14'); }
    const confs = [g.home.conf, g.away.conf].map(Number);
    const b1g = confs.filter(c => c === BIG_TEN[L.key]).length;
    if(b1g){ const b = b1g === 2 ? 14 : 9; r += b; why.push(`Big Ten +${b}`); }
    else if(confs.includes(ACC[L.key])){ r += 4; why.push('ACC +4'); }
    const local = [g.home.abbr, g.away.abbr].filter(a => LOCAL_COLLEGE.includes(a));
    if(local.length){ r += 4; why.push(`${local.join('/')} nearby +4`); }
  }
  if(L.key === 'wvb'){
    const b1g = [g.home.abbr, g.away.abbr].filter(a => B1G_VB.includes(a)).length;
    if(b1g){ r += b1g * 5; why.push(`Big Ten +${b1g * 5}`); }
  }
  if(g.nbaCup){ const b = /championship|final/i.test(g.notes || '') ? 14 : 6; r += b; why.push(`NBA Cup +${b}`); g.tags.push([b > 6 ? 'NBA Cup Final' : 'NBA Cup','info']); }
  const round = roundOf(g);
  if(round || g.postseason){
    g.roundLabel = seriesLabel(g);
    const floor = round ? round.floor : 76;
    if(r < floor){ r = floor; why.push(`${round ? round.label : 'postseason'} floor ${floor}`); }
    else { r += 6; why.push('postseason +6'); }

    // Elimination games and deciders are the whole reason to watch.
    const sr = g.series;
    if(sr && sr.total && sr.wins.length === 2){
      const need = Math.ceil(sr.total / 2);
      const top = Math.max(...sr.wins);
      if(sr.wins.every(w => w === need - 1)){ r += 5; why.push('winner-take-all +5'); }
      else if(top === need - 1){ r += 3; why.push('elimination game +3'); }
    }
  }
  // Exhibition games don't count in the standings and shouldn't crowd the board.
  if(g.seasonType === 1 || /preseason|exhibition/i.test(g.notes || '')){
    g.preseason = true; r -= 26; why.push('preseason −26');
  }

  // Conference weighting for football — deliberately light, since all of it matters.
  if(L.key === 'nfl'){
    const abbrs = [g.away.abbr, g.home.abbr];
    const div = abbrs.filter(a => NFC_NORTH.includes(a)).length;
    const conf = abbrs.filter(a => NFC.includes(a)).length;
    if(div){ r += div * 4; why.push(`NFC North +${div * 4}`); }
    else if(conf){ r += conf * 2; why.push(`NFC +${conf * 2}`); }
    // Standalone windows: the whole country is watching, and so is Dan.
    const pt = primetimeOf(g);
    if(pt && !g.preseason){
      g.primetime = pt; r += 16; why.push(`${pt} +16`); g.tags.push([pt, 'info']);
      g.ptFloor = 86;
    }
    if(!g.preseason && !g.postseason && [12,1].includes(Number(new Intl.DateTimeFormat('en-US',{timeZone:TZ, month:'numeric'}).format(g.start)))){
      r += 4; why.push('playoff race +4');
    }
  }

  // MLB: a pennant race beats a good matchup between eliminated teams
  if(L.key === 'mlb' && isStretchRun() && !g.postseason && !round){
    const st = [g.away.abbr, g.home.abbr].map(a => state.mlbRace?.[a] || 'unknown');
    const live = st.filter(x => x === 'in' || x === 'chasing').length;
    if(live === 2){ r += 18; why.push('both in the race +18'); }
    else if(live === 1){ r += 9; why.push('one in the race +9'); }
    else if(st.every(x => x === 'out')){ r -= 12; why.push('both eliminated −12'); }

    // NL seeding: these are the teams whose results move the Brewers' bracket.
    const inRace = [g.away.abbr, g.home.abbr].filter(a => NL_RACE.includes(a)).length;
    if(inRace){ const b = inRace === 2 ? 18 : 9; r += b; why.push(`NL seeding +${b}`); }
  }

  // Closeness — the single biggest pregame lever
  const mls = [g.odds?.ml?.home, g.odds?.ml?.away].map(v => parseInt(v,10)).filter(n => !isNaN(n));
  const sp = g.odds?.spreadNum;
  if(g.state !== 'post'){
    let b = 0, label = '';
    if(sp != null){
      const tight = {nfl:3, ncaaf:3.5, ncaab:3, nba:3}[L.key] ?? 1.5;
      if(sp <= tight){ b = 16; label = `pick'em (${sp}) +16`; }
      else if(sp <= tight * 2.2){ b = 9; label = `close line (${sp}) +9`; }
      else if(sp >= tight * 5){ b = -14; label = `lopsided (${sp}) −14`; }
      else if(sp >= tight * 3.5){ b = -7; label = `one-sided (${sp}) −7`; }
    } else if(mls.length){
      const fav = Math.min(...mls);
      if(fav > -125){ b = 14; label = `coin flip (${fav}) +14`; }
      else if(fav > -160){ b = 8; label = `close line (${fav}) +8`; }
      else if(fav < -300){ b = -12; label = `heavy favorite (${fav}) −12`; }
      else if(fav < -220){ b = -6; label = `favorite (${fav}) −6`; }
    }
    if(b){ r += b; why.push(label); }
  }

  // Live / final drama. Everything added from here to the performances is the "jump":
  // what the action itself is worth, on top of how good the matchup already was.
  const calm = r;
  const hs = parseFloat(g.home.score), as = parseFloat(g.away.score);
  if(g.state !== 'pre' && !isNaN(hs) && !isNaN(as) && !L.tennis){
    const m = Math.abs(hs - as);
    const close = {nfl:8, ncaaf:8, mlb:2, nhl:1, ncaab:6, nba:6}[L.key] ?? 3;
    const late = isLate(g);
    if(m <= close){ const b = late ? 16 : 6; r += b; why.push(`${late?'close late':'close'} +${b}`); }
    else if(m > close*3){ r -= 12; why.push('blowout −12'); }
    if(/\bOT\b|\/\d+|extra/.test(g.detail) || (g.regPeriods && g.period > g.regPeriods)){ r += 8; why.push('overtime +8'); g.tags.push([L.key === 'mlb' ? 'Extras' : 'OT', g.state === 'in' ? 'hot' : 'drama']); }

    if(late && m <= close && hs === as){ r += 6; why.push('tied late +6'); }
  }
  if(g.state !== 'pre' && !L.tennis && !isNaN(hs) && !isNaN(as)){
    const lead = hs > as ? 'home' : as > hs ? 'away' : null;
    const margin = Math.abs(hs - as);
    const close = {nfl:8, ncaaf:8, mlb:2, nhl:1, ncaab:6, nba:6}[L.key] ?? 3;

    const wp = g.state === 'in' ? state.wp[g.id] : null;
    const favSide = pickFav(g.odds?.ml);

    // Upset: the pregame underdog leads. With win probability, it has to be a real
    // threat (dog ≥ 60% to win), not a 1-0 lead in the first inning.
    if(lead && favSide && lead !== favSide){
      const dogPrice = parseInt(g.odds.ml[lead], 10);
      const dogWP = wp ? (lead === 'home' ? wp.now : 100 - wp.now) : null;
      const real = dogWP != null ? dogWP >= 60 : (isLate(g) || g.state === 'post');
      const b = dogPrice >= 200 ? 14 : dogPrice >= 130 ? 9 : 5;
      r += real ? b : Math.round(b / 2); why.push(`upset ${real ? 'brewing' : 'early'} +${real ? b : Math.round(b / 2)}`);
      if(real && dogPrice >= 130 && g.state === 'in') g.tags.push([dogPrice >= 200 ? 'Big upset alert' : 'Upset alert', 'hot']);
      if(g.state === 'post' && dogPrice >= 150) g.tags.push(['Upset', 'drama']);
    }

    // Down to the wire: final period, one score, clock winding down.
    if(isLate(g) && margin <= close){
      const secs = clockSeconds(g.clock);
      const wire = (L.key === 'mlb') ? g.period >= 9 : (secs != null && secs <= 180);
      if(wire){ r += 10; why.push('down to the wire +10'); if(g.state === 'in') g.tags.push(['Down to the wire', 'hot']);
        const tight = {ncaab:3, nba:3}[L.key] ?? close;
        if(L.key !== 'mlb' && secs <= 60 && margin <= tight){ r += 6; why.push('final minute +6'); }
      }
      else if(g.state === 'in' && (!wp || (wp.now > 25 && wp.now < 75))) g.tags.push(['Close late', 'drama']);
    }

    // Comeback: win probability tells it best (a side that was ≤15% now leads).
    // Without it, fall back to the widest margin seen this session.
    const peak = Math.max(state.peakMargin[g.id] || 0, margin);
    state.peakMargin[g.id] = peak;
    let comeback = false;
    if(wp){
      const homeBack = wp.min <= 15 && wp.now >= 50, awayBack = wp.max >= 85 && wp.now <= 50;
      comeback = homeBack || awayBack;
      if(comeback){ r += 12; why.push(`comeback (was ${homeBack ? Math.round(wp.min) : Math.round(100 - wp.max)}% to win) +12`); }
      else if(wp.swing >= 40 && g.state === 'in'){ r += 5; why.push('big momentum swing +5'); g.tags.push(['Momentum swing', 'drama']); }
    } else if(peak >= close * 2.5 && margin <= close){ comeback = true; r += 8; why.push('comeback +8'); }
    if(comeback) g.tags.push([g.state === 'post' ? 'Comeback win' : 'Comeback', g.state === 'in' ? 'hot' : 'drama']);

  }

  // Great individual performances
  if(g.state !== 'pre'){
    for(const [label, b, cls] of performances(g)){ r += b; why.push(`${label} +${b}`); g.tags.push([label, cls]); }
  }
  g.jump = r - calm;
  // Before any ceiling: matchup + jump. Alerts use this, because the board caps most live games at 88.
  g.heat = r + 5 + (hasFav(g) ? 14 : 0) - (g.bowl ? 20 : 0);
  // Social buzz — relative to the other live games, so a busy NFL Sunday doesn't
  // tag everything.
  const bz = g.state === 'in' ? state.buzz[g.id] : null;
  if(bz){
    const med = Math.max(state.buzzMedian || 0, 6);
    if(bz.n >= 25 && bz.n >= med * 2){ r += 8; why.push(`buzzing (${bz.n} posts/15m) +8`); g.tags.push(['Buzzing', 'buzz']); }
    else if(bz.prev != null && bz.n >= 10 && bz.n >= bz.prev * 1.8){ r += 4; why.push(`buzz rising (${bz.prev}→${bz.n}) +4`); g.tags.push(['Buzz rising', 'buzz']); }
  }

  if(/clinch|elimination|eliminated|win and in|rivalry/i.test(g.notes || '')){ r += 6; why.push('stakes +6'); }
  if(g.state === 'in'){
    r += 5; why.push('live +5');
    // The drama bonuses overlap by design; without a ceiling a tense midweek game
    // crowds out a favorite. 88 keeps it below the Brewers and Packers floors.
    if(!hasFav(g) && !g.postseason && !round && r > 88){ r = 88; why.push('capped at 88'); }
  }
  if(g.state === 'post'){ r -= 8; why.push('final −8'); }

  if(g.ptFloor && g.state !== 'post' && r < g.ptFloor){ r = g.ptFloor; why.push(`primetime floor ${g.ptFloor}`); }
  // Non-playoff bowls are capped below a typical NFL game. A live thriller can climb, but not
  // past the NFL primetime floor. Favorites (Badgers, Illini) are handled below.
  if(g.bowl){
    const hot = g.state === 'in' && g.tags.some(t => t[1] === 'hot');
    const cap = hot ? 78 : (g.home.rank && g.away.rank) ? 68 : 58;
    if(r > cap){ r = cap; why.push(`bowl, not CFP: capped at ${cap}`); }
  }
  // The NBA sits below everything Dan actually watches unless it's the Bucks, the
  // real playoffs, or a game that's genuinely going off right now.
  if(L.key === 'nba' && !hasFav(g) && g.seasonType !== 3){
    const cap = g.state === 'in' && g.tags.some(t => t[1] === 'hot') ? 72 : 58;
    if(r > cap){ r = cap; why.push(`NBA capped at ${cap}`); }
  }
  // Volleyball beyond Wisconsin and Illinois is context, not appointment TV.
  if(L.key === 'wvb' && !hasFav(g)){
    const cap = ({'Sweet 16':66, 'Elite Eight':72, 'Final Four':78, 'NCAA final':84})[roundOf(g)?.label] ?? 64;
    if(r > cap){ r = cap; why.push(`capped at ${cap}`); }
  }

  const bump = SECOND_TIER[L.key];
  if(bump){
    let lifted = false;
    for(const abbr of [g.away.abbr, g.home.abbr]) if(bump[abbr]){ r += bump[abbr]; lifted = true; why.push(`${abbr} +${bump[abbr]}`); }
    if(lifted && !hasFav(g) && g.state === 'pre' && r > SECOND_TIER_CAP){ r = SECOND_TIER_CAP; why.push(`capped at ${SECOND_TIER_CAP}`); }
  }

  // Favorites last so their floors stick
  for(const s of [g.home, g.away]){
    if(!s.fav) continue;
    if(s.fav.bonus){ r += s.fav.bonus; why.push(`${s.abbr} ${s.fav.mark} +${s.fav.bonus}`); }
    // A favorite's floor is for games that count; in preseason they get a nudge only.
    if(g.preseason){ r += 8; why.push(`${s.abbr} ${s.fav.mark} preseason +8`); }
    else if(g.postseason){
      r += 5; why.push(`${s.abbr} ${s.fav.mark} in the playoffs +5`);
      const pf = (s.fav.min || 0) + 6;
      if(r < pf){ r = pf; why.push(`${s.abbr} ${s.fav.mark} playoff floor ${pf}`); }
    }
    else if(s.fav.min && r < s.fav.min){ r = s.fav.min; why.push(`${s.abbr} ${s.fav.mark} floor ${s.fav.min}`); }
  }
  return finish(g, r, why);
}
function finish(g, r, why){
  // Rounds stay in order: a tense division-series game can't outrank a championship
  // one just by piling up drama bonuses.
  const rd = roundOf(g);
  if(rd && r > rd.cap){ r = rd.cap; why.push(`${rd.label} ceiling ${rd.cap}`); }
  if(!g.watch.ok && !hasFav(g) && !g.cup && !g.postseason){ r -= 15; why.push('not in your lineup −15'); }
  g.rating = Math.max(1, Math.min(99, Math.round(r)));
  g.why = why.join(' · ');
  // Tune in: live, something is happening right now, and it rates well.
  g.tuneIn = g.state === 'in' && g.rating >= 72 && (g.tags || []).some(t => t[1] === 'hot' || t[1] === 'buzz' || t[1] === 'perf');
}

// Primetime / standalone NFL windows, from the kickoff time in ET.
function primetimeOf(g){
  const parts = new Intl.DateTimeFormat('en-US',{timeZone:TZ, weekday:'short', hour:'numeric', hour12:false, month:'numeric', day:'numeric'}).formatToParts(g.start);
  const get = t => parts.find(x => x.type === t)?.value;
  const wd = get('weekday'), hr = Number(get('hour')) % 24, mo = Number(get('month')), dy = Number(get('day'));
  if(mo === 12 && dy === 25) return 'Christmas';
  if(mo === 11 && wd === 'Thu' && dy >= 22 && dy <= 28) return 'Thanksgiving';
  if(wd === 'Thu') return 'TNF';
  if(wd === 'Mon') return 'MNF';
  if(wd === 'Sun' && hr >= 19) return 'SNF';
  if(wd === 'Sat') return 'Saturday NFL';
  if(wd === 'Fri' || wd === 'Wed' || wd === 'Tue') return 'Primetime';
  return null;
}

// Big individual nights, sport by sport. Returns [label, bonus, tagClass].
function performances(g){
  const out = [], k = g.league.key, L = g.leaders || [];
  const best = stat => L.filter(x => x.stat === stat && x.value != null).sort((a,b) => b.value - a.value)[0];
  const short = n => (n || '').split(' ').pop();
  const add = (x, min, unit, b) => { if(x && x.value >= min) out.push([`${short(x.name)} ${x.value} ${unit}`, b, 'perf']); };
  if(k === 'nba'){ add(best('points'), 40, 'pts', 8); add(best('rebounds'), 20, 'reb', 5); add(best('assists'), 15, 'ast', 5); }
  if(k === 'ncaab'){ add(best('points'), 30, 'pts', 7); add(best('rebounds'), 17, 'reb', 4); }
  if(k === 'nfl'){ add(best('passingYards'), 350, 'pass yds', 6); add(best('rushingYards'), 150, 'rush yds', 6); add(best('receivingYards'), 150, 'rec yds', 6); }
  if(k === 'ncaaf'){ add(best('passingYards'), 400, 'pass yds', 6); add(best('rushingYards'), 200, 'rush yds', 6); add(best('receivingYards'), 175, 'rec yds', 6); }
  if(k === 'nhl' || k === 'chky'){
    const gl = best('goals'); if(gl && gl.value >= 3) out.push([`${short(gl.name)} hat trick`, 8, 'perf']);
    if(g.state === 'in' && g.period >= 3){
      const a = parseFloat(g.away.score), h = parseFloat(g.home.score);
      if((a === 0) !== (h === 0) && (a + h) >= 1) out.push(['Shutout watch', 3, 'drama']);
    }
  }
  if(k === 'mlb' && g.period >= 6){
    for(const [s, o] of [[g.away, g.home], [g.home, g.away]]){
      if(s.hits != null && Number(s.hits) === 0){
        out.push([g.state === 'post' ? `${o.abbr} no-hitter` : 'No-hitter watch', g.state === 'post' ? 10 : g.period >= 8 ? 18 : 12, 'perf']);
      }
    }
  }
  return out.slice(0, 2);
}
// "2:14" or "14:02" → seconds remaining in the period.
function clockSeconds(clock){
  const m = /^(\d+):(\d{2})$/.exec(String(clock || '').trim());
  if(m) return (+m[1]) * 60 + (+m[2]);
  const t = /^(\d+)(\.\d+)?$/.exec(String(clock || '').trim());   // under a minute: "45.3"
  return t ? +t[1] : null;
}
// How deep into October (or January, or March) a game is. The floor is what the
// game is worth before anything else — a league championship game outranks any
// regular-season matchup on the board, favorite or not.
const ROUNDS = [
  {re:/world series|super bowl|stanley cup final(?!s? ?conference)|national championship game/i, floor:96, cap:100, label:'the final'},
  {re:/(league|conference) championship series|conference championship|conference final|final four|championship round/i, floor:91, cap:97, label:'championship round'},
  {re:/division series|divisional (round|playoff)|elite eight|conference semifinal|second round/i, floor:85, cap:93, label:'division round'},
  {re:/wild ?card|first round|opening round|round of (16|32|64)/i, floor:79, cap:88, label:'opening round'},
];
function roundOf(g){
  if(g.league?.key === 'nba' && g.seasonType !== 3) return null;
  if(g.bowl) return null;
  const t = `${g.notes || ''} ${g.round || ''} ${g.tournament || ''} ${g.detail || ''}`;
  if(g.league?.key === 'ncaaf' && g.postseason){
    if(/quarterfinal/i.test(t)) return {floor:88, cap:96, label:'CFP Quarterfinal'};
    if(/semifinal/i.test(t)) return {floor:92, cap:98, label:'CFP Semifinal'};
    if(/first round/i.test(t)) return {floor:84, cap:93, label:'CFP First Round'};
    if(/national championship/i.test(t)) return {floor:96, cap:100, label:'CFP Final'};
  }
  if(g.league?.key === 'wvb'){
    if(/regional final/i.test(t)) return {floor:80, cap:95, label:'Elite Eight'};
    if(/national semifinal|semifinal/i.test(t)) return {floor:84, cap:97, label:'Final Four'};
    if(/national championship|championship match/i.test(t) && !/regional/i.test(t)) return {floor:86, cap:99, label:'NCAA final'};
    if(/regional/i.test(t)) return {floor:76, cap:93, label:'Sweet 16'};
  }
  return ROUNDS.find(x => x.re.test(t)) || null;
}

// Short tag for the row: "ALCS G3", "World Series G1", "NLDS G5".
function seriesLabel(g){
  const t = `${g.notes || ''} ${g.round || ''}`;
  const gm = /game (\d+)/i.exec(t);
  const map = [
    [/world series/i, 'World Series'], [/american league championship/i, 'ALCS'],
    [/national league championship/i, 'NLCS'], [/american league division/i, 'ALDS'],
    [/national league division/i, 'NLDS'], [/american league wild ?card/i, 'AL Wild Card'],
    [/national league wild ?card/i, 'NL Wild Card'], [/super bowl/i, 'Super Bowl'],
    [/stanley cup final/i, 'Cup Final'], [/conference final/i, 'Conference Final'],
    [/conference championship/i, 'Conf Championship'], [/divisional/i, 'Divisional'],
    [/wild ?card/i, 'Wild Card'], [/final four/i, 'Final Four'],
  ];
  if(g.league?.key === 'wvb' && g.postseason){
    const rd = roundOf(g);
    return rd ? `NCAA ${rd.label}` : 'NCAA Tournament';
  }
  if(g.league?.key === 'ncaaf' && g.postseason) return roundOf(g)?.label || 'CFP';
  const hit = map.find(([re]) => re.test(t));
  const base = hit ? hit[1] : (g.postseason ? 'Playoffs' : '');
  return base ? base + (gm ? ` G${gm[1]}` : '') : '';
}

function hasFav(g){ return !!(g.home?.fav || g.away?.fav); }
function isLate(g){
  const k = g.league.key, p = g.period;
  if(k === 'nfl' || k === 'ncaaf') return p >= 4;
  if(k === 'nba') return p >= 4;
  if(k === 'ncaab') return p >= 2;
  if(k === 'nhl' || k === 'chky') return p >= 3;
  if(k === 'mlb') return p >= 7;
  return false;
}


function pickFav(ml){
  if(!ml) return null;
  const h = parseInt(ml.home,10), a = parseInt(ml.away,10);
  if(isNaN(h) && isNaN(a)) return null;
  if(isNaN(a)) return 'home'; if(isNaN(h)) return 'away';
  return h <= a ? 'home' : 'away';
}
function collegeRelevant(g){
  if(g.league.key === 'chky') return true;   // Big Ten / NCHC / NCAA tournament all count
  if(hasFav(g) || g.home.rank || g.away.rank) return true;
  if([g.home.abbr, g.away.abbr].some(a => LOCAL_COLLEGE.includes(a))) return true;
  const power = g.league.key === 'ncaaf' ? POWER_CFB : POWER_CBB;
  if([g.home.conf, g.away.conf].some(c => power.includes(Number(c)))) return true;
  return !!g.watch.primary?.ch; // on a linear channel Dan gets
}
return { LEAGUES, LOCAL_NFL, state, inSeason, dayKey, shiftDay, ymd, getJSON, normalizeEvent, sundayAfternoon, resolveWatch, scoreGame, mlbRace, isLate, enrichWinProb, hasFav, collegeRelevant };
})();

const RAW = 'https://raw.githubusercontent.com/djlatzke/tilt/main/';
const FILES = {
  'index.html': 'text/html; charset=utf-8', 'sw.js': 'text/javascript; charset=utf-8',
  'manifest.webmanifest': 'application/manifest+json', 'icon.svg': 'image/svg+xml',
  'apple-touch-icon.png': 'image/png', 'icon-192.png': 'image/png',
  'icon-512.png': 'image/png', 'icon-maskable-512.png': 'image/png',
};
const SITE = 'https://tilt.danlatzke.com';
const MAX_DEVICES = 25;
// Alert levels, on the app's heat scale (matchup + live jump). MIN_JUMP is what the action alone must add.
const LEVELS = [100, 108, 113], MIN_JUMP = 30, PACE = 15 * 60000;
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname;
    const box = env.WATCHER.get(env.WATCHER.idFromName('main'));
    if (path.startsWith('/api/')) {
      if (req.method === 'GET') {
        if (path === '/api/charlotte') return json(await box.charlotte(), 200, { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=600' });
        if (path === '/api/push/key') return json({ key: await box.publicKey() });
        if (path === '/api/status') return json(await box.status());
        return json({ error: 'not found' }, 404);
      }
      if (req.method !== 'POST') return json({ error: 'method' }, 405);
      if (req.headers.get('origin') !== SITE) return json({ error: 'origin' }, 403);
      const text = await req.text();
      if (text.length > 4000) return json({ error: 'too large' }, 413);
      let body; try { body = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
      if (path === '/api/push/subscribe') { const r = await box.subscribe(body); return json(r, r.error ? 400 : 200); }
      if (path === '/api/push/unsubscribe') return json(await box.unsubscribe(String(body?.endpoint || '')));
      if (path === '/api/push/test') { const r = await box.test(String(body?.endpoint || '')); return json(r, r.error ? 400 : 200); }
      return json({ error: 'not found' }, 404);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    const name = path === '/' ? 'index.html' : path.slice(1);
    if (!Object.hasOwn(FILES, name)) return new Response('Not found', { status: 404 });
    const file = await env.SITE_FILES.get('site:' + name, 'arrayBuffer');
    if (!file) return new Response('Tilt is starting up. Try again in a minute.', { status: 503, headers: { 'retry-after': '60' } });
    return new Response(req.method === 'HEAD' ? null : file, { headers: {
      'content-type': FILES[name], 'cache-control': name.endsWith('.png') ? 'public, max-age=86400' : 'no-cache',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-frame-options': 'DENY',
    } });
  },
  async scheduled(ev, env, ctx) {
    const minute = new Date(ev.scheduledTime).getUTCMinutes();
    if (minute % 5 === 0) ctx.waitUntil(syncSite(env).catch(e => console.error('sync', e.message)));
    const box = env.WATCHER.get(env.WATCHER.idFromName('main'));
    if (minute % 30 === 7) ctx.waitUntil(box.refreshCharlotte().catch(e => console.error('charlotte', e.message)));
    for (const key of await box.due()) {
      try { await box.check(key); } catch (e) { console.error('check', key, e.message); }   // one league failing never stops the rest
    }
  },
};

// Whatever is saved to the GitHub repo goes live here within a few minutes.
async function syncSite(env) {
  const have = new Map((await env.SITE_FILES.list()).keys.map(k => [k.name, k.metadata?.hash]));
  for (const name of [...Object.keys(FILES), 'worker.js']) {
    const r = await fetch(RAW + name, { headers: { 'user-agent': 'tilt-sync' } });
    if (!r.ok) continue;                                             // keep the last good copy
    const buf = await r.arrayBuffer();
    if (name === 'index.html') { const t = new TextDecoder().decode(buf); if (!t.includes('APP_NAME') || !t.trimEnd().endsWith('</html>')) continue; }
    const hash = b64u(await crypto.subtle.digest('SHA-256', buf));
    const key = (name === 'worker.js' ? 'repo:' : 'site:') + name;
    if (have.get(key) !== hash) await env.SITE_FILES.put(key, buf, { metadata: { hash } });
  }
}

export class Watcher extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const m = await ctx.storage.get(['meta', 'sent', 'odds', 'peaks', 'charlotte']);
      this.meta = m.get('meta') || {}; this.sent = m.get('sent') || {};
      Object.assign(CORE.state.oddsCache, m.get('odds') || {});
      Object.assign(CORE.state.peakMargin, m.get('peaks') || {});
      this.local = m.get('charlotte') || {}; Object.assign(CORE.LOCAL_NFL, this.local);
    });
  }
  async keys() {
    if (this.vapid) return this.vapid;
    let k = await this.ctx.storage.get('vapid');
    if (!k) {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      k = { pub: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)), jwk: await crypto.subtle.exportKey('jwk', pair.privateKey) };
      await this.ctx.storage.put('vapid', k);                        // the private key never leaves this object
    }
    return this.vapid = k;
  }
  async publicKey() { return (await this.keys()).pub; }
  async subs() { return this.ctx.storage.list({ prefix: 'sub:' }); }
  async subscribe(body) {
    const s = body?.subscription; let host = '';
    try { const u = new URL(s.endpoint); if (u.protocol === 'https:') host = u.hostname; } catch {}
    if (!PUSH_HOSTS.test(host)) return { error: 'unsupported push service' };
    try { if (unb64u(s.keys.p256dh).length !== 65 || unb64u(s.keys.auth).length !== 16) throw 0; } catch { return { error: 'bad keys' }; }
    const id = 'sub:' + await sha(s.endpoint), all = await this.subs();
    if (!all.has(id) && all.size >= MAX_DEVICES) return { error: 'too many devices' };
    const min = LEVELS.includes(body.min) ? body.min : 108;
    await this.ctx.storage.put(id, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, min, quiet: body.quiet !== false });
    return { ok: true, min };
  }
  async unsubscribe(endpoint) { await this.ctx.storage.delete('sub:' + await sha(endpoint)); return { ok: true }; }
  async test(endpoint) {
    const id = 'sub:' + await sha(endpoint), sub = await this.ctx.storage.get(id);
    if (!sub) return { error: 'not subscribed' };
    if (Date.now() - (this.lastTest || 0) < 5000) return { error: 'wait a few seconds' };
    this.lastTest = Date.now();
    const status = await this.push(id, sub, { title: 'Tilt alerts are on', body: 'This is what a heads-up will look like.', tag: 'test', url: SITE + '/' });
    return status < 300 ? { ok: true } : { error: 'push service said ' + status };
  }
  async push(id, sub, msg) {
    const r = await sendPush(sub, msg, await this.keys());
    if (r.status === 404 || r.status === 410) await this.ctx.storage.delete(id);   // app removed or alerts turned off
    else if (r.status >= 300) console.error('push', r.status, (await r.text()).slice(0, 200));
    return r.status;
  }

  // Which leagues need a look this minute: every minute while live, every 15 otherwise.
  async due() {
    if (!(await this.subs()).size) return [];
    const now = Date.now();
    return CORE.LEAGUES.filter(L => !L.event && !L.tennis && CORE.inSeason(L)).filter(L => {
      const m = this.meta[L.key];
      if (!m) return true;
      const age = now - m.at;
      return (m.live || (m.next && now >= m.next - 60000)) ? age >= 50000 : age >= 15 * 60000;
    }).sort((a, b) => (this.meta[a.key]?.at || 0) - (this.meta[b.key]?.at || 0)).slice(0, 5).map(L => L.key);
  }
  async check(key) {
    const L = CORE.LEAGUES.find(x => x.key === key); if (!L) return;
    const now = Date.now(), prev = this.meta[key];
    this.meta[key] = { ...(prev || {}), at: now };                   // count failures too, so a dead feed isn't hammered
    const games = await loadGames(L);
    const live = games.filter(g => g.state === 'in');
    if (key === 'mlb') CORE.state.mlbRace = CORE.mlbRace(games);
    live.forEach(CORE.scoreGame);
    const close = live.filter(g => g.rating >= 68 || CORE.isLate(g)).sort((a, b) => b.rating - a.rating).slice(0, 8);
    if (close.length) { await CORE.enrichWinProb(close); close.forEach(CORE.scoreGame); }
    const next = games.filter(g => g.state === 'pre' && +g.start > now - 3600000).map(g => +g.start).sort((a, b) => a - b)[0] || null;
    this.meta[key] = { at: now, ok: now, live: live.length, next, games: games.length };
    await this.alert(live);
    this.trim(now);
    await this.ctx.storage.put({ meta: this.meta, sent: this.sent, odds: CORE.state.oddsCache, peaks: CORE.state.peakMargin });
  }
  trim(now) {
    for (const [k, v] of Object.entries(this.sent)) if (now - v.last > 2 * 86400000) delete this.sent[k];
    const o = CORE.state.oddsCache; for (const k in o) if (now - (o[k].at || 0) > 2 * 86400000) delete o[k];
    const p = CORE.state.peakMargin, ks = Object.keys(p); if (ks.length > 600) ks.slice(0, ks.length - 600).forEach(k => delete p[k]);
  }
  async alert(games) {
    const now = Date.now(), hour = etHour(now);
    games = games.filter(g => g.jump >= MIN_JUMP && onBoard(g)).sort((a, b) => b.heat - a.heat);
    if (!games.length) return;
    for (const [id, sub] of await this.subs()) {
      if (sub.quiet && hour < 8) continue;
      const min = LEVELS.includes(sub.min) ? sub.min : 108, dev = id.slice(4, 20);
      for (const g of games) {
        const why = reason(g), k = dev + '|' + g.id;
        if (!why || g.heat < min || this.sent[k]) continue;          // one alert per game
        const last = Math.max(0, ...Object.entries(this.sent).filter(([x]) => x.startsWith(dev)).map(([, v]) => v.last));
        if (now - last < PACE && g.heat < min + 8) continue;         // no pile-ups unless it's special; retried next minute
        const status = await this.push(id, sub, message(g, why)).catch(e => { console.error('push', e.message); return 0; });
        if (status >= 200 && status < 300) this.sent[k] = { n: 1, last: now, kinds: [why.kind], heat: g.heat, jump: g.jump, name: g.away.abbr + '@' + g.home.abbr };
      }
    }
  }

  // Charlotte's Sunday-afternoon FOX and CBS games, matched against ESPN's real schedule.
  async refreshCharlotte() {
    const L = CORE.LEAGUES.find(x => x.key === 'nfl'); if (!CORE.inSeason(L)) return;
    const games = (await loadGames(L)).filter(g => CORE.sundayAfternoon(g) && g.state !== 'post' && g.broadcasts.some(b => /^(fox|cbs)$/i.test(b.name)));
    if (!games.length) return;
    const r = await fetch('https://entitledsports.com/schedule/markets/charlotte/', { headers: { 'user-agent': 'Tilt/1.0 (+' + SITE + ')' } });
    if (!r.ok) throw new Error('lineup page ' + r.status);
    const found = parseLineup(await r.text(), games);
    this.lineup = { at: Date.now(), seen: found.length };
    const day = CORE.dayKey(games[0].start), panthers = games.find(g => [g.away.abbr, g.home.abbr].includes('CAR'));
    // Only trust a full-looking slate: 2 or 3 games, with the Panthers in it when they play.
    if (found.length < 2 || found.length > 3 || (panthers && !found.includes(panthers))) return;
    this.local = { [day]: found.map(g => [g.away.abbr, g.home.abbr]) };
    Object.assign(CORE.LOCAL_NFL, this.local);
    await this.ctx.storage.put('charlotte', this.local);
  }
  async charlotte() { return this.local; }
  async status() { return { leagues: this.meta, charlotte: this.local, lineup: this.lineup || null, devices: (await this.subs()).size,
    alerts: Object.entries(this.sent).map(([k, v]) => ({ game: k.split('|')[1], name: v.name, why: v.kinds.join(','), heat: v.heat, jump: v.jump, at: new Date(v.last).toISOString() })).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40) }; }
}

async function loadGames(L) {
  const base = `https://site.api.espn.com/apis/site/v2/sports/${L.path}/scoreboard`, q = L.qs ? '?' + L.qs : '';
  const parse = d => (d.events || []).flatMap(ev => CORE.normalizeEvent(L, ev)).filter(Boolean);
  if (L.weekly) return parse(await CORE.getJSON(base + q));
  const now = new Date(), days = etHour(+now) < 5 ? [CORE.shiftDay(now, -1), now] : [now], out = new Map();
  for (const d of days) for (const g of parse(await CORE.getJSON(base + (q ? q + '&' : '?') + 'dates=' + CORE.ymd(d)))) out.set(g.id, g);
  return [...out.values()];
}
export function parseLineup(html, games) {
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ')
    .split(/not on local tv/i)[0];                                   // below this heading are the Sunday Ticket games
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return games.filter(g => {
    const station = g.broadcasts.some(b => /^fox$/i.test(b.name)) ? 'WJZY' : 'WBTV';
    // The Charlotte station has to come straight after the matchup: "CAR Panthers @ PIT Steelers WJZY 46".
    return new RegExp(esc(g.away.name) + '\\s*(?:at|@|vs\\.?)\\s*(?:[A-Z]{2,3}\\s+)?' + esc(g.home.name) + '[^A-Za-z]{0,6}' + station).test(text);
  });
}

const etHour = ms => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(ms)) % 24;
const NAMES = { NFLN: 'NFL Network', BTN: 'Big Ten Network', SECN: 'SEC Network', ACCN: 'ACC Network', NHLN: 'NHL Network' };
const ORDER = [[/^(ot|extras)$/i, 'ot'], [/comeback/i, 'comeback'], [/upset/i, 'upset'], [/down to the wire/i, 'wire']];
// Only games the app itself would show Dan.
const onBoard = g => !(g.league.college && !CORE.collegeRelevant(g)) && !(g.league.watchableOnly && !g.watch.ok && !CORE.hasFav(g));
// What the game rated before it took off.
export function before(g) { const c = { ...g, state: 'pre' }; CORE.scoreGame(c); return c.rating; }
export function reason(g) {
  for (const [re, kind] of ORDER) { const t = g.tags.find(t => t[1] === 'hot' && re.test(t[0])); if (t) return { kind, label: t[0] === 'OT' ? 'Overtime' : t[0] === 'Extras' ? 'Extra innings' : t[0] }; }
  const p = g.tags.find(t => t[1] === 'perf'); return p ? { kind: 'perf', label: p[0] } : null;
}
export function message(g, why) {
  const p = g.watch?.primary, tv = p ? (NAMES[p.label] || p.label) + (p.ch ? `, ch. ${p.ch}` : '') : '';
  const was = before(g);
  return { title: `${why.label}: ${g.away.name} ${g.away.score}, ${g.home.name} ${g.home.score}`,
    body: [g.detail, tv && 'Flip to ' + tv, g.rating - was >= 5 ? `Jumped from ${was} to ${g.rating}` : 'Rated ' + g.rating].filter(Boolean).join(' · '), tag: g.id, url: SITE + '/' };
}

/* Web Push: RFC 8291 encryption and RFC 8292 sign-in, with the built-in crypto. */
const enc = new TextEncoder();
export function b64u(b) { const u = new Uint8Array(b); let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
export function unb64u(s) { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)); }
const sha = async s => b64u(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function encrypt(sub, text) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth), salt = crypto.getRandomValues(new Uint8Array(16));
  const me = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', me.publicKey));
  const peer = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, me.privateKey, 256));
  const ikm = await hkdf(auth, secret, cat(enc.encode('WebPush: info\0'), ua, pub), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, pub.length]), pub, data);
}
export async function vapidHeader(endpoint, keys) {
  const part = o => b64u(enc.encode(JSON.stringify(o)));
  const head = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE });
  const key = await crypto.subtle.importKey('jwk', keys.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return `vapid t=${head}.${b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head)))}, k=${keys.pub}`;
}
async function sendPush(sub, msg, keys) {
  return fetch(sub.endpoint, { method: 'POST', body: await encrypt(sub, JSON.stringify(msg)), headers: {
    authorization: await vapidHeader(sub.endpoint, keys), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream',
    ttl: '900', urgency: 'high', topic: (await sha(msg.tag)).slice(0, 32) } });
}
