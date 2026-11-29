// Kiểm thử "Biển báo trên tuyến" (js/routescan.js, js/routescanctl.js, phần thêm của js/roaddata.js và signengine.js).
// Dữ liệu thật: tests/fixtures/routescan-hcm.json là phần cắt của một câu trả lời Overpass thật (Quận 1 và 3, TP. Hồ Chí
// Minh) cùng hai tuyến ô tô dựng trên chính các đường đó. Các điểm camera, biển thêm vào trong từng kiểm thử là điểm giả
// lập đặt trên hình học thật, có ghi rõ ở chỗ dùng.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bearing, cumulativeDistances, destination, distance, nearestOnLine, pointAtDistance } from '../js/geo.js';
import { CACHE_VERSION, CELL, cellKey, cellOf, downloadCell, OVERPASS_ENDPOINTS, parseOverpass, pruneKeys, RoadData, STORE_MAX_AGE } from '../js/roaddata.js';
import { mapItems, routeWindowItems, SignEngine } from '../js/signengine.js';
import { SIGN_CATEGORIES } from '../js/signs.js';
import {
  codeLine,
  CORRIDOR_BUFFER,
  limitAt,
  limitProfile,
  limitRows,
  mergeRouteItems,
  OWN_MARGIN,
  REPEAT_GAP,
  routeCells,
  RouteEvaluator,
  routeWindows,
  SAME_KIND_GAP,
  STEP,
  summarize,
  summaryText,
  WINDOW,
} from '../js/routescan.js';
import {
  AHEAD_M,
  BACKOFF_FIRST,
  CELL_RETRY,
  CELL_TRIES,
  cardLine,
  combineRows,
  DAY_CELLS_MAX,
  FAIL_PAUSE,
  LocalBackend,
  PREVIEW_CELLS,
  PREVIEW_SHARE,
  RETIME_DRIFT,
  RETIME_GAP,
  ROUTE_CELLS_MAX,
  routePoints,
  RouteScanner,
  SCAN_GAP,
  sourceText,
} from '../js/routescanctl.js';
import { driveAlong } from './fixtures.mjs';

const FX = JSON.parse(readFileSync(new URL('./fixtures/routescan-hcm.json', import.meta.url), 'utf8'));
const ALL_ON = Object.fromEntries(SIGN_CATEGORIES.map((c) => [c.setting, true]));
const at = (h, m = 0) => new Date(2026, 10, 25, h, m); // thứ Tư 25/11/2026, giờ của máy (luật theo giờ đọc giờ máy)

const makeRoute = (coords, duration = 600) => ({ coords, cum: cumulativeDistances(coords), duration });
const ROUTE = makeRoute(FX.route.coords); // thẳng theo Nguyễn Thị Minh Khai (chiều Đông Bắc) ~2,7 km
const ROUTE_TURN = makeRoute(FX.routeTurn.coords); // Nguyễn Thị Minh Khai rồi rẽ trái vào Cách Mạng Tháng Tám
const KEY = cellKey(...cellOf(FX.route.coords[0]));

function recordOf(overpass, t = Date.now()) {
  return { key: KEY, v: CACHE_VERSION, t, ...parseOverpass(overpass) };
}
const REC = recordOf(FX.overpass);

function memCache(records = []) {
  const map = new Map(records.map((r) => [r.key, r]));
  return {
    map,
    get: async (k) => map.get(k) || null,
    put: async (r) => {
      map.set(r.key, r);
      return true;
    },
  };
}

/** Xét cả tuyến trên dữ liệu đã lưu (không mạng), như worker làm → kết quả summaryOf của tuyến 'a'. */
async function evaluate(route, rec, { vehicle = 'car', settings = ALL_ON, departAt = at(10).getTime(), cache = memCache([rec]) } = {}) {
  const ev = new RouteEvaluator({ roads: new RoadData({ maxCells: 12, cache }), readCell: cache.get, yieldFn: async () => {} });
  let res = null;
  const needs = [];
  ev.onEvent = (e) => {
    if (e.t === 'result') res = e.results.a;
    if (e.t === 'need') needs.push(...e.cells);
  };
  ev.setRoutes(1, [{ id: 'a', route, primary: true }], { vehicle, settings, departAt });
  await ev.idle();
  return { res, needs, ev };
}

/**
 * Lái thử dọc tuyến bằng bộ máy biển báo thật (SignEngine.update khi dẫn đường), mỗi 10 m; gom mọi mục bản đồ mà hành
 * lang của bộ máy có trong tầm báo (≤ 200 m, bộ máy báo trước 100–200 m) → Map khoá → { s tuyệt đối, … }.
 */
function liveItems(route, rec, { vehicle = 'car', now = at(10) } = {}) {
  const roads = new RoadData({ cache: memCache() });
  roads.setCell(rec.key, rec);
  const eng = new SignEngine();
  const seen = new Map();
  const speed = 10;
  const fixes = driveAlong(route, speed);
  fixes.forEach((fix, k) => {
    const s = k * speed;
    const { index } = pointAtDistance(route.coords, route.cum, s);
    eng.update(fix, roads, ALL_ON, { vehicle, nav: { route, seg: index, s }, now });
    const corr = eng.lastCorridor;
    if (!corr) return;
    for (const it of mapItems(corr, roads, { vehicle, now })) {
      if (it.distance > 200) continue;
      if (!seen.has(it.key)) seen.set(it.key, { ...it, s: s + it.distance });
    }
  });
  return seen;
}

/**
 * So sánh với bộ máy lúc lái: mọi mục bộ máy báo đều có trong danh sách tuyến ở cùng chỗ (≤ 5 m), trừ hai trường hợp
 * có chủ ý: mục cùng biển, cùng nút giao trong 80 m được gộp thành một dòng; chỗ đổi giới hạn tốc độ chỉ hiện khi khác
 * giới hạn đã biết trước đó (bộ máy lúc lái đọc lại sau quãng không có dữ liệu). Không có mục thừa.
 */
function assertParity(live, res, label) {
  const rows = res.items;
  for (const [key, it] of live) {
    const hit = rows.find((r) => r.key === key && Math.abs(r.s - it.s) <= 5);
    if (hit) continue;
    const merged = rows.find((r) => r.dup === it.dup && !r.profile && Math.abs(r.s - it.s) <= SAME_KIND_GAP);
    if (merged && merged.n > 1) continue;
    if (/^speed:/.test(it.kind)) {
      // Cùng trị số với giới hạn đã biết gần nhất trước đó (sau một quãng chưa có dữ liệu): không là chỗ đổi.
      const before = res.profile.filter((e) => e[1] <= it.s + 1 && e[2] != null).pop();
      const prevKnown = res.profile.filter((e) => e[1] <= it.s - 1 && e[2] != null).pop();
      if (prevKnown && prevKnown[2] === it.value && before) continue;
    }
    assert.fail(`${label}: bộ máy lúc lái có ${key} (${it.kind}) ở ${Math.round(it.s)} m mà danh sách tuyến không có`);
  }
  for (const r of rows) {
    if (r.profile) {
      // Dòng giới hạn: là giới hạn đầu tiên đã biết, hoặc đúng một chỗ đổi mà bộ máy lúc lái cũng báo.
      const first = rows.find((x) => x.profile) === r;
      assert.ok(first || live.has(r.key), `${label}: dòng giới hạn thừa ${r.key} ở ${Math.round(r.s)} m`);
      continue;
    }
    assert.ok(live.has(r.key), `${label}: danh sách tuyến có mục thừa ${r.key} (${r.kind}) ở ${Math.round(r.s)} m`);
  }
}

// ---------------------------------------------------------------------------------------------
// Ô dữ liệu và các đoạn xét
// ---------------------------------------------------------------------------------------------

/** Đường thẳng từ p theo hướng brg dài len (m), đỉnh mỗi step m. */
function line(p, brg, len, step = 250) {
  const out = [p];
  for (let d = step; d <= len; d += step) out.push(destination(p, brg, d));
  return out;
}

test('routeCells: ô theo thứ tự tuyến chạm tới, không trùng, dải 200 m hai bên', () => {
  // Giữa một hàng ô (vĩ độ 10.785, ô 10.77–10.80): đi về hướng Đông 12 km.
  const r = makeRoute(line([106.605, 10.785], 90, 12000));
  const cells = routeCells(r);
  const keys = cells.map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length, 'không trùng');
  assert.ok(cells.every((c, i) => i === 0 || c.sFirst >= cells[i - 1].sFirst), 'theo thứ tự sFirst');
  assert.ok(cells.every((c) => c.cy === 359), 'cách mép hàng ô hơn 200 m: không lấy hàng bên cạnh');
  assert.deepEqual(cells.map((c) => c.cx), [3553, 3554, 3555, 3556, 3557], 'đủ các ô tuyến đi qua');
  assert.ok(cells[0].sFirst === 0 && cells.at(-1).sLast > 11900);
  // Đi sát mép trên của hàng ô (cách 100 m): lấy cả hàng bên trên.
  const edge = makeRoute(line([106.605, 10.8 - 100 / 111320], 90, 6000));
  const rows = new Set(routeCells(edge).map((c) => c.cy));
  assert.deepEqual([...rows].sort(), [359, 360]);
  // Buffer 0: chỉ ô tuyến thật sự đi qua.
  assert.ok(routeCells(edge, { buffer: 0 }).every((c) => c.cy === 359));
});

