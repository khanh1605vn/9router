// Giới hạn theo luật (ước tính): khi bản đồ không có giới hạn tốc độ cho đoạn đường, mức tối đa người lái phải theo là
// mức của Thông tư 38/2024/TT-BGTVT (Điều 4 khoản 2: đoạn không có biển thì theo Điều 6, 7, 8). Thuần logic: không DOM,
// không mạng, không lưu trữ. Không bao giờ dùng để đọc thành tiếng hay kêu bíp (xem README, "Giới hạn theo luật").
//
// Thông tư 38/2024/TT-BGTVT (ký 15/11/2024, hiệu lực 01/01/2025), sửa bởi Thông tư 09/2025/TT-BXD (chỉ Điều 10).
// Bảng tốc độ Điều 6–9 không đổi (VBHN 74/2026/VBHN-TT-BXD, 15/9/2026). Có dự thảo sửa đổi (dự kiến 2027): không
// dùng con số nào của dự thảo. Khi có văn bản mới: đối chiếu lại bảng dưới đây và đổi LEGAL_SOURCE.checked.

import { angleDiff, bearing, distance } from './geo.js';

export const LEGAL_SOURCE = Object.freeze({
  doc: 'Thông tư 38/2024/TT-BGTVT',
  effective: '2025-01-01',
  checked: '2026-11-29',
});

// km/h. in = trong khu đông dân cư (Điều 6 khoản 1, Bảng 1); out = ngoài khu đông dân cư (Điều 6 khoản 2, Bảng 2).
// A = đường đôi; đường một chiều có từ hai làn xe cơ giới. B = đường hai chiều; đường một chiều có một làn xe cơ giới.
const row = (inA, inB, outA, outB) => Object.freeze({ in: Object.freeze({ A: inA, B: inB }), out: Object.freeze({ A: outA, B: outB }) });
export const LEGAL_TABLE = Object.freeze({
  car: row(60, 50, 90, 80), // Bảng 1; Bảng 2 dòng 1 "xe ô tô chở người đến 28 chỗ không kể chỗ của người lái xe"
  motorcycle: row(60, 50, 70, 60), // Bảng 1; Bảng 2 dòng 3 "xe mô tô"
  moped: row(40, 40, 40, 40), // Điều 7 "xe gắn máy": 40 km/h, không phân biệt nơi và loại đường
});
export const MOTORWAY_MAX = 120; // Điều 9 khoản 2: trần trên cao tốc (giá trị thật là biển của từng tuyến), không phải ước tính

// Hạng đường có ước tính. Không có: living_street (ngõ, hẻm: Thông tư không có hạng này), service, track (ứng dụng
// không tải). motorway, motorway_link: chỉ "theo biển, tối đa 120" (Điều 9 khoản 4: kể cả đường nhánh ra, vào).
export const LEGAL_WAYS = new Set([
  'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential',
  'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
  'motorway', 'motorway_link',
]);
const MOTORWAY_WAYS = new Set(['motorway', 'motorway_link']);
export const ZONE_RE = /^VN:(urban|rural)$/i;
export const ZONE_CODES = new Set(['R.420', 'R.421']);
export const MOTO_KINDS = Object.freeze(['motorcycle', 'moped']);

/** 'car' | 'moto' (+ cài đặt motoKind) → hàng của LEGAL_TABLE: 'car' | 'motorcycle' | 'moped'. */
export function legalClass(vehicle, motoKind = 'motorcycle') {
  if (vehicle !== 'moto') return 'car';
  return motoKind === 'moped' ? 'moped' : 'motorcycle';
}

/** Khoá "cùng một con đường" (hạng + tên; đường không tên thì theo mã đường). */
export function roadKey(way) {
  if (!way) return null;
  return way.n ? `${way.h}|${way.n}` : `${way.h}|#${way.id}`;
}

