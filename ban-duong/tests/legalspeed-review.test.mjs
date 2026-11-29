// Chốt chặn cho các lỗi rà soát của "Giới hạn theo luật (ước tính)" (mỗi khối test ứng với một lỗi, xem README,
// "Giới hạn theo luật"): biển P.127 thật thắng ước tính, cột của bảng theo con đường, "ngoài khu đông dân cư" có hạn
// (quãng đường, quay đầu, thiếu dữ liệu, rẽ ngay sau biển), câu giải thích, cao tốc trên thẻ tuyến.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cumulativeDistances, destination } from '../js/geo.js';
import { CACHE_VERSION, cellKey, cellOf, parseOverpass, RoadData } from '../js/roaddata.js';
import { legalSignItems, limitPointItems, pointLimit, SpeedMonitor } from '../js/alerts.js';
import { SignEngine } from '../js/signengine.js';
import { SIGN_CATEGORIES } from '../js/signs.js';
import {
  estimateFor,
  estimateText,
  JUNCTION_SKIP,
  limitCode,
  maybeLimitSign,
  PASS_STRICT,
  resolveEstimate,
  SignedTracker,
  TurnWatch,
  ZONE_GAP,
  ZONE_OUT_MAX,
  ZoneTracker,
} from '../js/legalspeed.js';
import {
  estimateProfile,
  estimateRoute,
  limitRows,
  RouteEvaluator,
  routeReversals,
  splitProfile,
  summarize,
  summaryText,
} from '../js/routescan.js';
import { routeView } from '../js/routescanctl.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const lcB = { cls: 'car', col: 'B', why: 'twoway', in: 50, out: 80, tag: null };
const P0 = [106.7, 10.8];
const at = (s, brg = 90) => ({ coord: destination(P0, brg, s) });
const NOON = new Date(2026, 10, 23, 12, 0);
const ALL_ON = Object.fromEntries(SIGN_CATEGORIES.map((c) => [c.setting, true]));

// ---- Fixture: một đường primary không có maxspeed (có cờ e), biển tốc độ 40 km/h ở 250 m ----

const O = [106.695, 10.785];
const LINE = [O];
for (let d = 10; d <= 1000; d += 10) LINE.push(destination(O, 0, d));

/** Bản ghi ô: đường 100 theo hướng bắc; nodeTags: { chỉ số đỉnh: thẻ }; side: thêm đường ngang hạng h ở đỉnh 45 (450 m). */
function cell({ nodeTags = {}, side = null } = {}) {
  const nodes = LINE.map((p, i) => ({ type: 'node', id: i + 1, lat: p[1], lon: p[0], ...(nodeTags[i] ? { tags: nodeTags[i] } : {}) }));
  const els = [...nodes, { type: 'way', id: 100, nodes: nodes.map((n) => n.id), tags: { highway: 'primary', name: 'Đường Thử' }, geometry: LINE.map((p) => ({ lat: p[1], lon: p[0] })) }];
  if (side) {
    const J = LINE[45];
    const end = destination(J, 90, 200);
    els.push({ type: 'node', id: 9001, lat: end[1], lon: end[0] });
    els.push({ type: 'way', id: 200, nodes: [46, 9001], tags: { highway: side, name: 'Đường Ngang' }, geometry: [J, end].map((p) => ({ lat: p[1], lon: p[0] })) });
  }
  return { key: cellKey(...cellOf(O)), v: CACHE_VERSION, t: Date.now(), ...parseOverpass({ elements: els }) };
}

const P127_NODE = { 25: { traffic_sign: 'VN:P.127[40]' } };