test('routeCells: tuyến dài quanh co chỉ thêm ít ô so với đúng các ô tuyến đi qua', () => {
  const coords = [[105.8, 21.0]];
  for (let k = 0; k < 120; k++) coords.push(destination(coords.at(-1), 20 + 50 * Math.sin(k / 7), 2500));
  const r = makeRoute(coords);
  const total = r.cum.at(-1);
  assert.ok(total > 290e3);
  const bare = routeCells(r, { buffer: 0 }).length;
  const buffered = routeCells(r).length;
  assert.ok(buffered >= bare);
  assert.ok(buffered / bare <= 1.3, `${buffered} ô so với ${bare}`);
  assert.ok(buffered < 260, `${buffered} ô cho ${Math.round(total / 1000)} km`);
});

test('routeWindows: đoạn 1500 m, bước 1300 m (bội số 20 m), phần riêng nối liền không chồng nhau', () => {
  assert.equal(WINDOW % 20, 0);
  assert.equal(STEP % 20, 0);
  assert.equal(WINDOW - STEP, 2 * OWN_MARGIN);
  const r = makeRoute(line([106.605, 10.785], 90, 10000));
  const total = r.cum.at(-1);
  const ws = routeWindows(r);
  assert.equal(ws[0].s0, 0);
  ws.forEach((w, i) => {
    assert.equal(w.s0, i * STEP);
    assert.equal(w.s1, Math.min(total, w.s0 + WINDOW));
    if (i) {
      assert.equal(w.ownStart, ws[i - 1].ownEnd, 'phần riêng nối liền');
      assert.equal(ws[i - 1].s1 - w.s0, WINDOW - STEP, 'chồng 200 m');
    }
    assert.ok(w.needs.length >= 1);
  });
  assert.equal(ws.at(-1).s1, total);
  assert.equal(ws.at(-1).ownEnd, Infinity);
  // Mọi ô routeCells đều nằm trong needs của ít nhất một đoạn.
  const needed = new Set(ws.flatMap((w) => w.needs));
  for (const c of routeCells(r)) assert.ok(needed.has(c.key), c.key);
});

// ---------------------------------------------------------------------------------------------
// Cùng kết quả với bộ máy lúc lái (dữ liệu thật)
// ---------------------------------------------------------------------------------------------

test('dữ liệu thật: danh sách tuyến khớp bộ máy biển báo lúc dẫn đường (ô tô, xe máy, hai giờ khác nhau)', async () => {
  for (const vehicle of ['car', 'moto']) {
    for (const hour of [7, 10]) {
      for (const [name, route] of [['thẳng', ROUTE], ['rẽ trái', ROUTE_TURN]]) {
        const label = `${name} ${vehicle} ${hour}h`;
        // So với bộ máy lúc lái khi tắt "Giới hạn theo luật (ước tính)": ước tính không phải mục của bộ máy biển báo.
        const { res } = await evaluate(route, REC, { vehicle, departAt: at(hour).getTime(), settings: { ...ALL_ON, legalLimit: false } });
        // Bật tính năng: mọi dòng không phải dòng giới hạn vẫn y như vậy.
        const { res: on } = await evaluate(route, REC, { vehicle, departAt: at(hour).getTime() });
        assert.deepEqual(on.items.filter((r) => !r.profile), res.items.filter((r) => !r.profile), label);
        assert.ok(!res.items.some((r) => r.estimate), label);
        assert.equal(res.missing, 0, label);
        assert.ok(Math.abs(res.evaluated - route.cum.at(-1)) < 1, label);
        assert.ok(res.done, label);
        const live = liveItems(route, REC, { vehicle, now: at(hour) });
        assert.ok(live.size >= 8, `${label}: bộ máy lúc lái có ${live.size} mục`);
        assertParity(live, res, label);
        // Theo thứ tự trên tuyến.
        assert.ok(res.items.every((r, i) => i === 0 || r.s >= res.items[i - 1].s), label);
      }
    }
  }
});

test('dữ liệu thật: tuyến thẳng có đèn tín hiệu, cấm rẽ ở nút giao tuyến đi qua và giới hạn 50–60 km/h', async () => {
  const { res } = await evaluate(ROUTE, REC);
  const titles = res.items.map((r) => r.title);
  assert.ok(titles.filter((t) => t === 'Đèn tín hiệu giao thông').length >= 8);
  const ban = res.items.find((r) => r.key === 'r106.6895211,10.7736195');
  assert.ok(ban, 'cấm rẽ trái và quay đầu (06:00–22:00) ở nút Cách Mạng Tháng Tám, chiều tuyến đi tới');
  assert.match(ban.title, /^Cấm rẽ trái và quay đầu xe/);
  assert.equal(ban.turnAgainst, false, 'tuyến đi thẳng: không đi vào chỗ cấm');
  assert.equal(ban.group, 'prohibit');
  const sum = summarize(res.items, res.profile, res);
  assert.equal(sum.limitMin, 50);
  assert.equal(sum.limitMax, 60);
  assert.ok(sum.limitCoverage > 0.2 && sum.limitCoverage < 0.9, String(sum.limitCoverage));
  assert.equal(sum.cameras, 0, 'dữ liệu thật không có camera nào ở đây');
  assert.equal(summaryText(sum).startsWith('Trên tuyến: '), true);
  assert.ok(!summaryText(sum).includes('camera'), 'không ghi "0 camera"');
});

test('cấm rẽ: chỉ ở nút giao mà tuyến tới bằng đúng đường "from"; tuyến rẽ đúng chỗ cấm thì được đánh dấu', async () => {
  // Các quan hệ cấm rẽ có trong dữ liệu mà đường "from" là chiều bên kia hay đường cắt ngang: không bao giờ có dòng.
  const fromOther = REC.restr.filter((r) => ['r16206558', 'r16216196', 'r3096616', 'r14973679'].includes(r.id));
  assert.equal(fromOther.length, 4);
  const straight = await evaluate(ROUTE, REC, { departAt: at(7).getTime() });
  const turn = await evaluate(ROUTE_TURN, REC, { departAt: at(7).getTime() });
  for (const { res } of [straight, turn]) {
    for (const r of fromOther) {
      const k = `r${r.via[0].toFixed(7)},${r.via[1].toFixed(7)}`;
      assert.ok(!res.items.some((x) => x.key === k), `${r.id}: không phải đường tuyến đi tới`);
    }
  }
  const banStraight = straight.res.items.find((r) => r.key === 'r106.6895211,10.7736195');
  const banTurn = turn.res.items.find((r) => r.key === 'r106.6895211,10.7736195');
  assert.equal(banStraight.turnAgainst, false);
  assert.equal(banTurn.turnAgainst, true, 'tuyến rẽ trái vào Cách Mạng Tháng Tám lúc 7 giờ: đúng chỗ cấm 06:00–22:00');
  // 23 giờ: lệnh cấm theo giờ hết hiệu lực, không còn dòng nào.
  const night = await evaluate(ROUTE_TURN, REC, { departAt: at(23).getTime() });
  assert.ok(!night.res.items.some((r) => r.key === 'r106.6895211,10.7736195'));
});

test('luật theo giờ xét theo giờ dự kiến tới đoạn đó; riêng ô tô, không áp cho xe máy', async () => {
  // Cấm quay đầu 06:00–09:00 (trừ xe máy) ở ~2,45 km.
  const KEYU = 'r106.7035437,10.7886056';
  const morning = await evaluate(ROUTE, REC, { departAt: at(7).getTime() });
  assert.ok(morning.res.items.some((r) => r.key === KEYU && r.title === 'Cấm quay đầu xe'));
  const late = await evaluate(ROUTE, REC, { departAt: at(10).getTime() });
  assert.ok(!late.res.items.some((r) => r.key === KEYU));
  const moto = await evaluate(ROUTE, REC, { vehicle: 'moto', departAt: at(7).getTime() });
  assert.ok(!moto.res.items.some((r) => r.key === KEYU), 'except=motorcycle');
  // Khởi hành 8:50, tuyến 2,7 km đi mất 30 phút: tới chỗ đó sau 9:00 nên không còn cấm.
  const slow = await evaluate({ ...ROUTE, duration: 1800 }, REC, { departAt: at(8, 50).getTime() });
  assert.ok(!slow.res.items.some((r) => r.key === KEYU));
});

// ---------------------------------------------------------------------------------------------
// Chiều đi: biển và camera của chiều bên kia không được liệt kê
// ---------------------------------------------------------------------------------------------

