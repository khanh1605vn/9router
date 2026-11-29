// "Biển báo trên tuyến": phần thuần logic, không đụng tới DOM, dùng được cả trong worker (js/routescan-worker.js).
// 1. Các ô dữ liệu (ô Overpass của roaddata.js) mà tuyến đi qua, kể cả dải 200 m hai bên (routeCells).
// 2. Chia tuyến thành các đoạn 1500 m, đoạn sau bắt đầu sau đoạn trước 1300 m (routeWindows), rồi xét từng đoạn bằng
//    đúng bộ máy biển báo lúc dẫn đường (routeWindowItems trong signengine.js) — RouteEvaluator.
// 3. Gộp các đoạn thành một danh sách theo thứ tự trên tuyến, giới hạn tốc độ thành một "hồ sơ" theo quãng đường,
//    tóm tắt cho thẻ tuyến (summarize, summaryText).
// Chỉ dùng dữ liệu có thật (OpenStreetMap đã tải về máy); đoạn chưa có dữ liệu thì không có mục nào, không đoán.
// Ngoại lệ duy nhất, ghi rõ là ước tính: "Giới hạn theo luật (ước tính)" (js/legalspeed.js) trên đoạn bản đồ không ghi
// giới hạn (estimateProfile); đoạn có giới hạn thật không bao giờ có ước tính.

import { bearing, distance, pointAtDistance } from './geo.js';
import { estimateText, JUNCTION_SKIP, MOTORWAY_MAX, resolveEstimate, TurnWatch, TURN_STEP, ZONE_GAP, ZONE_OUT_MAX } from './legalspeed.js';
import { CELL, cellKey, refreshDue } from './roaddata.js';
import { routeWindowItems } from './signengine.js';
import { categoryEnabled, derived } from './signs.js';

export const SAMPLE = 100; // khoảng lấy mẫu tuyến khi tìm ô dữ liệu (m)
// Dải hai bên tuyến (m): bộ máy tra nút biển trong 70 m, khớp đường trong 60 m và đi dọc đường tới 150 m để tìm nút
// giao phía trước biển dừng, nhường đường; 200 m đủ cho mọi phép tra đó.
export const CORRIDOR_BUFFER = 200;
export const WINDOW = 1500; // chiều dài một đoạn xét (m), bội số của 20 m như mẫu khớp đường lúc dẫn đường
export const STEP = 1300; // đoạn sau bắt đầu sau đoạn trước chừng này (m): hai đoạn liền nhau chồng lên nhau 200 m
// Mỗi vị trí trên tuyến thuộc đúng một đoạn: từ OWN_MARGIN m sau đầu đoạn tới OWN_MARGIN m sau đầu đoạn kế tiếp. Mục
// nào cũng cách hai đầu đoạn của nó ít nhất 100 m (đầu đoạn thiếu đoạn đường phía trước để biết chỗ đổi đường, cuối
// đoạn thiếu đoạn phía sau để biết tuyến có rẽ ở nút giao đó không).
export const OWN_MARGIN = (WINDOW - STEP) / 2;
export const SAME_KIND_GAP = 80; // cùng biển, cùng trị số, cùng nút giao trong chừng này (m): một dòng (như SignEngine)
export const REPEAT_GAP = 400; // cùng một mục thấy ở hai đoạn chồng nhau: một mục; xa hơn (tuyến vòng lại) thì hai lần
export const LIMIT_MIN_SPAN = 300; // giới hạn tốc độ chỉ tính vào khoảng "40–80 km/h" khi phủ ít nhất chừng này (m)
export const ROUTE_POINT_NEAR = 40; // điểm (camera, trạm thu phí…) cách tuyến không quá chừng này (m), như AlertEngine
export const MAX_ROWS = 600; // số dòng tối đa trong danh sách

const EARTH_M_PER_DEG = 111320;
const lengthOfRoute = (route) => (route?.cum?.length ? route.cum[route.cum.length - 1] : 0);

/** Các ô (cx, cy) phủ hình vuông cạnh 2 × buffer (m) quanh điểm p. */
function cellsAround(p, buffer) {
  const dLat = buffer / EARTH_M_PER_DEG;
  const dLon = dLat / Math.max(0.05, Math.cos((p[1] * Math.PI) / 180));
  const x0 = Math.floor((p[0] - dLon) / CELL);
  const x1 = Math.floor((p[0] + dLon) / CELL);
  const y0 = Math.floor((p[1] - dLat) / CELL);
  const y1 = Math.floor((p[1] + dLat) / CELL);
  const out = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([x, y]);
  return out;
}

/** Các điểm mẫu dọc tuyến: mỗi SAMPLE m và mọi đỉnh của tuyến, theo thứ tự s. → [{ s, p }] */
function routeSamples(route) {
  const { coords, cum } = route;
  const total = lengthOfRoute(route);
  const out = [];
  let i = 0;
  for (let s = 0; ; s += SAMPLE) {
    const at = Math.min(s, total);
    while (i < coords.length && cum[i] <= at) {
      out.push({ s: cum[i], p: coords[i] });
      i++;
    }
    if (at > (out.length ? out[out.length - 1].s : -1)) out.push({ s: at, p: pointAtDistance(coords, cum, at).point });
    if (at >= total) break;
  }
  while (i < coords.length) {
    out.push({ s: cum[i], p: coords[i] });
    i++;
  }
  return out;
}

/**
 * Các ô dữ liệu tuyến đi qua (kể cả dải buffer m hai bên) → [{ key, cx, cy, sFirst, sLast }], theo thứ tự lần đầu tuyến
 * chạm tới ô (sFirst). Hai mẫu liền nhau cách nhau không quá SAMPLE m nên không ô nào bị bỏ sót.
 */
