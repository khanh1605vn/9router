// Tạo tests/fixtures/legalspeed-v15.json: ảnh chụp kết quả hồ sơ tốc độ, dòng giới hạn và tóm tắt của bản v15 (trước
// tính năng "Giới hạn theo luật (ước tính)") trên dữ liệu thật routescan-hcm.json. Chạy một lần với mã v15:
//   node tests/fixtures/make-legalspeed-v15.mjs
// Kiểm thử tests/legalspeed-guard.test.mjs so kết quả của mã mới khi tắt tính năng với ảnh chụp này. Đừng chạy lại với
// mã đã có tính năng (ảnh chụp sẽ không còn là của v15); muốn làm lại thì lấy js/ của bản v15 từ git.
import { readFileSync, writeFileSync } from 'node:fs';
import { cumulativeDistances } from '../../js/geo.js';
import { CACHE_VERSION, cellKey, cellOf, parseOverpass, RoadData } from '../../js/roaddata.js';
import { limitRows, RouteEvaluator, summarize, summaryText } from '../../js/routescan.js';
import { SIGN_CATEGORIES } from '../../js/signs.js';

const FX = JSON.parse(readFileSync(new URL('./routescan-hcm.json', import.meta.url), 'utf8'));
const ALL_ON = Object.fromEntries(SIGN_CATEGORIES.map((c) => [c.setting, true]));
const departAt = new Date(2026, 10, 25, 10, 0).getTime();
const out = {};
for (const name of ['route', 'routeTurn']) {
  for (const vehicle of ['car', 'moto']) {
    const coords = FX[name].coords;
    const route = { coords, cum: cumulativeDistances(coords), duration: 600 };
    const key = cellKey(...cellOf(coords[0]));
    const rec = { key, v: CACHE_VERSION, t: Date.now(), ...parseOverpass(FX.overpass) };
    const map = new Map([[key, rec]]);
    const cache = { get: async (k) => map.get(k) || null, put: async () => true };
    const ev = new RouteEvaluator({ roads: new RoadData({ maxCells: 12, cache }), readCell: cache.get, yieldFn: async () => {} });
    let res = null;
    ev.onEvent = (e) => {
      if (e.t === 'result') res = e.results.a;
    };
    ev.setRoutes(1, [{ id: 'a', route, primary: true }], { vehicle, settings: ALL_ON, departAt });
    await ev.idle();
    const sum = summarize(res.items, res.profile, res);
    out[`${name}:${vehicle}`] = {
      profile: res.profile,
      limitRows: limitRows(res.profile, ALL_ON),
      items: res.items,
      summary: sum,
      text: summaryText(sum, {}),
    };
  }
}
writeFileSync(new URL('./legalspeed-v15.json', import.meta.url), JSON.stringify(out) + '\n');
console.log(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [v.profile.length, v.limitRows.length, v.items.length, v.text]])));