/** Lái như main.js (updateSigns → updateZone → SpeedMonitor) dọc đường thử ở 48 km/h → [{ x, est, signed }]. */
function drive(rec, { points = [], to = 700 } = {}) {
  const roads = new RoadData({ cache: { get: async () => null, put: async () => true } });
  roads.setCell(rec.key, rec);
  const eng = new SignEngine();
  const mon = new SpeedMonitor();
  const zt = new ZoneTracker();
  const st = new SignedTracker();
  const out = [];
  let t = 1_000_000;
  for (let x = 0; x <= to; x += 13.3) {
    const fix = { coord: destination(O, 0, x), speed: 48 / 3.6, heading: 0, accuracy: 5, time: t };
    eng.update(fix, roads, ALL_ON, { vehicle: 'car', now: NOON });
    const m = roads.matchWay(fix, '', { vehicle: 'car' });
    const junctions = st.active || [...st.pending.values()].some((p) => p.code === 'P.127');
    const items = legalSignItems(eng.lastCorridor, roads, { vehicle: 'car', now: NOON, points, signs: true, junctions });
    const zone = zt.update(fix, mon.way, items, { dir: mon.dir });
    const signed = st.update(fix, mon.way, items, { dir: mon.dir });
    const sp = mon.update(fix, m, { vehicle: 'car', tolerance: 3, hasData: true, now: NOON, legal: { on: true, motoKind: 'motorcycle', zone, signed: signed.active } });
    out.push({ x, est: sp.est ? sp.est.n : null, estLevel: sp.estLevel, signed: signed.active, limit: sp.limit });
    t += 1000;
  }
  return out;
}

// ---- Lỗi 1: biển P.127 thật (không phải thẻ maxspeed của đường) phải thắng ước tính ----

test('lỗi 1 (chốt): đường thử có cờ e (không maxspeed), nên không có biển thì có ước tính 50', () => {
  const rec = cell({ nodeTags: P127_NODE });
  assert.equal(rec.ways.find((w) => w.id === 100).e, 1, 'đường có cờ e: được ước tính');
  const plain = drive(cell());
  assert.ok(plain.filter((r) => r.x > 100).every((r) => r.est === 50 && !r.signed));
});

test('lỗi 1: nút P.127[40] của bản đồ → sau biển không có ước tính (48 km/h không bị coi là dưới mức 50)', () => {
  const rows = drive(cell({ nodeTags: P127_NODE }));
  assert.ok(rows.filter((r) => r.x < 230).every((r) => r.est === 50), 'trước biển: ước tính');
  const after = rows.filter((r) => r.x > 270);
  assert.ok(after.length > 20);
  assert.ok(after.every((r) => r.est === null && r.signed && r.estLevel === 'ok' && r.limit === null), 'sau biển: không có ước tính');
});

test('lỗi 1: điểm cộng đồng "Tốc độ tối đa", điểm tự đánh dấu, camera có ghi giới hạn cũng làm mất ước tính', () => {
  const P = LINE[25];
  const sources = {
    community: { id: 'c:1', kind: 'community', type: 'speed-limit', coord: P, direction: null, src: 'community', item: { type: 'speed-limit', value: 40 } },
    report: { id: 'r1', kind: 'report', type: 'speed', coord: P, direction: 0, value: 40 },
    camera: { id: 'k1', kind: 'camera', sub: 'speed', limit: 40, coord: P },
  };
  for (const [name, p] of Object.entries(sources)) {
    assert.equal(pointLimit(p), 40, name);
    const rows = drive(cell(), { points: [p] });
    assert.ok(rows.filter((r) => r.x < 230).every((r) => r.est === 50), `${name}: trước điểm`);
    assert.ok(rows.filter((r) => r.x > 270).every((r) => r.est === null), `${name}: sau điểm`);
  }
  // Điểm của chiều bên kia (hướng 180°) không làm mất ước tính của chiều này.
  const other = { id: 'r2', kind: 'report', type: 'speed', coord: P, direction: 180, value: 40 };
  assert.ok(drive(cell(), { points: [other] }).every((r) => r.x < 100 || r.est === 50));
  // Không phải biển tốc độ: không làm gì.
  assert.equal(pointLimit({ kind: 'camera', sub: 'speed', limit: null }), null);
  assert.equal(pointLimit({ kind: 'report', type: 'hazard', value: 40 }), null);
  assert.equal(pointLimit({ kind: 'community', item: { type: 'speed-limit', value: 7 } }), null, 'ngoài khoảng hợp lệ');
});

