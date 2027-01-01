// ---- Menetrendtervező: MÁV útvonaltervezés + Transitous (helyi közlekedés, címkeresés) ----
const MAV = 'https://jegy-a.mav.hu/IK_API_PROD/api';
const MHDR = { 'Content-Type': 'application/json', 'Language': 'hu', 'UserSessionId': '1', 'Accept': 'application/json' };
const TR = 'https://api.transitous.org/api';
const THDR = { 'Accept': 'application/json', 'User-Agent': 'menetrend-tervezo (github.com/porkolabjozsef-gif/albertirsa-vonat)' };
const MEM = new Map();
function memGet(k) { const h = MEM.get(k); return h && h.exp > Date.now() ? h.v : undefined; }
function memSet(k, v, ttl) {
  MEM.set(k, { v, exp: Date.now() + ttl * 1000 });
  if (MEM.size > 200) for (const [kk, e] of MEM) if (e.exp < Date.now()) MEM.delete(kk);
}
async function mav(path, body, ttl) {
  const key = 'm|' + path + JSON.stringify(body);
  const hit = memGet(key); if (hit) return hit;
  const r = await fetch(MAV + '/' + path, { method: 'POST', headers: MHDR, body: JSON.stringify(body) });
  const txt = await r.text();
  if (!r.ok) { let m = txt; try { const e = JSON.parse(txt); m = e.message || (e.errors && e.errors[0]) || txt; } catch (_) { } throw new Error(String(m).replace(/^"|"$/g, '').slice(0, 200) || ('MÁV HTTP ' + r.status)); }
  const v = JSON.parse(txt); memSet(key, v, ttl); return v;
}
async function tr(path, params, ttl) {
  const u = TR + path + '?' + new URLSearchParams(params);
  const hit = memGet(u); if (hit) return hit;
  const r = await fetch(u, { headers: THDR });
  if (!r.ok) throw new Error('Transitous HTTP ' + r.status);
  const v = await r.json(); memSet(u, v, ttl); return v;
}
const okT = s => (s && !String(s).startsWith('0001') ? s : null);
const code9 = c => String(c || '').replace(/\D/g, '').padStart(9, '0');
const mins = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 60000);

function leg(s) {
  const t = s.trainDetails || {};
  const vj = t.viszonylatiJel, k = t.trainKind;
  const isTrain = !!(t.trainNumber || t.trainId || k);
  const o = {
    type: isTrain ? 'train' : 'transfer',
    from: s.startStation && s.startStation.name, fromCode: s.startStation && s.startStation.code,
    to: s.destionationStation && s.destionationStation.name, toCode: s.destionationStation && s.destionationStation.code,
    dep: s.departure && s.departure.time, depExp: okT(s.departure && s.departure.timeExpected),
    arr: s.arrival && s.arrival.time, arrExp: okT(s.arrival && s.arrival.timeExpected),
    desc: s.description || null
  };
  if (isTrain) {
    Object.assign(o, {
      num: t.trainNumber || null, name: t.name || null,
      kind: (k && k.name) || null, kindShort: (k && k.sortName) || null,
      kbg: k && k.backgroundColorCode, kfg: k && k.foregroundColorCode,
      jel: vj && vj.jel ? { t: vj.jel || null, bg: vj.hatterSzinKod || null, fg: vj.fontSzinKod || null } : null,
      track: s.departureTrack && (s.departureTrack.changedTrackName || s.departureTrack.name) || null,
      arrTrack: s.arrivalTrack && (s.arrivalTrack.changedTrackName || s.arrivalTrack.name) || null,
      havaria: s.havariaInfo || null
    });
  }
  return o;
}

export async function plan(q) {
  const from = code9(q.get('from')), to = code9(q.get('to'));
  if (from === to) throw new Error('Az indulási és a célállomás ugyanaz.');
  const t = new Date(q.get('t') || Date.now());
  t.setSeconds(0, 0);
  const arrive = q.get('arr') === '1';
  const body = {
    offerkind: '1', startStationCode: from, innerStationsCodes: [], endStationCode: to,
    passangers: [{ passengerCount: 1, passengerId: 0, customerTypeKey: 'HU_44_025-065', customerDiscountsKeys: [] }],
    isOneWayTicket: true, isTravelEndTime: arrive, isSupplementaryTicketsOnly: false,
    travelStartDate: t.toISOString(), travelReturnDate: t.toISOString(),
    selectedServices: [], selectedSearchServices: [], eszkozSzamok: [], isOfDetailedSearch: false
  };
  const j = await mav('OfferRequestApi/GetOfferRequest', body, 45);
  const seen = new Map();
  for (const r of j.route || []) {
    const legs = ((r.details && r.details.routes) || []).map(leg);
    if (!legs.length) continue;
    const sig = legs[0].dep + '|' + legs[legs.length - 1].arr + '|' + legs.filter(l => l.type === 'train' && !/busz/i.test(l.kind || '')).map(l => l.num).join(',');
    const price = (r.travelClasses || []).map(c => c.price && c.price.amount).filter(x => x > 0);
    const p = price.length ? Math.min(...price) : null;
    const old = seen.get(sig);
    if (old) { if (p && (!old.price || p < old.price)) old.price = p; continue; }
    const trains = legs.filter(l => l.type === 'train');
    const first = legs[0], last = legs[legs.length - 1];
    const lastTrain = trains[trains.length - 1] || last;
    seen.set(sig, {
      dep: first.dep, depExp: first.depExp, arr: last.arr, arrExp: lastTrain === last ? last.arrExp : null,
      dur: mins(first.dep, last.arr), transfers: r.transfersCount || Math.max(0, trains.length - 1),
      price: p, legs
    });
  }
  const routes = [...seen.values()].sort((a, b) => Date.parse(a.dep) - Date.parse(b.dep));
  return { ok: true, routes, warn: (j.warningMessages || []).map(w => (w && (w.message || w.text)) || String(w)).filter(Boolean) };
}

