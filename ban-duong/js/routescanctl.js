// "Biển báo trên tuyến", phía trang: điểm cảnh báo dọc tuyến (camera, trạm thu phí, điểm cộng đồng, điểm tự đánh
// dấu), danh sách cuối cùng, và bộ quét tải dần dữ liệu đường dọc tuyến (RouteScanner).
// Bộ quét hỏi Overpass từng ô một, chỉ khi lượt tải quanh xe không bận (chung hàng `pending` của RoadData), dùng lại dữ
// liệu đã lưu, nghỉ giữa hai truy vấn, giới hạn số ô mỗi tuyến và mỗi ngày, lùi dần khi máy chủ bận, và bỏ hết khi đổi
// tuyến. Việc đọc dữ liệu đã lưu và xét biển chạy trong worker (js/routescan-worker.js) để bản đồ không giật; không có
// worker thì chạy ngay trên trang, từng bước nhỏ.

import { bearing, projectOnSegment } from './geo.js';
import { ALERT_DUP_M, describePoint, pointApplies, pointLimit, sameThing, SETTING_OF, sourceRank } from './alerts.js';
import { readCachedCell, RoadData, writeCachedCell } from './roaddata.js';
import {
  codeLine,
  estimateRoute,
  legalOn,
  limitAt,
  limitRows,
  ROUTE_POINT_NEAR,
  RouteEvaluator,
  SAME_KIND_GAP,
  summarize,
  summaryText,
} from './routescan.js';

// ---------------------------------------------------------------------------------------------
// Điểm cảnh báo dọc tuyến
// ---------------------------------------------------------------------------------------------

const BUCKET = 0.001; // ô lưới tra đoạn tuyến (~110 m)
const PASS_GAP = 100; // hai lần tuyến đi gần cùng một điểm cách nhau quá chừng này (m) dọc tuyến: hai lần đi qua
const SOURCE_TEXT = { osm: 'bản đồ', community: 'cộng đồng', report: 'tự đánh dấu' };

const sourceOf = (p) => (p.kind === 'report' ? 'report' : p.src === 'community' ? 'community' : 'osm');

/** Lưới các đoạn tuyến: khoá ô → [chỉ số đoạn]; mỗi đoạn vào mọi ô mà khung của nó (nới ROUTE_POINT_NEAR m) chạm tới. */
function segmentGrid(coords) {
  const grid = new Map();
  const pad = (ROUTE_POINT_NEAR + 5) / 111320;
  for (let i = 0; i + 1 < coords.length; i++) {
    const [a, b] = [coords[i], coords[i + 1]];
    const k = Math.max(0.05, Math.cos((a[1] * Math.PI) / 180));
    const x0 = Math.floor((Math.min(a[0], b[0]) - pad / k) / BUCKET);
    const x1 = Math.floor((Math.max(a[0], b[0]) + pad / k) / BUCKET);
    const y0 = Math.floor((Math.min(a[1], b[1]) - pad) / BUCKET);
    const y1 = Math.floor((Math.max(a[1], b[1]) + pad) / BUCKET);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = `${x}:${y}`;
        const list = grid.get(key);
        if (list) list.push(i);
        else grid.set(key, [i]);
      }
    }
  }
  return grid;
}

/** Hướng tuyến ở đoạn i (đoạn quá ngắn thì lấy đoạn kế tiếp), như AlertEngine. */
function headingAtSeg(coords, i) {
  for (let k = Math.max(0, i); k < coords.length - 1 && k < i + 5; k++) {
    const [a, b] = [coords[k], coords[k + 1]];
    if (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) > 1e-6) return bearing(a, b);
  }
  return null;
}

/** Các lần tuyến đi qua gần điểm p (≤ ROUTE_POINT_NEAR m) → [{ s, seg, dist }], mỗi lần đi qua một mục. */
function passesNear(route, grid, p) {
  const { coords, cum } = route;
  const list = grid.get(`${Math.floor(p.coord[0] / BUCKET)}:${Math.floor(p.coord[1] / BUCKET)}`);
  if (!list) return [];
  const hits = [];
  for (const i of list) {
    const pr = projectOnSegment(p.coord, coords[i], coords[i + 1]);
    if (pr.dist > ROUTE_POINT_NEAR) continue;
    hits.push({ s: cum[i] + pr.t * (cum[i + 1] - cum[i]), seg: i, dist: pr.dist });
  }
  hits.sort((a, b) => a.s - b.s);
  const out = [];
  for (const h of hits) {
    const last = out[out.length - 1];
    if (last && h.s - last.end <= PASS_GAP) {
      last.end = h.s;
      if (h.dist < last.dist) Object.assign(last, { s: h.s, seg: h.seg, dist: h.dist });
    } else out.push({ ...h, end: h.s });
  }
  return out;
}

