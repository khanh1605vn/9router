// "Giới hạn theo luật (ước tính)" (js/legalspeed.js): bảng của Thông tư 38/2024/TT-BGTVT, cách chọn cột, khu đông dân
// cư, câu giải thích và bộ theo dõi biển R.420/R.421. Mỗi con số mong đợi ghi kèm căn cứ trong tên kiểm thử.

import test from 'node:test';
import assert from 'node:assert/strict';
import { destination } from '../js/geo.js';
import {
  estimateCaption,
  estimateFor,
  estimateText,
  estimateValue,
  LEGAL_SOURCE,
  LEGAL_TABLE,
  legalCell,
  legalClass,
  maybeZoneSign,
  MOTORWAY_MAX,
  resolveEstimate,
  roadColumn,
  roadKey,
  ZONE_JUMP,
  zoneCode,
  ZoneTracker,
} from '../js/legalspeed.js';

// Đường làm bằng tay (dạng parseWay của roaddata.js). A: một chiều 2 làn; B: hai chiều.
const WAY_A = { id: 1, e: 1, h: 'primary', n: 'Lê Lợi', o: 1, ln: 2, g: [] };
const WAY_B = { id: 2, e: 1, h: 'secondary', n: 'Hai Bà Trưng', o: 0, g: [] };
const ZONE = (zone) => ({ zone, src: zone === 'unknown' ? null : 'sign' });
const VEH = { car: ['car', 'motorcycle'], motorcycle: ['moto', 'motorcycle'], moped: ['moto', 'moped'] };

const CELLS = [
  // [hàng, khu, cột, km/h, căn cứ]
  ['car', 'in', 'A', 60, 'Điều 6 khoản 1, Bảng 1'],
  ['car', 'in', 'B', 50, 'Điều 6 khoản 1, Bảng 1'],
  ['car', 'out', 'A', 90, 'Điều 6 khoản 2, Bảng 2 dòng 1'],
  ['car', 'out', 'B', 80, 'Điều 6 khoản 2, Bảng 2 dòng 1'],
  ['motorcycle', 'in', 'A', 60, 'Điều 6 khoản 1, Bảng 1'],
  ['motorcycle', 'in', 'B', 50, 'Điều 6 khoản 1, Bảng 1'],
  ['motorcycle', 'out', 'A', 70, 'Điều 6 khoản 2, Bảng 2 dòng 3'],
  ['motorcycle', 'out', 'B', 60, 'Điều 6 khoản 2, Bảng 2 dòng 3'],
  ['moped', 'in', 'A', 40, 'Điều 7'],
  ['moped', 'in', 'B', 40, 'Điều 7'],
  ['moped', 'out', 'A', 40, 'Điều 7'],
  ['moped', 'out', 'B', 40, 'Điều 7'],
];

for (const [cls, zone, col, kmh, src] of CELLS) {
  test(`bảng: ${cls}, ${zone === 'in' ? 'trong' : 'ngoài'} khu đông dân cư, cột ${col} = ${kmh} km/h (TT 38/2024 ${src})`, () => {
    const [vehicle, motoKind] = VEH[cls];
    const way = col === 'A' ? WAY_A : WAY_B;
    const est = estimateFor(way, vehicle, { motoKind, zone: ZONE(zone) });
    assert.equal(est.n, kmh);
    assert.equal(est.col, col);
    assert.equal(est.cls, cls);
    assert.equal(est.zone, zone);
    assert.equal(est.mw, false);
    assert.equal(LEGAL_TABLE[cls][zone][col], kmh);
  });
}

test('cao tốc và nhánh nối cao tốc (ô tô): không có số, trần 120 km/h (TT 38/2024 Điều 9 khoản 2, khoản 4)', () => {
  for (const h of ['motorway', 'motorway_link']) {
    const way = { id: 3, e: 1, h, n: 'CT.01', o: 1, ln: 3, g: [] };
    assert.deepEqual(estimateFor(way, 'car'), { n: null, max: 120, mw: true }, h);
    assert.deepEqual(estimateFor(way, 'car', { zone: ZONE('out') }), { n: null, max: 120, mw: true }, `${h}, ngoài khu đông dân cư`);
  }
  assert.equal(MOTORWAY_MAX, 120);
});

