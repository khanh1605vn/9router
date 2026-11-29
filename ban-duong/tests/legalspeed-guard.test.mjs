// Chốt chặn của "Giới hạn theo luật (ước tính)" trên dữ liệu thật (tests/fixtures/routescan-hcm.json, Overpass, Quận 1
// và 3, TP. Hồ Chí Minh): giới hạn thật của bản đồ luôn thắng, tắt tính năng thì y như bản v15, ước tính không bao giờ
// đọc hay kêu bíp, bộ máy biển báo không đổi. tests/fixtures/legalspeed-v15.json là ảnh chụp kết quả của mã v15
// (tests/fixtures/make-legalspeed-v15.mjs, chạy trước khi thêm tính năng).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cumulativeDistances, pointAtDistance } from '../js/geo.js';
import { CACHE_VERSION, cellKey, cellOf, parseOverpass, RoadData } from '../js/roaddata.js';
import { mapItems, roadLimit, routeWindowItems, SignEngine } from '../js/signengine.js';
import { SIGN_CATEGORIES } from '../js/signs.js';
import { SpeedMonitor } from '../js/alerts.js';
import { estimateFor } from '../js/legalspeed.js';
import { estimateProfile, limitRows, RouteEvaluator, summarize, summaryText } from '../js/routescan.js';
import { driveAlong } from './fixtures.mjs';

const FX = JSON.parse(readFileSync(new URL('./fixtures/routescan-hcm.json', import.meta.url), 'utf8'));
const V15 = JSON.parse(readFileSync(new URL('./fixtures/legalspeed-v15.json', import.meta.url), 'utf8'));
const ALL_ON = Object.fromEntries(SIGN_CATEGORIES.map((c) => [c.setting, true]));
const at = (h, m = 0) => new Date(2026, 10, 25, h, m);
const makeRoute = (coords, duration = 600) => ({ coords, cum: cumulativeDistances(coords), duration });
const ROUTES = { route: makeRoute(FX.route.coords), routeTurn: makeRoute(FX.routeTurn.coords) };
const KEY = cellKey(...cellOf(FX.route.coords[0]));
const parsed = () => ({ key: KEY, v: CACHE_VERSION, t: Date.now(), ...parseOverpass(FX.overpass) });
const REC = parsed();
const RAW_WAYS = new Map(FX.overpass.elements.filter((e) => e.type === 'way').map((e) => [e.id, e]));
const ON = { on: true, motoKind: 'motorcycle', zone: null };
const V15_KEYS = ['limit', 'source', 'level', 'sound', 'announce'];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

function roadsWith(rec) {
  const roads = new RoadData({ cache: { get: async () => null, put: async () => true } });
  roads.setCell(rec.key, rec);
  return roads;
}

/** Bỏ mọi trường của tính năng khỏi bản ghi (như bản ghi v15 lưu trên máy). */
function stripLegal(rec) {
  return { ...rec, ways: rec.ways.map(({ e, ln, dc, z, ...w }) => w) };
}

test('dữ liệu thật: có đường được ước tính, có đường không (giới hạn thật hay thẻ maxspeed khác)', () => {
  const withE = REC.ways.filter((w) => w.e === 1);
  assert.ok(withE.length > 100, `${withE.length}`);
  assert.ok(REC.ways.length - withE.length >= 68, 'mọi đường có maxspeed số đều không có e');
  assert.equal(REC.ways.filter((w) => w.z === 'u').length, 2, 'hai đường maxspeed:type=VN:urban');
});

test('chốt 1: đường có giới hạn thật → SpeedMonitor dùng giới hạn đó, không bao giờ có ước tính (3 giờ, 2 loại xe, 3 chiều)', () => {
  let checked = 0;
  for (const when of [at(3), at(12), at(22, 30)]) {
    for (const vehicle of ['car', 'moto']) {
      for (const dir of [-1, 0, 1]) {
        for (const way of REC.ways) {
          const real = roadLimit(way, vehicle, dir, when);
          if (real == null) continue;
          const mon = new SpeedMonitor();
          const fix = { coord: [way.g[0], way.g[1]], speed: 30, time: 1_000_000 };
          mon.update(fix, { way, dir }, { vehicle, now: when, legal: ON });
          const sp = mon.update({ ...fix, time: 1_001_000 }, { way, dir }, { vehicle, now: when, legal: ON });
          assert.equal(sp.limit, real);
          assert.equal(sp.source, 'road');
          assert.equal(sp.est, null);
          assert.equal(sp.estLevel, 'ok');
          checked++;
        }
      }
    }
  }
  assert.ok(checked > 300, `${checked}`);
});