/**
 * Điểm cảnh báo dọc tuyến → các dòng, theo đúng cách AlertEngine báo khi dẫn đường: điểm cách tuyến không quá 40 m,
 * hướng của điểm (camera forward/backward, trục số độ, hướng của điểm tự đánh dấu) so với hướng tuyến tại đó, theo
 * công tắc từng loại; lọc hướng trước rồi mới gộp các điểm là cùng một thứ (bản đồ thắng, rồi cộng đồng, rồi tự đánh
 * dấu), nên camera của chiều bên kia không bao giờ che camera của chiều đang đi.
 * @param points [{ id, kind, coord, … }] (điểm bản đồ không có đường ngang đường sắt, cộng đồng, tự đánh dấu)
 * @param opts   { settings, profile (hồ sơ tốc độ, cho camera tốc độ không ghi giới hạn) }
 */
export function routePoints(route, points, { settings = null, profile = null } = {}) {
  if (!route || !Array.isArray(route.coords) || route.coords.length < 2) return [];
  const grid = segmentGrid(route.coords);
  const enabled = (p) => !(settings && settings[SETTING_OF[p.kind]] === false);
  const cands = [];
  for (const p of points || []) {
    if (!p || !Array.isArray(p.coord) || p.kind === 'rail' || !enabled(p)) continue;
    for (const pass of passesNear(route, grid, p)) {
      const heading = headingAtSeg(route.coords, pass.seg);
      if (!pointApplies(p, heading)) continue; // camera hay điểm của chiều đường bên kia, của đường cắt ngang
      cands.push({ point: p, s: pass.s });
    }
  }
  cands.sort((a, b) => a.s - b.s);
  const kept = [];
  for (const c of cands) {
    const same = kept.find((k) => Math.abs(k.s - c.s) <= 2 * ALERT_DUP_M && sameThing(k.point, c.point));
    if (!same) {
      kept.push({ ...c, also: new Set() });
      continue;
    }
    if (sourceRank(c.point) < sourceRank(same.point)) {
      same.also.add(sourceOf(same.point));
      same.point = c.point;
      same.s = c.s;
    } else if (sourceOf(c.point) !== sourceOf(same.point)) same.also.add(sourceOf(c.point));
  }
  return kept.map(({ point: p, s, also }) => {
    const source = sourceOf(p);
    const info = p.info || describePoint(p);
    const camera = p.kind === 'camera';
    const group = camera ? 'camera' : p.kind === 'toll' ? 'toll' : source === 'osm' ? 'info' : source;
    let note = null;
    if (camera && p.sub === 'speed' && !p.limit) {
      const lim = limitAt(profile, s);
      if (lim != null) note = `Giới hạn của đường ở đó: ${lim} km/h`;
    }
    also.delete(source);
    const item = p.item || null; // mục dữ liệu cộng đồng
    return {
      key: `p:${p.id}:${Math.round(s)}`,
      s,
      coord: p.coord,
      group,
      sub: camera ? p.enf || p.sub || 'traffic' : null,
      kind: p.kind,
      title: info.title,
      icon: info.icon || p.icon || 'hazard',
      note,
      source,
      also: [...also],
      pointId: p.id,
      // Điểm cộng đồng là biển (tốc độ tối đa, biển có mã): đếm là biển, gộp với biển cùng loại của bản đồ.
      code: item?.type === 'speed-limit' ? 'P.127' : item?.type === 'sign' ? item.code || null : null,
      value: item?.type === 'speed-limit' ? (item.value ?? null) : null,
      countAsSign: item?.type === 'speed-limit' || item?.type === 'sign',
      // Biển tốc độ tối đa thật (camera có ghi giới hạn, điểm cộng đồng, điểm tự đánh dấu): không có ước tính sau đó.
      signLimit: pointLimit(p),
    };
  });
}

/** Chữ nguồn của một dòng: "bản đồ", "bản đồ · cộng đồng"… */
export function sourceText(row) {
  return [row.source, ...(row.also || [])].map((s) => SOURCE_TEXT[s] || s).join(' · ');
}

/**
 * Danh sách cuối cùng: biển (từ worker) và điểm (routePoints) theo thứ tự s. Điểm cộng đồng là biển tốc độ hay biển có
 * mã mà bản đồ có cùng biển, cùng trị số trong SAME_KIND_GAP m thì gộp vào dòng của bản đồ ("bản đồ · cộng đồng").
 */