test('xe máy trên cao tốc: không có ước tính (Luật 36/2024 Điều 25 khoản 3: không được đi)', () => {
  const way = { id: 3, e: 1, h: 'motorway', n: 'CT.01', o: 1, g: [] };
  assert.equal(estimateFor(way, 'moto', { motoKind: 'motorcycle' }), null);
  assert.equal(estimateFor(way, 'moto', { motoKind: 'moped' }), null);
  assert.equal(estimateFor({ ...way, h: 'motorway_link' }, 'moto'), null);
});

test('không biết khu đông dân cư: lấy mức trong khu (thấp hơn), ghi mức ngoài vào alt', () => {
  for (const [cls, [vehicle, motoKind]] of Object.entries(VEH)) {
    for (const way of [WAY_A, WAY_B]) {
      const est = estimateFor(way, vehicle, { motoKind });
      const col = way === WAY_A ? 'A' : 'B';
      assert.equal(est.zone, 'unknown');
      assert.equal(est.zoneSrc, 'default');
      assert.equal(est.n, LEGAL_TABLE[cls].in[col], `${cls} ${col}`);
      assert.equal(est.alt, cls === 'moped' ? null : LEGAL_TABLE[cls].out[col], `${cls} ${col}`);
      assert.ok(est.n <= (est.alt ?? est.n), 'không bao giờ lấy mức cao hơn khi không biết');
    }
  }
});

test('khu đông dân cư: tín hiệu "trong" luôn thắng tín hiệu "ngoài"', () => {
  const cellU = legalCell({ ...WAY_B, z: 'u' }, 'car');
  const cellR = legalCell({ ...WAY_B, z: 'r' }, 'car');
  const uOut = resolveEstimate(cellU, ZONE('out'));
  assert.deepEqual([uOut.zone, uOut.zoneSrc, uOut.n], ['in', 'osm', 50], 'thẻ VN:urban + biển R.421');
  const rIn = resolveEstimate(cellR, ZONE('in'));
  assert.deepEqual([rIn.zone, rIn.zoneSrc, rIn.n], ['in', 'sign', 50], 'thẻ VN:rural + biển R.420');
  const r = resolveEstimate(cellR, ZONE('unknown'));
  assert.deepEqual([r.zone, r.zoneSrc, r.n, r.alt], ['out', 'osm', 80, null], 'chỉ thẻ VN:rural');
  const out = resolveEstimate(legalCell(WAY_B, 'car'), ZONE('out'));
  assert.deepEqual([out.zone, out.zoneSrc, out.n], ['out', 'sign', 80], 'chỉ biển R.421');
  assert.equal(resolveEstimate(null, ZONE('in')), null);
});

test('cột của bảng: chỉ đường đôi ghi rõ hoặc một chiều từ 2 làn là cột A; không rõ thì cột B', () => {
  const col = (way, v = 'car') => roadColumn({ h: 'primary', ...way }, v);
  assert.deepEqual(col({ o: 0, ln: 4 }), { col: 'B', why: 'twoway' }, 'hai chiều 4 làn, không dải phân cách');
  assert.deepEqual(col({ o: 1, ln: 2 }), { col: 'A', why: 'lanes' });
  assert.deepEqual(col({ o: -1, ln: 3 }), { col: 'A', why: 'lanes' });
  assert.deepEqual(col({ o: 1, ln: 1 }), { col: 'B', why: 'oneway-1' });
  assert.deepEqual(col({ o: 1 }), { col: 'B', why: 'oneway-unknown' });
  assert.deepEqual(col({ o: 1, ln: 3, t: { junction: 'roundabout' } }), { col: 'B', why: 'roundabout' });
  assert.deepEqual(col({ h: 'primary_link', o: 1, ln: 2 }), { col: 'B', why: 'link' });
  assert.deepEqual(col({ o: 0, dc: 1 }), { col: 'A', why: 'dual' });
  // Phố một chiều với ô tô, xe máy đi hai chiều (oneway:motorcycle=no): xe máy đi cả hai chiều trên cùng phần đường xe
  // chạy, nên là đường hai chiều với MỌI xe (TT 38 Điều 3 khoản 3–4; loại đường là của con đường, không theo loại xe).
  assert.deepEqual(col({ o: 1, om: 0, ln: 3 }, 'moto'), { col: 'B', why: 'twoway' });
  assert.deepEqual(col({ o: 1, om: 0, ln: 3 }, 'car'), { col: 'B', why: 'twoway' });
  // Đường hai chiều mà bản đồ ghi oneway:motorcycle=yes: lanes là tổng hai chiều, vẫn là cột B cho mọi xe.
  assert.deepEqual(col({ o: 0, om: 1, ln: 2 }, 'moto'), { col: 'B', why: 'twoway' });
  assert.deepEqual(col({ o: 0, om: 1, ln: 2 }, 'car'), { col: 'B', why: 'twoway' });
  // Một chiều cho cả xe máy (om = 1) thì như ô tô.
  assert.deepEqual(col({ o: 1, om: 1, ln: 2 }, 'moto'), { col: 'A', why: 'lanes' });
});