export function routeCells(route, { buffer = CORRIDOR_BUFFER } = {}) {
  if (!route || !Array.isArray(route.coords) || route.coords.length < 2) return [];
  const out = new Map();
  for (const { s, p } of routeSamples(route)) {
    for (const [cx, cy] of cellsAround(p, buffer)) {
      const key = cellKey(cx, cy);
      const e = out.get(key);
      if (!e) out.set(key, { key, cx, cy, sFirst: s, sLast: s });
      else {
        if (s < e.sFirst) e.sFirst = s;
        if (s > e.sLast) e.sLast = s;
      }
    }
  }
  return [...out.values()].sort((a, b) => a.sFirst - b.sFirst);
}

/**
 * Các đoạn xét dọc tuyến → [{ i, s0, s1, ownStart, ownEnd, needs }]: needs = khoá các ô mà đoạn đó cần (đoạn chỉ được
 * xét khi có đủ mọi ô, không bao giờ xét nửa vời: thiếu đường hay quan hệ cấm rẽ thì có thể kết luận sai ở nút giao).
 */
export function routeWindows(route, { buffer = CORRIDOR_BUFFER } = {}) {
  if (!route || !Array.isArray(route.coords) || route.coords.length < 2) return [];
  const total = lengthOfRoute(route);
  const samples = routeSamples(route).map((x) => ({ s: x.s, keys: cellsAround(x.p, buffer).map(([cx, cy]) => cellKey(cx, cy)) }));
  const out = [];
  let k0 = 0;
  for (let i = 0, s0 = 0; ; i++, s0 += STEP) {
    const s1 = Math.min(total, s0 + WINDOW);
    const last = s1 >= total;
    const needs = new Set();
    while (k0 < samples.length && samples[k0].s < s0) k0++;
    for (let k = Math.max(0, k0 - 1); k < samples.length && samples[k].s <= s1 + SAMPLE; k++) {
      for (const key of samples[k].keys) needs.add(key);
    }
    out.push({
      i,
      s0,
      s1,
      ownStart: i === 0 ? 0 : s0 + OWN_MARGIN,
      ownEnd: last ? Infinity : s0 + STEP + OWN_MARGIN,
      needs: [...needs],
    });
    if (last) break;
  }
  return out;
}

/** Tình trạng bản ghi một ô trên máy: 'missing' | 'stale' (kiểu cũ hoặc quá 7 ngày) | 'aging' (quá 6 giờ) | 'fresh'. */
export function cellState(rec, now = Date.now()) {
  if (!rec) return 'missing';
  return refreshDue(rec, now) || 'fresh';
}

// ---------------------------------------------------------------------------------------------
// Gộp các đoạn
// ---------------------------------------------------------------------------------------------

const isDerivedSpeed = (it) => it.derived && /^speed:/.test(it.kind || '');

/**
 * Gộp mục của các đoạn đã xét thành một danh sách theo thứ tự s.
 * @param parts [{ window, items }] (items của routeWindowItems)
 * - chỉ lấy mục nằm trong phần riêng của đoạn (ownStart..ownEnd), nên mục ở phần chồng nhau không bị đếm hai lần;
 * - bỏ chỗ đổi giới hạn tốc độ của từng đoạn (tính lại một lần cho cả tuyến, limitRows);
 * - cùng khoá trong REPEAT_GAP m là một mục;
 * - cùng biển và trị số (dup), cùng nút giao, cách nhau không quá SAME_KIND_GAP m là một dòng (đèn ở hai phía giao lộ):
 *   giữ mục là biển thật trên bản đồ thay cho mục suy ra, rồi mục ở trước; n = số mục đã gộp.
 */
export function mergeRouteItems(parts) {
  const all = [];
  for (const { window: w, items } of parts) {
    for (const it of items || []) {
      if (it.s < w.ownStart || it.s >= w.ownEnd || isDerivedSpeed(it)) continue;
      all.push(it);
    }
  }
  all.sort((a, b) => a.s - b.s || String(a.key).localeCompare(String(b.key)));
  const out = [];
  // Mọi mục đã nhận (thành dòng riêng hay gộp vào dòng khác): lần sau gặp lại cùng khoá trong REPEAT_GAP m là cùng
  // một lần báo, kể cả khi lần trước nó đã được gộp vào dòng của một mục khác (như bộ máy lúc lái nhớ mọi khoá đã báo).
  const seen = [];
  for (const it of all) {
    if (seen.some((o) => o.key === it.key && Math.abs(o.s - it.s) <= REPEAT_GAP)) continue;
    seen.push({ key: it.key, s: it.s });
    const same = out.find(
      (o) => o.dup === it.dup && (o.junction ?? null) === (it.junction ?? null) && Math.abs(o.s - it.s) <= SAME_KIND_GAP
    );
    if (same) {
      same.n = (same.n || 1) + 1;
      if (same.derived && !it.derived) Object.assign(same, { ...it, n: same.n });
      continue;
    }
    out.push({ ...it, n: 1 });
  }
  return out.sort((a, b) => a.s - b.s);
}

/**
 * Hồ sơ giới hạn tốc độ dọc tuyến từ các đoạn đã xét → [[sA, sB, kmh | null, wayId, dir, against, lc, rk]], theo s,
 * không chồng nhau (mỗi đoạn chỉ góp phần riêng của nó). Quãng không khớp được đường hoặc đường không ghi giới hạn:
 * kmh = null. lc: ô của bảng luật cho đường đó (legalCell) hoặc null; rk: khoá con đường (roadKey) hoặc null. Cùng
 * wayId thì cùng lc và rk, nên điều kiện gộp không đổi.
 */
