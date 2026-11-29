// "Giới hạn theo luật (ước tính)" nối vào các phần khác: đọc dữ liệu đường (roaddata.js), biển khu đông dân cư dọc
// tuyến (signengine.js), hồ sơ tốc độ, dòng và thẻ tuyến (routescan.js), cầu nối màn hình xe (carbridge.js), cài đặt,
// giao diện và service worker.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bearing, cumulativeDistances, destination, pointAtDistance } from '../js/geo.js';
import { CACHE_VERSION, cellKey, cellOf, parseOverpass, RoadData } from '../js/roaddata.js';
import { routeWindowItems } from '../js/signengine.js';
import { estimateFor, legalCell, ZONE_OUT_MAX } from '../js/legalspeed.js';
import { estimateProfile, LIMIT_MIN_SPAN, limitProfile, limitRows, mergeZones, RouteEvaluator, summarize, summaryText } from '../js/routescan.js';
import { boundState, encodeState, LIMITS } from '../js/carbridge.js';
import { DEFAULT_SETTINGS } from '../js/store.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const FX = JSON.parse(read('tests/fixtures/routescan-hcm.json'));

// ---- roaddata.js: các trường e, ln, dc, z ----

const wayEl = (id, tags) => ({ type: 'way', id, tags: { highway: 'primary', ...tags }, geometry: [{ lon: 106.7, lat: 10.77 }, { lon: 106.701, lat: 10.77 }] });
const parseOne = (tags) => parseOverpass({ elements: [wayEl(1, tags)] }).ways[0];

test('roaddata: e chỉ khi không có thẻ maxspeed* nào (trừ dạng khu VN:urban/VN:rural)', () => {
  for (const h of ['primary', 'motorway', 'residential', 'trunk_link', 'unclassified']) assert.equal(parseOne({ highway: h }).e, 1, h);
  const blocked = [
    { maxspeed: '50' },
    { maxspeed: 'signals' },
    { maxspeed: 'none' },
    { maxspeed: 'walk' },
    { 'maxspeed:type': 'sign' },
    { 'maxspeed:conditional': '50 @ (22:00-06:00)' },
    { 'maxspeed:forward': '60' },
    { 'maxspeed:backward': '40' },
    { 'maxspeed:motorcar': '80' },
    { 'maxspeed:motorcycle': '60' },
    { 'maxspeed:advisory': '40' },
    { 'maxspeed:variable': 'yes' },
    { 'source:maxspeed': 'sign' },
    { maxspeed: 'VN:urban', 'maxspeed:conditional': '40 @ (22:00-06:00)' },
    { highway: 'living_street' },
    { highway: 'service' },
  ];
  for (const tags of blocked) {
    const w = parseOne(tags);
    assert.equal(w.e, undefined, JSON.stringify(tags));
    for (const k of ['ln', 'dc', 'z']) assert.equal(w[k], undefined, `${JSON.stringify(tags)} ${k}`);
  }
});

test('roaddata: khu đông dân cư từ thẻ (z), số làn (ln), đường đôi (dc)', () => {
  assert.deepEqual(pick(parseOne({ maxspeed: 'VN:urban' })), { e: 1, z: 'u' });
  assert.deepEqual(pick(parseOne({ 'maxspeed:type': 'VN:urban' })), { e: 1, z: 'u' });
  assert.deepEqual(pick(parseOne({ 'maxspeed:type': 'vn:rural' })), { e: 1, z: 'r' });
  assert.deepEqual(pick(parseOne({ 'zone:traffic': 'VN:rural' })), { e: 1, z: 'r' });
  assert.deepEqual(pick(parseOne({ 'source:maxspeed': 'VN:rural', 'zone:maxspeed': 'VN:urban' })), { e: 1, z: 'u' }, 'có cả hai: trong (thấp hơn)');
  assert.deepEqual(pick(parseOne({ 'zone:traffic': 'DE:urban' })), { e: 1 });
  assert.equal(parseOne({ lanes: '2' }).ln, 2);
  assert.equal(parseOne({ lanes: '12' }).ln, 12);
  for (const bad of ['2;3', '0', '13', ' 2', '2.5', 'two', '']) assert.equal(parseOne({ lanes: bad }).ln, undefined, bad);
  assert.equal(parseOne({ dual_carriageway: 'yes' }).dc, 1);
  assert.equal(parseOne({ dual_carriageway: 'no' }).dc, undefined);
  assert.equal(parseOne({ maxspeed: '60', lanes: '3', dual_carriageway: 'yes' }).ln, undefined, 'có giới hạn thật: không ghi gì thêm');
  assert.equal(CACHE_VERSION, 5, 'không đổi phiên bản bộ đệm (bản ghi cũ chỉ là chưa có ước tính)');
});