test('lỗi 1: P.127 hết hiệu lực ở nút giao kế tiếp có đường từ unclassified trở lên (QCVN 41 mục 26.8); ngõ thì không', () => {
  const rows = drive(cell({ nodeTags: P127_NODE, side: 'tertiary' }));
  assert.ok(rows.filter((r) => r.x > 270 && r.x < 440).every((r) => r.est === null), 'trước nút giao');
  assert.ok(rows.filter((r) => r.x > 470).every((r) => r.est === 50 && !r.signed), 'sau nút giao: lại có ước tính');
  const lane = drive(cell({ nodeTags: P127_NODE, side: 'residential' }));
  assert.ok(lane.filter((r) => r.x > 270).every((r) => r.est === null), 'ngõ nhập vào: vẫn theo biển');
});

test('lỗi 1: SignedTracker — biển hết DP.134/DP.135, nút giao sát biển, rẽ, quay đầu', () => {
  const R = { id: 1, h: 'primary', n: 'QL1' };
  const run = (steps) => {
    const st = new SignedTracker();
    let s = null;
    for (const [x, way, items] of steps) s = st.update(at(x), way, items);
    return s;
  };
  const sign = (d) => [{ key: 'p', code: 'P.127', value: 40, distance: d }];
  assert.equal(run([[0, R, sign(20)], [25, R, []]]).active, true, 'qua biển');
  assert.equal(run([[0, R, sign(20)], [25, R, []], [100, R, [{ key: 'e', code: 'DP.134', distance: 5 }]], [110, R, []]]).active, false, 'DP.134');
  assert.equal(run([[0, R, sign(20)], [25, R, []], [100, R, [{ key: 'e', code: 'DP.135', distance: 5 }]], [110, R, []]]).active, false, 'DP.135');
  const nearJ = run([[0, R, [...sign(20), { key: 'j', code: 'J', distance: 20 + JUNCTION_SKIP - 5 }]], [40, R, []]]);
  assert.equal(nearJ.active, true, 'nút giao sát sau biển là nút giao của chính biển');
  const farJ = run([[0, R, sign(20)], [25, R, [{ key: 'j', code: 'J', distance: 100 }]], [120, R, [{ key: 'j', code: 'J', distance: 5 }]], [130, R, []]]);
  assert.equal(farJ.active, false, 'nút giao sau biển');
  assert.equal(run([[0, R, sign(20)], [25, R, []], [60, { id: 2, h: 'secondary', n: 'TL8' }, []]]).active, false, 'rẽ sang đường khác');
  const st = new SignedTracker();
  st.update(at(0), R, sign(20));
  st.update(at(25), R, []);
  st.update(at(100), R, []);
  assert.equal(st.update(at(85), R, []).active, false, 'quay đầu');
  assert.equal(limitCode('P.127a'), 'P.127');
  assert.equal(limitCode('DP.127'), null, 'DP.127 chỉ hết biển theo làn');
  assert.ok(maybeLimitSign({ traffic_sign: 'VN:P.127[40]' }) && maybeLimitSign({ maxspeed: '40' }) && !maybeLimitSign({ traffic_sign: 'VN:W.207a' }));
});

test('lỗi 1: SpeedMonitor không có ước tính khi legal.signed (mọi trường khác như khi tắt)', () => {
  const way = { id: 1, e: 1, h: 'primary', n: 'X', o: 0, c: null, m: null };
  const match = { way, dir: 1, dist: 2 };
  const fix = { coord: P0, speed: 48 / 3.6, time: 1000 };
  const base = new SpeedMonitor().update(fix, match, { legal: { on: true, zone: null } });
  assert.equal(base.est.n, 50);
  const sig = new SpeedMonitor().update(fix, match, { legal: { on: true, zone: null, signed: true } });
  assert.equal(sig.est, null);
  const off = new SpeedMonitor().update(fix, match, {});
  for (const k of ['limit', 'source', 'level', 'sound', 'announce']) assert.equal(sig[k], off[k], k);
});

