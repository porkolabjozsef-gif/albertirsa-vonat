// ---- MÁV API proxy for the Albertirsa board ----
const API = 'https://jegy-a.mav.hu/IK_API_PROD/api';
const HDR = { 'Content-Type': 'application/json', 'Language': 'hu', 'UserSessionId': '1', 'Accept': 'application/json' };
const NAMES = { al: 'Albertirsa', kk: 'Kőbánya-Kispest', zu: 'Zugló', ny: 'Budapest-Nyugati', sio: 'Siófok', kel: 'Budapest-Kelenföld' };
const BP = ['kk', 'zu', 'ny'];
const norm = s => (s || '').toLowerCase().replace(/[\s\-–.]/g, '');
const NK = Object.fromEntries(Object.entries(NAMES).map(([k, v]) => [norm(v), k]));

const MEM = new Map();
let BUDGET = 40;
async function post(path, body, ttl, ctx) {
  const key = path + '|' + JSON.stringify(body || {});
  const hit = MEM.get(key);
  if (hit && hit.exp > Date.now()) return hit.v;
  if (BUDGET-- <= 0) throw new Error('budget');
  const r = await fetch(API + '/' + path, { method: 'POST', headers: HDR, body: JSON.stringify(body || {}) });
  if (!r.ok) throw new Error(path + ' HTTP ' + r.status);
  const v = await r.json();
  MEM.set(key, { v, exp: Date.now() + ttl * 1000 });
  if (MEM.size > 400) for (const [k, e] of MEM) { if (e.exp < Date.now() || MEM.size > 300) MEM.delete(k); }
  return v;
}

const bpFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function bpParts(ms) { const p = {}; for (const x of bpFmt.formatToParts(new Date(ms))) p[x.type] = x.value; return p; }
const bpDay = ms => { const p = bpParts(ms); return p.year + '-' + p.month + '-' + p.day; };
const hhmm = ms => { if (ms == null) return null; const p = bpParts(ms); return String(+p.hour) + ':' + p.minute; };
const t = v => (v ? Date.parse(v) : null);
// travelDate: local midnight of the Budapest day, sent as UTC ISO (as jegy.mav.hu does)
function travelDate(day) {
  for (const off of ['+01:00', '+02:00']) {
    const ms = Date.parse(day + 'T00:00:00' + off);
    if (bpDay(ms) === day && bpParts(ms).hour === '00') return new Date(ms).toISOString();
  }
  return new Date(Date.parse(day + 'T00:00:00+01:00')).toISOString();
}