test('chốt 2: đường có bất kỳ thẻ maxspeed* nào (trừ dạng khu VN:urban/VN:rural) → không có e, không có ước tính', () => {
  let n = 0;
  for (const way of REC.ways) {
    const raw = RAW_WAYS.get(way.id);
    const keys = Object.keys(raw.tags).filter((k) => /^maxspeed(:|$)/.test(k));
    const zoneOnly = keys.every((k) => (k === 'maxspeed' || k === 'maxspeed:type') && /^VN:(urban|rural)$/i.test(raw.tags[k]));
    if (!keys.length || zoneOnly) continue;
    n++;
    assert.equal(way.e, undefined, `w${way.id}`);
    for (const v of ['car', 'moto']) assert.equal(estimateFor(way, v), null);
  }
  assert.ok(n >= 68, `${n}`);
});

/** Lái dọc tuyến qua SpeedMonitor bằng RoadData.matchWay thật. */
function drive(route, kmh, legal, { vehicle = 'car', customMax = 0, camera = null } = {}) {
  const roads = roadsWith(REC);
  const mon = new SpeedMonitor();
  return driveAlong(route, kmh / 3.6).map((fix) => {
    const match = roads.matchWay(fix, '', { vehicle });
    const opts = { vehicle, tolerance: 3, customMax, hasData: true, camera, now: at(10) };
    if (legal !== undefined) opts.legal = legal;
    return mon.update(fix, match, opts);
  });
}

test('chốt 3: tắt tính năng (không truyền, on=false, null) và bật đều cho đúng limit, source, level, sound, announce', () => {
  for (const route of Object.values(ROUTES)) {
    for (const vehicle of ['car', 'moto']) {
      for (const kmh of [40, 70, 100]) {
        const base = drive(route, kmh, undefined, { vehicle });
        const off = drive(route, kmh, { on: false, motoKind: 'motorcycle', zone: null }, { vehicle });
        const none = drive(route, kmh, null, { vehicle });
        const on = drive(route, kmh, ON, { vehicle });
        assert.equal(base.length, on.length);
        base.forEach((b, i) => {
          const want = pick(b, V15_KEYS);
          assert.deepEqual(pick(off[i], V15_KEYS), want);
          assert.deepEqual(pick(none[i], V15_KEYS), want);
          assert.deepEqual(pick(on[i], V15_KEYS), want, `bước ${i}, ${kmh} km/h`);
          assert.equal(b.est, null);
          assert.equal(off[i].est, null);
          assert.equal(none[i].est, null);
          if (on[i].est) assert.equal(on[i].limit, null, 'ước tính chỉ khi không có giới hạn thật');
        });
        if (route === ROUTES.route) assert.ok(on.some((x) => x.est), 'tuyến thẳng có đoạn chỉ có ước tính');
      }
    }
  }
});