export function limitProfile(parts) {
  const out = [];
  const sorted = [...parts].sort((a, b) => a.window.s0 - b.window.s0);
  for (const { window: w, pieces } of sorted) {
    for (const p of pieces || []) {
      const a = Math.max(p.s0, w.ownStart);
      const b = Math.min(p.s1, w.ownEnd);
      if (!(b > a)) continue;
      const last = out[out.length - 1];
      const entry = [a, b, p.limit ?? null, p.wayId ?? null, p.dir || 0, Boolean(p.against), p.lc ?? null, p.rk ?? null];
      if (last && last[2] === entry[2] && last[3] === entry[3] && last[4] === entry[4] && Math.abs(last[1] - a) < 1) last[1] = b;
      else out.push(entry);
    }
  }
  return out;
}

/**
 * Các mốc trên tuyến từ các đoạn đã xét (field của kết quả routeWindowItems: 'zones' — biển R.420/R.421, 'limits' —
 * biển P.127 và biển hết DP.134/DP.135, 'junctions' — nút giao làm hết P.127) → [{ s, code?, key }] theo s: mỗi đoạn chỉ
 * góp phần riêng của nó, cùng khoá trong REPEAT_GAP m là một mốc.
 */
export function mergeEvents(parts, field) {
  const all = [];
  for (const { window: w, ...res } of parts) {
    for (const z of res[field] || []) if (z.s >= w.ownStart && z.s < w.ownEnd) all.push(z);
  }
  all.sort((a, b) => a.s - b.s);
  const out = [];
  for (const z of all) {
    if (out.some((o) => o.key === z.key && Math.abs(o.s - z.s) <= REPEAT_GAP)) continue;
    out.push(z.code != null ? { s: z.s, code: z.code, key: z.key } : { s: z.s, key: z.key });
  }
  return out;
}

/** Biển R.420/R.421 trên tuyến (mergeEvents(parts, 'zones')). */
export const mergeZones = (parts) => mergeEvents(parts, 'zones');

/**
 * Chỗ tuyến quay đầu (m tính từ đầu tuyến), theo đúng cách lúc lái (TurnWatch của legalspeed.js): tổng góc rẽ trong
 * TURN_WINDOW m đạt TURN_REVERSE độ. Dùng để "ngoài khu đông dân cư" và biển P.127 không đi theo tuyến khi quay đầu,
 * kể cả sang làn bên kia của đường đôi (khác đường OSM, cùng tên).
 */
export function routeReversals(route) {
  const out = [];
  if (!route || !Array.isArray(route.coords) || !route.cum || route.cum.length !== route.coords.length) return out;
  const tw = new TurnWatch();
  let ai = 0;
  for (let j = 1; j < route.coords.length; j++) {
    const d = distance(route.coords[ai], route.coords[j]);
    if (d < TURN_STEP) continue;
    if (tw.push(d, bearing(route.coords[ai], route.coords[j]))) out.push(route.cum[ai]);
    ai = j;
  }
  return out;
}

// Thứ tự xét các mốc cùng một vị trí.
const EVENT_ORDER = { U: 0, J: 1, end: 2, 'R.421': 3, 'R.420': 4, 'P.127': 5 };
const EDGE = 0.5; // mốc cách đầu mục không quá chừng này (m): tính là ở đầu mục (sau khi cắt hồ sơ tại các mốc)

/**
 * Ước tính "Giới hạn theo luật" cho từng mục của hồ sơ (mảng song song với profile): resolveEstimate(lc, khu) khi mục
 * không có giới hạn thật (kmh null), đường có ô của bảng và không có biển tốc độ tối đa thật đang có hiệu lực; còn lại
 * null. Mục có kmh thật không bao giờ có ước tính. Theo đúng cách lúc lái (ZoneTracker, SignedTracker):
 *  - R.420 → trong (tới R.421). R.421 → ngoài, chỉ trên con đường có biển (rk của mục chứa biển), cùng chiều đi, trong
 *    ZONE_OUT_MAX m sau biển; về "không biết" khi sang con đường khác, quay đầu (cùng đường mà ngược chiều, hay
 *    opts.reversals), qua quãng không có dữ liệu dài hơn ZONE_GAP m (giữa hai mục, hay các mục không khớp được đường).
 *  - Biển P.127 (opts.limits, kể cả điểm cộng đồng, điểm tự đánh dấu, camera có ghi giới hạn) → không có ước tính tới
 *    nút giao kế tiếp cách biển hơn JUNCTION_SKIP m (opts.junctions), biển hết ('end'), sang con đường khác hay quay đầu.
 * Thận trọng ở chỗ có mốc giữa một mục: R.420 hay P.127 giữa mục thì cả mục tính là trong / không có ước tính; R.421 chỉ
 * có hiệu lực từ mục sau; mục có chỗ "ngoài" hết hiệu lực thì cả mục là "không biết". estimateRoute cắt hồ sơ tại các
 * mốc để chỗ đổi đúng vị trí.
 * @param opts { limits: [{ s, code: 'P.127'|'end' }], junctions: [{ s }], reversals: [s] }
 */