test('lỗi 1: quét tuyến — sau nút P.127 không có dòng ước tính; thẻ tuyến không ghi "50 km/h theo luật"', async () => {
  const rec = cell({ nodeTags: P127_NODE });
  const route = { coords: LINE, cum: cumulativeDistances(LINE), duration: 100 };
  const map = new Map([[rec.key, rec]]);
  const cache = { get: async (k) => map.get(k) || null, put: async () => true };
  const ev = new RouteEvaluator({ roads: new RoadData({ maxCells: 12, cache }), readCell: cache.get, yieldFn: async () => {} });
  let res = null;
  ev.onEvent = (e) => {
    if (e.t === 'result') res = e.results.a;
  };
  ev.setRoutes(1, [{ id: 'a', route, primary: true }], { vehicle: 'car', settings: ALL_ON, departAt: NOON.getTime() });
  await ev.idle();
  assert.equal(res.limits.length, 1);
  assert.equal(res.limits[0].code, 'P.127');
  res.profile.forEach((e, i) => {
    if (e[0] >= res.limits[0].s - 1) assert.equal(res.est[i], null, `không có ước tính ở ${e[0]} m`);
  });
  const estRows = res.items.filter((r) => r.estimate);
  assert.ok(estRows.every((r) => r.s < res.limits[0].s), 'dòng ước tính chỉ trước biển');
  const card = summaryText(summarize(res.items, res.profile, { ...res, legal: true }), {});
  assert.doesNotMatch(card, /50 km\/h theo luật/);
});

test('lỗi 1: quét tuyến — điểm cộng đồng "Tốc độ tối đa" trên tuyến (routeView) cũng làm mất ước tính sau điểm', () => {
  const route = { coords: LINE, cum: cumulativeDistances(LINE) };
  const profile = [[0, 1000, null, 100, 1, false, lcB, 'primary|Đường Thử']];
  const res = { items: [], profile, zones: [], limits: [], junctions: [], reversals: [], est: estimateProfile(profile), evaluated: 1000, total: 1000 };
  res.items = limitRows(profile, null, res.est).map((r) => ({ ...r, group: 'limit' }));
  const pt = { id: 'c:1', kind: 'community', type: 'speed-limit', coord: LINE[40], direction: null, src: 'community', item: { type: 'speed-limit', value: 40 } };
  const v = routeView(res, route, [pt], {});
  const cut = v.res.profile.find((e) => Math.abs(e[0] - 400) < 2);
  assert.ok(cut, 'hồ sơ cắt tại điểm');
  v.res.profile.forEach((e, i) => assert.equal(v.res.est[i] === null, e[0] >= 399, `${e[0]} m`));
  assert.ok(v.rows.some((r) => r.estimate && r.s === 0));
  // Tắt tính năng: không tính lại, không có dòng ước tính.
  const off = routeView(res, route, [pt], { legalLimit: false });
  assert.ok(!off.rows.some((r) => r.estimate));
  assert.equal(off.res, res);
  // Không có điểm tốc độ: giữ nguyên kết quả của bộ quét.
  assert.equal(routeView(res, route, [], {}).res, res);
});