/**
 * Cột của bảng cho đường này: { col: 'A'|'B', why }. Chỉ đường đôi ghi rõ (dual_carriageway=yes) hoặc đường một chiều
 * (không phải vòng xuyến, đường nhánh) có từ hai làn mới là cột A; còn lại, kể cả không rõ số làn, là cột B (thấp hơn).
 * Loại đường là của con đường, không theo loại xe: đường mà một loại xe cơ giới nào đó được đi cả hai chiều trên cùng
 * phần đường xe chạy là đường hai chiều với mọi xe (TT 38 Điều 3 khoản 3–4; QCVN 41:2024 mục 3.9). Vì vậy:
 *  - đường hai chiều (o = 0) luôn là cột B, kể cả khi bản đồ ghi oneway:motorcycle=yes (lanes là tổng hai chiều);
 *  - phố một chiều với ô tô mà xe máy đi hai chiều (om = 0: oneway:motorcycle=no hay oneway:moped=no) là cột B cho
 *    cả ô tô lẫn xe máy.
 * vehicle được giữ trong chữ ký để bên gọi không phải đổi; cột không còn phụ thuộc nó.
 */
export function roadColumn(way, vehicle) {
  if (way.dc) return { col: 'A', why: 'dual' };
  if (!way.o || way.om === 0) return { col: 'B', why: 'twoway' };
  if (way.t?.junction === 'roundabout') return { col: 'B', why: 'roundabout' };
  if (/_link$/.test(way.h || '')) return { col: 'B', why: 'link' };
  if (way.ln >= 2) return { col: 'A', why: 'lanes' };
  if (way.ln === 1) return { col: 'B', why: 'oneway-1' };
  return { col: 'B', why: 'oneway-unknown' };
}

/**
 * Ô của bảng cho một đường (chưa xét khu đông dân cư dọc đường), hoặc null:
 *  - null: đường không được phép ước tính (way.e chưa có: có thẻ maxspeed, hoặc bản ghi cũ), hạng đường không có ước
 *    tính, hoặc xe máy trên cao tốc (Luật 36/2024 Điều 25 khoản 3: không được đi);
 *  - { mw: true, max: 120 }: cao tốc, nhánh nối cao tốc (ô tô);
 *  - { cls, col, why, in, out, tag: 'in'|'out'|null } (tag: khu đông dân cư bản đồ ghi cho đường).
 */
export function legalCell(way, vehicle, motoKind = 'motorcycle') {
  if (!way || way.e !== 1 || !LEGAL_WAYS.has(way.h)) return null;
  if (MOTORWAY_WAYS.has(way.h)) return vehicle === 'moto' ? null : { mw: true, max: MOTORWAY_MAX };
  const cls = legalClass(vehicle, motoKind);
  const { col, why } = roadColumn(way, vehicle);
  const r = LEGAL_TABLE[cls];
  return { cls, col, why, in: r.in[col], out: r.out[col], tag: way.z === 'u' ? 'in' : way.z === 'r' ? 'out' : null };
}

/**
 * Ước tính cuối cùng từ ô và trạng thái khu đông dân cư dọc đường (ZoneTracker / estimateProfile):
 *  { n, alt, zone, zoneSrc: 'osm'|'sign'|'default', col, why, cls, in, out, mw: false },
 *  hoặc { n: null, max: 120, mw: true }, hoặc null.
 * Tín hiệu "trong" (thẻ của đường hay biển R.420) luôn thắng tín hiệu "ngoài". Không biết thì lấy mức trong khu đông dân
 * cư (thấp hơn) và ghi mức ngoài vào alt.
 */
export function resolveEstimate(cell, zoneState = null) {
  if (!cell) return null;
  if (cell.mw) return { n: null, max: cell.max, mw: true };
  const tag = cell.tag ?? null;
  const st = zoneState && (zoneState.zone === 'in' || zoneState.zone === 'out') ? zoneState.zone : 'unknown';
  const zone = tag === 'in' || st === 'in' ? 'in' : tag === 'out' || st === 'out' ? 'out' : 'unknown';
  const zoneSrc = zone === 'unknown' ? 'default' : tag === zone ? 'osm' : 'sign';
  return {
    n: zone === 'out' ? cell.out : cell.in,
    alt: zone === 'unknown' && cell.out !== cell.in ? cell.out : null,
    zone,
    zoneSrc,
    col: cell.col,
    why: cell.why,
    cls: cell.cls,
    in: cell.in,
    out: cell.out,
    mw: false,
  };
}