export function estimateProfile(profile, zones = [], { limits = [], junctions = [], reversals = [] } = {}) {
  const ev = [
    ...(zones || []).filter((z) => z.code === 'R.420' || z.code === 'R.421').map((z) => ({ s: z.s, c: z.code })),
    ...(limits || []).filter((z) => z.code === 'P.127' || z.code === 'end').map((z) => ({ s: z.s, c: z.code })),
    ...(junctions || []).map((z) => ({ s: z.s, c: 'J' })),
    ...(reversals || []).map((s) => ({ s, c: 'U' })),
  ]
    .filter((z) => Number.isFinite(z.s))
    .sort((a, b) => a.s - b.s || EVENT_ORDER[a.c] - EVENT_ORDER[b.c]);
  let zone = 'unknown';
  let rk = null; // con đường của trạng thái "ngoài"
  let outUntil = Infinity;
  let outWays = new Map(); // đường → chiều đi, từ khi "ngoài"
  let nullRun = 0;
  let signed = null; // { s, rk, ways }
  let k = 0;
  let prev = null; // mục trước: { sB, erk, wayId, dir }
  const out = [];
  const unknown = () => {
    zone = 'unknown';
    rk = null;
  };
  // Áp một mốc; erk/wayId/dir: con đường, đường và chiều đi ở chỗ mốc (null: lấy theo mục kế tiếp).
  const apply = (z, erk, wayId, dir) => {
    if (z.c === 'R.420') {
      zone = 'in';
      rk = null;
    } else if (z.c === 'R.421') {
      zone = 'out';
      rk = erk;
      outUntil = z.s + ZONE_OUT_MAX;
      outWays = new Map(wayId != null && dir ? [[wayId, dir]] : []);
      nullRun = 0;
    } else if (z.c === 'U') {
      if (zone === 'out') unknown();
      signed = null;
    } else if (z.c === 'P.127') {
      signed = { s: z.s, rk: erk, ways: new Map(wayId != null && dir ? [[wayId, dir]] : []) };
    } else if (z.c === 'end') {
      signed = null;
    } else if (z.c === 'J' && signed && z.s - signed.s > JUNCTION_SKIP) {
      signed = null;
    }
  };
  // Cùng một đường mà ngược chiều đã đi: quay đầu.
  const reversedOn = (ways, wayId, dir) => {
    if (wayId == null || !dir) return false;
    const was = ways.get(wayId);
    ways.set(wayId, dir);
    return Boolean(was && was !== dir);
  };
  for (const e of profile || []) {
    const [sA, sB, kmh, wayId, dir, , lc, erk] = e;
    const touching = prev && Math.abs(prev.sB - sA) < 1;
    // 1. Mốc trước mục này (trong quãng hở, hay đúng đầu mục): con đường là của mục trước nếu liền kề, không thì lấy
    //    theo mục này.
    if (prev && sA - prev.sB > ZONE_GAP && zone === 'out') unknown(); // quãng không có dữ liệu: có thể có biển không thấy
    while (k < ev.length && ev[k].s <= sA + EDGE) {
      const z = ev[k++];
      if (touching && z.s <= prev.sB + EDGE) apply(z, prev.erk, prev.wayId, prev.dir);
      else apply(z, null, null, 0);
    }
    // 2. Trạng thái mang từ trước sang mục này.
    if (zone === 'out') {
      if (sA >= outUntil) unknown();
      else if (!erk) {
        nullRun += sB - sA;
        if (nullRun > ZONE_GAP) unknown();
      } else {
        nullRun = 0;
        if (rk == null) rk = erk;
        if (erk !== rk || reversedOn(outWays, wayId, dir)) unknown();
      }
    }
    if (signed && erk) {
      if (signed.rk == null) signed.rk = erk;
      if (erk !== signed.rk || reversedOn(signed.ways, wayId, dir)) signed = null;
    }
    const zoneStart = zone;
    const signedStart = signed != null;
    // 3. Mốc giữa mục.
    let anyIn = false;
    let broken = false;
    let signedHere = false;
    while (k < ev.length && ev[k].s < sB) {
      const z = ev[k++];
      apply(z, erk, wayId, dir);
      if (z.c === 'R.420') anyIn = true;
      if (z.c === 'U' && zoneStart === 'out') broken = true;
      if (z.c === 'P.127') signedHere = true;
    }
    if (zone === 'out' && outUntil < sB) {
      if (zoneStart === 'out') broken = true;
      unknown();
    }
    const here = anyIn ? 'in' : zoneStart === 'out' && (broken || zone !== 'out') ? 'unknown' : zoneStart;
    const suppressed = signedStart || signedHere;
    out.push(kmh == null && lc && !suppressed ? resolveEstimate(lc, { zone: here, src: here === 'unknown' ? null : 'sign' }) : null);
    prev = { sB, erk, wayId, dir };
  }
  return out;
}

/** Cắt các mục của hồ sơ tại các vị trí cuts (m) nằm hẳn bên trong mục; mục mới giữ nguyên mọi trường khác. */
export function splitProfile(profile, cuts) {
  const cs = [...new Set((cuts || []).filter(Number.isFinite))].sort((a, b) => a - b);
  const out = [];
  let k = 0;
  for (const e of profile || []) {
    while (k < cs.length && cs[k] <= e[0] + EDGE) k++;
    let a = e[0];
    for (let j = k; j < cs.length && cs[j] < e[1] - EDGE; j++) {
      out.push([a, cs[j], ...e.slice(2)]);
      a = cs[j];
    }
    out.push([a, e[1], ...e.slice(2)]);
  }
  return out;
}

/**
 * Hồ sơ đã cắt tại các mốc (biển, nút giao, quay đầu, chỗ "ngoài" hết hiệu lực) và ước tính song song với nó, rồi gộp
 * lại các mục liền nhau giống hệt nhau (cùng trường, cùng ước tính) → { profile, est }. Vị trí đổi ước tính đúng chỗ
 * biển thay vì ở đầu mục kế tiếp; giới hạn thật, đường, chiều của từng chỗ không đổi.
 * @param events { zones, limits, junctions, reversals } như estimateProfile
 */