export async function geo(q) {
  const text = (q.get('q') || '').trim();
  if (text.length < 3) return { ok: true, items: [] };
  const p = { text, language: 'hu' };
  const lat = +q.get('lat'), lon = +q.get('lon');
  if (lat && lon) p.place = lat.toFixed(4) + ',' + lon.toFixed(4);
  const j = await tr('/v1/geocode', p, 3600);
  const seen = new Set(), items = [];
  for (const x of Array.isArray(j) ? j : []) {
    if (x.type !== 'ADDRESS' && x.type !== 'PLACE' && x.type !== 'STOP') continue;
    const areas = x.areas || [];
    const city = (areas.find(a => a.adminLevel === 8) || areas.find(a => a.adminLevel === 7) || {}).name || '';
    const dist = (areas.find(a => a.adminLevel === 9) || {}).name || '';
    const label = x.type === 'ADDRESS' ? ((x.street || x.name) + (x.houseNumber ? ' ' + x.houseNumber + '.' : '')) : x.name;
    const sub = [x.zip, city, dist].filter(Boolean).join(' ');
    const key = label + '|' + sub;
    if (seen.has(key)) continue; seen.add(key);
    items.push({ type: x.type, label, sub, lat: x.lat, lon: x.lon, d: lat && lon ? Math.hypot((x.lat - lat) * 111, (x.lon - lon) * 75) : 0 });
  }
  if (lat && lon) items.sort((a, b) => (a.d > 40) - (b.d > 40));
  return { ok: true, items: items.slice(0, 8).map(({ d, ...r }) => r) };
}

function tleg(l) {
  return {
    mode: l.mode, from: l.from && l.from.name, to: l.to && l.to.name,
    dep: l.startTime, arr: l.endTime, sdep: l.scheduledStartTime || null,
    line: l.routeShortName || null, head: l.headsign || null,
    color: l.routeColor || null, text: l.routeTextColor || null,
    rt: !!l.realTime, stops: (l.intermediateStops || []).map(x => x.name), track: (l.from && l.from.track) || null, dur: Math.round((l.duration || 0) / 60), dist: Math.round(l.distance || 0)
  };
}
export async function last(q) {
  const fl = q.get('fl'), tl = q.get('tl');
  if (!/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(fl || '') || !/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(tl || '')) throw new Error('Hibás koordináta.');
  const t = new Date(q.get('t') || Date.now());
  const arr = q.get('arr') === '1';
  const p = { fromPlace: fl, toPlace: tl, time: t.toISOString(), numItineraries: '5', maxDirectTime: '3600' };
  if (arr) p.arriveBy = 'true';
  const j = await tr('/v5/plan', p, 60);
  const lim = t.getTime() + 3 * 3600e3, now = Date.now() - 120e3;
  let list = (j.itineraries || []).filter(it => (it.legs || []).some(l => l.mode !== 'WALK'));
  if (arr) list = list.filter(it => Date.parse(it.endTime) <= t.getTime() + 60e3 && Date.parse(it.startTime) >= now).sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime)).slice(0, 3).reverse();
  else list = list.filter(it => Date.parse(it.startTime) < lim);
  const its = list.slice(0, 4).map(it => ({
    dep: it.startTime, arr: it.endTime, dur: Math.round(it.duration / 60), transfers: it.transfers || 0,
    legs: (it.legs || []).map(tleg)
  }));
  const walk = (j.direct || []).find(d => (d.legs || []).every(l => l.mode === 'WALK'));
  return { ok: true, walk: walk ? { dur: Math.round(walk.duration / 60), dist: Math.round((walk.legs || []).reduce((s, l) => s + (l.distance || 0), 0)) } : null, its };
}

export async function stopCoord(q) {
  // állomás koordináta, ha a beépített listában nincs
  const name = q.get('name') || '';
  const j = await tr('/v1/geocode', { text: name, type: 'STOP', language: 'hu' }, 86400);
  const c = code9(q.get('code'));
  const x = (Array.isArray(j) ? j : []).find(s => String(s.id || '').includes(c)) || (Array.isArray(j) ? j[0] : null);
  return x ? { ok: true, lat: x.lat, lon: x.lon } : { ok: false };
}