function pick(w) {
  const out = {};
  for (const k of ['e', 'ln', 'dc', 'z']) if (w[k] !== undefined) out[k] = w[k];
  return out;
}

test('roaddata: bản ghi cũ (v15, không có e) không có ước tính', () => {
  const v15 = { id: 1, n: 'Lê Lợi', h: 'primary', c: null, m: null, o: 0, g: [106.7, 10.77, 106.701, 10.77] };
  assert.equal(estimateFor(v15, 'car'), null);
  assert.equal(estimateFor({ ...v15, e: 1 }, 'car').n, 50);
});

// ---- signengine.js: biển khu đông dân cư dọc tuyến ----

const route = { coords: FX.route.coords, cum: cumulativeDistances(FX.route.coords), duration: 600 };
const KEY = cellKey(...cellOf(route.coords[0]));

/** Dữ liệu thật thêm một biển (thẻ tự đặt, chỉ để kiểm thử) đứng bên phải tuyến ở vị trí s. */
function withSign(code, s, id = 999001) {
  const p = pointAtDistance(route.coords, route.cum, s);
  const q = destination(p.point, bearing(route.coords[p.index], route.coords[p.index + 1]) + 90, 7);
  const ov = { ...FX.overpass, elements: [...FX.overpass.elements, { type: 'node', id, lat: q[1], lon: q[0], tags: { traffic_sign: `VN:${code}` } }] };
  return { key: KEY, v: CACHE_VERSION, t: Date.now(), ...parseOverpass(ov) };
}

function roadsOf(rec) {
  const roads = new RoadData({ cache: { get: async () => null, put: async () => true } });
  roads.setCell(rec.key, rec);
  return roads;
}

test('routeWindowItems: biển R.421 vào zones kể cả khi tắt nhóm "Biển tốc độ" (khi đó không thành dòng)', () => {
  const roads = roadsOf(withSign('R.421', 1000));
  const on = routeWindowItems(route, roads, 0, { length: 3000, settings: { signSpeed: true } });
  const off = routeWindowItems(route, roads, 0, { length: 3000, settings: { signSpeed: false } });
  assert.equal(on.zones.length, 1);
  assert.equal(on.zones[0].code, 'R.421');
  assert.ok(Math.abs(on.zones[0].s - 1000) < 2);
  assert.deepEqual(off.zones, on.zones);
  assert.ok(on.items.some((it) => it.code === 'R.421'));
  assert.ok(!off.items.some((it) => it.code === 'R.421'));
  assert.ok(roads.hasZoneSign(pointAtDistance(route.coords, route.cum, 1000).point, 500));
  assert.ok(!roads.hasZoneSign(route.coords[0], 200));
  // Mỗi đoạn có ô của bảng (hay null) và khoá con đường.
  for (const p of on.pieces) {
    if (!p.wayId) continue;
    assert.equal(typeof p.rk, 'string');
    if (p.limit != null) continue;
    const way = roads.cells.get(KEY).ways.find((w) => w.id === p.wayId);
    assert.deepEqual(p.lc, legalCell(way, 'car'));
  }
});