test('đường không được ước tính: chưa có e (có maxspeed hay bản ghi cũ), ngõ hẻm, đường không tải', () => {
  assert.equal(estimateFor({ ...WAY_B, e: undefined }, 'car'), null, 'bản ghi cũ hay có thẻ maxspeed');
  for (const h of ['living_street', 'service', 'track', 'path', 'construction']) {
    assert.equal(estimateFor({ ...WAY_B, h }, 'car'), null, h);
  }
  assert.equal(estimateFor(null, 'car'), null);
});

test('không có con số tự đặt hay của dự thảo: chỉ 40, 50, 60, 70, 80, 90 và trần 120', () => {
  const values = new Set();
  for (const r of Object.values(LEGAL_TABLE)) for (const z of ['in', 'out']) for (const c of ['A', 'B']) values.add(r[z][c]);
  assert.deepEqual([...values].sort((a, b) => a - b), [40, 50, 60, 70, 80, 90]);
  assert.equal(MOTORWAY_MAX, 120);
  assert.ok(Object.isFrozen(LEGAL_TABLE) && Object.isFrozen(LEGAL_TABLE.car) && Object.isFrozen(LEGAL_TABLE.car.in));
});

test('nguồn của bảng', () => {
  assert.equal(LEGAL_SOURCE.doc, 'Thông tư 38/2024/TT-BGTVT');
  assert.equal(LEGAL_SOURCE.effective, '2025-01-01');
  assert.match(LEGAL_SOURCE.checked, /^\d{4}-\d{2}-\d{2}$/);
});

test('loại xe: ô tô; xe máy mặc định là xe mô tô, tuỳ chọn xe gắn máy', () => {
  assert.equal(legalClass('car'), 'car');
  assert.equal(legalClass('car', 'moped'), 'car');
  assert.equal(legalClass('moto'), 'motorcycle');
  assert.equal(legalClass('moto', 'moped'), 'moped');
  assert.equal(legalClass('moto', 'xyz'), 'motorcycle');
});

/** Mọi tổ hợp ước tính có thể có. */
function allEstimates() {
  const out = [];
  const ways = [WAY_A, WAY_B, { ...WAY_B, dc: 1 }, { ...WAY_A, ln: 1 }, { ...WAY_A, ln: undefined }, { ...WAY_A, t: { junction: 'roundabout' } }, { ...WAY_A, h: 'trunk_link' }];
  for (const [vehicle, motoKind] of Object.values(VEH)) {
    for (const way of [...ways, ...ways.map((w) => ({ ...w, z: 'u' })), ...ways.map((w) => ({ ...w, z: 'r' }))]) {
      for (const zone of ['unknown', 'in', 'out']) out.push(estimateFor(way, vehicle, { motoKind, zone: ZONE(zone) }));
    }
  }
  out.push(estimateFor({ ...WAY_A, h: 'motorway' }, 'car'));
  return out;
}

