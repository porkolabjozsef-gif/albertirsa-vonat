// ---- MÁV API proxy: Székesfehérvár departure board ----
const API = 'https://jegy-a.mav.hu/IK_API_PROD/api';
const HDR = { 'Content-Type': 'application/json', 'Language': 'hu', 'UserSessionId': '1', 'Accept': 'application/json' };
const STATION = 'Székesfehérvár';
const norm = s => (s || '').toLowerCase().replace(/[\s\-–.]/g, '');
const MEM = new Map();
let BUDGET = 20;
async function post(path, body, ttl) {
  const key = path + '|' + JSON.stringify(body || {});
  const hit = MEM.get(key);
  if (hit && hit.exp > Date.now()) return hit.v;
  if (BUDGET-- <= 0) throw new Error('budget');
  const r = await fetch(API + '/' + path, { method: 'POST', headers: HDR, body: JSON.stringify(body || {}) });
  if (!r.ok) throw new Error(path + ' HTTP ' + r.status);
  const v = await r.json();
  MEM.set(key, { v, exp: Date.now() + ttl * 1000 });
  if (MEM.size > 50) for (const [k, e] of MEM) if (e.exp < Date.now()) MEM.delete(k);
  return v;
}
const bpFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Budapest', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function bpParts(ms) { const p = {}; for (const x of bpFmt.formatToParts(new Date(ms))) p[x.type] = x.value; return p; }
const bpDay = ms => { const p = bpParts(ms); return p.year + '-' + p.month + '-' + p.day; };
const hhmm = ms => { if (ms == null) return null; const p = bpParts(ms); return String(+p.hour) + ':' + p.minute; };
const t = v => (v ? Date.parse(v) : null);
function travelDate(day) {
  for (const off of ['+01:00', '+02:00']) { const ms = Date.parse(day + 'T00:00:00' + off); if (bpDay(ms) === day && bpParts(ms).hour === '00') return new Date(ms).toISOString(); }
  return new Date(Date.parse(day + 'T00:00:00+01:00')).toISOString();
}
let code = null;
async function stationCode(ctx) {
  if (code) return code;
  const cache = caches.default, ck = new Request('https://cache.local/szfv-code-v1');
  const hit = await cache.match(ck);
  if (hit) return (code = await hit.text());
  const j = await post('OfferRequestApi/GetStationList', {}, 86400);
  const arr = Array.isArray(j) ? j : (j.stations || []);
  const s = arr.find(x => norm(x.name) === norm(STATION) && !x.isAlias) || arr.find(x => norm(x.name) === norm(STATION));
  if (!s) throw new Error('Székesfehérvár nem található az állomáslistában');
  code = s.code;
  ctx.waitUntil(cache.put(ck, new Response(code, { headers: { 'Cache-Control': 'max-age=86400' } })));
  return code;
}
function trainNum(x) { const m = String(x.code || '').match(/(\d+)$/); return m ? m[1] : String(x.code || ''); }
const nm = s => (s && (s.name || s)) || null;
const KS = { 'személyvonat': 'Sz', 'gyorsvonat': 'Gy', 'sebesvonat': 'S', 'interrégió': 'IR', 'intercity': 'IC', 'eurocity': 'EC', 'railjet': 'RJ', 'railjet xpress': 'RJX', 'euronight': 'EN', 'expresszvonat': 'Ex', 'vonatpótló autóbusz': 'Pót' };
function row(x, day) {
  const s = t(x.start), e = t(x.actualOrEstimatedStart) || s;
  const vj = x.viszonylatiJel || x.viszonylatiJelek || null;
  const h = x.havarianInfok || {};
  const txt = [h.havariaInfo, h.uzletiInfo, h.kesesiOk].filter(Boolean).join(' · ');
  return {
    num: trainNum(x), name: x.name || null, day,
    kind: (x.kind && (x.kind.name || x.kind.sortName)) || '', kindShort: (x.kind && x.kind.sortName) || KS[((x.kind && x.kind.name) || '').toLowerCase()] || '',
    jel: vj ? { jel: vj.jel || vj.sign || null, bg: vj.hatterSzinKod || vj.hatterSzin || null, fg: vj.fontSzinKod || vj.betuSzin || null } : null,
    dest: nm(x.endStation), from: nm(x.startStation),
    s: hhmm(s), e: hhmm(e), d: s && e ? Math.round((e - s) / 60000) : 0, depMs: e || s,
    track: x.startTrack || x.endTrack || x.track || null,
    cancelled: !!(h.cancelled || h.isCancelled || /elmarad|nem közlekedik/i.test(txt)),
    info: txt || null
  };
}
export async function board(ctx, want = 40) {
  BUDGET = 20;
  const C = await stationCode(ctx);
  const now = Date.now(), out = [];
  for (const day of [bpDay(now), bpDay(now + 86400000)]) {
    if (out.length >= want) break;
    const j = await post('InformationApi/GetTimetable', { type: 'StationInfo', travelDate: travelDate(day), stationNumberCode: C, minCount: '0', maxCount: '9999999' }, 45);
    const dep = ((j.stationSchedulerDetails || {}).departureScheduler) || [];
    for (const x of dep) {
      const r = row(x, day);
      if (!r.depMs || r.depMs < now - 30000) continue;
      if (out.some(o => o.num === r.num && Math.abs(o.depMs - r.depMs) < 60000)) continue;
      out.push(r);
    }
  }
  out.sort((a, b) => a.depMs - b.depMs);
  return { ok: true, at: now, station: STATION, trains: out.slice(0, want) };
}
export async function debug(ctx) {
  BUDGET = 20;
  const C = await stationCode(ctx);
  const day = bpDay(Date.now());
  const j = await post('InformationApi/GetTimetable', { type: 'StationInfo', travelDate: travelDate(day), stationNumberCode: C, minCount: '0', maxCount: '9999999' }, 45);
  const dep = ((j.stationSchedulerDetails || {}).departureScheduler) || [];
  const f = dep.find(x => t(x.start) > Date.now()) || dep[0];
  return { code: C, deps: dep.length, keys: f ? Object.keys(f) : null, sample: f || null };
}