/** legalCell rồi resolveEstimate. */
export function estimateFor(way, vehicle, { motoKind = 'motorcycle', zone = null } = {}) {
  return resolveEstimate(legalCell(way, vehicle, motoKind), zone);
}

/** Số dùng để so với tốc độ xe: ước tính, hay trần 120 trên cao tốc; null khi không có. */
export const estimateCap = (est) => (!est ? null : est.mw ? est.max : est.n);

const COLUMN_TEXT = {
  dual: 'Đường đôi (có dải phân cách giữa).',
  lanes: 'Đường một chiều từ hai làn xe trở lên.',
  twoway: 'Đường hai chiều.',
  'oneway-1': 'Đường một chiều một làn xe.',
  'oneway-unknown': 'Đường một chiều chưa rõ số làn, nên tính như một làn.',
  roundabout: 'Vòng xuyến.',
  link: 'Đường nhánh nối.',
};

/** Câu giải thích đầy đủ (tiếng Việt) cho danh sách trên tuyến, nhãn trợ năng. Không bao giờ dùng để đọc. */
export function estimateText(est) {
  if (!est) return '';
  if (est.mw) {
    return `Cao tốc: tốc độ theo biển của từng tuyến, không quá ${est.max} km/h (Thông tư 38/2024/TT-BGTVT, Điều 9).`;
  }
  const parts = [`Giới hạn theo luật (ước tính): ${est.n} km/h.`, 'Bản đồ không có biển giới hạn tốc độ cho đoạn này.'];
  if (est.zone === 'unknown' && est.alt != null) {
    parts.push(
      `Ứng dụng không biết đoạn này có trong khu đông dân cư hay không, nên lấy mức thấp hơn: ${est.in} km/h trong khu đông dân cư, ${est.out} km/h ngoài khu đông dân cư.`
    );
  } else if (est.zone === 'in') {
    parts.push(est.zoneSrc === 'osm' ? 'Bản đồ ghi đoạn này trong khu đông dân cư.' : 'Đã qua biển bắt đầu khu đông dân cư trên bản đồ.');
  } else if (est.zone === 'out') {
    parts.push(
      est.zoneSrc === 'osm'
        ? 'Bản đồ ghi đoạn này ngoài khu đông dân cư.'
        : `Đã qua biển hết khu đông dân cư trên bản đồ. Vào khu dân cư khác thì là ${est.in} km/h dù bản đồ chưa có biển.`
    );
  }
  if (est.cls === 'moped') parts.push('Xe gắn máy: tối đa 40 km/h ở mọi nơi.');
  else {
    if (COLUMN_TEXT[est.why]) parts.push(COLUMN_TEXT[est.why]);
    parts.push(
      est.cls === 'car'
        ? 'Tính cho ô tô chở người đến 28 chỗ (không kể chỗ người lái).'
        : 'Tính cho xe mô tô; nếu là xe gắn máy (đến 50 cm3), hãy đổi trong Cài đặt.'
    );
  }
  parts.push('Theo Thông tư 38/2024/TT-BGTVT. Đây là mức tối đa khi không có biển, không phải tốc độ an toàn; luôn theo biển báo thực tế.');
  return parts.join(' ');
}

/** Nhãn ngắn dưới số trên huy hiệu: 'ước tính' | 'cao tốc'. */
export const estimateCaption = (est) => (est?.mw ? 'cao tốc' : 'ước tính');

/** Chữ trên huy hiệu: số ước tính, hoặc '≤120' trên cao tốc. */
export const estimateValue = (est) => (!est ? '' : est.mw ? `≤${est.max}` : String(est.n));