export function combineRows(signRows, pointRows) {
  const signs = (signRows || []).map((r) => ({ ...r, source: 'osm', also: [] }));
  const points = [];
  for (const p of pointRows || []) {
    if (p.code) {
      const dup = `${p.code}|${p.value ?? ''}`;
      const hit = signs.find((r) => r.dup === dup && Math.abs(r.s - p.s) <= SAME_KIND_GAP);
      if (hit) {
        if (!hit.also.includes(p.source)) hit.also.push(p.source);
        continue;
      }
    }
    points.push(p);
  }
  return [...signs, ...points].sort((a, b) => a.s - b.s);
}

// ---------------------------------------------------------------------------------------------
// Bộ quét
// ---------------------------------------------------------------------------------------------

export const SCAN_GAP = 3000; // nghỉ sau mỗi truy vấn của bộ quét (ms): lượt tải quanh xe luôn có chỗ chen vào
export const PREVIEW_CELLS = 40; // số ô tải tối đa khi mới xem tuyến (chưa bấm "Bắt đầu")
export const AHEAD_M = 40e3; // khi đang dẫn đường: chỉ tải các ô trong chừng này (m) phía trước xe
export const BEHIND_M = 500;
export const ROUTE_CELLS_MAX = 200; // số ô tải tối đa cho một chuyến (kể cả các lần tìm lại đường)
export const DAY_CELLS_MAX = 400; // số ô bộ quét tải tối đa mỗi ngày trên máy này
export const DAY_BYTES_MAX = 300e6; // dung lượng câu trả lời tối đa mỗi ngày (ký tự)
export const BACKOFF_FIRST = 60e3; // máy chủ không trả lời: chờ chừng này rồi thử lại, gấp đôi mỗi lần, tối đa BACKOFF_MAX
export const BACKOFF_MAX = 600e3;
export const FAIL_PAUSE = 3; // chừng này ô liên tiếp tải hỏng: tạm dừng ("Máy chủ bản đồ đang bận…")
// Một ô tải hỏng thì để riêng ô đó: thử lại sau CELL_RETRY (gấp đôi mỗi lần), các ô khác vẫn được tải tiếp; hỏng tới
// CELL_TRIES lần trong một chuyến thì thôi ô đó (đoạn tuyến cần nó ghi "chưa có dữ liệu").
export const CELL_RETRY = 300e3;
export const CELL_TRIES = 3;
// Xem tuyến tới nơi khác trong chừng này (ms) sau lần xem trước: vẫn tính chung 40 ô của lần xem trước.
export const PREVIEW_SHARE = 30 * 60e3;
// Đang dẫn đường: xe chậm hay nhanh hơn dự kiến quá chừng này (ms) thì ước lại giờ tới từng chỗ (luật theo giờ),
// nhiều nhất mỗi RETIME_GAP một lần.
export const RETIME_DRIFT = 5 * 60e3;
export const RETIME_GAP = 5 * 60e3;
const BUSY_RETRY = 1500; // lượt tải quanh xe đang chạy: thử lại sau chừng này (ms)
const LIVE_FAIL_WAIT = 60e3; // lượt tải quanh xe vừa hỏng ô này: để sau
const DAY_KEY = 'banduong:routescan-day';

const localDay = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Phần chạy trên trang (không có worker): đọc bộ đệm và xét biển ngay trên trang, tải ô qua RoadData.scanCell. */
export class LocalBackend {
  /**
   * @param deps { roads: RoadData quanh xe, cache: { get, put } (mặc định IndexedDB), maxCells, pace() → ms nghỉ giữa
   *               hai đoạn xét (xe đang chạy thì nghỉ lâu hơn), yieldFn: nhường lượt (kiểm thử) }
   */
  constructor({ roads, cache = { get: readCachedCell, put: writeCachedCell }, maxCells = 12, pace = () => 0, yieldFn } = {}) {
    this.live = roads;
    this.cache = cache;
    this.listener = () => {};
    this.evaluator = new RouteEvaluator({
      roads: new RoadData({ maxCells, cache, fetchImpl: () => Promise.reject(new Error('không tải ở đây')) }),
      readCell: (key) => cache.get(key),
      pace,
      ...(yieldFn ? { yieldFn } : {}),
    });
    this.evaluator.onEvent = (e) => this.listener(e);
  }

  onEvent(fn) {
    this.listener = fn;
  }

  setRoutes(gen, jobs, opts) {
    this.evaluator.setRoutes(gen, jobs, opts);
  }

