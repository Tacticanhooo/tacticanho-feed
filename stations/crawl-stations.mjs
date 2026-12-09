#!/usr/bin/env node
// Counts the "rank stations" the live screen shows: for the top N managers of a
// competition, who they captain and which players help or hurt the owner's squad.
//
// Standalone on purpose: Node 18+ only (the built-in fetch), no npm install, no
// tokens, no secrets. It reads the games' own public API and writes one JSON
// file per competition.
//
// Usage:
//   node stations/crawl-stations.mjs --league EPL --only 100000 --max 100000 --sample 20
//   node stations/crawl-stations.mjs --league ROSHN --only 20000 --max 20000 --sample 5
//
// Options:
//   --league       EPL or ROSHN (required)
//   --only         count a single station of this size (default: every station
//                  the app shows that fits inside --max)
//   --max          how many ranks to read from the overall table (default 10000)
//   --sample       read every Nth squad of the station (default 1 = every squad)
//   --concurrency  parallel requests (default 8)
//   --delay        pause in ms between requests inside a worker (default 0)
//   --out          output path (default stations/<LEAGUE>.json)
//   --force        recount even if the saved file already has this round+station
//
// The run stops early when the saved file is already counted for the round the
// game is on right now, so a scheduled run that lands mid-round costs seconds.

import fs from 'node:fs';
import path from 'node:path';

const BASES = {
  EPL: 'https://fantasy.premierleague.com/api',
  ROSHN: 'https://en.fantasy.spl.com.sa/api'
};
const OWNERS = { EPL: 51729, ROSHN: 57 };
const STATIONS = {
  EPL: [1000, 5000, 10000, 100000, 500000, 1000000, 2000000],
  ROSHN: [10, 100, 1000, 5000, 10000, 20000]
};

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const LEAGUE = String(arg('league', 'EPL')).toUpperCase();
const MAX = Number(arg('max', 10000));
const CONCURRENCY = Math.max(1, Number(arg('concurrency', 8)));
const ONLY = Number(arg('only', 0)) || 0;
const SAMPLE = Math.max(1, Number(arg('sample', 1)));
const DELAY_MS = Math.max(0, Number(arg('delay', 0)));
// How long a scheduled run may sit and wait for the round deadline. GitHub's
// cron is only good to a few minutes, so a run that lands just before the
// deadline waits for it and counts on the second instead of a cycle later.
const WAIT_MAX_MIN = Math.max(0, Number(arg('wait-max', 12)));
const FORCE = arg('force', false) === true;
const OUT = String(arg('out', path.join('stations', LEAGUE + '.json')));
const BASE = BASES[LEAGUE];

if (!BASE) {
  console.error('unknown league: ' + LEAGUE + ' (use EPL or ROSHN)');
  process.exit(2);
}
if (!Number.isFinite(MAX) || MAX < 50) {
  console.error('--max must be at least 50');
  process.exit(2);
}

const OWNER_ENTRY = OWNERS[LEAGUE];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, tries) {
  const attempts = tries || 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'TACTICANHO stations counter (github actions)' }
      });
      if (res.status === 429 || res.status >= 500) {
        await sleep(1500 * attempt);
        continue;
      }
      if (res.status !== 200) return null;
      return await res.json();
    } catch {
      await sleep(1000 * attempt);
    }
  }
  return null;
}

async function pool(items, worker, concurrency) {
  let index = 0;
  let done = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    while (index < items.length) {
      const i = index++;
      await worker(items[i]);
      done++;
      if (done % 250 === 0) console.log('  ... ' + done + '/' + items.length);
      if (DELAY_MS) await sleep(DELAY_MS);
    }
  });
  await Promise.all(runners);
}