test('câu giải thích: luôn ghi "ước tính" (cao tốc: "theo biển"), không giống biển, không viết hoa cả chữ', () => {
  const all = allEstimates();
  assert.ok(all.length > 100);
  for (const est of all) {
    assert.ok(est);
    const t = estimateText(est);
    if (est.mw) assert.match(t, /theo biển/);
    else {
      assert.match(t, /ước tính/);
      assert.match(t, /Thông tư 38\/2024\/TT-BGTVT/);
      assert.match(t, /luôn theo biển báo thực tế/);
    }
    assert.doesNotMatch(t, /biển\s*\d/, 'không có "biển 50"');
    assert.doesNotMatch(t.replace(/TT-BGTVT/g, ''), /\p{Lu}{3,}/u, `không viết hoa cả chữ: ${t}`);
    assert.doesNotMatch(t, /\b(?:30|100|110)\b/, 'không có số của dự thảo');
  }
  // Ví dụ cụ thể.
  const unknown = estimateFor(WAY_B, 'car');
  assert.equal(
    estimateText(unknown),
    'Giới hạn theo luật (ước tính): 50 km/h. Bản đồ không có biển giới hạn tốc độ cho đoạn này. Ứng dụng không biết đoạn này có trong khu đông dân cư hay không, nên lấy mức thấp hơn: 50 km/h trong khu đông dân cư, 80 km/h ngoài khu đông dân cư. Đường hai chiều. Tính cho ô tô chở người đến 28 chỗ (không kể chỗ người lái). Theo Thông tư 38/2024/TT-BGTVT. Đây là mức tối đa khi không có biển, không phải tốc độ an toàn; luôn theo biển báo thực tế.'
  );
  assert.match(estimateText(estimateFor(WAY_B, 'moto', { motoKind: 'moped' })), /Xe gắn máy: tối đa 40 km\/h ở mọi nơi\./);
  assert.match(estimateText(estimateFor(WAY_B, 'car', { zone: ZONE('out') })), /Vào khu dân cư khác thì là 50 km\/h dù bản đồ chưa có biển\./);
  assert.equal(estimateText(null), '');
  assert.equal(estimateCaption(unknown), 'ước tính');
  assert.equal(estimateValue(unknown), '50');
  const mw = estimateFor({ ...WAY_A, h: 'motorway' }, 'car');
  assert.equal(estimateCaption(mw), 'cao tốc');
  assert.equal(estimateValue(mw), '≤120');
  assert.equal(estimateText(mw), 'Cao tốc: tốc độ theo biển của từng tuyến, không quá 120 km/h (Thông tư 38/2024/TT-BGTVT, Điều 9).');
});

test('mã biển khu đông dân cư và phép thử nhanh trên thẻ của nút', () => {
  assert.equal(zoneCode('R.420'), 'R.420');
  assert.equal(zoneCode('R.421'), 'R.421');
  assert.equal(zoneCode('R.421a'), 'R.421');
  assert.equal(zoneCode('R.42'), null);
  assert.equal(zoneCode('P.127'), null);
  assert.equal(zoneCode(null), null);
  assert.ok(maybeZoneSign({ traffic_sign: 'VN:R.420' }));
  assert.ok(maybeZoneSign({ traffic_sign: 'city_limit', code: 'VN.R.421' }));
  assert.ok(maybeZoneSign({ 'traffic_sign:forward': 'city_limit' }));
  assert.ok(!maybeZoneSign({ traffic_sign: 'VN:P.127[50]' }));
  assert.ok(!maybeZoneSign(null));
  assert.equal(roadKey({ h: 'primary', n: 'Lê Lợi', id: 1 }), 'primary|Lê Lợi');
  assert.equal(roadKey({ h: 'residential', n: '', id: 7 }), 'residential|#7');
});

// ---- ZoneTracker ----

const P0 = [106.7, 10.77];
const at = (m) => ({ coord: destination(P0, 0, m) });
const ROAD = { id: 10, h: 'primary', n: 'Quốc lộ 1' };
const OTHER = { id: 11, h: 'secondary', n: 'Tỉnh lộ 8' };

test('ZoneTracker: tới gần R.421 rồi đi qua → ngoài khu đông dân cư; rẽ sang đường khác → không biết', () => {
  const z = new ZoneTracker();
  assert.deepEqual(z.update(at(0), ROAD, [{ key: 'n1:R.421', code: 'R.421', distance: 120 }]), { zone: 'unknown', src: null });
  z.update(at(60), ROAD, [{ key: 'n1:R.421', code: 'R.421', distance: 60 }]);
  z.update(at(90), ROAD, [{ key: 'n1:R.421', code: 'R.421', distance: 30 }]);
  assert.deepEqual(z.update(at(130), ROAD, []), { zone: 'out', src: 'sign' });
  assert.equal(z.update(at(300), ROAD, []).zone, 'out', 'vẫn trên cùng con đường');
  assert.equal(z.update(at(330), OTHER, []).zone, 'unknown', 'sang con đường khác');
});