  async fetch(gen, cell) {
    let prev = null;
    try {
      prev = await this.cache.get(cell.key); // bản đang lưu (cũ): không nhận bản tải về kém hơn nó
    } catch {
      prev = null;
    }
    const r = await this.live.scanCell(cell.cx, cell.cy, { prev });
    if (r.ok) this.evaluator.stored([cell.key]);
    return { ok: r.ok, index: r.index, bytes: r.bytes, reason: r.reason || null };
  }

  stored(keys) {
    this.evaluator.stored(keys);
  }

  depart(gen, departAt, fromS = 0) {
    this.evaluator.depart(departAt, fromS);
  }

  cancel(gen) {
    this.evaluator.cancel(gen);
  }

  terminate() {
    this.evaluator.cancel();
  }
}

/** Phần chạy trong worker (js/routescan-worker.js): chỉ hình học tuyến đi vào, danh sách nhỏ đi ra. */
export class WorkerBackend {
  constructor({ createWorker = (url) => new Worker(url, { type: 'module', name: 'ban-duong-routescan' }), url } = {}) {
    this.listener = () => {};
    this.fetches = new Map();
    this.seq = 0;
    this.errors = 0;
    this.worker = createWorker(url || new URL('./routescan-worker.js', import.meta.url));
    this.worker.onmessage = (e) => this.#onMessage(e.data);
    this.worker.onerror = (e) => {
      e?.preventDefault?.();
      this.errors++;
      this.#failAll();
      this.listener({ t: 'broken', errors: this.errors });
    };
  }

  #onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'fetched') {
      const done = this.fetches.get(m.id);
      this.fetches.delete(m.id);
      done?.({ ok: Boolean(m.ok), index: m.index, bytes: m.bytes || 0, reason: m.reason || null });
      return;
    }
    this.listener(m);
  }

  #failAll() {
    for (const done of this.fetches.values()) done({ ok: false, index: 0, bytes: 0 });
    this.fetches.clear();
  }

  onEvent(fn) {
    this.listener = fn;
  }

  setRoutes(gen, jobs, opts) {
    this.worker.postMessage({
      t: 'route',
      gen,
      opts,
      jobs: jobs.map((j) => ({ id: j.id, primary: Boolean(j.primary), coords: j.route.coords, cum: Array.from(j.route.cum), duration: j.route.duration || 0 })),
    });
  }

  fetch(gen, cell, start = 0) {
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.fetches.set(id, resolve);
      this.worker.postMessage({ t: 'fetch', id, gen, key: cell.key, cx: cell.cx, cy: cell.cy, start });
    });
  }

  stored(keys) {
    this.worker.postMessage({ t: 'cells', keys: [...keys] });
  }

  depart(gen, departAt, fromS = 0) {
    this.worker.postMessage({ t: 'depart', gen, departAt, fromS });
  }

  cancel(gen) {
    this.worker.postMessage({ t: 'cancel', gen });
  }

  terminate() {
    this.#failAll();
    this.worker.terminate();
  }
}

/**
 * Bộ quét biển dọc tuyến. Trạng thái (snapshot().status): 'idle' | 'reading' (đang đọc dữ liệu đã lưu, đang xét) |
 * 'fetching' (một ô đang tải) | 'waiting' (nghỉ giữa hai truy vấn, hay chờ lượt tải quanh xe) | 'done' | 'capped' (hết
 * lượt tải cho phép) | 'paused' (máy chủ bận) | 'offline' | 'off' (tắt "Kiểm tra biển báo trên tuyến": chỉ dùng dữ liệu
 * đã có) | 'saver' (máy bật tiết kiệm dữ liệu, chưa dẫn đường: chỉ dùng dữ liệu đã có) | 'full' (không ghi được vào
 * bộ nhớ máy: thôi tải).
 */