export function estimateRoute(profile, { zones = [], limits = [], junctions = [], reversals = [] } = {}) {
  const cuts = [
    ...(zones || []).map((z) => z.s),
    ...(zones || []).filter((z) => z.code === 'R.421').map((z) => z.s + ZONE_OUT_MAX),
    ...(limits || []).map((z) => z.s),
    ...(junctions || []).map((z) => z.s),
    ...(reversals || []),
  ];
  const cut = splitProfile(profile, cuts);
  const est = estimateProfile(cut, zones, { limits, junctions, reversals });
  const p = [];
  const e = [];
  const sig = (entry, x) => JSON.stringify([entry.slice(2), x]);
  cut.forEach((entry, i) => {
    const last = p[p.length - 1];
    if (last && Math.abs(last[1] - entry[0]) < 1 && sig(last, e[e.length - 1]) === sig(entry, est[i])) last[1] = entry[1];
    else {
      p.push([...entry]);
      e.push(est[i]);
    }
  });
  return { profile: p, est: e };
}

/** Tính năng "Giới hạn theo luật (ước tính)" có bật không (mặc định bật, như cài đặt của ứng dụng). */
export const legalOn = (settings) => !settings || settings.legalLimit !== false;

/** Giới hạn (km/h) ở vị trí s theo hồ sơ, hoặc null khi không biết. */
export function limitAt(profile, s) {
  for (const e of profile || []) if (s >= e[0] && s < e[1]) return e[2];
  return null;
}

/**
 * Dòng "Tốc độ tối đa N km/h" ở chỗ giới hạn đã biết đổi khác giới hạn đã biết trước đó (quãng không có dữ liệu ở giữa
 * thì bỏ qua, không đọc lại cùng trị số), như cách bộ máy biển báo nhớ giới hạn gần nhất. Giới hạn đầu tiên đã biết
 * cũng là một dòng. Theo nhóm "Biển tốc độ" của cài đặt.
 * est (estimateProfile, song song với profile) và cài đặt legalLimit bật: thêm dòng "Giới hạn theo luật (ước tính): N
 * km/h" (estimate: true) ở chỗ trị số đang dùng (thật hay ước tính) đổi khác. Không có ước tính thì các dòng giống hệt
 * bản trước. Dòng ước tính không có câu đọc (say: null).
 */
export function limitRows(profile, settings = null, est = null) {
  const out = [];
  let last = null;
  const useEst = Array.isArray(est) && legalOn(settings);
  (profile || []).forEach(([sA, , kmh, wayId, dir, against], i) => {
    const e = useEst && kmh == null ? est[i] || null : null;
    if (kmh == null && !e) return;
    const eff = kmh != null ? kmh : e.mw ? 'e:mw' : `e:${e.n}`;
    if (eff !== last && !against && e) {
      if (categoryEnabled('speed', settings)) out.push(estimateRow(e, wayId, dir, sA));
    } else if (eff !== last && !against) {
      const f = derived('speedChange', { n: kmh });
      if (f && categoryEnabled(f.cat, settings)) {
        out.push({
          key: `w${wayId}:${f.kind}:${dir}`,
          kind: f.kind,
          code: f.code ?? null,
          title: f.title,
          say: f.say,
          cat: f.cat,
          art: f.art,
          value: f.value ?? null,
          derived: true,
          note: f.note ?? null,
          coord: null,
          dup: `${f.code ?? f.kind}|${f.value ?? ''}`,
          junction: null,
          s: sA,
          n: 1,
          profile: true,
        });
      }
    }
    last = eff;
  });
  return out;
}

/** Dòng "Giới hạn theo luật (ước tính)" của danh sách trên tuyến (chữ thuần, không có hình biển). */
function estimateRow(e, wayId, dir, s) {
  const title = e.mw ? `Cao tốc: theo biển, tối đa ${e.max} km/h` : `Giới hạn theo luật (ước tính): ${e.n} km/h`;
  return {
    key: `w${wayId}:legal:${dir}`,
    kind: 'legal',
    code: null,
    title,
    say: null,
    cat: 'speed',
    art: null,
    value: e.mw ? null : e.n,
    derived: true,
    note: estimateText(e),
    coord: null,
    dup: `legal|${e.mw ? 'mw' : e.n}`,
    junction: null,
    s,
    n: 1,
    profile: true,
    estimate: true,
    motorway: Boolean(e.mw),
  };
}

// ---------------------------------------------------------------------------------------------
// Xét dọc tuyến
// ---------------------------------------------------------------------------------------------

const defaultYield = () => new Promise((r) => setTimeout(r, 0));

/**
 * Xét biển dọc một hay nhiều tuyến trên dữ liệu đã lưu trên máy. Dùng chung cho worker và cho cách chạy ngay trên trang
 * khi không có worker. roads là một RoadData riêng (không phải RoadData quanh xe), giữ ít ô trong bộ nhớ; ô được đọc từ
 * bộ đệm trên máy (readCell) khi cần và được bỏ khi đã đi qua.
 * Sự kiện (onEvent): { t: 'need', gen, cells: [{ key, cx, cy, sFirst, sLast, state }] } khi biết thêm tình trạng ô của
 * tuyến chính; { t: 'result', gen, results: { [id]: kết quả } } (summaryOf).
 */
export class RouteEvaluator {
  /**
   * @param deps { roads: RoadData riêng, readCell(key) → Promise<bản ghi|null>, now() → ms, yieldFn() → Promise (nhường
   *               lượt để nhận tin mới), pace() → ms nghỉ giữa hai đoạn (0 khi chạy trong worker) }
   */
  constructor({ roads, readCell, now = () => Date.now(), yieldFn = defaultYield, pace = () => 0 }) {
    this.roads = roads;
    this.readCell = readCell;
    this.now = now;
    this.yieldFn = yieldFn;
    this.pace = pace;
    this.gen = 0;
    this.jobs = [];
    this.opts = { vehicle: 'car', settings: null, departAt: Date.now() };
    this.info = new Map(); // khoá ô → { state, t } (đã đọc bộ đệm)
    this.points = new Map(); // id → điểm cảnh báo của các ô đã đọc (camera, trạm thu phí…)
    this.running = null;
    this.onEvent = () => {};
    this.needSent = new Set();
  }