test('chốt 4: chạy 100 km/h trên đoạn chỉ có ước tính: không đọc, không bíp, không báo giới hạn; chỉ estLevel', () => {
  // Đường đầu tiên trên tuyến chỉ có ước tính: cho xe chạy 120 lần định vị (120 giây) trên đó.
  const roads = roadsWith(REC);
  const fixes = driveAlong(ROUTES.route, 10);
  let way = null;
  let start = null;
  for (const fix of fixes) {
    const m = roads.matchWay(fix, '', { vehicle: 'car' });
    if (m && m.way.e === 1 && roadLimit(m.way, 'car', m.dir, at(10)) == null) {
      way = m;
      start = fix;
      break;
    }
  }
  assert.ok(way, 'có đường chỉ có ước tính');
  const mon = new SpeedMonitor();
  const out = [];
  for (let k = 0; k < 120; k++) {
    const fix = { ...start, speed: 100 / 3.6, time: 1_000_000 + k * 1000 };
    out.push(mon.update(fix, way, { vehicle: 'car', tolerance: 3, hasData: true, now: at(10), legal: ON }));
  }
  for (const sp of out) {
    assert.equal(sp.sound, null);
    assert.equal(sp.announce, null);
    assert.equal(sp.level, 'ok');
    assert.equal(sp.limit, null);
    assert.ok(sp.est);
  }
  assert.ok(out.every((sp) => sp.estLevel === 'over'));
  assert.equal(mon.overSince, 0);
  assert.equal(mon.lastVoice, 0);
  assert.equal(mon.lastBeep, 0);
  // Gần mức ước tính (trong khoảng cho phép): 'near'.
  const near = mon.update({ ...start, speed: (out[0].est.n + 2) / 3.6, time: 2_000_000 }, way, { vehicle: 'car', tolerance: 3, now: at(10), legal: ON });
  assert.equal(near.estLevel, 'near');
});

test('chốt 5: camera và tốc độ tối đa tự đặt luôn thắng ước tính; camera không bao giờ so với ước tính', () => {
  const way = { id: 1, e: 1, h: 'secondary', n: 'Thử', o: 0, c: null, m: null, g: [106.7, 10.77, 106.71, 10.77] };
  const fix = { coord: [106.7, 10.77], speed: 55 / 3.6, time: 1_000_000 };
  const run = (opts) => {
    const mon = new SpeedMonitor();
    return mon.update(fix, { way, dir: 1 }, { vehicle: 'car', legal: ON, ...opts });
  };
  const est = run({});
  assert.deepEqual([est.limit, est.est.n, est.estLevel], [null, 50, 'over']);
  const cam = run({ camera: 60 });
  assert.deepEqual([cam.limit, cam.source, cam.est], [60, 'camera', null], 'camera 60 trên đường ước tính 50: giữ 60');
  const custom = run({ customMax: 70 });
  assert.deepEqual([custom.limit, custom.source, custom.est], [70, 'custom', null]);
  const real = { ...way, e: undefined, c: 60 };
  const mon = new SpeedMonitor();
  const both = mon.update(fix, { way: real, dir: 1 }, { vehicle: 'car', camera: 40, legal: ON });
  assert.deepEqual([both.limit, both.source, both.est], [40, 'camera', null], 'camera 40 trên đường 60: như v15');
});

test('chốt 6: bộ máy biển báo không đổi khi bỏ các trường mới; không có mục ước tính, không câu đọc "ước tính"', () => {
  for (const [name, route] of Object.entries(ROUTES)) {
    for (const vehicle of ['car', 'moto']) {
      const runEngine = (rec) => {
        const roads = roadsWith(rec);
        const eng = new SignEngine();
        const out = [];
        driveAlong(route, 10).forEach((fix, k) => {
          const s = k * 10;
          const { index } = pointAtDistance(route.coords, route.cum, s);
          const r = eng.update(fix, roads, ALL_ON, { vehicle, nav: { route, seg: index, s }, now: at(10) });
          out.push({
            say: r.say,
            fired: r.fired.map((it) => [it.key, it.kind, it.value]),
            map: eng.lastCorridor ? mapItems(eng.lastCorridor, roads, { vehicle, now: at(10) }).map((it) => [it.key, it.kind, it.value]) : null,
          });
        });
        return out;
      };
      const withFields = runEngine(REC);
      const without = runEngine(stripLegal(REC));
      assert.deepEqual(withFields, without, `${name} ${vehicle}`);
      for (const step of withFields) {
        assert.ok(!step.fired.some(([, kind]) => kind === 'legal'));
        assert.ok(!(step.say || '').includes('ước tính'));
      }
      const w1 = routeWindowItems(route, roadsWith(REC), 0, { length: 3000, vehicle, settings: ALL_ON, now: at(10) });
      const w2 = routeWindowItems(route, roadsWith(stripLegal(REC)), 0, { length: 3000, vehicle, settings: ALL_ON, now: at(10) });
      assert.deepEqual(w1.items, w2.items);
      assert.deepEqual(w1.pieces.map((p) => p.limit), w2.pieces.map((p) => p.limit));
      assert.ok(w2.pieces.every((p) => p.lc === null), 'bản ghi cũ: không có ô của bảng');
      assert.ok(w1.pieces.some((p) => p.lc), 'bản ghi mới: có ô của bảng');
    }
  }
});