export class RouteScanner {
  /**
   * @param deps { roads: RoadData quanh xe, backend: LocalBackend | WorkerBackend (hoặc makeBackend() → backend),
   *               online() → bool, visible() → bool, enabled() → bool (cài đặt routeScan), saveData() → bool (máy
   *               đang bật tiết kiệm dữ liệu: chỉ tải khi đang dẫn đường), now() → ms,
   *               storage: { getItem, setItem } (bộ đếm mỗi ngày), setTimeout, clearTimeout }
   */
  constructor(deps) {
    this.roads = deps.roads;
    this.makeBackend = deps.makeBackend || (() => deps.backend);
    this.online = deps.online || (() => typeof navigator === 'undefined' || navigator.onLine !== false);
    this.visible = deps.visible || (() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
    this.enabled = deps.enabled || (() => true);
    this.saveData = deps.saveData || (() => typeof navigator !== 'undefined' && navigator.connection?.saveData === true);
    this.now = deps.now || (() => Date.now());
    this.storage = deps.storage || null;
    this.setTimeout = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeout = deps.clearTimeout || ((t) => clearTimeout(t));
    this.listeners = new Set();
    this.gen = 0;
    this.session = null;
    this.status = 'idle';
    this.timer = null;
    this.inflight = null;
    this.failures = 0;
    this.backoffUntil = 0;
    this.cellFails = new Map(); // khoá ô → { n: số lần hỏng trong chuyến, retryAt }
    this.previewLog = null; // { at: lúc tải ô gần nhất khi xem tuyến, n: số ô đã tải khi xem tuyến } (PREVIEW_SHARE)
    this.storeFull = false; // ghi bộ đệm trên máy hỏng (bộ nhớ đầy): thôi tải cho tới chuyến sau
    this.backend = null;
    this.#attach(this.makeBackend());
  }

  #attach(backend) {
    this.backend = backend;
    backend.onEvent((e) => this.#onBackend(e, backend));
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit() {
    const snap = this.snapshot();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        /* bên nghe lỗi không làm hỏng bộ quét */
      }
    }
  }

  /**
   * Bắt đầu xét các tuyến (huỷ việc cũ). routes: [{ id, route }]; primaryId: tuyến được tải thêm dữ liệu (tuyến đang
   * chọn); các tuyến khác chỉ dùng dữ liệu đã có. opts: { vehicle, settings, departAt, mode: 'preview' | 'nav',
   * keepBudget: giữ số ô đã tải của chuyến (tìm lại đường) }.
   */
  start(routes, { primaryId, vehicle = 'car', settings = null, departAt = this.now(), mode = 'preview', keepBudget = false } = {}) {
    this.cancel(false);
    const gen = ++this.gen;
    const jobs = (routes || []).filter((r) => r && r.route).map((r) => ({ id: r.id, route: r.route, primary: r.id === primaryId }));
    const kept = keepBudget && this.lastBudget;
    if (!kept) this.cellFails.clear(); // chuyến mới: ô hỏng lần trước được thử lại
    // Xem tuyến tới nơi khác ngay sau lần xem trước: vẫn tính chung số ô của lần xem trước (không tải thêm 40 ô nữa).
    const log = this.previewLog;
    const shared = !kept && log && this.now() - log.at < PREVIEW_SHARE ? log.n : 0;
    if (!kept) this.storeFull = false; // bộ nhớ đầy: cả chuyến (kể cả tìm lại đường) thôi tải; chuyến mới thử lại
    this.session = {
      gen,
      jobs,
      primaryId,
      opts: { vehicle, settings, departAt },
      mode,
      queue: new Map(), // khoá ô → { key, cx, cy, sFirst, sLast, state }
      results: {},
      points: [],
      // Đổi tuyến đang chọn, bấm "Bắt đầu", tìm lại đường: vẫn tính chung số ô đã tải (keepBudget).
      fetched: kept ? this.lastBudget.fetched : 0,
      previewFetched: kept ? this.lastBudget.previewFetched : shared,
      at: null, // vị trí xe trên tuyến (m) khi đang dẫn đường
      retimedAt: this.now(),
      done: false,
    };
    this.failures = 0;
    this.status = 'reading';
    this.backend.setRoutes(gen, jobs, this.session.opts);
    this.#emit();
    return gen;
  }

  /** Bấm "Bắt đầu": chuyển sang chế độ dẫn đường, xét lại luật theo giờ bằng giờ khởi hành thật. */
  depart(departAt = this.now()) {
    const ss = this.session;
    if (!ss) return;
    ss.mode = 'nav';
    ss.opts = { ...ss.opts, departAt };
    ss.retimedAt = this.now();
    this.backend.depart(ss.gen, departAt, 0);
    this.#pump();
  }

  /**
   * Vị trí xe trên tuyến (m), khi đang dẫn đường: chỉ tải các ô từ BEHIND_M sau xe tới AHEAD_M trước xe. Xe chậm hay
   * nhanh hơn dự kiến quá RETIME_DRIFT thì ước lại giờ tới từng chỗ phía trước (luật theo giờ), từ chỗ xe đang ở.
   */
  progress(s) {
    const ss = this.session;
    if (!ss || !Number.isFinite(s)) return;
    ss.at = s;
    this.#retime(ss, s);
    this.#pump();
  }