  /**
   * Đặt các tuyến cần xét (huỷ việc cũ). jobs: [{ id, route: { coords, cum, duration }, primary }]; tuyến chính được xét
   * trước, các tuyến khác sau (chỉ trên dữ liệu đã có, không xin tải).
   */
  setRoutes(gen, jobs, { vehicle = 'car', settings = null, departAt = this.now() } = {}) {
    this.gen = gen;
    this.opts = { vehicle, settings, departAt };
    this.needSent = new Set();
    this.jobs = (jobs || [])
      .filter((j) => j && j.route && j.route.coords && j.route.coords.length >= 2)
      .map((j) => {
        const cells = routeCells(j.route);
        const windows = routeWindows(j.route).map((w) => ({ ...w, status: 'todo', result: null, stale: false }));
        return {
          id: j.id,
          route: j.route,
          primary: Boolean(j.primary),
          cells,
          windows,
          total: lengthOfRoute(j.route),
          reversals: routeReversals(j.route),
        };
      })
      .sort((a, b) => Number(b.primary) - Number(a.primary));
    this.points.clear();
    this.#kick();
  }

  /** Huỷ mọi việc đang làm. */
  cancel(gen) {
    if (gen != null && gen < this.gen) return;
    this.gen = gen ?? this.gen + 1;
    this.jobs = [];
  }

  /** Các ô này vừa được ghi vào bộ đệm trên máy (tải xong ở đâu đó): đọc lại, xét lại các đoạn cần chúng. */
  stored(keys) {
    const set = new Set(keys);
    if (!set.size) return;
    for (const key of set) {
      this.info.delete(key);
      this.roads.forget(key);
    }
    for (const job of this.jobs) {
      for (const w of job.windows) if (w.needs.some((k) => set.has(k))) w.status = 'todo';
    }
    this.#kick();
  }

  /**
   * Giờ khởi hành thật (bấm "Bắt đầu"), hay giờ khởi hành ước lại từ chỗ xe đang ở (xe đi chậm hơn hay nhanh hơn dự
   * kiến): xét lại các luật theo giờ với giờ dự kiến tới từng chỗ. fromS: chỉ xét lại các đoạn từ chỗ này (m) trở đi.
   */
  depart(departAt, fromS = 0) {
    this.opts = { ...this.opts, departAt };
    for (const job of this.jobs) {
      for (const w of job.windows) if (w.status === 'done' && w.s1 >= fromS) w.status = 'todo';
    }
    this.#kick();
  }