const NTMK = 'Nguyễn Thị Minh Khai';
/** Đỉnh giữa của một đoạn Nguyễn Thị Minh Khai theo chiều Đông Bắc mà tuyến đi qua, và đường chiều Tây Nam song song. */
function carriageways() {
  const ways = REC.ways.filter((w) => w.n === NTMK && w.o === 1);
  const brg = (w) => bearing([w.g[0], w.g[1]], [w.g[w.g.length - 2], w.g[w.g.length - 1]]);
  // Đỉnh chỉ thuộc một đường (không phải nút giao): bộ đọc dữ liệu biết hướng vẽ đường ở đó (forward/backward).
  const owners = (x, y) => REC.ways.filter((w) => w.g.some((v, i) => i % 2 === 0 && v === x && w.g[i + 1] === y)).length;
  // Đoạn đường đôi gần nút Đinh Tiên Hoàng: 1173862243 chiều Đông Bắc (tuyến đi), 1173862241 chiều Tây Nam.
  const ne = ways.find((w) => w.id === 1173862243);
  let k = 2;
  while (k + 2 < ne.g.length && owners(ne.g[k], ne.g[k + 1]) !== 1) k += 2;
  const mid = [ne.g[k], ne.g[k + 1]];
  let best = null;
  for (const w of ways) {
    if (Math.abs(((brg(w) - 222 + 540) % 360) - 180) > 20) continue; // chiều Tây Nam
    for (let i = 2; i + 2 < w.g.length; i += 2) {
      // Cách nhau từ 16 m: bộ đọc dữ liệu gộp các camera trong 15 m (roaddata.js dedupeNear) nên chọn hai đỉnh xa hơn.
      const d = distance(mid, [w.g[i], w.g[i + 1]]);
      if (d >= 16 && owners(w.g[i], w.g[i + 1]) === 1 && (!best || d < best.d)) best = { d, coord: [w.g[i], w.g[i + 1]], way: w };
    }
  }
  return { mid, wb: bearing([ne.g[k - 2], ne.g[k - 1]], mid), opposite: best };
}

test('camera: chiều bên kia của đường đôi và camera của đường cắt ngang không có trong danh sách; gộp nguồn theo thứ tự', async () => {
  const { mid, wb, opposite } = carriageways();
  assert.ok(opposite.d >= 16, `hai camera cách nhau ${opposite.d} m`);
  const lateral = nearestOnLine(opposite.coord, ROUTE.coords).dist;
  assert.ok(lateral > 5 && lateral < 15, `chiều bên kia cách tuyến ${lateral} m: trong 40 m, phải lọc theo hướng`);
  // Camera giả lập, đặt trên đỉnh thật của hai chiều đường đôi; đi qua parseOverpass như dữ liệu Overpass.
  const synthetic = {
    ...FX.overpass,
    elements: [
      ...FX.overpass.elements,
      { type: 'node', id: 9100000001, lat: mid[1], lon: mid[0], tags: { highway: 'speed_camera', direction: 'forward', maxspeed: '60' } },
      { type: 'node', id: 9100000002, lat: opposite.coord[1], lon: opposite.coord[0], tags: { highway: 'speed_camera', direction: 'forward' } },
    ],
  };
  const rec = recordOf(synthetic);
  const fwd = rec.points.find((p) => p.id === 'n9100000001');
  const back = rec.points.find((p) => p.id === 'n9100000002');
  assert.ok(fwd && back && Number.isFinite(fwd.wb) && Number.isFinite(back.wb), 'bộ đọc dữ liệu biết hướng vẽ đường');
  const near = destination(mid, wb, 15);
  const hit = nearestOnLine(mid, ROUTE.coords);
  const sMid = ROUTE.cum[hit.index] + hit.t * (ROUTE.cum[hit.index + 1] - ROUTE.cum[hit.index]);
  const onRoute = (ds) => pointAtDistance(ROUTE.coords, ROUTE.cum, sMid + ds).point;
  const cross = { id: 'n9100000003', kind: 'camera', sub: 'speed', coord: onRoute(-120), dir: String(Math.round((wb + 90) % 360)) };
  const noDir = { id: 'n9100000004', kind: 'camera', sub: 'traffic', coord: onRoute(-250) };
  const community = { id: 'c:cam1', kind: 'camera', sub: 'speed', src: 'community', coord: near, info: { title: 'Camera bắn tốc độ (dữ liệu cộng đồng)', icon: 'camera' }, item: { type: 'camera-speed' } };
  const own = { id: 'r1', kind: 'report', type: 'camspeed', coord: destination(mid, wb, 8), direction: Math.round(wb) };
  // Điểm cộng đồng không ghi hướng, ngay cạnh camera chiều bên kia: camera chiều bên kia không được che nó.
  const shadowed = { id: 'c:cam2', kind: 'camera', sub: 'redlight', src: 'community', coord: destination(opposite.coord, wb, 5), info: { title: 'Camera phạt vượt đèn đỏ (dữ liệu cộng đồng)', icon: 'camera' }, item: { type: 'camera-red' } };
  const backRed = { ...back, id: 'n9100000005', sub: 'redlight' };
  const rows = routePoints(ROUTE, [fwd, back, cross, noDir, community, own, shadowed, backRed], {});
  const ids = rows.map((r) => r.pointId);
  assert.ok(ids.includes('n9100000001'), 'camera đúng chiều');
  assert.ok(!ids.includes('n9100000002') && !ids.includes('n9100000005'), 'camera chiều bên kia');
  assert.ok(!ids.includes('n9100000003'), 'camera trục vuông góc (đường cắt ngang)');
  assert.ok(ids.includes('n9100000004'), 'camera không ghi hướng vẫn có');
  assert.ok(ids.includes('c:cam2'), 'lọc hướng trước khi gộp: camera chiều bên kia không che điểm cộng đồng');
  const main = rows.find((r) => r.pointId === 'n9100000001');
  assert.equal(main.source, 'osm');
  assert.deepEqual(main.also.sort(), ['community', 'report']);
  assert.equal(sourceText(main), 'bản đồ · cộng đồng · tự đánh dấu');
  assert.equal(rows.filter((r) => r.sub === 'speed').length, 1, 'bản đồ, cộng đồng, tự đánh dấu: một dòng');
  assert.match(main.title, /Camera bắn tốc độ · giới hạn 60 km\/h/);
  // Theo thứ tự, ở đúng chỗ trên tuyến.
  assert.ok(rows.every((r, i) => i === 0 || r.s >= rows[i - 1].s));
  // Tắt "Camera giao thông": không còn camera nào.
  assert.equal(routePoints(ROUTE, [fwd, noDir, community], { settings: { alertCamera: false } }).length, 0);
});

test('biển đứng riêng: biển của chiều bên kia đường đôi không có; biển bên phải chiều đi có (cả bộ máy lúc lái)', async () => {
  const { mid, wb, opposite } = carriageways();
  const right = destination(mid, wb + 90, 6);
  const farSide = destination(opposite.coord, wb + 270, 4); // bên phải của chiều Tây Nam
  const synthetic = {
    ...FX.overpass,
    elements: [
      ...FX.overpass.elements,
      { type: 'node', id: 9200000001, lat: right[1], lon: right[0], tags: { traffic_sign: 'VN:W.227' } },
      { type: 'node', id: 9200000002, lat: farSide[1], lon: farSide[0], tags: { traffic_sign: 'VN:P.102' } },
    ],
  };
  const rec = recordOf(synthetic);
  const { res } = await evaluate(ROUTE, rec);
  assert.ok(res.items.some((r) => r.key.startsWith('n9200000001:') && r.title === 'Công trường'), 'biển W.227 bên phải chiều đi');
  assert.ok(!res.items.some((r) => r.key.startsWith('n9200000002:')), 'biển "cấm đi ngược chiều" của chiều bên kia');
  const live = liveItems(ROUTE, rec);
  assert.ok([...live.keys()].some((k) => k.startsWith('n9200000001:')));
  assert.ok(![...live.keys()].some((k) => k.startsWith('n9200000002:')));
});

// ---------------------------------------------------------------------------------------------
// Gộp, hồ sơ tốc độ, tóm tắt
// ---------------------------------------------------------------------------------------------

const W = (i, s0, s1, last = false) => ({ i, s0, s1, ownStart: i === 0 ? 0 : s0 + OWN_MARGIN, ownEnd: last ? Infinity : s0 + STEP + OWN_MARGIN });
const item = (key, s, extra = {}) => ({ key, kind: 'signals', code: null, dup: 'signals|', junction: null, derived: true, title: 'Đèn tín hiệu giao thông', s, ...extra });

test('gộp: một mục thấy ở hai đoạn chồng nhau là một; tuyến vòng lại qua cùng chỗ là hai lần', () => {
  const w0 = W(0, 0, 1500);
  const w1 = W(1, 1300, 2800, true);
  // Mục ở 1350 m (phần chồng nhau): đoạn 0 sở hữu (ownEnd 1400), đoạn 1 bỏ.
  const out = mergeRouteItems([
    { window: w0, items: [item('a', 1350)] },
    { window: w1, items: [item('a', 1350), item('b', 2000)] },
  ]);
  assert.deepEqual(out.map((r) => [r.key, r.s]), [['a', 1350], ['b', 2000]]);
  // Cùng khoá xa hơn REPEAT_GAP: hai lần đi qua.
  const loop = mergeRouteItems([{ window: W(0, 0, 3000, true), items: [item('x', 100, { dup: 'x|' }), item('x', 100 + REPEAT_GAP + 50, { dup: 'x|' })] }]);
  assert.equal(loop.length, 2);
});

test('gộp: cùng biển, cùng nút giao trong 80 m là một dòng (giữ biển thật); khác nút giao thì không', () => {
  const w = W(0, 0, 1500, true);
  const rows = mergeRouteItems([
    {
      window: w,
      items: [
        item('l1', 100, { junction: 'J1' }),
        item('l2', 150, { junction: 'J1' }),
        item('l3', 170, { junction: 'J2' }),
        item('p1', 400, { kind: 'sign:P.127', code: 'P.127', value: 50, dup: 'P.127|50', derived: false, junction: null }),
        item('w5', 420, { kind: 'speed:50', code: 'P.127', value: 50, dup: 'P.127|50', derived: true, junction: null }),
      ],
    },
  ]);
  const keys = rows.map((r) => r.key);
  assert.deepEqual(keys, ['l1', 'l3', 'p1'], 'chỗ đổi tốc độ của từng đoạn bị bỏ (tính lại theo hồ sơ)');
  assert.equal(rows[0].n, 2);
  assert.equal(rows[1].n, 1);
  // Biển thật thay mục suy ra khi gộp.
  const pair = mergeRouteItems([{ window: w, items: [item('d', 100, { junction: 'J' }), item('real', 130, { junction: 'J', derived: false, key: 'real' })] }]);
  assert.equal(pair.length, 1);
  assert.equal(pair[0].key, 'real');
  assert.equal(pair[0].derived, false);
  assert.equal(pair[0].n, 2);
});