test('RouteEvaluator: biển R.421 trên bản đồ → ngoài khu đông dân cư tới khi tuyến sang đường khác', async () => {
  const rec = withSign('R.421', 600);
  const map = new Map([[KEY, rec]]);
  const cache = { get: async (k) => map.get(k) || null, put: async () => true };
  const ev = new RouteEvaluator({ roads: new RoadData({ maxCells: 12, cache }), readCell: cache.get, yieldFn: async () => {} });
  let res = null;
  ev.onEvent = (e) => {
    if (e.t === 'result') res = e.results.a;
  };
  ev.setRoutes(1, [{ id: 'a', route, primary: true }], { vehicle: 'car', settings: {}, departAt: Date.now() });
  await ev.idle();
  assert.equal(res.zones.length, 1);
  const after = res.profile.map((e, i) => [e, res.est[i]]).filter(([e, est]) => e[0] >= 600 && est);
  assert.ok(after.length > 0);
  const out = after.filter(([, est]) => est.zone === 'out');
  assert.ok(out.length > 0, 'có đoạn ngoài khu đông dân cư sau biển');
  for (const [e, est] of out) {
    assert.equal(est.zoneSrc, 'sign');
    assert.equal(est.n, est.out);
    assert.ok(est.n === 80 || est.n === 90);
    assert.equal(e[2], null);
  }
  const rk = out[0][0][7];
  for (const [e, est] of after) if (e[7] !== rk && e[0] > out.at(-1)[0][0]) assert.notEqual(est.zone, 'out', 'sang đường khác: thôi "ngoài"');
});

// ---- routescan.js: hồ sơ ước tính, dòng, thẻ tuyến ----

const W = { s0: 0, s1: 10000, ownStart: 0, ownEnd: 10000 };
const lcB = { cls: 'car', col: 'B', why: 'twoway', in: 50, out: 80, tag: null };
const lcA = { cls: 'car', col: 'A', why: 'lanes', in: 60, out: 90, tag: null };

test('estimateProfile: R.421 rồi cùng con đường → ngoài (80); sang đường khác → không biết (50); R.420 → trong (50)', () => {
  const pieces = [
    { s0: 0, s1: 1000, wayId: 1, dir: 1, limit: null, lc: lcB, rk: 'primary|QL1' },
    { s0: 1000, s1: 2000, wayId: 2, dir: 1, limit: null, lc: lcB, rk: 'primary|QL1' },
    { s0: 2000, s1: 3000, wayId: 3, dir: 1, limit: null, lc: lcB, rk: 'primary|QL1' },
    { s0: 3000, s1: 4000, wayId: 4, dir: 1, limit: null, lc: lcB, rk: 'secondary|TL8' },
    { s0: 4000, s1: 5000, wayId: 5, dir: 1, limit: 60, lc: null, rk: 'secondary|TL8' },
    { s0: 5000, s1: 6000, wayId: 6, dir: 1, limit: null, lc: lcB, rk: 'secondary|TL8' },
  ];
  const profile = limitProfile([{ window: W, pieces }]);
  assert.equal(profile[0].length, 8);
  const zones = mergeZones([{ window: W, zones: [{ s: 900, code: 'R.421', key: 'a' }, { s: 905, code: 'R.421', key: 'a' }, { s: 4500, code: 'R.420', key: 'b' }] }]);
  assert.equal(zones.length, 2, 'cùng khoá trong REPEAT_GAP: một biển');
  const est = estimateProfile(profile, zones);
  // R.421 ở 900 m: "ngoài" chỉ tới 900 + ZONE_OUT_MAX = 2900 m; mục 2000–3000 vượt quá chỗ đó nên cả mục là không biết.
  assert.equal(ZONE_OUT_MAX, 2000);
  assert.deepEqual(est.map((e) => e && [e.n, e.zone]), [[50, 'unknown'], [80, 'out'], [50, 'unknown'], [50, 'unknown'], null, [50, 'in']]);
  // R.420 giữa một mục: cả mục tính là trong.
  const mid = estimateProfile(profile, [{ s: 500, code: 'R.420', key: 'c' }]);
  assert.equal(mid[0].zone, 'in');
});

