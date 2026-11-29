// "Biển báo trên tuyến": phần thuần logic, không đụng tới DOM, dùng được cả trong worker (js/routescan-worker.js).
// 1. Các ô dữ liệu (ô Overpass của roaddata.js) mà tuyến đi qua, kể cả dải 200 m hai bên (routeCells).
// 2. Chia tuyến thành các đoạn 1500 m, đoạn sau bắt đầu sau đoạn trước 1300 m (routeWindows), rồi xét từng đoạn bằng
//    đúng bộ máy biển báo lúc dẫn đường (routeWindowItems trong signengine.js) — RouteEvaluator.
// 3. Gộp các đoạn thành một danh sách theo thứ tự trên tuyến, giới hạn tốc độ thành một "hồ sơ" theo quãng đường,
//    tóm tắt cho thẻ tuyến (summarize, summaryText).
// Chỉ dùng dữ liệu có thật (OpenStreetMap đã tải về máy); đoạn chưa có dữ liệu thì không có mục nào, không đoán.

import { pointAtDistance } from './geo.js';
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
 * Hồ sơ giới hạn tốc độ dọc tuyến từ các đoạn đã xét → [[sA, sB, kmh | null, wayId, dir, against]], theo s, không chồng
 * nhau (mỗi đoạn chỉ góp phần riêng của nó). Quãng không khớp được đường hoặc đường không ghi giới hạn: kmh = null.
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
      const entry = [a, b, p.limit ?? null, p.wayId ?? null, p.dir || 0, Boolean(p.against)];
      if (last && last[2] === entry[2] && last[3] === entry[3] && last[4] === entry[4] && Math.abs(last[1] - a) < 1) last[1] = b;
      else out.push(entry);
    }
  }
  return out;
}

/** Giới hạn (km/h) ở vị trí s theo hồ sơ, hoặc null khi không biết. */
export function limitAt(profile, s) {
  for (const e of profile || []) if (s >= e[0] && s < e[1]) return e[2];
  return null;
}

/**
 * Dòng "Tốc độ tối đa N km/h" ở chỗ giới hạn đã biết đổi khác giới hạn đã biết trước đó (quãng không có dữ liệu ở giữa
 * thì bỏ qua, không đọc lại cùng trị số), như cách bộ máy biển báo nhớ giới hạn gần nhất. Giới hạn đầu tiên đã biết
 * cũng là một dòng. Theo nhóm "Biển tốc độ" của cài đặt.
 */
export function limitRows(profile, settings = null) {
  const out = [];
  let last = null;
  for (const [sA, , kmh, wayId, dir, against] of profile || []) {
    if (kmh == null) continue;
    if (kmh !== last && !against) {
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
    last = kmh;
  }
  return out;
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
        return { id: j.id, route: j.route, primary: Boolean(j.primary), cells, windows, total: lengthOfRoute(j.route) };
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
            now: nowAt(w.s0),
            nowAt,
          });
        } catch {
          res = { items: [], pieces: [] };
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
   * Kết quả hiện có của một tuyến: { items, profile, evaluated (m đã xét), missing (m chưa có dữ liệu), stale (m dùng dữ
   * liệu cũ), total, done (không còn đoạn chờ xét), cells, known (số ô đã biết tình trạng) }.
   */
  summaryOf(job) {
    const parts = job.windows.filter((w) => w.status === 'done' && w.result).map((w) => ({ window: w, ...w.result }));
    const profile = limitProfile(parts);
    const items = mergeRouteItems(parts).map((it) => {
      const w = parts.find((p) => it.s >= p.window.ownStart && it.s < p.window.ownEnd);
      const row = { ...it, group: signGroup(it) };
      if (w && w.window.stale) row.stale = true;
      return row;
    });
    const rows = [...items, ...limitRows(profile, this.opts.settings).map((r) => ({ ...r, group: 'limit' }))].sort((a, b) => a.s - b.s);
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
 * cả tuyến), missing (0..1 chưa có dữ liệu) }. rows: danh sách cuối cùng (có group); profile: hồ sơ tốc độ.
 */
export function summarize(rows, profile, { evaluated = 0, missing = 0, total = 0 } = {}) {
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
  return {
    cameras,
    signs,
    limitMin: values.length ? Math.min(...values) : null,
    limitMax: values.length ? Math.max(...values) : null,
    limitCoverage: evaluated > 0 ? Math.min(1, known / evaluated) : 0,
    scanned: total > 0 ? Math.min(1, evaluated / total) : 0,
    missing: total > 0 ? Math.min(1, missing / total) : 0,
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
  const progress = st.progress ?? sum?.scanned ?? 0;
  if (!parts.length && st.scanning) return `Đang kiểm tra biển báo trên tuyến… ${pct(progress)}`;
  let text = parts.length ? `Trên tuyến: ${parts.join(' · ')}` : 'Trên tuyến: chưa có biển hay camera nào trong dữ liệu';
  if (st.paused) text += ' · tạm dừng kiểm tra';
  else if (st.scanning) text += ` · đang quét ${pct(progress)}`;
  else if (sum && sum.missing > 0.005) text += ` · chưa có dữ liệu ${pct(sum.missing)} tuyến`;
  return text;
}