test('hồ sơ tốc độ: quãng chưa có dữ liệu không làm đọc lại cùng số; khoảng giới hạn bỏ số phủ dưới 300 m', () => {
  const w = W(0, 0, 5000, true);
  const pieces = [
    { s0: 0, s1: 1000, wayId: 1, dir: 1, limit: 60 },
    { s0: 1000, s1: 1500, wayId: 2, dir: 1, limit: null },
    { s0: 1500, s1: 2500, wayId: 3, dir: 1, limit: 60 },
    { s0: 2500, s1: 2550, wayId: 4, dir: 1, limit: 40 }, // nhánh nối 50 m
    { s0: 2550, s1: 4000, wayId: 5, dir: -1, limit: 80 },
    { s0: 4000, s1: 5000, wayId: null, dir: 0, limit: null },
  ];
  const profile = limitProfile([{ window: w, pieces }]);
  assert.equal(profile.length, 6);
  const rows = limitRows(profile, ALL_ON);
  assert.deepEqual(rows.map((r) => [r.s, r.value]), [[0, 60], [2500, 40], [2550, 80]]);
  assert.equal(rows[2].key, 'w5:speed:80:-1', 'cùng khoá với bộ máy lúc lái');
  assert.equal(limitAt(profile, 1200), null);
  assert.equal(limitAt(profile, 3000), 80);
  assert.deepEqual(limitRows(profile, { signSpeed: false }), [], 'tắt nhóm "Biển tốc độ"');
  const sum = summarize(rows.map((r) => ({ ...r, group: 'limit' })), profile, { evaluated: 5000, total: 5000 });
  assert.equal(sum.limitMin, 60, '40 km/h chỉ phủ 50 m');
  assert.equal(sum.limitMax, 80);
  assert.equal(sum.limitCoverage, 3500 / 5000);
  assert.equal(sum.signs, 0, 'dòng giới hạn tính từ hồ sơ không đếm là biển');
});

test('chữ trên thẻ tuyến: không ghi "0 camera", một giới hạn, đang quét, chưa có dữ liệu, tạm dừng', () => {
  const base = { cameras: 0, signs: 12, limitMin: 40, limitMax: 80, missing: 0, scanned: 1 };
  assert.equal(summaryText({ ...base, cameras: 3 }), 'Trên tuyến: 3 camera · 12 biển · giới hạn 40–80 km/h');
  assert.equal(summaryText(base), 'Trên tuyến: 12 biển · giới hạn 40–80 km/h');
  assert.equal(summaryText({ ...base, limitMin: 60, limitMax: 60 }), 'Trên tuyến: 12 biển · giới hạn 60 km/h');
  assert.equal(summaryText({ ...base, limitMin: null, limitMax: null }), 'Trên tuyến: 12 biển');
  assert.equal(summaryText({ ...base, cameras: 1, signs: 5 }, { scanning: true, progress: 0.4 }), 'Trên tuyến: 1 camera · 5 biển · giới hạn 40–80 km/h · đang quét 40%');
  assert.equal(summaryText({ cameras: 0, signs: 0, limitMin: null }, { scanning: true, progress: 0.1 }), 'Đang kiểm tra biển báo trên tuyến… 10%');
  assert.equal(summaryText({ ...base, missing: 0.3 }), 'Trên tuyến: 12 biển · giới hạn 40–80 km/h · chưa có dữ liệu 30% tuyến');
  assert.equal(summaryText(base, { paused: true }), 'Trên tuyến: 12 biển · giới hạn 40–80 km/h · tạm dừng kiểm tra');
  assert.equal(summaryText({ cameras: 0, signs: 0, limitMin: null, missing: 0 }), 'Trên tuyến: chưa có biển hay camera nào trong dữ liệu');
});

test('dòng mã biển: biển thật, mục tương đương, không có mã', () => {
  assert.equal(codeLine({ code: 'P.103a', kind: 'sign:P.103a', derived: false }), 'Biển P.103a theo QCVN 41:2024');
  assert.equal(codeLine({ code: 'W.206', kind: 'roundabout', derived: true }), 'Tương ứng biển W.206 theo QCVN 41:2024');
  assert.equal(codeLine({ code: 'W.239', kind: 'signals:x', derived: false }), 'Tương ứng biển W.239 theo QCVN 41:2024');
  assert.equal(codeLine({ code: null }), null);
});

test('gộp điểm cộng đồng là biển với biển cùng loại của bản đồ trong 80 m', () => {
  const signs = [{ key: 'w1:speed:60:1', s: 500, dup: 'P.127|60', title: 'Tốc độ tối đa 60 km/h', group: 'limit', profile: true }];
  const pts = [
    { key: 'p:c:1:540', s: 540, code: 'P.127', value: 60, source: 'community', group: 'community', countAsSign: true, also: [] },
    { key: 'p:c:2:900', s: 900, code: 'P.127', value: 60, source: 'community', group: 'community', countAsSign: true, also: [] },
  ];
  const rows = combineRows(signs, pts);
  assert.equal(rows.length, 2);
  assert.equal(sourceText(rows[0]), 'bản đồ · cộng đồng');
  assert.equal(rows[1].key, 'p:c:2:900');
});

// ---------------------------------------------------------------------------------------------
// RoadData: giữ chỗ, đọc lại bộ đệm, không làm rơi ô quanh xe
// ---------------------------------------------------------------------------------------------

const emptyCell = (key, t = Date.now(), v = CACHE_VERSION) => ({ key, v, t, base: null, ways: [], points: [], feats: [], restr: [] });
const okResponse = (json) => ({ ok: true, status: 200, text: async () => JSON.stringify(json) });

test('downloadCell: đếm cỡ câu trả lời, xoay máy chủ từ máy chủ đã chọn, hỏng hết thì ném lỗi', async () => {
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    if (urls.length === 1) return { ok: false, status: 504 };
    return okResponse(FX.overpass);
  };
  const r = await downloadCell(3556, 359, { fetch, start: 1 });
  assert.deepEqual(urls, [OVERPASS_ENDPOINTS[1], OVERPASS_ENDPOINTS[2]]);
  assert.equal(r.index, 2);
  assert.equal(r.bytes, JSON.stringify(FX.overpass).length);
  assert.equal(r.record.key, '3556:359');
  assert.equal(r.record.v, CACHE_VERSION);
  await assert.rejects(downloadCell(3556, 359, { fetch: async () => ({ ok: false, status: 429 }) }));
  // Bản đang có có đường mà bản mới không có đường nào: không nhận, thử máy chủ khác.
  await assert.rejects(downloadCell(3556, 359, { fetch: async () => okResponse({ elements: [] }), prev: () => REC }));
});

test('RoadData: ô đã giữ chỗ (reserve) thì lượt tải quanh xe không hỏi lại; xong thì nhả chỗ', async () => {
  let calls = 0;
  // Chỉ đếm truy vấn của chính ô đã giữ chỗ (ensureAround còn xin các ô bên cạnh).
  const mine = (opts) => decodeURIComponent(opts.body).includes('[bbox:10.77000,106.68000,');
  const roads = new RoadData({ cache: memCache(), fetchImpl: async (url, opts) => (mine(opts) && calls++, okResponse(FX.overpass)) });
  let release;
  const job = new Promise((r) => (release = r));
  assert.equal(roads.reserve(KEY, job), true);
  assert.equal(roads.reserve(KEY, job), false, 'không giữ chỗ hai lần');
  roads.ensureAround(FX.route.coords[0]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 0, 'không gửi truy vấn thứ hai cho cùng ô');
  assert.equal(roads.pending.size, 1);
  release();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(roads.pending.size, 0);
});

test('RoadData: ô tải cho tuyến không làm rơi ô quanh xe; ô đang có thì được thay bản mới tại chỗ', async () => {
  const cache = memCache();
  const roads = new RoadData({ cache, fetchImpl: async () => okResponse(FX.overpass) });
  for (let i = 0; i < 16; i++) roads.setCell(`${3500 + i}:300`, emptyCell(`${3500 + i}:300`));
  const before = [...roads.cells.keys()];
  const r = await roads.scanCell(3556, 359);
  assert.equal(r.ok, true);
  assert.deepEqual([...roads.cells.keys()], before, 'không ô quanh xe nào bị bỏ');
  assert.ok(cache.map.has('3556:359'), 'đã lưu vào bộ đệm trên máy');
  // Ô đang có trong bộ nhớ: thay bản mới, số ô không đổi.
  roads.setCell('3556:359', emptyCell('3556:359', Date.now() - 8 * 864e5));
  roads.forget('3500:300');
  await roads.scanCell(3556, 359);
  assert.ok(roads.cells.get('3556:359').ways.length > 100);
  assert.equal(roads.cells.size, 16);
  // adoptStored: ô không có trong bộ nhớ chỉ quên lần đọc bộ đệm trước (lần sau đọc bộ đệm, không tải lại).
  roads.cacheChecked.add('1:1');
  assert.equal(await roads.adoptStored('1:1'), false);
  assert.ok(!roads.cacheChecked.has('1:1'));
  assert.ok(!roads.cells.has('1:1'));
});