// ---------------------------------------------------------------------------------------------
// Biển trên bản đồ dọc đường xe đang đi (lúc lái): khu đông dân cư (R.420 / R.421) và biển tốc độ tối đa (P.127)
// ---------------------------------------------------------------------------------------------
//
// Các con số dưới đây là lựa chọn của ứng dụng (không phải số của luật). Nguyên tắc chung: tín hiệu làm ước tính THẤP
// đi hay làm mất ước tính (R.420, P.127) được tin dễ hơn; tín hiệu làm ước tính CAO lên hay làm ước tính hiện lại (R.421,
// biển hết hạn chế, nút giao sau P.127) phải chắc hơn. Khi không chắc thì về "không biết" (mức thấp hơn) hoặc giữ
// trạng thái không có ước tính.

export const ZONE_PASS_NEAR = 40; // R.420, P.127 biến mất khi còn cách không quá chừng này (m, ước theo quãng đã đi): đã qua
export const PASS_STRICT = 10; // R.421, biển hết hạn chế, nút giao: chỉ coi là đã qua khi còn cách không quá chừng này (m)
export const ZONE_JUMP = 300; // hai lần cập nhật cách nhau quá chừng này (m): không biết xe đã qua đâu (như CAMERA_LIMIT_GAP)
// Sau R.421, "ngoài khu đông dân cư" chỉ giữ chừng này (m) dù vẫn cùng con đường: khu dân cư kế tiếp hầu như chưa có
// biển R.420 trên bản đồ, nên quá quãng này là "không biết" (mức thấp hơn). Lựa chọn của ứng dụng, không phải số của luật.
export const ZONE_OUT_MAX = 2000;
export const ZONE_GAP = 100; // đi quá chừng này (m) mà không khớp được đường (thiếu dữ liệu): có thể đã qua biển không thấy
export const TURN_WINDOW = 150; // quay đầu: tổng góc rẽ trong chừng này (m) cuối cùng …
export const TURN_REVERSE = 150; // … đạt chừng này (độ) trở lên
export const TURN_STEP = 8; // chỉ đo hướng đi khi xe đã đi chừng này (m) kể từ lần đo trước (bớt nhiễu GPS lúc đứng)
export const JUNCTION_SKIP = 20; // nút giao cách biển P.127 không quá chừng này (m) phía sau biển: là nút giao của chính biển

const ZONE_TAG_RE = /R\.42[01]|city_limit/i;
const LIMIT_TAG_RE = /P\.127|DP\.13[45]|maxspeed/i;
const SIGN_TAG_KEYS = ['traffic_sign', 'traffic_sign:forward', 'traffic_sign:backward', 'code'];

/**
 * Thẻ của nút có thể là biển R.420 / R.421 không (phép thử rẻ, chỉ để biết có nên gọi mapItems; bộ máy biển báo mới
 * quyết định đó có thật là biển khu đông dân cư cho chiều đi không).
 */
export function maybeZoneSign(tags) {
  if (!tags) return false;
  return SIGN_TAG_KEYS.some((k) => tags[k] != null && ZONE_TAG_RE.test(String(tags[k])));
}

/** Như maybeZoneSign, cho biển tốc độ tối đa P.127 và biển hết hạn chế DP.134 / DP.135 (kể cả nút có thẻ maxspeed). */
export function maybeLimitSign(tags) {
  if (!tags) return false;
  if (tags.maxspeed != null) return true;
  return SIGN_TAG_KEYS.some((k) => tags[k] != null && LIMIT_TAG_RE.test(String(tags[k])));
}

/** Mã biển của mục là R.420 / R.421 (kể cả biến thể chữ cái), hoặc null. */
export function zoneCode(code) {
  const m = /^(R\.42[01])[a-z]?$/.exec(String(code ?? ''));
  return m ? m[1] : null;
}

/**
 * Loại mục cho SignedTracker: 'P.127' (biển tốc độ tối đa P.127, P.127a/b/c, kể cả điểm cộng đồng, điểm tự đánh dấu,
 * camera có ghi giới hạn: bên gọi đặt code 'P.127'), 'end' (DP.134 "Hết tốc độ tối đa cho phép", DP.135 "Hết tất cả các
 * lệnh cấm"), 'J' (nút giao), hoặc null. QCVN 41:2024 mục 26.8: P.127 có hiệu lực tới nút giao kế tiếp hoặc tới biển hết.
 */