test('lỗi 1: estimateProfile — P.127 tới nút giao (cách hơn JUNCTION_SKIP m), biển hết, hay sang đường khác', () => {
  const p = [
    [0, 500, null, 1, 1, false, lcB, 'primary|A'],
    [500, 1000, null, 1, 1, false, lcB, 'primary|A'],
    [1000, 1500, null, 1, 1, false, lcB, 'primary|A'],
    [1500, 2000, null, 2, 1, false, lcB, 'secondary|B'],
  ];
  const n = (est) => est.map((e) => (e ? e.n : null));
  assert.deepEqual(n(estimateProfile(p, [], { limits: [{ s: 500, code: 'P.127' }] })), [50, null, null, 50], 'hết khi sang đường B');
  assert.deepEqual(n(estimateProfile(p, [], { limits: [{ s: 500, code: 'P.127' }], junctions: [{ s: 505 }, { s: 700 }] })), [50, null, 50, 50], 'nút giao 700 m');
  assert.deepEqual(n(estimateProfile(p, [], { limits: [{ s: 500, code: 'P.127' }, { s: 900, code: 'end' }] })), [50, null, 50, 50], 'DP.134 ở 900 m');
  // Cắt tại các mốc (estimateRoute): chỗ đổi đúng vị trí biển, nút giao.
  const r = estimateRoute(p, { limits: [{ s: 250, code: 'P.127' }], junctions: [{ s: 750 }] });
  assert.deepEqual(
    r.profile.map((e, i) => [e[0], e[1], e[7], r.est[i] ? r.est[i].n : null]),
    [[0, 250, 'primary|A', 50], [250, 750, 'primary|A', null], [750, 1500, 'primary|A', 50], [1500, 2000, 'secondary|B', 50]]
  );
});

// ---- Lỗi 2 và lỗi 8: cột của bảng theo con đường, không theo loại xe ----

test('lỗi 2: oneway=yes + oneway:motorcycle=no (hay oneway:moped=no), lanes=2 → cột B cho cả ô tô (50, khi biết ngoài: 80)', () => {
  for (const k of ['oneway:motorcycle', 'oneway:moped']) {
    const el = { type: 'way', id: 1, tags: { highway: 'secondary', name: 'Phố X', oneway: 'yes', [k]: 'no', lanes: '2' }, geometry: [{ lon: 106.7, lat: 10.77 }, { lon: 106.701, lat: 10.77 }] };
    const w = parseOverpass({ elements: [el] }).ways[0];
    const car = estimateFor(w, 'car');
    assert.deepEqual([car.n, car.alt, car.why], [50, 80, 'twoway'], k);
    assert.equal(estimateFor(w, 'moto').n, 50, k);
    assert.match(estimateText(car), /Đường hai chiều\./);
  }
});

test('lỗi 8: đường hai chiều 2 làn ghi oneway:motorcycle=yes → cột B cho xe máy (50, không phải 60)', () => {
  const el = { type: 'way', id: 1, tags: { highway: 'secondary', name: 'Phố X', lanes: '2', 'oneway:motorcycle': 'yes' }, geometry: [{ lon: 106.7, lat: 10.77 }, { lon: 106.701, lat: 10.77 }] };
  const w = parseOverpass({ elements: [el] }).ways[0];
  assert.deepEqual([estimateFor(w, 'moto').n, estimateFor(w, 'moto').why], [50, 'twoway']);
  assert.equal(estimateFor(w, 'car').n, 50);
});

// ---- Lỗi 3: "ngoài khu đông dân cư" sau R.421 có hạn theo quãng đường ----

test('lỗi 3: lúc lái, R.421 rồi đi tiếp cùng con đường quá ZONE_OUT_MAX m → không biết (mức thấp hơn)', () => {
  const t = new ZoneTracker();
  const R = { id: 1, h: 'trunk', n: 'Quốc lộ 1' };
  let st;
  for (let s = 0; s <= 6000; s += 20) {
    st = t.update(at(s), R, s < 100 ? [{ key: 'z', code: 'R.421', distance: 100 - s }] : []);
    if (s === 200) assert.equal(st.zone, 'out');
    if (s === 100 + ZONE_OUT_MAX - 40) assert.equal(st.zone, 'out', 'còn trong quãng');
  }
  assert.equal(st.zone, 'unknown');
  assert.equal(resolveEstimate(lcB, st).n, 50);
});