  #retime(ss, s) {
    if (ss.mode !== 'nav') return;
    const job = ss.jobs.find((j) => j.id === ss.primaryId);
    const route = job?.route;
    const total = route?.cum?.length ? route.cum[route.cum.length - 1] : 0;
    if (!(total > 0) || !(route.duration > 0)) return;
    const now = this.now();
    if (now - ss.retimedAt < RETIME_GAP) return;
    // Giờ khởi hành ứng với chỗ xe đang ở nếu phần còn lại đi đúng tốc độ dự kiến của tuyến.
    const departAt = now - (route.duration * 1000 * Math.min(s, total)) / total;
    if (Math.abs(departAt - ss.opts.departAt) < RETIME_DRIFT) return;
    ss.retimedAt = now;
    ss.opts = { ...ss.opts, departAt };
    this.backend.depart(ss.gen, departAt, Math.max(0, s - BEHIND_M));
  }

  /** Huỷ: bỏ hàng chờ và mọi kết quả cũ. Truy vấn đang chạy không bị huỷ (máy chủ vẫn tính, kết quả được lưu lại). */
  cancel(emit = true) {
    if (this.session) {
      this.lastBudget = { fetched: this.session.fetched, previewFetched: this.session.previewFetched };
      this.backend.cancel(this.session.gen);
    }
    this.gen++;
    this.session = null;
    if (this.timer) this.clearTimeout(this.timer);
    this.timer = null;
    this.status = 'idle';
    if (emit) this.#emit();
  }

  /** Có mạng lại, trang hiện lại, đổi cài đặt: xem có tải tiếp được không. */
  wake() {
    if (this.timer && this.backoffUntil <= this.now()) {
      this.clearTimeout(this.timer);
      this.timer = null;
    }
    this.#pump();
  }

  /** Các ô này vừa được lượt tải quanh xe ghi vào bộ đệm trên máy. */
  stored(keys) {
    const ss = this.session;
    if (ss) for (const k of keys) ss.queue.delete(k);
    this.backend.stored(keys);
  }

  /** Bộ đếm của hôm nay: { day, n (số ô), bytes }. */
  #day() {
    const today = localDay(this.now());
    let d = null;
    try {
      d = JSON.parse(this.storage?.getItem(DAY_KEY) || 'null');
    } catch {
      d = null;
    }
    if (!d || d.day !== today || !Number.isFinite(d.n) || !Number.isFinite(d.bytes)) d = { day: today, n: 0, bytes: 0 };
    return d;
  }

  #count(bytes) {
    const d = this.#day();
    d.n += 1;
    d.bytes += bytes || 0;
    try {
      this.storage?.setItem(DAY_KEY, JSON.stringify(d));
    } catch {
      /* không lưu được: vẫn đếm trong phiên này */
    }
    this.dayMem = d;
  }

  #onBackend(e, from) {
    if (from !== this.backend) return;
    if (e.t === 'broken') {
      // Worker hỏng: chạy ngay trên trang (nếu bên tạo cho phép), làm lại phiên đang có.
      const next = this.fallback ? this.fallback() : null;
      if (next) {
        try {
          this.backend.terminate?.();
        } catch {
          /* bỏ qua */
        }
        this.#attach(next);
        const ss = this.session;
        if (ss) this.backend.setRoutes(ss.gen, ss.jobs, ss.opts);
      }
      return;
    }
    const ss = this.session;
    if (!ss || e.gen !== ss.gen) return; // kết quả của tuyến cũ
    if (e.t === 'need') {
      for (const c of e.cells) {
        const gaveUp = (this.cellFails.get(c.key)?.n || 0) >= CELL_TRIES; // ô đã hỏng quá nhiều lần trong chuyến này
        if ((c.state === 'missing' || c.state === 'stale') && !gaveUp) {
          if (!ss.queue.has(c.key)) ss.queue.set(c.key, c);
        } else ss.queue.delete(c.key);
      }
      this.#pump();
    } else if (e.t === 'result') {
      ss.results = e.results || {};
      ss.points = e.points || [];
      const main = ss.results[ss.primaryId];
      ss.done = Boolean(main && main.done);
      if (!this.inflight && !this.timer) this.#pump();
      this.#emit();
    }
  }

  #candidates() {
    const ss = this.session;
    const cells = [...ss.queue.values()].sort((a, b) => a.sFirst - b.sFirst);
    if (ss.mode !== 'nav') return cells;
    const pos = ss.at ?? 0; // chưa có định vị trên tuyến: tính từ đầu tuyến
    return cells.filter((c) => c.sLast >= pos - BEHIND_M && c.sFirst <= pos + AHEAD_M);
  }

  #setStatus(st) {
    if (this.status !== st) {
      this.status = st;
      this.#emit();
    }
  }

  #later(ms) {
    if (this.timer) this.clearTimeout(this.timer);
    this.timer = this.setTimeout(() => {
      this.timer = null;
      this.#pump();
    }, ms);
  }

  #pump() {
    const ss = this.session;
    if (!ss || this.inflight || this.timer) return;
    const idle = () => this.#setStatus(ss.done ? 'done' : 'reading');
    if (!this.enabled()) return this.#setStatus('off');
    const now = this.now();
    if (now < this.backoffUntil) {
      this.#later(this.backoffUntil - now);
      return this.#setStatus(this.failures >= FAIL_PAUSE ? 'paused' : 'waiting');
    }
    const list = this.#candidates();
    if (!list.length) return idle();
    let online = true;
    try {
      online = this.online() !== false;
    } catch {
      online = true;
    }
    if (!online) return this.#setStatus('offline');
    if (this.storeFull) return this.#setStatus('full');
    if (ss.mode !== 'nav' && this.#saving()) return this.#setStatus('saver');
    let visible = true;
    try {
      visible = this.visible() !== false;
    } catch {
      visible = true;
    }
    if (!visible) return this.#setStatus('waiting');
    const day = this.#day();
    if (
      ss.fetched >= ROUTE_CELLS_MAX ||
      day.n >= DAY_CELLS_MAX ||
      day.bytes >= DAY_BYTES_MAX ||
      (ss.mode !== 'nav' && ss.previewFetched >= PREVIEW_CELLS)
    ) {
      return this.#setStatus('capped');
    }
    // Lượt tải quanh xe đang dùng Overpass: nhường, thử lại sau (lượt quanh xe vẫn còn chỗ thứ hai cho ô mới).
    if (this.roads.pending.size > 0) {
      this.#later(BUSY_RETRY);
      return this.#setStatus('waiting');
    }
    let retryAt = Infinity; // ô gần nhất hết thời gian chờ thử lại (ô vừa tải hỏng)
    const cell = list.find((c) => {
      if (this.roads.pending.has(c.key) || this.roads.reading.has(c.key)) return false;
      const own = this.cellFails.get(c.key);
      if (own && own.retryAt > now) {
        retryAt = Math.min(retryAt, own.retryAt);
        return false; // ô này vừa hỏng: để sau, tải các ô khác trước
      }
      const failed = this.roads.failedAt.get(c.key);
      return !(failed != null && now >= failed && now - failed < LIVE_FAIL_WAIT && !own);
    });
    if (!cell) {
      this.#later(Math.max(BUSY_RETRY, Number.isFinite(retryAt) ? retryAt - now : 0));
      return this.#setStatus(this.failures >= FAIL_PAUSE ? 'paused' : 'waiting');
    }
    const gen = ss.gen;
    const backend = this.backend;
    const job = backend.fetch(gen, cell, this.roads.endpoint || 0);
    this.roads.reserve(cell.key, job);
    this.inflight = cell.key;
    this.#setStatus('fetching');
    job.then(
      (r) => this.#fetched(gen, cell, r || { ok: false }),
      () => this.#fetched(gen, cell, { ok: false })
    );
  }

  #fetched(gen, cell, r) {
    this.inflight = null;
    this.#count(r.bytes);
    const ss = this.session;
    if (ss && ss.gen === gen) {
      ss.fetched++;
      if (ss.mode !== 'nav') {
        ss.previewFetched++;
        this.previewLog = { at: this.now(), n: ss.previewFetched }; // lần tải gần nhất khi xem tuyến (PREVIEW_SHARE)
      }
    } else if (this.lastBudget) this.lastBudget.fetched++;
    if (r.ok) {
      if (Number.isInteger(r.index)) this.roads.endpoint = r.index;
      this.failures = 0;
      this.backoffUntil = 0;
      this.cellFails.delete(cell.key);
      if (ss && ss.gen === gen) ss.queue.delete(cell.key);
      // Ô đang có trong bộ nhớ quanh xe thì thay bản mới vào; chưa có thì lần sau đọc bộ đệm (không làm rơi ô quanh xe).
      Promise.resolve(this.roads.adoptStored(cell.key)).catch(() => {});
    } else if (r.reason === 'store') {
      // Đã tải về nhưng không ghi được vào bộ nhớ máy (thường là bộ nhớ đầy): tải lại chỉ phí dữ liệu, nên thôi tải.
      this.storeFull = true;
    } else {
      // Lùi chung (máy chủ có thể đang quá tải), và để riêng ô này: lần sau tải các ô khác trước.
      this.failures++;
      this.roads.failedAt.set(cell.key, this.now());
      const own = this.cellFails.get(cell.key) || { n: 0, retryAt: 0 };
      own.n++;
      own.retryAt = this.now() + CELL_RETRY * 2 ** (own.n - 1);
      this.cellFails.set(cell.key, own);
      if (own.n >= CELL_TRIES && ss && ss.gen === gen) ss.queue.delete(cell.key); // thôi ô này trong chuyến này
      this.backoffUntil = this.now() + Math.min(BACKOFF_MAX, BACKOFF_FIRST * 2 ** (this.failures - 1));
    }
    if (!this.session) return;
    if (this.storeFull) return this.#setStatus('full');
    this.#later(r.ok ? SCAN_GAP : Math.max(SCAN_GAP, this.backoffUntil - this.now()));
    this.#setStatus(r.ok ? 'waiting' : this.failures >= FAIL_PAUSE ? 'paused' : 'waiting');
  }

  #saving() {
    try {
      return this.saveData() === true;
    } catch {
      return false;
    }
  }

  /** Số ô đã tải hôm nay (đọc lại bộ đếm). */
  dayCount() {
    return this.#day();
  }

  /** Ảnh chụp trạng thái cho giao diện. */
  snapshot() {
    const ss = this.session;
    return {
      gen: ss ? ss.gen : this.gen,
      status: this.status,
      results: ss ? ss.results : {},
      points: ss ? ss.points : [],
      primaryId: ss ? ss.primaryId : null,
      queue: ss ? ss.queue.size : 0,
      fetched: ss ? ss.fetched : 0,
      mode: ss ? ss.mode : null,
      gaveUp: [...this.cellFails.values()].filter((f) => f.n >= CELL_TRIES).length,
    };
  }
}