test('ZoneTracker: biển thấy ở xa rồi biến mất (xe rẽ đi nơi khác) thì không đổi trạng thái', () => {
  const z = new ZoneTracker();
  z.update(at(0), ROAD, [{ key: 'n2:R.420', code: 'R.420', distance: 200 }]);
  assert.equal(z.update(at(50), ROAD, []).zone, 'unknown');
  assert.equal(z.pending.size, 0);
});

test('ZoneTracker: R.420 → trong (không giới hạn theo đường); vị trí nhảy xa quá 300 m → không biết', () => {
  const z = new ZoneTracker();
  z.update(at(0), ROAD, [{ key: 'n3:R.420', code: 'R.420', distance: 20 }]);
  assert.deepEqual(z.update(at(25), ROAD, []), { zone: 'in', src: 'sign' });
  assert.equal(z.update(at(60), OTHER, []).zone, 'in', 'R.420 có hiệu lực cho mọi đường tới R.421');
  z.update(at(80), OTHER, [{ key: 'n4:R.421', code: 'R.421', distance: 150 }]);
  assert.equal(z.pending.size, 1);
  const jumped = z.update(at(80 + ZONE_JUMP + 1), OTHER, []);
  assert.equal(jumped.zone, 'unknown');
  assert.equal(z.pending.size, 0);
});

test('ZoneTracker: lần không xét (items null) vẫn ước khoảng cách theo quãng đã đi', () => {
  const z = new ZoneTracker();
  z.update(at(0), ROAD, [{ key: 'n5:R.421', code: 'R.421', distance: 50 }]);
  assert.equal(z.update(at(30), ROAD, null).zone, 'unknown', 'còn 20 m');
  assert.equal(z.update(at(55), ROAD, null).zone, 'out', 'đã qua theo quãng đã đi');
  // Danh sách sau không còn biển: R.420 (làm ước tính thấp đi) tính là đã qua khi khoảng cách ước ≤ 40 m; R.421 (làm
  // ước tính cao lên) chỉ khi ≤ 10 m.
  const z2 = new ZoneTracker();
  z2.update(at(0), ROAD, [{ key: 'n6:R.420', code: 'R.420', distance: 60 }]);
  z2.update(at(30), ROAD, null);
  assert.equal(z2.update(at(40), ROAD, []).zone, 'in', 'R.420 biến mất khi còn 20 m: đã qua');
  const z3 = new ZoneTracker();
  z3.update(at(0), ROAD, [{ key: 'n6:R.421', code: 'R.421', distance: 60 }]);
  z3.update(at(30), ROAD, null);
  assert.equal(z3.update(at(40), ROAD, []).zone, 'unknown', 'R.421 biến mất khi còn 20 m: chưa chắc đã qua');
  const z4 = new ZoneTracker();
  z4.update(at(0), ROAD, [{ key: 'n6:R.421', code: 'R.421', distance: 60 }]);
  z4.update(at(30), ROAD, null);
  assert.equal(z4.update(at(52), ROAD, []).zone, 'out', 'còn 8 m theo quãng đã đi: đã qua');
});

test('ZoneTracker: reset xoá hết; mục lạ bị bỏ qua', () => {
  const z = new ZoneTracker();
  z.update(at(0), ROAD, [{ key: 'n7:R.420', code: 'R.420', distance: 10 }]);
  z.update(at(20), ROAD, []);
  assert.equal(z.zone, 'in');
  z.reset();
  assert.deepEqual(z.state(), { zone: 'unknown', src: null });
  assert.equal(z.pending.size, 0);
  assert.equal(z.last, null);
  z.update(at(0), ROAD, [{ key: 'x', code: 'P.127', distance: 10 }, { code: 'R.420', distance: 5 }, { key: 'y', code: 'R.420', distance: NaN }, null]);
  assert.equal(z.pending.size, 0);
  assert.deepEqual(z.update(null, ROAD, []), { zone: 'unknown', src: null });
});