function readPrevious() {
  try {
    return JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const started = Date.now();
  const entry = await getJson(BASE + '/entry/' + OWNER_ENTRY + '/');
  if (!entry) throw new Error('cannot read the owner entry from the game API');
  const gw = Number(entry.current_event) || 0;
  if (!gw) throw new Error('the game API did not return a current round');

  const previous = readPrevious();
  // The stations this invocation is meant to produce. A run only skips when
  // every one of them is already counted for this round, so a failed step is
  // retried on the next run instead of being skipped for the rest of the round.
  const targets = ONLY ? [ONLY] : STATIONS[LEAGUE].filter((s) => s <= MAX);
  const counted = (size) =>
    (previous?.stations || []).some(
      (st) =>
        Number(st.size) === size &&
        Number(st.covered) > 0 &&
        !st.pending &&
        (SAMPLE > 1 || !st.sampled)
    );
  const alreadyDone =
    previous &&
    previous.league === LEAGUE &&
    Number(previous.gw) === gw &&
    !FORCE &&
    targets.length > 0 &&
    targets.every(counted);

  console.log(LEAGUE + ': round ' + gw + ', owner entry ' + OWNER_ENTRY);
  if (alreadyDone) {
    console.log(LEAGUE + ': ' + OUT + ' already counted for round ' + gw + ' — nothing to do');
    return;
  }

  const bootstrap = await getJson(BASE + '/bootstrap-static/');
  if (!bootstrap) throw new Error('cannot read bootstrap-static');

  // Squads are only locked at the round's deadline, so counting starts there and
  // not on a fixed clock: a run that lands before it would count teams that can
  // still change. --force is for a manual run from the Actions page.
  const round = (bootstrap.events || []).find((e) => Number(e.id) === gw);
  const deadline = round?.deadline_time ? Date.parse(round.deadline_time) : 0;
  if (deadline && !FORCE && Date.now() < deadline) {
    const waitMs = deadline - Date.now();
    if (waitMs > WAIT_MAX_MIN * 60 * 1000) {
      console.log(
        LEAGUE + ': round ' + gw + ' deadline is ' + round.deadline_time +
          ' — ' + Math.ceil(waitMs / 60000) + ' min away, not counting yet'
      );
      return;
    }
    console.log(
      LEAGUE + ': waiting ' + Math.ceil(waitMs / 1000) + 's for the round ' + gw +
        ' deadline (' + round.deadline_time + ')'
    );
    await sleep(waitMs + 2000);
    console.log(LEAGUE + ': deadline passed, counting');
  }
  const elements = new Map();
  for (const el of bootstrap.elements || []) elements.set(Number(el.id), el);
  const teams = new Map();
  for (const t of bootstrap.teams || []) teams.set(Number(t.id), t);

  const live = await getJson(BASE + '/event/' + gw + '/live/');
  const points = new Map();
  const bonus = new Map();
  for (const row of live?.elements || []) {
    points.set(Number(row.id), Number(row.stats?.total_points) || 0);
    bonus.set(Number(row.id), Number(row.stats?.bonus) || 0);
  }

  const myPicks = await getJson(BASE + '/entry/' + OWNER_ENTRY + '/event/' + gw + '/picks/');
  const mySquad = new Set((myPicks?.picks || []).map((p) => Number(p.element)));
  const myCaptain =
    Number((myPicks?.picks || []).find((p) => Number(p.multiplier) >= 2)?.element) || null;

  const overall = (entry.leagues?.classic || []).find((l) => l.name === 'Overall');
  const leagueId = overall?.id || (LEAGUE === 'EPL' ? 314 : 304);
  const fieldSize = Number(overall?.rank_count) || 0;
  console.log(LEAGUE + ': overall league ' + leagueId + ', field ' + fieldSize);

  // 1. the overall table in rank order
  const wanted = Math.min(MAX, fieldSize || MAX);
  const pages = Math.ceil(wanted / 50);
  const entryIds = [];
  // Pages are independent, so they are read in small parallel batches: the big
  // stations need thousands of them and one-by-one would eat the whole job.
  for (let start = 1; start <= pages; start += CONCURRENCY) {
    const batch = [];
    for (let p = start; p < Math.min(start + CONCURRENCY, pages + 1); p++) batch.push(p);
    const bodies = await Promise.all(
      batch.map((p) =>
        getJson(BASE + '/leagues-classic/' + leagueId + '/standings/?page_standings=' + p)
      )
    );
    let last = false;
    for (const body of bodies) {
      const rows = body?.standings?.results || [];
      for (const row of rows) entryIds.push(Number(row.entry));
      if (!body?.standings?.has_next) {
        last = true;
        break;
      }
    }
    if (last) break;
  }
  console.log(LEAGUE + ': ' + entryIds.length + ' entries listed over ' + pages + ' pages');
  if (entryIds.length < 50) throw new Error('the overall table came back empty');

  // 2. the squads, every SAMPLE-th entry when the station is sampled
  const sampled = SAMPLE > 1 ? entryIds.filter((_, i) => i % SAMPLE === 0) : entryIds;
  if (SAMPLE > 1) {
    console.log(
      LEAGUE + ': sampling every ' + SAMPLE + 'th squad (' + sampled.length + ' of ' + entryIds.length + ')'
    );
  }
  let failures = 0;
  const picks = new Map();
  await pool(
    sampled,
    async (id) => {
      const body = await getJson(BASE + '/entry/' + id + '/event/' + gw + '/picks/');
      if (body?.picks) picks.set(id, body.picks);
      else failures++;
    },
    CONCURRENCY
  );
  console.log(
    LEAGUE + ': squads read, ' + failures + ' misses, ' + Math.round((Date.now() - started) / 1000) + 's'
  );

  // 3. count in rank order so each station covers exactly its first N entries
  const thresholds = (ONLY ? [ONLY] : STATIONS[LEAGUE].filter((s) => s <= entryIds.length)).filter(
    (s) => s > 0
  );
  const captainCount = new Map();
  const ownCount = new Map();
  const snapshots = new Map();
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  let seen = 0;
  for (const id of sampled) {
    const team = picks.get(id);
    if (team) {
      for (const pick of team) {
        const el = Number(pick.element);
        bump(ownCount, el);
        if (Number(pick.multiplier) >= 2) bump(captainCount, el);
      }
      seen++;
    }
    for (const t of thresholds) {
      if (!snapshots.has(t) && seen >= Math.ceil(t / SAMPLE)) {
        snapshots.set(t, { covered: seen, captains: new Map(captainCount), ownership: new Map(ownCount) });
      }
    }
  }

  const nameOf = (elId) => {
    const el = elements.get(elId);
    if (!el) return { name: '#' + elId, club: '', position: '' };
    const team = teams.get(Number(el.team));
    const pos = ['GK', 'DEF', 'MID', 'FWD'][Number(el.element_type) - 1] || '';
    return {
      name: el.web_name || el.second_name || '#' + elId,
      club: team?.short_name || '',
      position: pos
    };
  };

  const rows = (map, covered, opts) => {
    const options = opts || {};
    return Array.from(map.entries())
      .filter(([el]) => (options.onlyMine ? mySquad.has(el) : true))
      .filter(([el]) => (options.excludeMine ? !mySquad.has(el) : true))
      .map(([el, count]) => {
        const info = nameOf(el);
        return {
          element: el,
          name: info.name,
          club: info.club,
          position: info.position,
          count,
          pct: Number(((count / Math.max(covered, 1)) * 100).toFixed(1)),
          points: points.get(el) ?? 0,
          bonus: bonus.get(el) ?? 0
        };
      });
  };

  const computed = thresholds
    .map((size) => {
      const snap = snapshots.get(size);
      if (!snap) return null;
      const covered = snap.covered;
      const captains = rows(snap.captains, covered)
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);
      const help = rows(snap.ownership, covered, { onlyMine: true })
        .sort((a, b) => b.points - a.points || b.pct - a.pct)
        .slice(0, 5);
      const hurt = rows(snap.ownership, covered, { excludeMine: true })
        .filter((r) => r.points > 0)
        .sort((a, b) => b.pct * b.points - a.pct * a.points)
        .slice(0, 5);
      return { size, covered, sampled: covered < size, pending: false, captains, help, hurt };
    })
    .filter(Boolean);

  if (!computed.length) throw new Error('no station could be counted (not enough entries read)');

  // Each station is counted on its own run: keep the ones already counted for
  // this round and replace only the ones in this run.
  const sameRound = previous && previous.league === LEAGUE && Number(previous.gw) === gw;
  const merged = new Map();
  if (sameRound) for (const st of previous.stations || []) merged.set(Number(st.size), st);
  for (const st of computed) merged.set(Number(st.size), st);
  const stations = Array.from(merged.values()).sort((a, b) => a.size - b.size);

  const payload = {
    league: LEAGUE,
    gw,
    generatedAt: new Date().toISOString(),
    entry: OWNER_ENTRY,
    fieldSize,
    squad: Array.from(mySquad),
    captain: myCaptain,
    stations
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log(
    LEAGUE + ': wrote ' + OUT + ' with ' + stations.length + ' stations, ' +
      Math.round((Date.now() - started) / 1000) + 's'
  );
}

main().catch((err) => {
  console.error('failed: ' + (err instanceof Error ? err.message : err));
  process.exit(1);
});