/** Trạng thái hiển thị cho summaryText: đang quét, tạm dừng… */
export function scanState(snap, res) {
  const busy = ['reading', 'fetching', 'waiting'].includes(snap.status);
  const scanning = busy && !(res && res.done && snap.queue === 0);
  const progress = res && res.total > 0 ? res.evaluated / res.total : 0;
  return { scanning, progress, paused: snap.status === 'paused' };
}

/**
 * Các dòng của một tuyến và kết quả dùng cho tóm tắt → { rows, res }. res là kết quả của bộ quét (summaryOf); khi có
 * điểm là biển tốc độ tối đa thật (camera có ghi giới hạn, điểm cộng đồng, điểm tự đánh dấu, routePoints signLimit) và
 * tính năng "Giới hạn theo luật (ước tính)" bật, hồ sơ và ước tính được tính lại (estimateRoute) với các điểm đó như biển
 * P.127, và các dòng giới hạn của hồ sơ dựng lại: sau biển thật không có dòng ước tính. Tắt tính năng: bỏ dòng ước tính.
 * @param points điểm bản đồ (không có đường ngang), điểm tự đánh dấu, điểm cộng đồng
 */
export function routeView(res, route, points, settings = null) {
  if (!res || !route) return { rows: [], res };
  const pts = routePoints(route, points, { settings, profile: res.profile });
  const legal = legalOn(settings);
  let view = res;
  let items = legal ? res.items : res.items.filter((r) => !r.estimate);
  const pointLimits = pts.filter((p) => p.signLimit != null).map((p) => ({ s: p.s, code: 'P.127', key: p.key }));
  if (legal && pointLimits.length && Array.isArray(res.profile)) {
    const limits = [...(res.limits || []), ...pointLimits].sort((a, b) => a.s - b.s);
    const { profile, est } = estimateRoute(res.profile, { zones: res.zones, limits, junctions: res.junctions, reversals: res.reversals });
    view = { ...res, profile, est, limits };
    const lim = limitRows(profile, settings, est).map((r) => ({ ...r, group: 'limit' }));
    items = [...res.items.filter((r) => !r.profile), ...lim].sort((a, b) => a.s - b.s);
  }
  return { rows: combineRows(items, pts), res: view };
}

/**
 * Câu trên thẻ tuyến cho tuyến id (snap: RouteScanner.snapshot(); rows: combineRows của tuyến đó). legal: cài đặt
 * "Giới hạn theo luật (ước tính)" (false thì không có phần "theo luật (ước tính)"). res: kết quả đã tính lại của
 * routeView (mặc định kết quả của bộ quét).
 */
export function cardLine(snap, id, rows, { legal = true, res: view = null } = {}) {
  const res = view || snap.results?.[id];
  if (!res) return snap.status === 'idle' ? '' : 'Đang kiểm tra biển báo trên tuyến…';
  const sum = summarize(rows, res.profile, { ...res, legal });
  const st = id === snap.primaryId ? scanState(snap, res) : { scanning: !res.done, progress: res.total ? res.evaluated / res.total : 0 };
  return summaryText(sum, st);
}

export { codeLine, summarize };