let stationCodes = null;
const SL_BODIES = [{}, { offerKind: '1' }, { offerkind: '1' }];
async function rawPost(path, body) {
  const r = await fetch(API + '/' + path, { method: 'POST', headers: HDR, body: JSON.stringify(body) });
  const txt = await r.text();
  return { status: r.status, txt };
}
async function codes(ctx) {
  if (stationCodes) return stationCodes;
  const cache = caches.default, ck = new Request('https://cache.local/stationcodes-v2');
  const hit = await cache.match(ck);
  if (hit) return (stationCodes = await hit.json());
  let arr = null, last = '';
  for (const b of SL_BODIES) {
    const r = await rawPost('OfferRequestApi/GetStationList', b);
    last = 'HTTP ' + r.status + ' ' + r.txt.slice(0, 200);
    if (r.status !== 200) continue;
    try { const j = JSON.parse(r.txt); arr = Array.isArray(j) ? j : (j.stations || j.Stations || j.result || []); } catch (e) { continue; }
    if (arr && arr.length) break;
  }
  if (!arr || !arr.length) throw new Error('GetStationList: ' + last);
  const out = {};
  for (const s of arr) { const k = NK[norm(s.name)]; if (k && !out[k] && s.code) out[k] = s.code; }
  if (!out.al) throw new Error('station list: Albertirsa not found (' + arr.length + ' stations)');
  ctx.waitUntil(cache.put(ck, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=86400' } })));
  return (stationCodes = out);
}

async function stationDeps(code, day, ctx) {
  const j = await post('InformationApi/GetTimetable', { type: 'StationInfo', travelDate: travelDate(day), stationNumberCode: code, minCount: '0', maxCount: '9999999' }, 60, ctx);
  const d = j.stationSchedulerDetails || {};
  return { dep: d.departureScheduler || [], arr: d.arrivalScheduler || [] };
}

async function trainStops(sch, day, ctx) {
  const tries = [];
  if (sch.trainId) tries.push({ type: 'TrainInfo', travelDate: travelDate(day), trainId: sch.trainId, minCount: '0', maxCount: '9999999' });
  tries.push({ type: 'TrainInfo', travelDate: travelDate(day), trainNumber: String(sch.code), minCount: '0', maxCount: '9999999' });
  for (const b of tries) {
    try {
      const j = await post('InformationApi/GetTimetable', b, 45, ctx);
      const det = (j.trainSchedulerDetails || [])[0];
      if (det && det.scheduler && det.scheduler.length) return det;
    } catch (e) { /* try next */ }
  }
  return null;
}

function trainNum(sch) { const m = String(sch.code || '').match(/(\d+)$/); return m ? String(+m[1].replace(/^55(?=\d{4,})/, '')) : String(sch.code); }

function stopsOf(det) {
  const out = {};
  det.scheduler.forEach((s, i) => {
    const k = NK[norm(s.station && s.station.name)];
    if (!k || out[k]) return;
    const sa = t(s.arrive), ss = t(s.start);
    if (sa == null && ss == null) return;
    const ea = t(s.actualOrEstimatedArrive), es = t(s.actualOrEstimatedStart);
    out[k] = { i, sa, ss, ea, es, track: s.startTrack || s.endTrack || null };
  });
  return out;
}
const cell = (st, kind) => {
  if (!st) return null;
  const s = kind === 'arr' ? (st.sa ?? st.ss) : (st.ss ?? st.sa);
  const e = kind === 'arr' ? (st.ea ?? st.es) : (st.es ?? st.ea);
  return { s: hhmm(s), e: e ? hhmm(e) : null, d: e && s ? Math.round((e - s) / 60000) : 0, ms: e || s };
};

async function board(st, ctx, want = 8) {
  BUDGET = 40;
  BUDGET = 40;
  if (!['al', 'ny', 'zu', 'kk'].includes(st)) throw new Error('bad station');
  const C = await codes(ctx);
  const now = Date.now();
  const today = bpDay(now), tomorrow = bpDay(now + 86400000);
  const out = [];
  for (const day of [today, tomorrow]) {
    if (out.length >= want) break;
    const here = await stationDeps(C[st], day, ctx);
    let cands = here.dep.filter(x => { const ms = t(x.actualOrEstimatedStart) ?? t(x.start); return ms && ms > now - 30000; });
    if (st !== 'al') {
      const a = await stationDeps(C.al, day, ctx);
      const set = new Set([...a.dep, ...a.arr].map(trainNum));
      cands = cands.filter(x => set.has(trainNum(x)));
    } else {
      // Budapest-bound = the same train reaches Kőbánya-Kispest within 3 hours after leaving Albertirsa
      const k = await stationDeps(C.kk, day, ctx);
      const kkTimes = {};
      for (const y of [...k.arr, ...k.dep]) { const ms = t(y.arrive) ?? t(y.start); if (ms) (kkTimes[trainNum(y)] ||= []).push(ms); }
      cands = cands.filter(x => { const ms = t(x.start); return (kkTimes[trainNum(x)] || []).some(v => v > ms && v - ms < 3 * 3600000); });
    }
    cands.sort((x, y) => (t(x.start) || 0) - (t(y.start) || 0));
    cands = cands.slice(0, want + 3);
    for (let i = 0; i < cands.length && out.length < want; i += 6) {
      const batch = cands.slice(i, i + 6);
      const dets = await Promise.all(batch.map(x => trainStops(x, day, ctx)));
      // a midnight-crossing train: the run listed at this station may have started the day before
      const fixed = await Promise.all(batch.map(async (x, j) => {
        if (!dets[j]) return null;
        const S0 = stopsOf(dets[j]), o0 = S0[st], want0 = t(x.start) ?? t(x.arrive);
        const ok = o0 && want0 && Math.abs(((o0.ss ?? o0.sa) || 0) - want0) < 120000;
        if (ok || !want0) return null;
        const prev = bpDay(Date.parse(day + 'T12:00:00+01:00') - 86400000);
        const d2 = await trainStops(x, prev, ctx);
        if (!d2) return null;
        const S2 = stopsOf(d2), o2 = S2[st];
        return o2 && Math.abs(((o2.ss ?? o2.sa) || 0) - want0) < 120000 ? S2 : null;
      }));
      batch.forEach((x, j) => {
        if (out.length >= want || !dets[j]) return;
        let S = stopsOf(dets[j]);
        if (fixed[j]) S = fixed[j];
        const o = S[st], a = S.al;
        if (!o || !a) return;
        if (st === 'al') { if (!BP.some(k => S[k] && S[k].i > a.i)) return; }
        else if (!(a.i > o.i)) return;
        const kindN = (x.kind && (x.kind.name || x.kind.sortName)) || '';
        if (o.es == null && x.actualOrEstimatedStart) o.es = t(x.actualOrEstimatedStart);
        const dep = cell(o, 'dep');
        out.push({
          num: trainNum(x), kind: kindN, name: x.name || null, day,
          cancelled: !!(x.havarianInfok && (x.havarianInfok.cancelled || x.havarianInfok.isCancelled || /elmarad|nem közlekedik/i.test((x.havarianInfok.havariaInfo || '') + (x.havarianInfok.uzletiInfo || '')))),
          info: (x.havarianInfok && (x.havarianInfok.havariaInfo || x.havarianInfok.uzletiInfo || x.havarianInfok.kesesiOk || x.havarianInfok.kesesInfo)) || null,
          track: o.track, depMs: dep.ms,
          t: { al: cell(a, st === 'al' ? 'dep' : 'arr'), kk: cell(S.kk, st === 'al' ? 'arr' : 'dep'), zu: cell(S.zu, st === 'al' ? 'arr' : 'dep'), ny: cell(S.ny, st === 'al' ? 'arr' : 'dep'), sio: cell(S.sio, st === 'al' ? 'arr' : 'dep'), kel: cell(S.kel, 'arr') }
        });
      });
    }
  }
  out.sort((a, b) => a.depMs - b.depMs);
  return { ok: true, st, at: now, trains: out };
}

async function debug(ctx) {
  BUDGET = 40;
  const rep = { stationList: [] };
  for (const b of SL_BODIES) {
    try { const r = await rawPost('OfferRequestApi/GetStationList', b); rep.stationList.push({ body: b, status: r.status, head: r.txt.slice(0, 300) }); }
    catch (e) { rep.stationList.push({ body: b, error: String(e) }); }
  }
  try {
    const C = await codes(ctx); rep.codes = C;
    const day = bpDay(Date.now()); rep.day = day; rep.travelDate = travelDate(day);
    const r = await rawPost('InformationApi/GetTimetable', { type: 'StationInfo', travelDate: travelDate(day), stationNumberCode: C.al, minCount: '0', maxCount: '9999999' });
    rep.stationInfo = { status: r.status, head: r.txt.slice(0, 300) };
    if (r.status === 200) {
      const d = (JSON.parse(r.txt).stationSchedulerDetails || {});
      const dep = d.departureScheduler || []; rep.deps = dep.length;
      const f = dep[0];
      if (f) {
        rep.sample = { code: f.code, trainId: f.trainId, start: f.start, est: f.actualOrEstimatedStart, kind: f.kind && f.kind.name, end: f.endStation && f.endStation.name, hav: f.havarianInfok };
        const det = await trainStops(f, day, ctx);
        rep.stops = det ? det.scheduler.slice(0, 8).map(s => [s.station && s.station.name, s.arrive, s.start, s.actualOrEstimatedStart, s.startTrack]) : 'TrainInfo: nincs adat';
      }
    }
  } catch (e) { rep.error = String(e && e.message || e); }
  return rep;
}

const HTML = "<!DOCTYPE html>\n<html lang=\"hu\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Következő vonat – Albertirsa</title>\n<link rel=\"manifest\" href=\"/manifest.json\"><meta name=\"theme-color\" content=\"#2F4F6F\">\n<meta name=\"description\" content=\"Mini menetrend-alkalmazás, amely megmutatja a következő induló vonatot Albertirsa és Budapest között, és visszaszámol az indulásig. Választható indulási állomás: Albertirsa, Budapest-Nyugati, Zugló vagy Kőbánya-Kispest. A vonatok a nyomtatott menetrend színezését követik: sárga a nem naponta közlekedő, szürke az ünnepi kivételes, narancs a nyári Panoráma expressz. Indulási tábla, visszaszámláló.\">\n<style>\n/* VOICE: practical, calm commuter tool\n   IDEA: the printed one-page timetable extract, alive\n   PICTURE: big countdown card on the timetable header blue, then the ruled table\n   COLOUR and TYPE: header blue #2F4F6F, row yellow/grey/orange as in the PDF; Roboto Condensed\n   LAYOUT: one column, max 760px; selector, countdown, table, legend */\n:root{color-scheme:light dark;--bg:light-dark(#f4f5f7,#12171c);--card:light-dark(#fff,#1b232b);--ink:light-dark(#16202a,#e8edf2);--mut:light-dark(#5a6672,#9aa7b3);--line:light-dark(#b9c0c7,#34404b);--head:#2F4F6F;--yel:light-dark(#FFE97A,#5c5016);--gry:light-dark(#E3E3E3,#2f353b);--org:light-dark(#FFC98B,#6b3f10);--orgb:#E07B00}\n:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}\n*{box-sizing:border-box;min-width:0}\nbody{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 \"Roboto Condensed\",\"Arial Narrow\",Arial,sans-serif;overflow-x:clip}\n.wrap{max-width:760px;margin:0 auto;padding:18px max(4vw,12px) 40px}\n@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}\n</style>\n<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\"><link href=\"https://fonts.googleapis.com/css2?family=Roboto+Condensed:wght@400;500;700;800&display=swap\" rel=\"stylesheet\">\n</head><body><div class=\"wrap\">\n<style>\nh1{font-size:22px;line-height:1.15;margin:0 0 12px;font-weight:800}\n.route{background:var(--head);color:#fff;border-radius:16px;padding:12px 14px;display:grid;grid-template-columns:minmax(0,1fr) 48px minmax(0,1fr);align-items:center;gap:8px}\n.route.open{border-radius:16px 16px 0 0}\n.end small{display:block;font-size:12px;color:#cfe0ef;line-height:1.2}\n.end b{display:block;font-size:19px;font-weight:700;line-height:1.2}\n.end.r{text-align:right}\n.swp{width:48px;height:48px;border-radius:50%;border:1.5px solid rgba(255,255,255,.45);background:transparent;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;transition:transform .35s ease,background .2s}\n.swp:active{background:rgba(255,255,255,.12)}\n.swp.flip svg{transform:rotate(180deg)}.swp svg{transition:transform .35s ease}\n.swp:focus-visible,.chips button:focus-visible{outline:3px solid var(--orgb);outline-offset:2px}\n.chips{display:none;gap:6px;background:var(--head);border-radius:0 0 16px 16px;padding:4px 14px 14px;flex-wrap:wrap}\n.chips.open{display:flex}\n.chips button{min-height:40px;padding:6px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.5);background:transparent;color:#fff;font:inherit;font-size:15px;cursor:pointer}\n.chips button[aria-pressed=true]{background:#fff;color:var(--head);font-weight:700;border-color:#fff}\n.dir{font-size:14px;color:var(--mut);margin:10px 0 12px}\n.note{background:var(--org);border-radius:8px;padding:8px 12px;font-size:14px;margin:0 0 14px}\n</style>\n<h1>Következő vonat</h1>\n<div class=\"route\" id=\"route\">\n<div class=\"end\"><small>Honnan</small><b id=\"from\">Albertirsa</b></div>\n<button class=\"swp\" id=\"swp\" aria-label=\"Irány megfordítása\"><svg width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M7 4 3 8l4 4\"/><path d=\"M3 8h14\"/><path d=\"m17 20 4-4-4-4\"/><path d=\"M21 16H7\"/></svg></button>\n<div class=\"end r\"><small>Hová</small><b id=\"to\">Budapest</b></div>\n</div>\n<div class=\"chips\" id=\"chips\" role=\"group\" aria-label=\"Budapesti indulási állomás\">\n<button data-s=\"ny\">Nyugati</button><button data-s=\"zu\">Zugló</button><button data-s=\"kk\">Kőbánya-Kispest</button>\n</div>\n<p class=\"dir\" id=\"dir\"></p><p class=\"dir\"><span class=\"live off\" id=\"live\"><i></i><span id=\"livet\">Menetrend szerinti adatok</span></span></p>\n<p class=\"note\" id=\"valid\" hidden></p>\n<style>\n.hero{background:var(--head);color:#fff;border-radius:16px;padding:18px 20px 16px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 16px;align-items:end;box-shadow:0 6px 18px rgba(20,40,60,.25)}\n.hero .lab{grid-column:1/-1;font-size:14px;color:#cfe0ef;display:flex;gap:8px;flex-wrap:wrap;align-items:center}\n.cd{font-size:clamp(44px,13vw,84px);font-weight:800;line-height:1;font-variant-numeric:tabular-nums;letter-spacing:-1px}\n.cd small{font-size:.42em;font-weight:500;margin-left:4px;letter-spacing:0}\n.dep{text-align:right}.dep b{display:block;font-size:clamp(30px,8vw,46px);line-height:1;font-variant-numeric:tabular-nums}\n.dep span{font-size:14px;color:#cfe0ef}\n.tag{display:inline-block;border-radius:6px;padding:1px 8px;font-size:13px;font-weight:700;color:#16202a}\n.stops{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:8px;padding-top:10px;border-top:1px solid rgba(255,255,255,.25);font-size:15px}\n.stops span{white-space:nowrap}.stops b{font-variant-numeric:tabular-nums}\n.empty{padding:24px;text-align:center;background:var(--card);border-radius:16px}\n</style>\n<section id=\"hero\" aria-live=\"polite\"></section>\n<style>\nh2{font-size:17px;margin:22px 0 8px}\ntable{width:100%;border-collapse:collapse;background:var(--card);font-variant-numeric:tabular-nums;font-size:15px}\nth{background:var(--head);color:#fff;font-weight:700;font-size:13px;line-height:1.15;padding:7px 4px;border:1px solid #7f93a6}\ntd{border:1px solid var(--line);text-align:center;padding:6px 3px;white-space:nowrap}\ntd.m{font-weight:700}td.sm{font-size:12.5px;font-weight:700;white-space:normal;line-height:1.15}\ntr.Y td{background:var(--yel)}tr.G td{background:var(--gry)}tr.P td{background:var(--org)}\ntr.P{outline:2.5px solid var(--orgb);outline-offset:-2px}\ntd .late{display:block;color:#c62828;font-weight:800;font-size:12.5px;line-height:1.1}\n.live{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:700}.live i{width:9px;height:9px;border-radius:50%;background:#2e7d32;display:inline-block}.live.off i{background:#9aa7b3}\ntr.X td{text-decoration:line-through;color:#c62828}\ntd.day{background:var(--bg)!important;text-align:left;font-size:13px;color:var(--mut);font-weight:700;padding:6px 8px}\n.leg{font-size:14px;color:var(--ink);margin-top:18px;display:grid;gap:5px}\n.leg p{margin:0}.sw{display:inline-block;width:14px;height:14px;border-radius:3px;vertical-align:-2px;margin-right:4px;border:1px solid var(--line)}\n.src{font-size:12.5px;color:var(--mut);margin-top:14px}\n@media(max-width:600px){table{font-size:14px}th{font-size:12px}}\n</style>\n<h2 id=\"h2\">További indulások</h2>\n<table id=\"tb\"><thead id=\"th\"></thead><tbody id=\"bd\"></tbody></table>\n<div class=\"leg\">\n<p><span class=\"sw\" style=\"background:var(--yel)\"></span>Sárga: nem minden nap közlekedik · <span class=\"sw\" style=\"background:var(--gry)\"></span>Szürke: naponta, kivéve 1–2 év végi ünnepnap · <span class=\"sw\" style=\"background:var(--org)\"></span>Narancs: nyári Panoráma expressz</p>\n<p><b>Ⓐ</b> Munkanapokon (pénteki rendű napokon is). Nem jár: XII. 24., 25., I. 1., III. 15., 26., 29., V. 17., VIII. 20., XI. 1.</p>\n<p><b>© 38</b> Szombat, vasárnap, ünnepnap, továbbá XII. 24., I. 1., III. 15., 26., 29., V. 17., VIII. 20., XI. 1.; nem jár XII. 25., 26.</p>\n<p><b>⚒</b> Hétfőtől szombatig, kivéve XII. 25., 26., I. 2., III. 15., 27., 29., V. 17., VIII. 21., XI. 1.</p>\n<p><b>🌞⛱️</b> Panoráma expressz: 2027. VI. 19. – VIII. 29. között szombaton, vasárnap és VIII. 20-án. Székesfehérváron nem áll meg.</p>\n<p><b>VIII. 20.</b> Csak 2027. VIII. 20-án · <b>32</b> Nem jár XII. 25., I. 1. · <b>33</b> Nem jár XII. 24. · <b>34</b> Nem jár XII. 25.</p>\n</div>\n<p class=\"src\">Élő adatok: MÁV utastájékoztatás (nem hivatalos felület), 30 másodpercenként frissül. Ha nem elérhető, a MÁV 100a és 30 (nyári) vonal 2026/27-es menetrendje és közlekedési naptára alapján számol. Érvényes 2026. XII. 13. – 2027. XII. 11. Vágányzár idején eltérő menetrend lehet érvényben.</p>\n</div>\n<script>\n{\nconst D={\"in\":[[\"3:20\",\"4:05\",\"4:16\",\"4:24\",\"S50 2819\",\"K\"],[\"3:50\",\"4:35\",\"4:46\",\"4:54\",\"S50 2619\",\"H34\"],[\"4:20\",\"5:05\",\"5:16\",\"5:24\",\"S50 2629\",\"\"],[\"4:35\",\"5:10\",\"5:21\",\"5:29\",\"Z50 2829\",\"A\"],[\"5:05\",\"5:40\",\"5:51\",\"5:59\",\"Z50 2839\",\"\"],[\"5:18\",\"5:50\",\"6:02\",\"6:09\",\"G50 2659\",\"A\"],[\"5:35\",\"6:10\",\"6:21\",\"6:29\",\"Z50 2859\",\"\"],[\"5:48\",\"6:20\",\"6:32\",\"6:39\",\"Sz 7039\",\"A\"],[\"6:05\",\"6:40\",\"6:51\",\"6:59\",\"Z50 2649\",\"\"],[\"6:18\",\"6:50\",\"7:02\",\"7:09\",\"G50 2679\",\"A\"],[\"6:35\",\"7:10\",\"7:21\",\"7:29\",\"Z50 2669\",\"\"],[\"6:48\",\"7:20\",\"7:32\",\"7:39\",\"Sz 7049\",\"A\"],[\"7:05\",\"7:40\",\"7:51\",\"7:59\",\"Z50 2617\",\"\"],[\"7:35\",\"8:10\",\"8:21\",\"8:29\",\"Z50 2627\",\"A\"],[\"8:05\",\"8:40\",\"8:51\",\"8:59\",\"Z50 2817\",\"\"],[\"8:15\",\"8:48\",\"—\",\"—\",\"Ex 1679\",\"P\"],[\"8:35\",\"9:10\",\"9:21\",\"9:29\",\"Z50 2847\",\"A\"],[\"9:05\",\"9:40\",\"9:51\",\"9:59\",\"Z50 2827\",\"\"],[\"10:05\",\"10:40\",\"10:51\",\"10:59\",\"Z50 2837\",\"\"],[\"11:05\",\"11:40\",\"11:51\",\"11:59\",\"Z50 2815\",\"\"],[\"12:05\",\"12:40\",\"12:51\",\"12:59\",\"Z50 2825\",\"\"],[\"13:05\",\"13:40\",\"13:51\",\"13:59\",\"Z50 2835\",\"\"],[\"14:05\",\"14:40\",\"14:51\",\"14:59\",\"Z50 2845\",\"\"],[\"15:05\",\"15:40\",\"15:51\",\"15:59\",\"Z50 2813\",\"\"],[\"15:35\",\"16:10\",\"16:21\",\"16:29\",\"Z50 2853\",\"A\"],[\"16:05\",\"16:40\",\"16:51\",\"16:59\",\"Z50 2823\",\"\"],[\"16:35\",\"17:10\",\"17:21\",\"17:29\",\"Z50 2863\",\"A\"],[\"17:05\",\"17:40\",\"17:51\",\"17:59\",\"Z50 2833\",\"\"],[\"17:35\",\"18:10\",\"18:21\",\"18:29\",\"Z50 2873\",\"A\"],[\"18:05\",\"18:40\",\"18:51\",\"18:59\",\"Z50 2843\",\"\"],[\"18:35\",\"19:10\",\"19:21\",\"19:29\",\"Z50 2841\",\"A\"],[\"19:05\",\"19:40\",\"19:51\",\"19:59\",\"Z50 2811\",\"H33\"],[\"20:05\",\"20:40\",\"20:51\",\"20:59\",\"Z50 2821\",\"\"],[\"21:05\",\"21:40\",\"21:51\",\"21:59\",\"Z50 2831\",\"H33\"],[\"22:05\",\"22:50\",\"23:01\",\"23:09\",\"Sz 6031\",\"\"],[\"23:25\",\"0:10\",\"0:21\",\"0:29\",\"S50 2621\",\"\"]],\"out\":[[\"0:40\",\"0:46\",\"0:57\",\"1:44\",\"S50 2610\",\"H34\"],[\"1:40\",\"1:46\",\"1:57\",\"2:44\",\"S50 2620\",\"C38\"],[\"2:35\",\"2:41\",\"2:52\",\"3:39\",\"Sz 6020\",\"\"],[\"3:55\",\"4:01\",\"4:12\",\"4:59\",\"Sz 6140\",\"\"],[\"4:30\",\"4:36\",\"4:46\",\"5:21\",\"IC 720\",\"H32\"],[\"5:00\",\"5:06\",\"5:17\",\"5:54\",\"Z50 2630\",\"\"],[\"6:00\",\"6:06\",\"6:17\",\"6:54\",\"Z50 2812\",\"\"],[\"6:30\",\"6:36\",\"6:47\",\"7:24\",\"Z50 2852\",\"A\"],[\"7:00\",\"7:06\",\"7:17\",\"7:54\",\"Z50 2822\",\"\"],[\"8:00\",\"8:06\",\"8:17\",\"8:54\",\"Z50 2832\",\"\"],[\"9:00\",\"9:06\",\"9:17\",\"9:54\",\"Z50 2842\",\"\"],[\"10:00\",\"10:06\",\"10:17\",\"10:54\",\"Z50 2814\",\"\"],[\"11:00\",\"11:06\",\"11:17\",\"11:54\",\"Z50 2824\",\"\"],[\"12:00\",\"12:06\",\"12:17\",\"12:54\",\"Z50 2834\",\"\"],[\"13:00\",\"13:06\",\"13:17\",\"13:54\",\"Z50 2844\",\"\"],[\"13:30\",\"13:36\",\"13:47\",\"14:24\",\"Z50 2856\",\"A\"],[\"14:00\",\"14:06\",\"14:17\",\"14:54\",\"Z50 2816\",\"\"],[\"14:30\",\"14:36\",\"14:47\",\"15:24\",\"Z50 2866\",\"A\"],[\"15:00\",\"15:06\",\"15:17\",\"15:54\",\"Z50 2826\",\"\"],[\"15:30\",\"15:36\",\"15:47\",\"16:24\",\"Z50 2876\",\"A\"],[\"16:00\",\"16:06\",\"16:17\",\"16:54\",\"Z50 2836\",\"\"],[\"16:30\",\"16:36\",\"16:47\",\"17:24\",\"Z50 2886\",\"A\"],[\"17:00\",\"17:06\",\"17:17\",\"17:54\",\"Z50 2846\",\"\"],[\"17:30\",\"17:36\",\"17:47\",\"18:24\",\"Z50 2858\",\"A\"],[\"18:00\",\"18:06\",\"18:17\",\"18:54\",\"Z50 2818\",\"\"],[\"18:30\",\"18:36\",\"18:47\",\"19:24\",\"Z50 2868\",\"A\"],[\"19:00\",\"19:06\",\"19:17\",\"19:54\",\"Z50 2828\",\"\"],[\"—\",\"—\",\"19:10\",\"19:45\",\"Ex 1678\",\"P\"],[\"19:30\",\"19:36\",\"19:47\",\"20:24\",\"Z50 2618\",\"A\"],[\"20:00\",\"20:06\",\"20:17\",\"20:54\",\"Z50 2838\",\"H33\"],[\"20:30\",\"20:36\",\"20:47\",\"21:24\",\"Z50 2628\",\"A\"],[\"21:00\",\"21:06\",\"21:17\",\"21:54\",\"Z50 2848\",\"\"],[\"22:00\",\"22:06\",\"22:17\",\"22:54\",\"Sz 7028\",\"H33\"],[\"22:25\",\"22:31\",\"22:41\",\"23:16\",\"IR 6098\",\"\"],[\"22:30\",\"22:36\",\"22:47\",\"23:24\",\"Z50 2698\",\"D820\"],[\"22:40\",\"22:46\",\"22:57\",\"23:44\",\"S50 2638\",\"\"],[\"23:40\",\"23:46\",\"23:57\",\"0:44\",\"S50 2648\",\"H33\"]]};\nconst ST={al:{dir:'in',c:[0,1,2,3],h:['Albertirsa ind.','Kőbánya-Kispest érk.','Zugló','Nyugati érk.'],n:'Albertirsa',to:'Budapest felé'},\n ny:{dir:'out',c:[0,1,2,3],h:['Nyugati ind.','Zugló','Kőbánya-Kispest ind.','Albertirsa érk.'],n:'Budapest-Nyugati',to:'Albertirsa felé'},\n zu:{dir:'out',c:[1,2,3],h:['Zugló ind.','Kőbánya-Kispest ind.','Albertirsa érk.'],n:'Zugló',to:'Albertirsa felé'},\n kk:{dir:'out',c:[2,3],h:['Kőbánya-Kispest ind.','Albertirsa érk.'],n:'Kőbánya-Kispest',to:'Albertirsa felé'}};\nconst SN={in:['Albertirsa','Kőbánya-Kispest','Zugló','Nyugati'],out:['Nyugati','Zugló','Kőbánya-Kispest','Albertirsa']};\nconst JEL={A:'Ⓐ',C38:'© 38',K:'⚒',P:'🌞⛱️',D820:'VIII. 20.',H32:'32',H33:'33',H34:'34','':''};\nconst TXT={A:'Munkanapokon',C38:'Szombat, vasárnap, ünnepnap',K:'Hétfőtől szombatig',P:'Csak nyáron',D820:'Csak VIII. 20-án',H32:'Naponta, kivéve XII. 25., I. 1.',H33:'Naponta, kivéve XII. 24.',H34:'Naponta, kivéve XII. 25.','':'Naponta'};\nconst CLS=c=>c==='P'?'P':(c==='A'||c==='C38'||c==='K'||c==='D820')?'Y':c.startsWith('H')?'G':'';\nconst TAGC={Y:'var(--yel)',G:'#E3E3E3',P:'#FFC98B','':'#fff'};\nconst OV={'2026-12-23':'F','2026-12-24':'S','2026-12-25':'U','2026-12-26':'U','2026-12-31':'F','2027-01-01':'S','2027-01-02':'U','2027-03-14':'U','2027-03-15':'V','2027-03-25':'F','2027-03-26':'S','2027-03-27':'U','2027-03-28':'U','2027-03-29':'V','2027-05-16':'U','2027-05-17':'V','2027-08-19':'F','2027-08-20':'S','2027-08-21':'U','2027-10-31':'U','2027-11-01':'V'};\nconst V0='2026-12-13',V1='2027-12-11';\nconst pad=n=>String(n).padStart(2,'0');\nconst key=d=>d.getUTCFullYear()+'-'+pad(d.getUTCMonth()+1)+'-'+pad(d.getUTCDate());\nfunction rend(k){if(OV[k])return OV[k];const w=new Date(k+'T00:00:00Z').getUTCDay();return w===0?'V':w===6?'S':w===5?'F':'M'}\nfunction runs(c,k){const r=rend(k);\n switch(c){case'A':return r==='M'||r==='F';case'K':return r!=='V'&&r!=='U';\n case'C38':return(r==='S'||r==='V'||r==='U')&&k!=='2026-12-25'&&k!=='2026-12-26';\n case'P':return k>='2027-06-19'&&k<='2027-08-29'&&(r==='S'||r==='V'||r==='U');\n case'D820':return k==='2027-08-20';case'H32':return k!=='2026-12-25'&&k!=='2027-01-01';\n case'H33':return k!=='2026-12-24';case'H34':return k!=='2026-12-25';default:return true}}\nconst fmt=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Budapest',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});\nfunction nowBp(){const p={};for(const x of fmt.formatToParts(new Date()))p[x.type]=x.value;\n return{k:p.year+'-'+p.month+'-'+p.day,s:(+p.hour)*3600+(+p.minute)*60+(+p.second)}}\nconst mins=t=>{const m=/^(\\d+):(\\d+)$/.exec(t);return m?(+m[1])*60+(+m[2]):null};\nconst addDays=(k,n)=>{const d=new Date(k+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return key(d)};\nconst dayDiff=(a,b)=>Math.round((new Date(b+'T00:00:00Z')-new Date(a+'T00:00:00Z'))/864e5);\nconst RM=['I.','II.','III.','IV.','V.','VI.','VII.','VIII.','IX.','X.','XI.','XII.'];\nconst WD=['vasárnap','hétfő','kedd','szerda','csütörtök','péntek','szombat'];\nfunction dayLabel(k,today){const d=dayDiff(today,k);const dt=new Date(k+'T00:00:00Z');\n const s=RM[dt.getUTCMonth()]+' '+dt.getUTCDate()+'.';return d===0?'ma':d===1?'holnap, '+s:WD[dt.getUTCDay()]+', '+s}\n\nconst BYNUM={};for(const d of ['in','out'])for(const r of D[d]){const n=r[4].split(' ')[1];BYNUM[d+n]=r}\nconst LIVE={};let liveErr=null;\nconst KEYS={in:['al','kk','zu','ny'],out:['ny','zu','kk','al']};\nasync function poll(){const s=st;try{const r=await fetch('/api/board?st='+s,{cache:'no-store'});if(!r.ok)throw new Error(r.status);const j=await r.json();if(!j.ok)throw new Error(j.error||'hiba');LIVE[s]={at:Date.now(),tr:j.trains};liveErr=null}catch(e){liveErr=String(e.message||e)}render()}\nfunction tcell(c,cls){if(!c||!c.s)return'<td>—</td>';const late=c.d>=1?'<span class=\"late\">+'+c.d+' p · '+esc(c.e)+'</span>':'';return'<td'+(cls?' class=\"'+cls+'\"':'')+'>'+esc(c.s)+late+'</td>'}\nfunction liveRow(x){const S=ST[st],dir=S.dir,ks=KEYS[dir];const sr=BYNUM[dir+x.num];const code=sr?sr[5]:'';\n const lab=sr?sr[4]:((x.kind?x.kind+' ':'')+x.num);return{code,lab}}\nfunction renderLive(tr){\n const S=ST[st],dir=S.dir,ks=KEYS[dir],nowMs=Date.now(),nw=nowBp();\n const list=tr.filter(x=>x.depMs>nowMs-20000);\n const hero=document.getElementById('hero');\n if(!list.length)return false;\n const f=list[0],{code,lab}=liveRow(f),cl=f.cancelled?'':CLS(code);\n const diff=Math.max(0,Math.round((f.depMs-nowMs)/1000));\n const h=Math.floor(diff/3600),mm=Math.floor(diff%3600/60),ss=diff%60;\n const cd=f.cancelled?'Elmarad':h>0?h+'<small>ó</small> '+pad(mm)+'<small>p</small>':mm+'<small>p</small> '+pad(ss)+'<small>mp</small>';\n const o=f.t[st];const late=o&&o.d>=1?'<span style=\"color:#ffb4a9;font-weight:800\"> +'+o.d+' perc késés · várható '+esc(o.e)+'</span>':(o?'<span> · időben</span>':'');\n const stops=S.c.slice(1).map(i=>{const k=ks[i],c=f.t[k];if(!c||!c.s)return'';return'<span>'+SN[dir][i]+' <b>'+esc(c.e&&c.d>=1?c.e:c.s)+'</b></span>'}).join('')+(f.t.sio&&f.t.sio.s?'<span>Siófok <b>'+esc(f.t.sio.s)+'</b></span>':'');\n hero.innerHTML='<div class=\"hero\"><div class=\"lab\"><span>Következő indulás · '+dayLabel(f.day,nw.k)+'</span><span class=\"tag\" style=\"background:'+TAGC[cl]+'\">'+esc(lab)+(JEL[code]?' '+JEL[code]:'')+'</span><span>'+(f.track?esc(f.track)+'. vágány':'')+'</span></div>'+\n  '<div class=\"cd\">'+cd+'</div><div class=\"dep\"><span>'+S.n+' ind.'+late+'</span><b>'+esc(o?o.s:'')+'</b></div><div class=\"stops\">'+stops+'</div>'+(f.info?'<div class=\"stops\">'+esc(f.info)+'</div>':'')+'</div>';\n document.getElementById('th').innerHTML='<tr>'+S.h.map(x=>'<th>'+x+'</th>').join('')+'<th>Vonat</th><th>Jel</th></tr>';\n let last=nw.k,html='';\n list.slice(1).forEach(x=>{const r=liveRow(x);if(x.day!==last){html+='<tr><td class=\"day\" colspan=\"'+(S.c.length+2)+'\">'+dayLabel(x.day,nw.k)+'</td></tr>';last=x.day}\n  html+='<tr class=\"'+(x.cancelled?'X':CLS(r.code))+'\">'+S.c.map((i,j)=>tcell(x.t[ks[i]],(j===0||(dir==='out'&&i===3))?'m':'')).join('')+'<td>'+esc(r.lab)+'</td><td>'+(JEL[r.code]||'')+'</td></tr>'});\n document.getElementById('bd').innerHTML=html;return true}\nlet st='al';try{const v=localStorage.getItem('ab-st');if(ST[v])st=v}catch(e){}\nfunction list(n){const S=ST[st],rows=D[S.dir],col=S.c[0],nw=nowBp(),out=[];\n let k=nw.k<V0?V0:nw.k;\n for(let i=0;i<10&&out.length<n&&k<=V1;i++,k=addDays(k,1)){\n  const day=rows.filter(r=>mins(r[col])!==null&&runs(r[5],k)).map(r=>({r,k,m:mins(r[col])})).sort((a,b)=>a.m-b.m);\n  for(const x of day){if(x.k===nw.k&&x.m*60<=nw.s)continue;out.push(x);if(out.length>=n)break}}\n return{out,nw}}\nconst esc=s=>String(s).replace(/[&<>\"']/g,c=>'&#'+c.charCodeAt(0)+';');\nfunction cells(r){const S=ST[st];\n if(r[5]==='P'){const c=S.c;\n  if(S.dir==='in')return'<td class=\"m\">'+r[0]+'</td><td>'+r[1]+'</td><td class=\"sm\" colspan=\"2\">Siófok érk. 10:45</td>';\n  const pre=c.filter(i=>i<2).length;const lead=pre?'<td class=\"sm\" colspan=\"'+pre+'\">Siófok ind. 17:06<br>Kelenföld 18:44</td>':'';\n  return lead+'<td'+(st==='kk'?' class=\"m\"':'')+'>'+r[2]+'</td><td class=\"m\">'+r[3]+'</td>'}\n return S.c.map((i,j)=>'<td'+((j===0||(S.dir==='out'&&i===3))?' class=\"m\"':'')+'>'+esc(r[i])+'</td>').join('')}\nfunction render(){\n const S=ST[st];\n const out_=st!=='al';\n document.getElementById('from').textContent=out_?S.n.replace('Budapest-',''):'Albertirsa';\n document.getElementById('to').textContent=out_?'Albertirsa':'Budapest';\n document.getElementById('route').classList.toggle('open',out_);document.getElementById('chips').classList.toggle('open',out_);\n document.getElementById('swp').classList.toggle('flip',out_);\n for(const b of document.querySelectorAll('#chips button'))b.setAttribute('aria-pressed',b.dataset.s===st);\n document.getElementById('dir').textContent='Csak az Albertirsán megálló vonatok';\n const L=LIVE[st],lv=document.getElementById('live');\n if(L&&Date.now()-L.at<180000){lv.className='live';document.getElementById('livet').textContent='Élő adatok · frissítve '+new Date(L.at).toLocaleTimeString('hu-HU',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Budapest'});document.getElementById('valid').hidden=true;if(renderLive(L.tr))return}\n else{lv.className='live off';document.getElementById('livet').textContent=liveErr?'Élő adat nem érhető el – menetrend szerinti adatok':'Élő adatok betöltése…'}\n const {out,nw}=list(9);const v=document.getElementById('valid');\n if(nw.k<V0){v.hidden=false;v.textContent='Az új menetrend 2026. XII. 13-tól érvényes, ezért az első indulások vasárnaptól látszanak. Addig a régi menetrend szerint járnak a vonatok.'}\n else if(nw.k>V1){v.hidden=false;v.textContent='A 2026/27-es menetrend 2027. XII. 11-én lejárt.'}else v.hidden=true;\n const hero=document.getElementById('hero');\n if(!out.length){hero.innerHTML='<div class=\"empty\">Nincs több indulás a menetrend érvényességi idején belül.</div>';document.getElementById('bd').innerHTML='';return}\n const f=out[0],r=f.r,cl=CLS(r[5]);\n const diff=dayDiff(nw.k,f.k)*86400+f.m*60-nw.s;\n const h=Math.floor(diff/3600),mm=Math.floor(diff%3600/60),ss=diff%60;\n const cd=h>0?h+'<small>ó</small> '+pad(mm)+'<small>p</small>':mm+'<small>p</small> '+pad(ss)+'<small>mp</small>';\n const stops=S.c.slice(1).map(i=>{const t=r[i];if(t==='—')return'';return'<span>'+SN[S.dir][i]+' <b>'+esc(t)+'</b></span>'}).join('')+(r[5]==='P'?(S.dir==='in'?'<span>Siófok <b>10:45</b></span>':''):'');\n hero.innerHTML='<div class=\"hero\"><div class=\"lab\"><span>Következő indulás · '+dayLabel(f.k,nw.k)+'</span><span class=\"tag\" style=\"background:'+TAGC[cl]+'\">'+esc(r[4])+(JEL[r[5]]?' '+JEL[r[5]]:'')+'</span><span>'+TXT[r[5]]+'</span></div>'+\n  '<div class=\"cd\">'+cd+'</div><div class=\"dep\"><span>'+S.n+' ind.</span><b>'+esc(r[S.c[0]])+'</b></div><div class=\"stops\">'+stops+'</div></div>';\n document.getElementById('th').innerHTML='<tr>'+S.h.map(x=>'<th>'+x+'</th>').join('')+'<th>Vonat</th><th>Jel</th></tr>';\n let last=nw.k,html='';\n out.slice(1).forEach(x=>{if(x.k!==last){html+='<tr><td class=\"day\" colspan=\"'+(S.c.length+2)+'\">'+dayLabel(x.k,nw.k)+'</td></tr>';last=x.k}\n  html+='<tr class=\"'+CLS(x.r[5])+'\">'+cells(x.r)+'<td>'+esc(x.r[4])+'</td><td>'+JEL[x.r[5]]+'</td></tr>'});\n document.getElementById('bd').innerHTML=html}\nlet bpSt='ny';try{const v=localStorage.getItem('ab-bp');if(v==='ny'||v==='zu'||v==='kk')bpSt=v}catch(e){}if(st!=='al')bpSt=st;\nfunction setSt(s){st=s;if(s!=='al')bpSt=s;try{localStorage.setItem('ab-st',st);localStorage.setItem('ab-bp',bpSt)}catch(err){}render();poll()}\ndocument.getElementById('swp').addEventListener('click',()=>setSt(st==='al'?bpSt:'al'));\ndocument.getElementById('chips').addEventListener('click',e=>{const b=e.target.closest('button');if(b)setSt(b.dataset.s)});\nrender();poll();setInterval(render,1000);setInterval(poll,30000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)poll()});\n}\n</script></body></html>";
const ICON = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\"><rect width=\"512\" height=\"512\" rx=\"96\" fill=\"#2F4F6F\"/><rect x=\"136\" y=\"96\" width=\"240\" height=\"250\" rx=\"44\" fill=\"#fff\"/><rect x=\"166\" y=\"136\" width=\"180\" height=\"90\" rx=\"12\" fill=\"#2F4F6F\"/><circle cx=\"196\" cy=\"290\" r=\"22\" fill=\"#2F4F6F\"/><circle cx=\"316\" cy=\"290\" r=\"22\" fill=\"#2F4F6F\"/><path d=\"M176 346l-40 70M336 346l40 70\" stroke=\"#FFE97A\" stroke-width=\"26\" stroke-linecap=\"round\"/></svg>";
const MANIFEST = "{\"name\": \"Következő vonat – Albertirsa\", \"short_name\": \"Vonat\", \"start_url\": \"/\", \"display\": \"standalone\", \"background_color\": \"#f4f5f7\", \"theme_color\": \"#2F4F6F\", \"icons\": [{\"src\": \"/icon.svg\", \"sizes\": \"any\", \"type\": \"image/svg+xml\", \"purpose\": \"any maskable\"}]}";
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    try {
      if (u.pathname === '/api/board') return J(await board(u.searchParams.get('st') || 'al', ctx));
      if (u.pathname === '/api/debug') return J(await debug(ctx), 200);
    } catch (e) { return J({ ok: false, error: String(e && e.message || e) }, 502); }
    if (u.pathname === '/manifest.json') return new Response(MANIFEST, { headers: { 'Content-Type': 'application/manifest+json' } });
    if (u.pathname === '/icon.svg') return new Response(ICON, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400' } });
    if (u.pathname === '/') return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' } });
    return new Response('Not found', { status: 404 });
  }
};