test('chốt 7: danh sách mục dọc tuyến không phụ thuộc phần lấy biển khu đông dân cư', () => {
  for (const route of Object.values(ROUTES)) {
    for (const vehicle of ['car', 'moto']) {
      const on = routeWindowItems(route, roadsWith(REC), 0, { length: 3000, vehicle, settings: { ...ALL_ON, signSpeed: true }, now: at(10) });
      const off = routeWindowItems(route, roadsWith(REC), 0, { length: 3000, vehicle, settings: { ...ALL_ON, signSpeed: false }, now: at(10) });
      assert.deepEqual(off.items, on.items.filter((it) => it.cat !== 'speed'));
      assert.deepEqual(off.zones, on.zones);
    }
  }
});

test('chốt 8: hồ sơ tốc độ trên tuyến: tắt tính năng thì y như ảnh chụp v15; mục có giới hạn thật không có ước tính', async () => {
  for (const name of Object.keys(ROUTES)) {
    for (const vehicle of ['car', 'moto']) {
      const snap = V15[`${name}:${vehicle}`];
      for (const settings of [{ ...ALL_ON, legalLimit: false }, ALL_ON]) {
        const map = new Map([[KEY, REC]]);
        const cache = { get: async (k) => map.get(k) || null, put: async () => true };
        const ev = new RouteEvaluator({ roads: new RoadData({ maxCells: 12, cache }), readCell: cache.get, yieldFn: async () => {} });
        let res = null;
        ev.onEvent = (e) => {
          if (e.t === 'result') res = e.results.a;
        };
        ev.setRoutes(1, [{ id: 'a', route: ROUTES[name], primary: true }], { vehicle, settings, departAt: at(10).getTime() });
        await ev.idle();
        const label = `${name} ${vehicle} legal=${settings.legalLimit !== false}`;
        // Sáu ô đầu của hồ sơ giống hệt v15; hai ô mới chỉ là thông tin thêm.
        assert.deepEqual(res.profile.map((e) => e.slice(0, 6)), snap.profile, label);
        assert.equal(res.est.length, res.profile.length);
        res.profile.forEach((e, i) => {
          if (e[2] != null) assert.equal(res.est[i], null, `${label}: mục ${i} có giới hạn thật`);
        });
        assert.deepEqual(estimateProfile(res.profile, res.zones), res.est);
        // limitRows / summarize / summaryText khi tắt: như v15.
        assert.deepEqual(limitRows(res.profile, { ...ALL_ON, legalLimit: false }, res.est), snap.limitRows, label);
        const sumOff = summarize(snap.items, res.profile, { ...res, legal: false });
        assert.deepEqual(pick(sumOff, Object.keys(snap.summary)), snap.summary, label);
        assert.deepEqual([sumOff.estMin, sumOff.estMax, sumOff.estCoverage, sumOff.estMotorway], [null, null, 0, false]);
        assert.equal(summaryText(sumOff, {}), snap.text, label);
        if (settings.legalLimit === false) {
          assert.deepEqual(res.items, snap.items, label);
        } else {
          // Bật: mọi dòng không phải dòng giới hạn y như v15; dòng ước tính có chữ "theo luật (ước tính)", không câu đọc.
          assert.deepEqual(res.items.filter((r) => !r.profile), snap.items.filter((r) => !r.profile), label);
          for (const r of res.items.filter((x) => x.estimate)) {
            assert.equal(r.say, null);
            assert.match(r.title, /^Giới hạn theo luật \(ước tính\): \d+ km\/h$|^Cao tốc: theo biển, tối đa 120 km\/h$/);
            assert.equal(r.art, null);
          }
        }
      }
    }
  }
});