export function limitCode(code) {
  const c = String(code ?? '');
  if (/^P\.127[a-c]?$/.test(c)) return 'P.127';
  if (c === 'DP.134' || c === 'DP.135') return 'end';
  if (c === 'J') return 'J';
  return null;
}

/**
 * Phát hiện quay đầu từ chuỗi bước đi (chiều dài m, hướng độ): tổng góc rẽ có dấu trong TURN_WINDOW m cuối đạt
 * TURN_REVERSE độ. Đường đèo có khúc cua tay áo cũng bị coi là quay đầu: khi đó ứng dụng về "không biết" (thấp hơn).
 */
export class TurnWatch {
  constructor() {
    this.reset();
  }

  reset() {
    this.brg = null;
    this.odo = 0; // quãng đã đi tới đầu bước đang xét (m)
    this.hist = []; // [{ at (m, chỗ rẽ), turn (độ, có dấu) }]
  }

  /** Thêm một bước (đi len m theo hướng brg); true khi vừa quay đầu (sau đó bắt đầu đếm lại). */
  push(len, brg) {
    if (!(len > 0) || !Number.isFinite(brg)) return false;
    const at = this.odo;
    this.odo += len;
    if (this.brg != null) this.hist.push({ at, turn: angleDiff(this.brg, brg) });
    this.brg = brg;
    // Chỉ giữ các chỗ rẽ trong TURN_WINDOW m tính tới chỗ rẽ mới nhất (đầu bước này), không tính chiều dài bước này.
    while (this.hist.length && this.hist[0].at < at - TURN_WINDOW) this.hist.shift();
    const sum = this.hist.reduce((a, h) => a + h.turn, 0);
    if (Math.abs(sum) >= TURN_REVERSE) {
      this.hist = [];
      return true;
    }
    return false;
  }
}

/** Quãng đi, vị trí nhảy và quay đầu giữa các lần định vị (dùng chung cho hai bộ theo dõi dưới đây). */
class Motion {
  constructor() {
    this.reset();
  }

  reset() {
    this.last = null;
    this.anchor = null;
    this.turns = new TurnWatch();
  }

  /** → { moved (m), jump, reversed } */
  step(coord, speed) {
    const moved = this.last ? distance(this.last, coord) : 0;
    this.last = coord;
    if (moved > ZONE_JUMP) {
      this.anchor = coord;
      this.turns.reset();
      return { moved, jump: true, reversed: false };
    }
    let reversed = false;
    const still = Number.isFinite(speed) && speed < 1.5; // đứng yên: không đo hướng (GPS trôi)
    if (!this.anchor) this.anchor = coord;
    else if (!still) {
      const d = distance(this.anchor, coord);
      if (d >= TURN_STEP) {
        reversed = this.turns.push(d, bearing(this.anchor, coord));
        this.anchor = coord;
      }
    }
    return { moved, jump: false, reversed };
  }
}

/**
 * Các biển còn ở phía trước và các biển vừa đi qua. near(code): khoảng cách (m) tối đa để một biển biến mất khỏi danh
 * sách được coi là đã đi qua. Quay đầu thì mọi biển đang chờ bị bỏ (xe không đi tới chúng nữa).
 */
class PassWatch {
  constructor(near) {
    this.near = near;
    this.pending = new Map(); // khoá mục → { code, value, dist (m, ước theo quãng đã đi) }
  }

  /**
   * @param items [{ key, code, value?, distance }] đã lọc (code đã chuẩn hoá); null khi lần này không xét
   * @returns các biển vừa đi qua, theo thứ tự đi qua: [{ code, value, dist }] (dist ≤ 0: đã qua chừng ấy m)
   */
  step(moved, items, reversed) {
    if (reversed) {
      this.pending.clear();
      return [];
    }
    if (moved > 0) for (const p of this.pending.values()) p.dist -= moved;
    const passed = [];
    if (Array.isArray(items)) {
      const seen = new Set();
      for (const it of items) {
        seen.add(it.key);
        this.pending.set(it.key, { code: it.code, value: it.value ?? null, dist: it.distance });
      }
      for (const [key, p] of this.pending) {
        if (seen.has(key)) continue;
        this.pending.delete(key);
        if (p.dist <= this.near(p.code)) passed.push(p); // không còn phía trước, vừa ở rất gần: đã đi qua
        // còn xa mà biến mất: xe đã rẽ đi nơi khác, bỏ
      }
    } else {
      for (const [key, p] of this.pending) {
        if (p.dist > 0) continue;
        this.pending.delete(key);
        passed.push(p);
      }
    }
    // Qua nhiều biển một lúc: xét theo thứ tự đi qua (biển qua sớm hơn có dist âm hơn).
    return passed.sort((a, b) => a.dist - b.dist);
  }
}