test('lỗi 3: quét tuyến, R.421 rồi 40 km cùng con đường → "ngoài" chỉ trong ZONE_OUT_MAX m sau biển', () => {
  const p = Array.from({ length: 41 }, (_, i) => [i * 1000, (i + 1) * 1000, null, 1, 1, false, lcB, 'trunk|QL1']);
  const est = estimateProfile(p, [{ s: 5000, code: 'R.421' }]);
  assert.deepEqual(est.slice(4, 9).map((e) => e.zone), ['unknown', 'out', 'out', 'unknown', 'unknown']);
  assert.ok(est.slice(8).every((e) => e.zone === 'unknown' && e.n === 50));
  const r = estimateRoute(p, { zones: [{ s: 5500, code: 'R.421' }] });
  const outs = r.profile.filter((e, i) => r.est[i]?.zone === 'out');
  assert.deepEqual([outs[0][0], outs.at(-1)[1]], [5500, 5500 + ZONE_OUT_MAX], 'đúng vị trí khi cắt hồ sơ');
});

// ---- Lỗi 4: câu giải thích ----

test('lỗi 4: câu "không biết … hay không, nên lấy mức thấp hơn" (có dấu phẩy); Cài đặt cũng vậy', () => {
  const text = estimateText(estimateFor({ id: 1, e: 1, h: 'secondary', n: 'X', o: 0 }, 'car'));
  assert.match(text, /có trong khu đông dân cư hay không, nên lấy mức thấp hơn: 50 km\/h/);
  assert.doesNotMatch(text, /dân cư không nên/);
  const html = read('index.html');
  assert.match(html, /ở ngoài khu đông dân cư, nên lấy mức trong khu đông dân cư/);
  assert.doesNotMatch(html, /ngoài khu đông dân cư nên lấy/);
});

// ---- Lỗi 5: R.421 ngay trước chỗ rẽ — quét tuyến và lúc lái phải khớp ----

test('lỗi 5: R.421 trên đường A ngay trước chỗ tuyến rẽ sang đường B → B không phải "ngoài" ở cả hai nơi', () => {
  const profile = [
    [0, 500, null, 1, 1, false, lcB, 'primary|Đường A'],
    [500, 2000, null, 2, 1, false, lcB, 'tertiary|Đường B'],
  ];
  const est = estimateProfile(profile, [{ s: 480, code: 'R.421', key: 'n1' }]);
  const t = new ZoneTracker();
  const A = { id: 1, h: 'primary', n: 'Đường A' };
  const B = { id: 2, h: 'tertiary', n: 'Đường B' };
  let st;
  for (let s = 0; s <= 1000; s += 15) st = t.update(at(s), s < 500 ? A : B, s < 480 ? [{ key: 'n1', code: 'R.421', distance: 480 - s }] : []);
  assert.equal(st.zone, 'unknown');
  assert.equal(est[1].zone, 'unknown');
  // Cắt tại biển: phần đường A sau biển là "ngoài", đường B thì không.
  const r = estimateRoute(profile, { zones: [{ s: 480, code: 'R.421', key: 'n1' }] });
  assert.deepEqual(r.profile.map((e, i) => [e[0], r.est[i].zone]), [[0, 'unknown'], [480, 'out'], [500, 'unknown']]);
});

// ---- Lỗi 6: quay đầu ----

test('lỗi 6: quay đầu sau R.421 trên cùng con đường → về "không biết" (lúc lái và quét tuyến)', () => {
  const t = new ZoneTracker();
  const A = { id: 1, h: 'primary', n: 'QL1' };
  let st;
  for (let s = 0; s <= 800; s += 15) st = t.update(at(s), A, s < 400 ? [{ key: 'n1', code: 'R.421', distance: 400 - s }] : []);
  assert.equal(st.zone, 'out');
  for (let s = 800; s >= 0; s -= 15) st = t.update(at(s), A, []);
  assert.equal(st.zone, 'unknown');
  const est = estimateProfile(
    [[0, 800, null, 1, 1, false, lcB, 'primary|QL1'], [800, 1600, null, 1, -1, false, lcB, 'primary|QL1']],
    [{ s: 400, code: 'R.421', key: 'n1' }]
  );
  assert.equal(est[1].zone, 'unknown', 'cùng đường, ngược chiều');
});