test('limitRows: thật 60 → ước tính 50 → thật 60 là ba dòng; dòng ước tính không có câu đọc; tắt thì như cũ', () => {
  const pieces = [
    { s0: 0, s1: 1000, wayId: 1, dir: 1, limit: 60 },
    { s0: 1000, s1: 2000, wayId: 2, dir: 1, limit: null, lc: lcB, rk: 'a' },
    { s0: 2000, s1: 3000, wayId: 3, dir: 1, limit: 60 },
    { s0: 3000, s1: 3500, wayId: 4, dir: -1, limit: null, lc: lcA, rk: 'b', against: true },
  ];
  const profile = limitProfile([{ window: W, pieces }]);
  const est = estimateProfile(profile, []);
  const rows = limitRows(profile, {}, est);
  assert.deepEqual(rows.map((r) => [r.s, r.value, Boolean(r.estimate)]), [[0, 60, false], [1000, 50, true], [2000, 60, false]]);
  const e = rows[1];
  assert.equal(e.title, 'Giới hạn theo luật (ước tính): 50 km/h');
  assert.equal(e.say, null);
  assert.equal(e.art, null);
  assert.equal(e.kind, 'legal');
  assert.equal(e.key, 'w2:legal:1');
  assert.match(e.note, /ước tính/);
  assert.deepEqual(limitRows(profile, { legalLimit: false }, est).map((r) => r.s), [0], 'tắt: như bản cũ');
  assert.deepEqual(limitRows(profile, {}).map((r) => r.s), [0], 'không có est: như bản cũ');
  assert.deepEqual(limitRows(profile, { signSpeed: false }, est), [], 'tắt nhóm "Biển tốc độ"');
  const mw = limitRows(limitProfile([{ window: W, pieces: [{ s0: 0, s1: 2000, wayId: 9, dir: 1, limit: null, lc: { mw: true, max: 120 }, rk: 'm' }] }]), {}, [
    { n: null, max: 120, mw: true },
  ]);
  assert.equal(mw[0].title, 'Cao tốc: theo biển, tối đa 120 km/h');
  assert.equal(mw[0].value, null);
});

test('summarize và thẻ tuyến: khoảng "theo luật (ước tính)" chỉ tính số phủ ít nhất 300 m', () => {
  const pieces = [
    { s0: 0, s1: 1000, wayId: 1, dir: 1, limit: null, lc: lcB, rk: 'a' },
    { s0: 1000, s1: 1000 + LIMIT_MIN_SPAN - 1, wayId: 2, dir: 1, limit: null, lc: lcA, rk: 'b' },
    { s0: 1299, s1: 2000, wayId: 3, dir: 1, limit: null, lc: null, rk: 'c' },
  ];
  const profile = limitProfile([{ window: W, pieces }]);
  const est = estimateProfile(profile, []);
  const sum = summarize([], profile, { evaluated: 2000, total: 2000, est });
  assert.deepEqual([sum.estMin, sum.estMax], [50, 50], '60 chỉ phủ 299 m');
  assert.equal(sum.estCoverage, 1299 / 2000);
  assert.equal(sum.estMotorway, false);
  const off = summarize([], profile, { evaluated: 2000, total: 2000, est, legal: false });
  assert.deepEqual([off.estMin, off.estMax, off.estCoverage, off.estMotorway], [null, null, 0, false]);
  const base = { cameras: 0, signs: 12, limitMin: null, limitMax: null, missing: 0, scanned: 1, estMin: 50, estMax: 60 };
  assert.equal(summaryText(base), 'Trên tuyến: 12 biển · giới hạn 50–60 km/h theo luật (ước tính)');
  assert.equal(summaryText({ ...base, cameras: 3, limitMin: 40, limitMax: 80 }), 'Trên tuyến: 3 camera · 12 biển · giới hạn 40–80 km/h · 50–60 km/h theo luật (ước tính)');
  assert.equal(summaryText({ ...base, estMax: 50 }), 'Trên tuyến: 12 biển · giới hạn 50 km/h theo luật (ước tính)');
  assert.equal(summaryText({ ...base, estMin: null, estMax: null }), 'Trên tuyến: 12 biển');
});