  #kick() {
    if (!this.running) {
      this.running = this.#run().finally(() => {
        this.running = null;
      });
    }
  }

  /** Lượt chạy đã xong hết việc (dùng trong kiểm thử). */
  async idle() {
    while (this.running) await this.running;
  }

  #next() {
    for (const job of this.jobs) {
      const w = job.windows.find((x) => x.status === 'todo');
      if (w) return { job, w };
    }
    return null;
  }

  /**
   * Có dữ liệu ô key chưa (đọc bộ đệm trên máy khi cần). Mỗi phiên (setRoutes) báo tình trạng mọi ô của tuyến chính một
   * lần ('need'), kể cả ô đã biết từ phiên trước (đã có trong bộ nhớ, hay đã biết là chưa có): bộ quét của phiên mới bắt
   * đầu với hàng chờ rỗng. Điểm cảnh báo của ô cũng được ghi lại mỗi phiên (setRoutes xoá chúng).
   */
  async #load(key, job) {
    let ok = false;
    const mem = this.roads.cells.get(key);
    if (mem) {
      this.info.set(key, { state: cellState(mem, this.now()), t: mem.t ?? 0 });
      this.#addPoints(mem.points);
      ok = true;
    } else if (this.info.get(key)?.state !== 'missing') {
      let rec = null;
      try {
        rec = await this.readCell(key);
      } catch {
        rec = null;
      }
      this.info.set(key, { state: cellState(rec, this.now()), t: rec?.t ?? 0 });
      if (rec) {
        this.roads.setCell(key, rec);
        this.#addPoints(rec.points);
        ok = true;
      }
    }
    if (job.primary && !this.needSent.has(key)) {
      this.needSent.add(key);
      this.pendingNeed.push(key);
    }
    return ok;
  }

  #addPoints(points) {
    for (const p of points || []) if (p.kind !== 'rail') this.points.set(p.id, p);
  }

  async #run() {
    let lastPost = 0;
    this.pendingNeed = [];
    for (;;) {
      const gen = this.gen;
      const next = this.#next();
      if (!next) break;
      const { job, w } = next;
      let ok = true;
      for (const key of w.needs) {
        if (!(await this.#load(key, job))) ok = false;
        if (gen !== this.gen) break;
      }
      if (gen !== this.gen) continue; // đã đổi tuyến: bỏ kết quả cũ
      if (w.status !== 'todo') continue;
      if (ok) {
        this.roads.touch(w.needs);
        // Giờ dự kiến xe tới từng chỗ trên tuyến (luật theo giờ): giờ khởi hành + thời gian đi tỉ lệ với quãng đường.
        const { departAt } = this.opts;
        const perM = job.total > 0 ? ((job.route.duration || 0) * 1000) / job.total : 0;
        const nowAt = (s) => new Date(departAt + perM * Math.max(0, s));
        let res;
        try {
          res = routeWindowItems(job.route, this.roads, w.s0, {
            length: w.s1 - w.s0,
            vehicle: this.opts.vehicle,
            settings: this.opts.settings,
            motoKind: this.opts.settings?.motoKind === 'moped' ? 'moped' : 'motorcycle',
            now: nowAt(w.s0),
            nowAt,
          });
        } catch {
          res = { items: [], pieces: [], zones: [], limits: [], junctions: [] };
        }
        w.result = res;
        w.status = 'done';
        w.stale = w.needs.some((k) => this.info.get(k)?.state === 'stale');
      } else {
        w.result = null;
        w.status = 'missing';
      }
      this.#flushNeed(gen);
      const t = this.now();
      if (t - lastPost >= 500) {
        lastPost = t;
        this.#post(gen);
      }
      const rest = this.pace();
      if (rest > 0) await new Promise((r) => setTimeout(r, rest));
      else await this.yieldFn();
    }
    this.#flushNeed(this.gen);
    this.#post(this.gen);
  }

  #flushNeed(gen) {
    if (!this.pendingNeed.length || gen !== this.gen) {
      this.pendingNeed = [];
      return;
    }
    const job = this.jobs.find((j) => j.primary);
    if (!job) return;
    const keys = new Set(this.pendingNeed);
    this.pendingNeed = [];
    const cells = job.cells.filter((c) => keys.has(c.key)).map((c) => ({ ...c, state: this.info.get(c.key)?.state ?? 'missing' }));
    if (cells.length) this.onEvent({ t: 'need', gen, cells });
  }

  #post(gen) {
    if (gen !== this.gen) return;
    const results = {};
    for (const job of this.jobs) results[job.id] = this.summaryOf(job);
    this.onEvent({ t: 'result', gen, results, points: [...this.points.values()] });
  }

  /**
   * Kết quả hiện có của một tuyến: { items, profile, zones, limits, junctions, reversals, est, evaluated (m đã xét),
   * missing (m chưa có dữ liệu), stale (m dùng dữ liệu cũ), total, done (không còn đoạn chờ xét), cells, known (số ô đã
   * biết tình trạng) }. zones: biển R.420/R.421 trên tuyến; limits: biển P.127, DP.134/DP.135; junctions: nút giao làm
   * hết P.127; reversals: chỗ tuyến quay đầu; est: ước tính "Giới hạn theo luật" song song với profile (estimateRoute:
   * khi bật tính năng, profile được cắt tại các mốc rồi gộp lại). Trang tính lại est với điểm cộng đồng, điểm tự đánh
   * dấu và camera có ghi giới hạn (routeView của routescanctl.js).
   */
  summaryOf(job) {
    const parts = job.windows.filter((w) => w.status === 'done' && w.result).map((w) => ({ window: w, ...w.result }));
    const zones = mergeZones(parts);
    const limits = mergeEvents(parts, 'limits');
    const junctions = mergeEvents(parts, 'junctions');
    const reversals = job.reversals || [];
    let profile = limitProfile(parts);
    let est;
    if (legalOn(this.opts.settings)) ({ profile, est } = estimateRoute(profile, { zones, limits, junctions, reversals }));
    else est = estimateProfile(profile, zones);
    const items = mergeRouteItems(parts).map((it) => {
      const w = parts.find((p) => it.s >= p.window.ownStart && it.s < p.window.ownEnd);
      const row = { ...it, group: signGroup(it) };
      if (w && w.window.stale) row.stale = true;
      return row;
    });
    const rows = [...items, ...limitRows(profile, this.opts.settings, est).map((r) => ({ ...r, group: 'limit' }))].sort((a, b) => a.s - b.s);
    let evaluated = 0;
    let missing = 0;
    let stale = 0;
    for (const w of job.windows) {
      const len = Math.max(0, Math.min(w.ownEnd, job.total) - w.ownStart);
      if (w.status === 'done') evaluated += len;
      if (w.status === 'missing') missing += len;
      if (w.status === 'done' && w.stale) stale += len;
    }
    return {
      items: rows,
      profile,
      zones,
      limits,
      junctions,
      reversals,
      est,
      evaluated,
      missing,
      stale,
      total: job.total,
      done: !job.windows.some((w) => w.status === 'todo'),
      cells: job.cells.length,
      known: job.cells.filter((c) => this.info.has(c.key)).length,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Nhóm, dòng mã biển, tóm tắt
// ---------------------------------------------------------------------------------------------

// Mục lấy từ thẻ mô tả chính đèn tín hiệu, vạch qua đường, gờ giảm tốc, đường ngang hay vòng xuyến (không phải thẻ
// biển traffic_sign): dữ liệu không cho biết ở đó có biển thật, nên chỉ ghi "tương ứng biển".
export const EQUIVALENT_KIND = /^(signals|crossing|calming|rail|roundabout)(:|$)/;

/** "Biển P.103a theo QCVN 41:2024" hoặc "Tương ứng biển W.206 theo QCVN 41:2024"; null khi không có mã. */
export function codeLine(item) {
  if (!item || !item.code) return null;
  return item.derived || EQUIVALENT_KIND.test(item.kind || '')
    ? `Tương ứng biển ${item.code} theo QCVN 41:2024`
    : `Biển ${item.code} theo QCVN 41:2024`;
}

const CAT_GROUP = {
  speed: 'limit',
  prohibit: 'prohibit',
  danger: 'warning',
  calming: 'warning',
  crossing: 'warning',
  priority: 'priority',
  signals: 'signals',
  rail: 'rail',
  info: 'info',
};

/** Nhóm của một mục biển trên tuyến (theo nhóm biển của signs.js). */
export function signGroup(item) {
  if (item.kind === 'toll') return 'toll';
  return CAT_GROUP[item.cat] || 'info';
}

// Nhóm được đếm là "biển" trên thẻ tuyến. Không đếm dòng giới hạn tính từ hồ sơ tốc độ (đã có "giới hạn 40–80 km/h"),
// ghi chú đường thu phí và biển chỉ dẫn.
const SIGN_GROUPS = new Set(['limit', 'prohibit', 'warning', 'priority', 'signals', 'rail']);

/**
 * Tóm tắt cho thẻ tuyến: { cameras, signs, limitMin, limitMax, limitCoverage (0..1 của phần đã xét), scanned (0..1 của
 * cả tuyến), missing (0..1 chưa có dữ liệu), estMin, estMax, estCoverage, estMotorway, estUnknownCoverage (0..1: phần
 * có ước tính mà không biết trong hay ngoài khu đông dân cư, không kể cao tốc) }. rows: danh sách cuối cùng (có
 * group); profile: hồ sơ tốc độ. est (estimateProfile) và legal (cài đặt legalLimit): khoảng "theo luật (ước tính)",
 * chỉ tính số phủ ít nhất LIMIT_MIN_SPAN m như khoảng thật; legal false hay không có est: null, 0, false.
 */
export function summarize(rows, profile, { evaluated = 0, missing = 0, total = 0, est = null, legal = true } = {}) {
  let cameras = 0;
  let signs = 0;
  for (const r of rows || []) {
    if (r.group === 'camera') cameras++;
    else if (r.profile) continue;
    else if (SIGN_GROUPS.has(r.group) || r.countAsSign) signs++;
  }
  const span = new Map();
  let known = 0;
  for (const [a, b, kmh] of profile || []) {
    if (kmh == null) continue;
    known += b - a;
    span.set(kmh, (span.get(kmh) || 0) + (b - a));
  }
  const values = [...span].filter(([, len]) => len >= LIMIT_MIN_SPAN).map(([v]) => v);
  const eSpan = new Map();
  let eKnown = 0;
  let mwLen = 0;
  let unknownLen = 0;
  if (legal && Array.isArray(est)) {
    (profile || []).forEach(([a, b, kmh], i) => {
      const e = kmh == null ? est[i] : null;
      if (!e) return;
      eKnown += b - a;
      if (e.mw) mwLen += b - a;
      else {
        eSpan.set(e.n, (eSpan.get(e.n) || 0) + (b - a));
        if (e.zone === 'unknown') unknownLen += b - a;
      }
    });
  }
  const eValues = [...eSpan].filter(([, len]) => len >= LIMIT_MIN_SPAN).map(([v]) => v);
  return {
    cameras,
    signs,
    limitMin: values.length ? Math.min(...values) : null,
    limitMax: values.length ? Math.max(...values) : null,
    limitCoverage: evaluated > 0 ? Math.min(1, known / evaluated) : 0,
    scanned: total > 0 ? Math.min(1, evaluated / total) : 0,
    missing: total > 0 ? Math.min(1, missing / total) : 0,
    estMin: eValues.length ? Math.min(...eValues) : null,
    estMax: eValues.length ? Math.max(...eValues) : null,
    estCoverage: evaluated > 0 ? Math.min(1, eKnown / evaluated) : 0,
    estMotorway: mwLen >= LIMIT_MIN_SPAN,
    estUnknownCoverage: evaluated > 0 ? Math.min(1, unknownLen / evaluated) : 0,
  };
}

const pct = (x) => `${Math.max(0, Math.min(100, Math.round(x * 100)))}%`;

/**
 * Dòng trên thẻ tuyến, ví dụ "Trên tuyến: 3 camera · 12 biển · giới hạn 40–80 km/h". Không có camera trong dữ liệu thì
 * bỏ hẳn phần camera (không ghi "0 camera": không có trong dữ liệu không có nghĩa là không có trên đường).
 * st: { scanning, progress (0..1), paused, offline }
 */
export function summaryText(sum, st = {}) {
  const parts = [];
  if (sum && sum.cameras > 0) parts.push(`${sum.cameras} camera`);
  if (sum && sum.signs > 0) parts.push(`${sum.signs} biển`);
  if (sum && sum.limitMin != null) {
    parts.push(sum.limitMin === sum.limitMax ? `giới hạn ${sum.limitMin} km/h` : `giới hạn ${sum.limitMin}–${sum.limitMax} km/h`);
  }
  // Giới hạn theo luật (ước tính) trên quãng bản đồ không ghi giới hạn: luôn kèm chữ "theo luật (ước tính)".
  if (sum && sum.estMin != null) {
    const range = sum.estMin === sum.estMax ? `${sum.estMin} km/h` : `${sum.estMin}–${sum.estMax} km/h`;
    parts.push(`${sum.limitMin != null ? '' : 'giới hạn '}${range} theo luật (ước tính)`);
  }
  // Cao tốc không ghi giới hạn: không phải ước tính một con số, chỉ là trần theo luật (giá trị thật là biển của tuyến).
  if (sum && sum.estMotorway) parts.push(`cao tốc theo biển, tối đa ${MOTORWAY_MAX} km/h`);
  const progress = st.progress ?? sum?.scanned ?? 0;
  if (!parts.length && st.scanning) return `Đang kiểm tra biển báo trên tuyến… ${pct(progress)}`;
  let text = parts.length ? `Trên tuyến: ${parts.join(' · ')}` : 'Trên tuyến: chưa có biển hay camera nào trong dữ liệu';
  if (st.paused) text += ' · tạm dừng kiểm tra';
  else if (st.scanning) text += ` · đang quét ${pct(progress)}`;
  else if (sum && sum.missing > 0.005) text += ` · chưa có dữ liệu ${pct(sum.missing)} tuyến`;
  return text;
}