test('RoadData: maxCells, touch giữ ô đang cần, onStored báo khi ô tải xong đã ghi vào bộ đệm', async () => {
  const roads = new RoadData({ maxCells: 3, cache: memCache(), fetchImpl: async () => okResponse(FX.overpass) });
  for (const k of ['a', 'b', 'c']) roads.setCell(k, emptyCell(k));
  roads.touch(['a']);
  roads.setCell('d', emptyCell('d'));
  assert.deepEqual([...roads.cells.keys()].sort(), ['a', 'c', 'd'], 'b cũ nhất bị bỏ, a vừa được dùng');
  const stored = [];
  roads.onStored((k) => stored.push(k));
  roads.ensureAround(FX.route.coords[0]);
  for (let i = 0; i < 20 && !stored.includes(KEY); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(stored.includes(KEY), JSON.stringify(stored));
});

// ---------------------------------------------------------------------------------------------
// Bộ quét: từng ô một, nhường lượt tải quanh xe, giới hạn, lùi dần, huỷ, mất mạng
// ---------------------------------------------------------------------------------------------

function fakeClock(start = at(10).getTime()) {
  let now = start;
  let timers = [];
  let seq = 0;
  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { id: ++seq, at: now + Math.max(0, ms), fn };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id) => {
      timers = timers.filter((t) => t.id !== id);
    },
    async advance(ms) {
      const end = now + ms;
      await flush();
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers[0];
        if (!t || t.at > end) break;
        timers.shift();
        now = t.at;
        t.fn();
        await flush();
      }
      now = end;
      await flush();
    },
    flush,
  };
}

class FakeBackend {
  constructor() {
    this.listener = () => {};
    this.calls = [];
    this.inflight = 0;
    this.maxInflight = 0;
    this.outcome = () => ({ ok: true, index: 0, bytes: 1000 });
    this.gen = null;
    this.held = null;
  }
  onEvent(fn) {
    this.listener = fn;
  }
  setRoutes(gen) {
    this.gen = gen;
  }
  fetch(gen, cell) {
    this.calls.push(cell.key);
    this.inflight++;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    const done = () => {
      this.inflight--;
      return this.outcome(cell);
    };
    if (this.hold) return new Promise((r) => (this.held = () => r(done())));
    return Promise.resolve().then(done);
  }
  stored() {}
  depart(gen, departAt, fromS) {
    (this.departs ||= []).push({ gen, departAt, fromS });
  }
  cancel() {}
  need(cells) {
    this.listener({ t: 'need', gen: this.gen, cells });
  }
}

const cellsAlong = (n, state = 'missing', spacing = 3000) =>
  Array.from({ length: n }, (_, i) => ({ key: `${3000 + i}:500`, cx: 3000 + i, cy: 500, sFirst: i * spacing, sLast: i * spacing + spacing, state }));

function scannerWith({ online = () => true, storage = null, enabled = () => true, saveData = () => false, visible } = {}) {
  const clock = fakeClock();
  const backend = new FakeBackend();
  const roads = new RoadData({ cache: memCache(), fetchImpl: async () => okResponse({ elements: [] }) });
  const sc = new RouteScanner({
    roads,
    backend,
    online,
    enabled,
    saveData,
    ...(visible ? { visible } : {}),
    storage,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { clock, backend, roads, sc };
}

test('bộ quét: từng ô một, nghỉ 3 giây giữa hai truy vấn, chỉ ô thiếu hoặc quá cũ', async () => {
  const { clock, backend, sc } = scannerWith();
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need([...cellsAlong(3, 'missing'), { ...cellsAlong(4)[3], state: 'stale' }, { key: 'f:1', cx: 1, cy: 1, sFirst: 1, sLast: 2, state: 'fresh' }, { key: 'g:1', cx: 1, cy: 2, sFirst: 1, sLast: 2, state: 'aging' }]);
  await clock.flush();
  assert.equal(backend.calls.length, 1);
  await clock.advance(SCAN_GAP - 10);
  assert.equal(backend.calls.length, 1, 'chưa hết thời gian nghỉ');
  await clock.advance(20);
  assert.equal(backend.calls.length, 2);
  await clock.advance(10 * SCAN_GAP);
  assert.deepEqual(backend.calls, ['3000:500', '3001:500', '3002:500', '3003:500'], 'theo thứ tự tuyến; bỏ ô còn mới và ô chỉ cần làm mới ngầm');
  assert.equal(backend.maxInflight, 1, 'không bao giờ hai truy vấn cùng lúc');
});

test('bộ quét: nhường lượt tải quanh xe đang chạy, giữ chỗ trong hàng pending của RoadData', async () => {
  const { clock, backend, roads, sc } = scannerWith();
  let liveDone;
  roads.pending.set('live:1', new Promise((r) => (liveDone = r)));
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cellsAlong(2));
  await clock.advance(5000);
  assert.equal(backend.calls.length, 0, 'lượt tải quanh xe đang chạy');
  assert.equal(sc.snapshot().status, 'waiting');
  roads.pending.delete('live:1');
  liveDone();
  backend.hold = true;
  await clock.advance(2000);
  assert.equal(backend.calls.length, 1);
  assert.ok(roads.pending.has('3000:500'), 'ô đang tải nằm trong pending: lượt quanh xe biết và còn một chỗ cho ô mới');
  backend.held();
  await clock.flush();
  assert.ok(!roads.pending.has('3000:500'));
});

test('bộ quét: máy chủ hỏng thì lùi dần 60 s, 120 s…; 3 ô hỏng liền thì tạm dừng; tốt lại thì tiếp', async () => {
  const { clock, backend, sc } = scannerWith();
  backend.outcome = () => ({ ok: false, index: 0, bytes: 0 });
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cellsAlong(5));
  await clock.flush();
  assert.equal(backend.calls.length, 1);
  await clock.advance(BACKOFF_FIRST - 100);
  assert.equal(backend.calls.length, 1);
  await clock.advance(200);
  assert.equal(backend.calls.length, 2, 'thử lại sau 60 s');
  await clock.advance(2 * BACKOFF_FIRST - 200);
  assert.equal(backend.calls.length, 2);
  await clock.advance(400);
  assert.equal(backend.calls.length, 3, 'rồi sau 120 s');
  assert.equal(sc.snapshot().status, 'paused', `sau ${FAIL_PAUSE} lần hỏng`);
  backend.outcome = () => ({ ok: true, index: 1, bytes: 10 });
  await clock.advance(4 * BACKOFF_FIRST + 100);
  assert.equal(backend.calls.length, 4);
  assert.equal(backend.calls[3], '3000:500', 'thử lại đúng ô chưa tải được');
  await clock.advance(SCAN_GAP + 10);
  assert.equal(backend.calls.length, 5, 'tốt lại: bỏ lùi');
  assert.notEqual(sc.snapshot().status, 'paused');
});

test('bộ quét: huỷ thì bỏ hàng chờ và bỏ kết quả của tuyến cũ', async () => {
  const { clock, backend, sc } = scannerWith();
  const gen = sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cellsAlong(5));
  await clock.flush();
  assert.equal(backend.calls.length, 1);
  sc.cancel();
  backend.listener({ t: 'result', gen, results: { a: { items: [{ key: 'x' }], done: true } }, points: [] });
  backend.listener({ t: 'need', gen, cells: cellsAlong(3) });
  await clock.advance(10 * SCAN_GAP);
  assert.equal(backend.calls.length, 1, 'không tải gì thêm');
  assert.deepEqual(sc.snapshot().results, {});
  // Tuyến mới: chỉ nhận kết quả của lượt mới.
  sc.start([{ id: 'b', route: ROUTE }], { primaryId: 'b' });
  backend.listener({ t: 'result', gen, results: { b: { items: [], done: true } }, points: [] });
  assert.deepEqual(sc.snapshot().results, {});
});

test('bộ quét: tối đa 40 ô khi mới xem tuyến, tải tiếp khi bấm "Bắt đầu" nhưng chỉ trong 40 km phía trước xe', async () => {
  const { clock, backend, sc } = scannerWith();
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cellsAlong(60, 'missing', 2000));
  await clock.advance(60 * SCAN_GAP);
  assert.equal(backend.calls.length, PREVIEW_CELLS);
  assert.equal(sc.snapshot().status, 'capped');
  sc.depart(clock.now());
  sc.progress(10000);
  await clock.advance(60 * SCAN_GAP);
  // Ô 40..59 có sFirst 80–118 km: chỉ ô có sFirst ≤ 10 km + 40 km được tải.
  const extra = backend.calls.slice(PREVIEW_CELLS);
  assert.ok(extra.length === 0, `xe ở 10 km: các ô còn lại ở xa hơn ${AHEAD_M / 1000} km, ${extra.join(',')}`);
  sc.progress(70000);
  await clock.advance(60 * SCAN_GAP);
  assert.equal(backend.calls.length, 56, 'xe ở 70 km: tới 110 km phía trước');
  sc.progress(80000);
  await clock.advance(60 * SCAN_GAP);
  assert.equal(backend.calls.length, 60);
});