/** Lọc và chuẩn hoá danh sách mục: chỉ mục có khoá, khoảng cách hữu hạn và mã mà code(…) nhận. */
function cleanItems(items, code) {
  if (!Array.isArray(items)) return null;
  const out = [];
  for (const it of items) {
    const c = code(it?.code);
    if (!c || typeof it.key !== 'string' || !Number.isFinite(it.distance)) continue;
    out.push({ key: it.key, code: c, value: Number.isFinite(it.value) ? it.value : null, distance: it.distance });
  }
  return out;
}

/** Cùng một đường mà chiều đi đảo lại (chiều đã biết của SpeedMonitor.dir): quay đầu. Cập nhật mốc. */
function sameWayReversed(tracker, way, dir) {
  if (!way) return false;
  const d = dir === 1 || dir === -1 ? dir : 0;
  const lw = tracker.lastWay;
  const rev = Boolean(lw && lw.id === way.id && d && lw.dir && d !== lw.dir);
  tracker.lastWay = { id: way.id, dir: d || (lw && lw.id === way.id ? lw.dir : 0) };
  return rev;
}

/**
 * Trạng thái khu đông dân cư dọc đường xe đang đi, chỉ từ biển R.420 / R.421 trên bản đồ, cho chiều đi (mục của bộ
 * máy biển báo đã lọc theo chiều). R.420: trong, tới khi gặp R.421 (QCVN 41:2024 D.17, 34.3). R.421: ngoài, nhưng chỉ
 * khi còn chắc: về "không biết" khi xe rẽ sang con đường khác, quay đầu (kể cả sang làn bên kia của đường đôi), đi quá
 * ZONE_OUT_MAX m sau biển, hay đi quá ZONE_GAP m không khớp được đường (khu dân cư kế tiếp hầu như chưa có biển trên bản
 * đồ). Vị trí nhảy xa, đổi chuyến: không biết.
 */
export class ZoneTracker {
  constructor() {
    this.motion = new Motion();
    this.reset();
  }

  reset() {
    this.zone = 'unknown';
    this.rk = null;
    this.watch = new PassWatch((code) => (code === 'R.420' ? ZONE_PASS_NEAR : PASS_STRICT));
    this.pending = this.watch.pending;
    this.motion.reset();
    this.last = null;
    this.outLeft = 0; // m còn được coi là "ngoài" sau R.421
    this.gap = 0; // m đã đi mà không khớp được đường, khi đang "ngoài"
    this.lastWay = null;
  }

  state() {
    return { zone: this.zone, src: this.zone === 'unknown' ? null : 'sign' };
  }