test('lỗi 6: quay đầu sang làn bên kia của đường đôi (khác đường OSM, cùng tên): theo chiều SpeedMonitor và hướng đi', () => {
  // Lúc lái: quay đầu từ từ (mỗi bước 8–10 m, rẽ 30°) vẫn nhận ra.
  const tw = new TurnWatch();
  let hit = false;
  for (let b = 0; b <= 180; b += 30) hit = tw.push(10, b) || hit;
  assert.ok(hit, 'quay đầu từ từ');
  const curvy = new TurnWatch();
  assert.ok(![0, 20, 40, 20, 0, -20, -40, -20, 0].some((b) => curvy.push(30, b)), 'đường cong bình thường không phải quay đầu');
  const t = new ZoneTracker();
  const N = { id: 1, h: 'trunk', n: 'QL1' };
  const S = { id: 2, h: 'trunk', n: 'QL1' };
  let st;
  for (let s = 0; s <= 600; s += 15) st = t.update(at(s, 0), N, s < 300 ? [{ key: 'z', code: 'R.421', distance: 300 - s }] : [], { dir: 1 });
  assert.equal(st.zone, 'out');
  const back = destination(destination(P0, 0, 600), 90, 12);
  for (let s = 0; s <= 300; s += 15) st = t.update({ coord: destination(back, 180, s) }, S, [], { dir: 1 });
  assert.equal(st.zone, 'unknown', 'làn bên kia, cùng tên đường');
  // Quét tuyến: chỗ quay đầu lấy từ hình dạng tuyến (routeReversals).
  const coords = [P0, destination(P0, 0, 600), destination(destination(P0, 0, 600), 90, 12), destination(P0, 90, 12)];
  const route = { coords, cum: cumulativeDistances(coords) };
  const rev = routeReversals(route);
  assert.equal(rev.length, 1);
  assert.ok(Math.abs(rev[0] - 600) < 15);
  const profile = [[0, 600, null, 1, 1, false, lcB, 'trunk|QL1'], [612, 1212, null, 2, 1, false, lcB, 'trunk|QL1']];
  assert.equal(estimateProfile(profile, [{ s: 300, code: 'R.421' }], { reversals: rev })[1].zone, 'unknown');
  assert.equal(estimateProfile(profile, [{ s: 300, code: 'R.421' }])[1].zone, 'out', 'không biết tuyến quay đầu thì như cũ');
});

test('lỗi 6: quay đầu 30 m trước R.421 (chưa qua biển) → không đổi sang "ngoài"', () => {
  const t = new ZoneTracker();
  const A = { id: 1, h: 'primary', n: 'QL1' };
  let st;
  for (let s = 0; s <= 370; s += 10) st = t.update(at(s), A, [{ key: 'n1', code: 'R.421', distance: 400 - s }]);
  for (let s = 365; s >= 0; s -= 10) st = t.update(at(s), A, []);
  assert.notEqual(st.zone, 'out');
  assert.equal(PASS_STRICT, 10);
});

// ---- Lỗi 7: quãng thiếu dữ liệu ----