test('bộ quét: tối đa 200 ô mỗi chuyến (kể cả tìm lại đường) và 400 ô mỗi ngày trên máy', async () => {
  const { clock, backend, sc } = scannerWith();
  sc.start([{ id: 'nav', route: ROUTE }], { primaryId: 'nav', mode: 'nav' });
  backend.need(cellsAlong(150, 'missing', 10));
  await clock.advance(200 * SCAN_GAP);
  assert.equal(backend.calls.length, 150);
  sc.start([{ id: 'nav', route: ROUTE }], { primaryId: 'nav', mode: 'nav', keepBudget: true }); // tìm lại đường
  backend.need(cellsAlong(150, 'missing', 10).map((c) => ({ ...c, key: `x${c.key}` })));
  await clock.advance(200 * SCAN_GAP);
  assert.equal(backend.calls.length, ROUTE_CELLS_MAX);
  assert.equal(sc.snapshot().status, 'capped');

  const day = new Map([['banduong:routescan-day', JSON.stringify({ day: '2026-11-25', n: DAY_CELLS_MAX - 1, bytes: 0 })]]);
  const storage = { getItem: (k) => day.get(k) ?? null, setItem: (k, v) => day.set(k, v) };
  const t = scannerWith({ storage });
  t.sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  t.backend.need(cellsAlong(5));
  await t.clock.advance(10 * SCAN_GAP);
  assert.equal(t.backend.calls.length, 1, 'còn đúng một ô của hôm nay');
  assert.equal(t.sc.snapshot().status, 'capped');
  assert.equal(JSON.parse(day.get('banduong:routescan-day')).n, DAY_CELLS_MAX);
});

test('bộ quét: mất mạng, trang ẩn hay tắt cài đặt thì không tải gì; có mạng lại thì tải tiếp', async () => {
  let online = false;
  const { clock, backend, sc } = scannerWith({ online: () => online });
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cellsAlong(3));
  await clock.advance(10 * SCAN_GAP);
  assert.equal(backend.calls.length, 0);
  assert.equal(sc.snapshot().status, 'offline');
  online = true;
  sc.wake();
  await clock.flush();
  assert.equal(backend.calls.length, 1);
  let on = false;
  const off = scannerWith({ enabled: () => on });
  off.sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  off.backend.need(cellsAlong(3));
  await off.clock.advance(10 * SCAN_GAP);
  assert.equal(off.backend.calls.length, 0);
  assert.equal(off.sc.snapshot().status, 'off');
  on = true;
  off.sc.wake();
  await off.clock.flush();
  assert.equal(off.backend.calls.length, 1);
});

