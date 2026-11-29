// Worker của "Biển báo trên tuyến" (module worker): đọc dữ liệu đường đã lưu trên máy (IndexedDB, cùng kho với
// roaddata.js), xét biển dọc tuyến bằng đúng bộ máy biển báo lúc dẫn đường (routescan.js, signengine.js), và tải một ô
// từ Overpass khi trang bảo (trang giữ lượt, giới hạn và thời gian nghỉ; worker chỉ tải và lưu). Bản ghi lớn không bao
// giờ đi qua lại giữa hai luồng: vào chỉ có hình học tuyến, ra chỉ có danh sách nhỏ.
//
// Tin nhận: { t: 'route', gen, jobs: [{ id, primary, coords, cum, duration }], opts: { vehicle, settings, departAt } },
//           { t: 'fetch', id, gen, key, cx, cy, start }, { t: 'cells', keys }, { t: 'depart', gen, departAt, fromS },
//           { t: 'cancel', gen }.
// Tin gửi:  { t: 'need', gen, cells }, { t: 'result', gen, results, points },
//           { t: 'fetched', id, ok, index, bytes, reason ('store': không ghi được vào bộ nhớ máy) }.

import { downloadCell, readCachedCell, RoadData, writeCachedCell } from './roaddata.js';
import { RouteEvaluator } from './routescan.js';

const cache = { get: readCachedCell, put: writeCachedCell };
const roads = new RoadData({ maxCells: 24, cache, fetchImpl: () => Promise.reject(new Error('không tải ở đây')) });
const evaluator = new RouteEvaluator({ roads, readCell: readCachedCell });
evaluator.onEvent = (e) => self.postMessage(e);

async function fetchCell(m) {
  let ok = false;
  let index = Number.isInteger(m.start) ? m.start : 0;
  let bytes = 0;
  let reason = null;
  try {
    const prev = await readCachedCell(m.key); // bản đang lưu: không nhận bản tải về kém hơn (acceptRefresh)
    const r = await downloadCell(m.cx, m.cy, { fetch: (...a) => fetch(...a), start: index, prev: () => prev });
    index = r.index;
    bytes = r.bytes;
    ok = await writeCachedCell(r.record);
    if (ok) evaluator.stored([m.key]);
    else reason = 'store'; // tải được nhưng không ghi được vào bộ nhớ máy (thường là bộ nhớ đầy): không phải lỗi mạng
  } catch {
    ok = false;
  }
  self.postMessage({ t: 'fetched', id: m.id, ok, index, bytes, reason });
}

self.onmessage = (e) => {
  const m = e.data;
  if (!m || typeof m !== 'object') return;
  switch (m.t) {
    case 'route':
      evaluator.setRoutes(
        m.gen,
        (m.jobs || []).map((j) => ({ id: j.id, primary: j.primary, route: { coords: j.coords, cum: j.cum, duration: j.duration } })),
        m.opts || {}
      );
      break;
    case 'fetch':
      fetchCell(m);
      break;
    case 'cells':
      evaluator.stored(m.keys || []);
      break;
    case 'depart':
      if (m.gen === evaluator.gen) evaluator.depart(m.departAt, Number.isFinite(m.fromS) ? m.fromS : 0);
      break;
    case 'cancel':
      evaluator.cancel(m.gen);
      break;
    default:
      break;
  }
};