  #unknown() {
    this.zone = 'unknown';
    this.rk = null;
  }

  /**
   * @param fix   { coord, speed? }
   * @param way   đường đã chắc (SpeedMonitor.way) hoặc null
   * @param items [{ key, code, distance }] biển phía trước lúc này (mục khác R.420/R.421 bị bỏ qua); [] khi chắc chắn
   *              không có; null khi lần này không xét (giữ khoảng cách ước theo quãng đã đi)
   * @param opts  { dir: chiều đi đã biết trên way (SpeedMonitor.dir: +1/−1, 0 khi chưa biết) }
   */
  update(fix, way, items, { dir = 0 } = {}) {
    const coord = fix && Array.isArray(fix.coord) ? fix.coord : null;
    if (!coord) return this.state();
    const m = this.motion.step(coord, fix.speed);
    this.last = coord;
    if (m.jump) {
      this.pending.clear();
      this.#unknown();
      this.lastWay = null;
      return this.state();
    }
    const reversed = m.reversed || sameWayReversed(this, way, dir);
    if (this.zone === 'out') {
      this.outLeft -= m.moved;
      if (reversed || this.outLeft <= 0) this.#unknown();
    }
    const passed = this.watch.step(m.moved, cleanItems(items, zoneCode), reversed);
    for (const p of passed) {
      if (p.code === 'R.420') {
        this.zone = 'in';
        this.rk = null;
      } else {
        this.zone = 'out';
        this.rk = roadKey(way);
        this.outLeft = ZONE_OUT_MAX + Math.min(0, p.dist);
        this.gap = 0;
      }
    }
    if (this.zone === 'out') {
      if (!way) {
        this.gap += m.moved;
        if (this.gap > ZONE_GAP) this.#unknown();
      } else {
        this.gap = 0;
        const rk = roadKey(way);
        if (this.rk == null) this.rk = rk;
        else if (rk !== this.rk) this.#unknown();
      }
    }
    return this.state();
  }
}

/**
 * Biển tốc độ tối đa thật (P.127 trên bản đồ, điểm cộng đồng đã kiểm tra, điểm tự đánh dấu "Tốc độ tối đa thay đổi",
 * camera có ghi giới hạn) mà xe vừa đi qua trên con đường đang đi. Khi còn hiệu lực thì không có ước tính theo luật
 * (biển luôn thắng ước tính: QCVN 41:2024 D.17 d). Hết hiệu lực (QCVN 41:2024 mục 26.8) khi qua nút giao kế tiếp (cách
 * biển hơn JUNCTION_SKIP m) hay biển DP.134 / DP.135; ứng dụng cũng thôi khi xe rẽ sang con đường khác hay quay đầu.
 * Mất dữ liệu hay vị trí nhảy xa thì vẫn giữ (không biết đã qua nút giao chưa: thà không có ước tính).
 */
export class SignedTracker {
  constructor() {
    this.motion = new Motion();
    this.reset();
  }

  reset() {
    this.active = false;
    this.n = null;
    this.rk = null;
    this.at = 0; // vị trí biển trên đồng hồ quãng đường (m)
    this.odo = 0;
    this.watch = new PassWatch((code) => (code === 'P.127' ? ZONE_PASS_NEAR : PASS_STRICT));
    this.pending = this.watch.pending;
    this.motion.reset();
    this.lastWay = null;
  }

  state() {
    return this.active ? { active: true, n: this.n } : { active: false, n: null };
  }

  #end() {
    this.active = false;
    this.n = null;
    this.rk = null;
  }

  /**
   * @param items [{ key, code ('P.127', 'P.127a'…, 'DP.134', 'DP.135', 'J' cho nút giao), value?, distance }]; [] khi
   *              chắc chắn không có; null khi lần này không xét
   * @param opts  { dir } như ZoneTracker.update
   */
  update(fix, way, items, { dir = 0 } = {}) {
    const coord = fix && Array.isArray(fix.coord) ? fix.coord : null;
    if (!coord) return this.state();
    const m = this.motion.step(coord, fix.speed);
    if (m.jump) {
      this.pending.clear();
      this.lastWay = null;
      return this.state();
    }
    this.odo += m.moved;
    const reversed = m.reversed || sameWayReversed(this, way, dir);
    if (reversed && this.active) this.#end(); // biển của chiều bên kia
    for (const p of this.watch.step(m.moved, cleanItems(items, limitCode), reversed)) {
      const pos = this.odo + Math.min(0, p.dist);
      if (p.code === 'P.127') {
        this.active = true;
        this.n = p.value;
        this.rk = roadKey(way);
        this.at = pos;
      } else if (this.active && (p.code === 'end' || pos - this.at > JUNCTION_SKIP)) this.#end();
    }
    if (this.active && way) {
      const rk = roadKey(way);
      if (this.rk == null) this.rk = rk;
      else if (rk !== this.rk) this.#end();
    }
    return this.state();
  }
}