// ---- carbridge.js ----

test('boundState: estLimit, estMotorway, estOver chặt chẽ như phía Android', () => {
  assert.equal(boundState({ estLimit: 49.6 }).estLimit, 50);
  for (const bad of [4, 201, '50', {}, [], NaN, Infinity, true, null]) assert.equal(boundState({ estLimit: bad }).estLimit, null, String(bad));
  assert.equal(boundState({ limit: 60, estLimit: 50 }).estLimit, null, 'có giới hạn thật thì không có ước tính');
  assert.equal(boundState({ estOver: true }).estOver, false, 'cần estLimit');
  assert.equal(boundState({ estLimit: 50, estOver: true, overSpeed: true }).estOver, false, 'không cùng lúc với overSpeed');
  assert.equal(boundState({ estLimit: 50, estOver: 'true' }).estOver, false);
  assert.equal(boundState({ estLimit: 50, estOver: true }).estOver, true);
  assert.equal(boundState({ estMotorway: true }).estMotorway, false);
  assert.equal(boundState({ estLimit: 120, estMotorway: true }).estMotorway, true);
  assert.equal(boundState({ limit: 60, estLimit: 120, estMotorway: true, estOver: true }).estMotorway, false);
  const body = boundState({ speed: 72, estLimit: 50, estOver: true, route: Array.from({ length: 400 }, (_, i) => [10 + i * 1e-4, 106]) });
  const { json } = encodeState(body, Date.now());
  assert.ok(json.length <= LIMITS.messageChars);
  const msg = JSON.parse(json);
  assert.deepEqual([msg.estLimit, msg.estMotorway, msg.estOver, msg.limit, msg.overSpeed], [50, false, true, null, false]);
});

// ---- Cài đặt, giao diện, service worker ----

test('cài đặt: bật mặc định, xe máy mặc định là xe mô tô; có công tắc và hộp chọn trong Cài đặt', () => {
  assert.equal(DEFAULT_SETTINGS.legalLimit, true);
  assert.equal(DEFAULT_SETTINGS.motoKind, 'motorcycle');
  const html = read('index.html');
  assert.match(html, /id="optLegalLimit"/);
  assert.match(html, /<option value="motorcycle">/);
  assert.match(html, /<option value="moped">/);
  assert.match(html, /Giới hạn theo luật \(ước tính\)/);
  assert.match(html, /Thông tư 38\/2024\/TT-BGTVT \(hiệu lực từ 01\/01\/2025\)/);
});

test('giao diện: chữ ước tính chỉ qua textContent; không đọc thành tiếng; service worker v16 có js/legalspeed.js', () => {
  const main = read('js/main.js');
  const lines = main.split('\n');
  for (const l of lines) {
    if (!/voice\.speak\(/.test(l)) continue;
    assert.doesNotMatch(l, /\best\b|estimate|ước tính|legal/i, l.trim());
  }
  // Không có innerHTML ở các dòng của tính năng.
  for (const l of lines.filter((x) => /estimate|rs-est|limitSrc|est-over|est-near/.test(x))) assert.doesNotMatch(l, /innerHTML|html:/, l.trim());
  assert.match(read('sw.js'), /const VERSION = 'v16';/);
  assert.match(read('sw.js'), /'js\/legalspeed\.js',/);
  assert.match(read('js/appupdate.js'), /export const SHELL_VERSION = 'v16';/);
  // Module thuần: không DOM, không mạng, không lưu trữ.
  const mod = read('js/legalspeed.js');
  assert.doesNotMatch(mod, /\b(document|window|fetch|localStorage|indexedDB|XMLHttpRequest|https?:\/\/)\b/);
});