test('lỗi 7: sau R.421, quãng không có dữ liệu dài hơn ZONE_GAP m → về "không biết" (quét tuyến và lúc lái)', () => {
  const est = estimateProfile(
    [[0, 1000, null, 1, 1, false, lcB, 'trunk|QL1'], [6000, 7000, null, 9, 1, false, lcB, 'trunk|QL1']],
    [{ s: 500, code: 'R.421', key: 'n1' }]
  );
  assert.equal(est[1].zone, 'unknown');
  const short = estimateProfile(
    [[0, 1000, null, 1, 1, false, lcB, 'trunk|QL1'], [1000 + ZONE_GAP - 10, 1600, null, 9, 1, false, lcB, 'trunk|QL1']],
    [{ s: 500, code: 'R.421', key: 'n1' }]
  );
  assert.equal(short[1].zone, 'out', 'quãng hở ngắn: vẫn ngoài');
  const unmatched = estimateProfile(
    [[0, 1000, null, 1, 1, false, lcB, 'trunk|QL1'], [1000, 1300, null, null, 0, false, null, null], [1300, 2000, null, 9, 1, false, lcB, 'trunk|QL1']],
    [{ s: 500, code: 'R.421', key: 'n1' }]
  );
  assert.equal(unmatched[2].zone, 'unknown', 'quãng không khớp được đường');
  const t = new ZoneTracker();
  let st;
  for (let s = 0; s <= 1000; s += 20) st = t.update(at(s), { id: 1, h: 'trunk', n: 'QL1' }, s < 500 ? [{ key: 'n1', code: 'R.421', distance: 500 - s }] : []);
  for (let s = 1000; s <= 6000; s += 20) st = t.update(at(s), null, []);
  for (let s = 6000; s <= 7000; s += 20) st = t.update(at(s), { id: 9, h: 'trunk', n: 'QL1' }, []);
  assert.equal(st.zone, 'unknown');
});

// ---- Lỗi 9: thẻ tuyến và ghi chú trên cao tốc ----

test('lỗi 9: cao tốc không ghi giới hạn → thẻ tuyến ghi "cao tốc theo biển, tối đa 120 km/h"; ghi chú "lấy mức trong khu" chỉ cho phần không biết khu', () => {
  const profile = [[0, 40000, null, 1, 1, false, { mw: true, max: 120 }, 'motorway|CT.04']];
  const sum = summarize([], profile, { evaluated: 40000, total: 40000, est: estimateProfile(profile, []), legal: true });
  assert.equal(summaryText(sum, {}), 'Trên tuyến: cao tốc theo biển, tối đa 120 km/h');
  assert.equal(sum.estUnknownCoverage, 0);
  const mixed = [
    [0, 1000, null, 1, 1, false, lcB, 'primary|A'],
    [1000, 2000, null, 2, 1, false, { ...lcB, tag: 'out' }, 'primary|B'],
  ];
  const s2 = summarize([], mixed, { evaluated: 2000, total: 2000, est: estimateProfile(mixed, []), legal: true });
  assert.equal(s2.estUnknownCoverage, 0.5);
  assert.equal(summaryText(s2, {}), 'Trên tuyến: giới hạn 50–80 km/h theo luật (ước tính)');
  const off = summarize([], profile, { evaluated: 40000, total: 40000, est: estimateProfile(profile, []), legal: false });
  assert.equal(summaryText(off, {}), 'Trên tuyến: chưa có biển hay camera nào trong dữ liệu');
  const main = read('js/main.js');
  assert.match(main, /estOnly && sum\.estUnknownCoverage > 0/);
  assert.doesNotMatch(main, /vì không biết đoạn nào ở ngoài/);
});

// ---- Phụ trợ ----

test('splitProfile: chỉ cắt ở vị trí nằm hẳn trong mục, giữ mọi trường khác', () => {
  const p = [[0, 100, null, 1, 1, false, lcB, 'a'], [100, 200, 60, 2, 1, false, null, 'b']];
  assert.deepEqual(splitProfile(p, [0, 50, 100, 150, 300]).map((e) => [e[0], e[1], e[3]]), [[0, 50, 1], [50, 100, 1], [100, 150, 2], [150, 200, 2]]);
  assert.equal(ZONE_GAP, 100);
  assert.deepEqual(limitPointItems(null, []), []);
});