test('bộ quét thật (LocalBackend): ô thiếu và ô quá cũ được tải, ô còn mới và ô quá 6 giờ thì không', async () => {
  // Tuyến thẳng qua bốn ô, mỗi ô một tình trạng bản ghi khác nhau.
  const r = makeRoute(line([106.625, 10.785], 90, 3 * CELL * 109000, 500));
  const cells = routeCells(r);
  assert.equal(cells.length, 4);
  const now = at(10).getTime();
  const cache = memCache([
    emptyCell(cells[1].key, now - 8 * 864e5), // quá 7 ngày
    emptyCell(cells[2].key, now - 7 * 3600e3), // quá 6 giờ: lượt quanh xe tự làm mới khi tới gần
    emptyCell(cells[3].key, now - 60e3),
  ]);
  const fetched = [];
  const roads = new RoadData({
    cache,
    fetchImpl: async (url, opts) => {
      fetched.push(decodeURIComponent(opts.body));
      return okResponse({ osm3s: { timestamp_osm_base: '2026-11-25T00:00:00Z' }, elements: [] });
    },
  });
  const clock = fakeClock(now);
  const backend = new LocalBackend({ roads, cache, yieldFn: async () => {} });
  backend.evaluator.now = clock.now;
  const sc = new RouteScanner({ roads, backend, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  sc.start([{ id: 'a', route: r }], { primaryId: 'a', departAt: now });
  for (let i = 0; i < 20; i++) await clock.advance(SCAN_GAP);
  assert.equal(fetched.length, 2);
  const bbox = (c) => `[bbox:${(c.cy * CELL).toFixed(5)},${(c.cx * CELL).toFixed(5)}`;
  assert.ok(fetched[0].includes(bbox(cells[0])));
  assert.ok(fetched[1].includes(bbox(cells[1])));
  const res = sc.snapshot().results.a;
  assert.equal(res.missing, 0, 'mọi đoạn đều đã có dữ liệu');
  assert.ok(res.done);
  assert.equal(sc.snapshot().status, 'done');
});

test('mất mạng: xét được cả tuyến từ dữ liệu đã lưu, không tải gì; ô chưa có thì báo "chưa có dữ liệu"', async () => {
  const cache = memCache([REC]);
  let calls = 0;
  const roads = new RoadData({ cache, fetchImpl: async () => (calls++, okResponse(FX.overpass)) });
  const backend = new LocalBackend({ roads, cache, yieldFn: async () => {} });
  const clock = fakeClock();
  const sc = new RouteScanner({ roads, backend, online: () => false, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a', settings: ALL_ON, departAt: at(10).getTime() });
  for (let i = 0; i < 10; i++) await clock.advance(1000);
  const snap = sc.snapshot();
  assert.equal(calls, 0);
  assert.ok(snap.results.a.done);
  assert.equal(snap.results.a.missing, 0);
  const rows = combineRows(snap.results.a.items, routePoints(ROUTE, snap.points, {}));
  assert.ok(rows.length >= 15);
  assert.match(cardLine(snap, 'a', rows), /^Trên tuyến: \d+ biển · giới hạn 50–60 km\/h · 60 km\/h theo luật \(ước tính\)$/);
  assert.match(cardLine(snap, 'a', rows, { legal: false }), /^Trên tuyến: \d+ biển · giới hạn 50–60 km\/h$/);
  // Tuyến kéo dài sang ô chưa từng tải (phía Bắc): phần đó chưa có dữ liệu, không có mục nào ở đó.
  const longer = makeRoute([...FX.route.coords, ...line(FX.route.coords.at(-1), 0, 4000).slice(1)]);
  sc.start([{ id: 'b', route: longer }], { primaryId: 'b', settings: ALL_ON });
  for (let i = 0; i < 10; i++) await clock.advance(1000);
  const res = sc.snapshot().results.b;
  assert.ok(res.missing > 2000, String(res.missing));
  assert.equal(sc.snapshot().status, 'offline');
  assert.ok(!res.items.some((r) => r.s > ROUTE.cum.at(-1) + 200), 'không đoán gì cho phần chưa có dữ liệu');
  assert.match(cardLine(sc.snapshot(), 'b', res.items), /chưa có dữ liệu \d+% tuyến$/);
  assert.equal(calls, 0);
});

test('tuyến khác (không chọn) chỉ dùng dữ liệu đã có, được xét sau tuyến đang chọn', async () => {
  const cache = memCache([REC]);
  const ev = new RouteEvaluator({ roads: new RoadData({ maxCells: 12, cache }), readCell: cache.get, yieldFn: async () => {} });
  const needs = [];
  const order = [];
  ev.onEvent = (e) => {
    if (e.t === 'need') needs.push(...e.cells.map((c) => c.key));
    if (e.t === 'result') order.push(Object.entries(e.results).map(([id, r]) => `${id}:${Math.round(r.evaluated)}`).join(' '));
  };
  const far = makeRoute(line([106.9, 10.95], 90, 5000));
  ev.setRoutes(1, [{ id: 'alt', route: far }, { id: 'main', route: ROUTE, primary: true }], { settings: ALL_ON });
  await ev.idle();
  assert.deepEqual(needs, [KEY], 'chỉ tuyến chính xin tải');
  assert.ok(order[0].startsWith('main:'), 'tuyến chính được xét trước');
});

test('routeWindowItems: hành lang dài cho đúng các đoạn đường như hành lang lúc lái', () => {
  const roads = new RoadData({ cache: memCache() });
  roads.setCell(KEY, REC);
  const { pieces } = routeWindowItems(ROUTE, roads, 0, { length: 1500 });
  assert.ok(pieces.length > 10);
  assert.ok(pieces.every((p) => p.dir === 1 || p.wayId == null), 'đi đúng chiều vẽ của các đường một chiều');
  assert.ok(pieces.every((p, i) => i === 0 || Math.abs(p.s0 - pieces[i - 1].s1) < 1e-6), 'liền nhau');
  assert.deepEqual(routeWindowItems(ROUTE, roads, 0, { length: 1500 }), routeWindowItems(ROUTE, roads, 0, { length: 1500 }));
  // Hành lang 320 m mặc định của bộ máy không đổi.
  const short = routeWindowItems(ROUTE, roads, 0, {});
  assert.ok(short.pieces.at(-1).s1 <= 320 + 1e-6);
  assert.equal(CORRIDOR_BUFFER, 200);
});

// ---------------------------------------------------------------------------------------------
// Sửa sau rà soát: đổi phiên, tuyến đi qua cùng chỗ nhiều lần, giờ dự kiến từng chỗ, ô hỏng, bộ nhớ đầy
// ---------------------------------------------------------------------------------------------

test('đổi phiên (Bắt đầu, chọn thẻ khác): camera của ô đã có trong bộ nhớ vẫn còn, ô thiếu hay cũ vẫn được báo để tải', async () => {
  // Camera giả lập trên đỉnh thứ 5 của tuyến thật (như routescan-worker.js: một RoadData sống suốt đời worker).
  const v = FX.route.coords[5];
  const rec = recordOf({ ...FX.overpass, elements: [...FX.overpass.elements, { type: 'node', id: 9300000001, lat: v[1], lon: v[0], tags: { highway: 'speed_camera' } }] });
  const now = at(10).getTime();
  const r = makeRoute([...FX.route.coords, ...line(FX.route.coords.at(-1), 0, 8000).slice(1)]); // kéo sang hai ô chưa có
  const stale = (k) => ({ ...rec, key: k, t: now - 8 * 864e5 }); // ô quá 7 ngày, vẫn dùng được
  const cells = routeCells(r);
  const others = cells.filter((c) => c.key !== KEY);
  assert.ok(others.length >= 2, String(others.length));
  const staleKey = others[0].key;
  const missingKey = others.at(-1).key;
  const cache = memCache([rec, stale(staleKey)]);
  const ev = new RouteEvaluator({ roads: new RoadData({ maxCells: 24, cache }), readCell: cache.get, now: () => now, yieldFn: async () => {} });
  const seen = [];
  ev.onEvent = (e) => seen.push(e);
  for (const [gen, primary] of [[1, 'a'], [2, 'b'], [3, 'a']]) {
    seen.length = 0;
    ev.setRoutes(gen, [{ id: 'a', route: r, primary: primary === 'a' }, { id: 'b', route: ROUTE, primary: primary === 'b' }], { settings: ALL_ON, departAt: now });
    await ev.idle();
    const result = seen.filter((e) => e.t === 'result').at(-1);
    assert.ok(result.points.some((p) => p.id === 'n9300000001'), `phiên ${gen}: camera của ô đã có trong bộ nhớ`);
    const need = new Map(seen.filter((e) => e.t === 'need').flatMap((e) => e.cells).map((c) => [c.key, c.state]));
    const job = primary === 'a' ? r : ROUTE;
    for (const c of routeCells(job)) assert.ok(need.has(c.key), `phiên ${gen}: báo tình trạng ô ${c.key}`);
    if (primary === 'a') {
      assert.equal(need.get(missingKey), 'missing', `phiên ${gen}: ô chưa có vẫn được báo`);
      assert.equal(need.get(staleKey), 'stale', `phiên ${gen}: ô cũ đã nằm trong bộ nhớ vẫn được báo`);
    }
  }
  // Qua bộ quét thật: chọn thẻ khác rồi bấm "Bắt đầu" vẫn tải tiếp các ô thiếu của tuyến mới.
  const roads = new RoadData({ cache, fetchImpl: async () => okResponse({ osm3s: { timestamp_osm_base: '2026-11-25T00:00:00Z' }, elements: [] }) });
  const clock = fakeClock(now);
  const backend = new LocalBackend({ roads, cache, yieldFn: async () => {} });
  backend.evaluator.now = clock.now;
  const sc = new RouteScanner({ roads, backend, online: () => false, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  sc.start([{ id: '0', route: ROUTE }, { id: '1', route: r }], { primaryId: '0' });
  await clock.advance(5000);
  sc.start([{ id: '0', route: ROUTE }, { id: '1', route: r }], { primaryId: '1', keepBudget: true }); // chạm thẻ tuyến 1
  await clock.advance(5000);
  assert.ok(sc.snapshot().queue >= 2, `ô thiếu và ô cũ của tuyến 1: ${sc.snapshot().queue}`);
  sc.start([{ id: 'nav', route: r }], { primaryId: 'nav', mode: 'nav', keepBudget: true }); // "Bắt đầu"
  await clock.advance(5000);
  assert.ok(sc.snapshot().queue >= 2, 'phiên dẫn đường vẫn biết các ô cần tải');
  assert.ok(sc.snapshot().points.some((p) => p.id === 'n9300000001'));
});

/** Lái thử, ghi MỌI lần bộ máy lúc lái có một mục trong tầm 200 m (cùng khoá cách lần trước quá 400 m: lần mới). */
function liveOccurrences(route, rec, { vehicle = 'car', now = at(10) } = {}) {
  const roads = new RoadData({ cache: memCache() });
  roads.setCell(rec.key, rec);
  const eng = new SignEngine();
  const occ = [];
  driveAlong(route, 10).forEach((fix, k) => {
    const s = k * 10;
    const { index } = pointAtDistance(route.coords, route.cum, s);
    eng.update(fix, roads, ALL_ON, { vehicle, nav: { route, seg: index, s }, now });
    const corr = eng.lastCorridor;
    if (!corr) return;
    for (const it of mapItems(corr, roads, { vehicle, now })) {
      if (it.distance > 200) continue;
      const abs = s + it.distance;
      if (!occ.some((o) => o.key === it.key && Math.abs(o.s - abs) < REPEAT_GAP)) occ.push({ ...it, s: abs });
    }
  });
  return occ;
}

test('tuyến đi qua cùng chỗ nhiều lần (đường thật): mỗi lần đi qua được xét riêng, khớp bộ máy lúc lái', async () => {
  const LOOPS = JSON.parse(readFileSync(new URL('./fixtures/routescan-loops.json', import.meta.url), 'utf8'));
  const [cx0, cy0] = cellOf(FX.route.coords[0]);
  const around = [];
  for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) if (dx || dy) around.push(emptyCell(cellKey(cx0 + dx, cy0 + dy)));
  let repeats = 0;
  for (const loop of LOOPS.loops) {
    const route = makeRoute(loop.coords);
    for (const vehicle of ['car', 'moto']) {
      const label = `${loop.name} (${vehicle})`;
      const live = liveOccurrences(route, REC, { vehicle });
      const { res } = await evaluate(route, REC, { vehicle, cache: memCache([REC, ...around]) });
      assert.equal(res.missing, 0, label);
      for (const it of live) {
        if (it.s > route.cum.at(-1)) continue; // quá điểm đến (cấm quay đầu ngay sau đích): ngoài tuyến
        if (res.items.some((r) => r.key === it.key && Math.abs(r.s - it.s) <= 10)) continue;
        if (res.items.some((r) => r.dup === it.dup && !r.profile && r.n > 1 && Math.abs(r.s - it.s) <= SAME_KIND_GAP)) continue;
        if (/^speed:/.test(it.kind)) continue; // giới hạn tốc độ: cách đọc lại khác có chủ ý (kiểm thử riêng ở trên)
        assert.fail(`${label}: bộ máy lúc lái có ${it.key} ở ${Math.round(it.s)} m mà danh sách không có`);
      }
      for (const r of res.items) {
        if (r.profile) continue;
        assert.ok(live.some((it) => it.key === r.key && Math.abs(r.s - it.s) <= 10), `${label}: mục thừa ${r.key} ở ${Math.round(r.s)} m`);
      }
      const keys = res.items.map((r) => r.key);
      repeats += keys.length - new Set(keys).size;
    }
  }
  assert.ok(repeats >= 4, `có mục được liệt kê ở hai lần đi qua (${repeats})`);
});

test('đi rồi quay về trên cùng đường hai chiều: biển chỉ cho chiều về có trong danh sách, biển không ghi hướng có ở cả hai lần', async () => {
  // Đường thật hai chiều Ngô Thời Nhiệm (way 35113721), đi hết rồi quay đầu đi về. Biển giả lập đặt trên đỉnh thật.
  const way = REC.ways.find((w) => w.id === 35113721);
  assert.equal(way.o, 0, 'đường hai chiều');
  const c = [];
  for (let i = 0; i < way.g.length; i += 2) c.push([way.g[i], way.g[i + 1]]);
  const route = makeRoute([...c, ...c.slice(0, -1).reverse()], 400);
  const v = c[16];
  const vs = cumulativeDistances(c)[16];
  const rec = recordOf({
    ...FX.overpass,
    elements: [
      ...FX.overpass.elements,
      { type: 'node', id: 9400000001, lat: v[1], lon: v[0], tags: { traffic_sign: 'VN:P.102', direction: 'backward' } },
    ],
  });
  const { res } = await evaluate(route, rec);
  const back = res.items.filter((r) => r.key.startsWith('n9400000001:'));
  const total = route.cum.at(-1);
  assert.equal(back.length, 1, JSON.stringify(back.map((r) => r.s)));
  assert.ok(Math.abs(back[0].s - (total - vs)) < 5, `ở lần về (${Math.round(total - vs)} m), không phải lần đi (${Math.round(vs)} m): ${back[0].s}`);
  // Bộ máy lúc lái cũng chỉ báo ở lần về.
  const live = liveOccurrences(route, rec).filter((it) => it.key.startsWith('n9400000001:'));
  assert.deepEqual(live.map((it) => Math.round(it.s / 10)), [Math.round(back[0].s / 10)]);

  const rec2 = recordOf({
    ...FX.overpass,
    elements: [...FX.overpass.elements, { type: 'node', id: 9500000002, lat: c[13][1], lon: c[13][0], tags: { traffic_sign: 'VN:W.207a' } }],
  });
  const two = (await evaluate(route, rec2)).res.items.filter((r) => r.key.startsWith('n9500000002:'));
  assert.equal(two.length, 2, `hai lần đi qua cách nhau quá ${REPEAT_GAP} m: ${two.map((r) => Math.round(r.s))}`);
  assert.ok(two[1].s - two[0].s > REPEAT_GAP);
});

test('luật theo giờ: xét theo giờ dự kiến tới đúng chỗ của mục, không phải giờ tới đầu đoạn 1,5 km', async () => {
  // Cấm quay đầu 06:00–09:00 ở ~2455 m trên tuyến 2688 m; đi mất 30 phút: tới chỗ đó sau khoảng 27 phút.
  const KEYU = 'r106.7035437,10.7886056';
  const slow = { ...ROUTE, duration: 1800 };
  for (const [h, m, listed] of [
    [8, 20, true], // tới khoảng 8:47
    [8, 38, false], // tới khoảng 9:05 (đầu đoạn 1300 m: 8:52, trước đây vẫn bị liệt kê)
    [8, 42, false],
  ]) {
    const { res } = await evaluate(slow, REC, { departAt: at(h, m).getTime() });
    assert.equal(res.items.some((r) => r.key === KEYU), listed, `khởi hành ${h}:${m}`);
  }
});

test('đang dẫn đường: xe chậm hơn dự kiến thì ước lại giờ tới các chỗ phía trước (nhiều nhất mỗi 5 phút)', async () => {
  const { clock, backend, sc } = scannerWith();
  const route = { ...ROUTE, duration: 600 };
  sc.start([{ id: 'nav', route }], { primaryId: 'nav', mode: 'nav', departAt: clock.now() });
  sc.progress(100);
  assert.equal(backend.departs, undefined, 'đúng giờ dự kiến: không xét lại');
  await clock.advance(RETIME_GAP + RETIME_DRIFT + 60e3); // 11 phút sau mới ở 1000 m (dự kiến 3,7 phút)
  sc.progress(1000);
  assert.equal(backend.departs.length, 1);
  const { departAt, fromS } = backend.departs[0];
  assert.ok(Math.abs(departAt - (clock.now() - (600e3 * 1000) / route.cum.at(-1))) < 1);
  assert.equal(fromS, 500, 'chỉ các đoạn từ ngay sau xe trở đi');
  sc.progress(1010);
  assert.equal(backend.departs.length, 1, 'chưa đủ 5 phút');
  // Bộ xét thật: chỉ xét lại các đoạn từ fromS trở đi.
  const { ev } = await evaluate(ROUTE, REC);
  const before = ev.jobs[0].windows.map((w) => w.result);
  ev.depart(at(10).getTime(), 1600); // đoạn 0..1500 đã qua, đoạn 1300..2688 còn phía trước
  await ev.idle();
  const after = ev.jobs[0].windows.map((w) => w.result);
  assert.equal(after[0], before[0], 'đoạn đầu (đã qua) giữ nguyên');
  assert.notEqual(after.at(-1), before.at(-1), 'đoạn phía trước được xét lại');
});

test('bộ quét: một ô cứ tải hỏng không chặn các ô khác; hỏng 3 lần thì thôi ô đó trong chuyến', async () => {
  const { clock, backend, sc } = scannerWith();
  const cells = cellsAlong(18);
  const bad = cells[1].key;
  backend.outcome = (c) => (c.key === bad ? { ok: false, index: 0, bytes: 0 } : { ok: true, index: 0, bytes: 1000 });
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cells);
  await clock.advance(60 * 60e3);
  const good = new Set(backend.calls.filter((k) => k !== bad));
  assert.equal(good.size, 17, `mọi ô tốt đều được tải (${good.size})`);
  assert.equal(backend.calls.filter((k) => k === bad).length, CELL_TRIES, 'ô hỏng chỉ được thử lại vài lần');
  assert.notEqual(sc.snapshot().status, 'paused', 'một ô hỏng không phải máy chủ bận');
  assert.equal(sc.snapshot().queue, 0);
  assert.equal(sc.snapshot().gaveUp, 1);
  // Ô hỏng được thử lại sau CELL_RETRY, không ngay ở lượt kế tiếp.
  const t = scannerWith();
  t.backend.outcome = (c) => (c.key === cellsAlong(2)[0].key ? { ok: false, index: 0, bytes: 0 } : { ok: true, index: 0, bytes: 1 });
  t.sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  t.backend.need(cellsAlong(2));
  await t.clock.advance(BACKOFF_FIRST + 100);
  assert.deepEqual(t.backend.calls, ['3000:500', '3001:500']);
  await t.clock.advance(CELL_RETRY);
  assert.deepEqual(t.backend.calls, ['3000:500', '3001:500', '3000:500']);
  // Chuyến mới (không giữ lượt): ô từng hỏng được thử lại.
  t.sc.start([{ id: 'b', route: ROUTE }], { primaryId: 'b' });
  t.backend.need(cellsAlong(1));
  await t.clock.advance(SCAN_GAP + 10);
  assert.equal(t.backend.calls.at(-1), '3000:500');
});

test('bộ quét: không ghi được vào bộ nhớ máy thì thôi tải (không tải lại cùng ô), báo "full"', async () => {
  const { clock, backend, sc } = scannerWith();
  backend.outcome = () => ({ ok: false, reason: 'store', index: 0, bytes: 1.2e6 });
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cellsAlong(5));
  await clock.advance(30 * 60e3);
  assert.equal(backend.calls.length, 1);
  assert.equal(sc.snapshot().status, 'full');
  // LocalBackend: RoadData.scanCell báo riêng lỗi ghi bộ nhớ.
  const cache = { get: async () => null, put: async () => false };
  const roads = new RoadData({ cache, fetchImpl: async () => okResponse({ osm3s: { timestamp_osm_base: '2026-11-25T00:00:00Z' }, elements: [] }) });
  const r = await new LocalBackend({ roads, cache }).fetch(1, { key: KEY, ...Object.fromEntries(['cx', 'cy'].map((k, i) => [k, cellOf(FX.route.coords[0])[i]])) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'store');
  assert.ok(r.bytes > 0);
});

test('bộ quét: tiết kiệm dữ liệu thì chỉ tải khi dẫn đường; xem tuyến mới ngay sau đó vẫn tính chung 40 ô', async () => {
  let saving = true;
  const { clock, backend, sc } = scannerWith({ saveData: () => saving });
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  backend.need(cellsAlong(3));
  await clock.advance(10 * SCAN_GAP);
  assert.equal(backend.calls.length, 0);
  assert.equal(sc.snapshot().status, 'saver');
  sc.depart(clock.now());
  await clock.advance(10 * SCAN_GAP);
  assert.equal(backend.calls.length, 3, 'đang dẫn đường: tải');
  saving = false;

  const t = scannerWith();
  t.sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a' });
  t.backend.need(cellsAlong(30, 'missing', 2000));
  await t.clock.advance(40 * SCAN_GAP);
  assert.equal(t.backend.calls.length, 30);
  t.sc.start([{ id: 'b', route: ROUTE }], { primaryId: 'b' }); // nơi đến khác, vài phút sau
  t.backend.need(cellsAlong(30, 'missing', 2000).map((c) => ({ ...c, key: `b${c.key}` })));
  await t.clock.advance(40 * SCAN_GAP);
  assert.equal(t.backend.calls.length, PREVIEW_CELLS, 'tổng 40 ô cho hai lần xem tuyến liền nhau');
  await t.clock.advance(PREVIEW_SHARE);
  t.sc.start([{ id: 'c', route: ROUTE }], { primaryId: 'c' });
  t.backend.need(cellsAlong(5, 'missing', 2000).map((c) => ({ ...c, key: `c${c.key}` })));
  await t.clock.advance(10 * SCAN_GAP);
  assert.equal(t.backend.calls.length, PREVIEW_CELLS + 5, 'lâu sau: lượt xem mới');
});

test('bộ quét: trang ẩn mà đang chiếu lên màn hình xe thì vẫn tải (visible do trang quyết định)', async () => {
  let hidden = true;
  let car = false;
  const { clock, backend, sc } = scannerWith({ visible: () => !hidden || car });
  sc.start([{ id: 'a', route: ROUTE }], { primaryId: 'a', mode: 'nav' });
  backend.need(cellsAlong(2));
  await clock.advance(10 * SCAN_GAP);
  assert.equal(backend.calls.length, 0);
  car = true;
  sc.wake();
  await clock.advance(10 * SCAN_GAP);
  assert.equal(backend.calls.length, 2);
  hidden = false;
});

test('bộ đệm trên máy: giữ tối đa 400 ô, bỏ ô cũ nhất trước và ô không tải lại quá 60 ngày, không bỏ ô vừa ghi', () => {
  const now = at(10).getTime();
  const cells = {};
  for (let i = 0; i < 405; i++) cells[`k${i}`] = now - (405 - i) * 60e3; // k0 cũ nhất
  cells.k404 = now;
  assert.deepEqual(pruneKeys(cells, 'k404', now), ['k0', 'k1', 'k2', 'k3', 'k4']);
  assert.deepEqual(pruneKeys({ a: now - STORE_MAX_AGE - 1, b: now - 1000, c: now }, 'c', now), ['a']);
  assert.deepEqual(pruneKeys({ a: now - STORE_MAX_AGE - 1 }, 'a', now), [], 'không bỏ ô vừa ghi dù cũ');
  assert.deepEqual(pruneKeys({ a: now + 3600e3, b: now }, 'b', now), [], 'đồng hồ bị chỉnh lùi: không bỏ');
  assert.deepEqual(pruneKeys({ a: 1, b: 2, c: 3 }, 'c', 10, { maxCells: 2, maxAge: Infinity }), ['a']);
});
