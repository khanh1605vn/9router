// Kiểm thử trình duyệt (chạy tay, không thuộc npm test): "Biển báo trên tuyến" trên ứng dụng thật.
//   node tests/browser/route-signs.mjs [--port 20800] [--shots thư-mục]
// Máy chủ tìm đường và Overpass được trả từ dữ liệu giả lập: OSRM trả hai tuyến dựng trên đường thật của
// tests/fixtures/routescan-hcm.json (Valhalla trả lỗi để ứng dụng dùng OSRM), Overpass trả phần cắt dữ liệu thật đó cho ô
// 3556:359 và ô trống cho ô khác. Mọi máy chủ khác bị chặn (bản đồ không có ô nền: không ảnh hưởng tới kiểm tra).
// Các bước: chọn đích (Nhà đã lưu) → có tuyến → bộ quét tải ô và xét → thẻ tuyến có dòng "Trên tuyến: …" → mở danh sách
// → chạm một dòng thì bản đồ bay tới đó → "Chạy thử" dẫn đường → có "Tiếp theo 160 m: …" → không lỗi trang.
// Cổng: 20800–20899 (một cổng trống); máy chủ thử và Chromium luôn được dừng khi xong hay khi lỗi.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { APP, loadPlaywright, startDevServer } from './lib/harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const PORT_FIRST = 20800;
const PORT_LAST = 20899;

const FX = JSON.parse(readFileSync(join(APP, 'tests/fixtures/routescan-hcm.json'), 'utf8'));

function tryPort(port) {
  return new Promise((done) => {
    const s = createServer();
    s.once('error', () => done(false));
    s.listen(port, '127.0.0.1', () => s.close(() => done(true)));
  });
}
async function freePort() {
  for (let p = PORT_FIRST; p <= PORT_LAST; p++) if (await tryPort(p)) return p;
  throw new Error('Không còn cổng trống trong 20800–20899');
}

/** Một tuyến theo đúng cấu trúc trả lời của OSRM (một bước đi, một bước tới nơi). */
function osrmRoute(coords, name) {
  let dist = 0;
  for (let i = 1; i < coords.length; i++) {
    const [a, b] = [coords[i - 1], coords[i]];
    const k = Math.cos((a[1] * Math.PI) / 180);
    dist += Math.hypot((b[0] - a[0]) * k, b[1] - a[1]) * 111320;
  }
  const end = coords.at(-1);
  return {
    distance: dist,
    duration: dist / 8,
    legs: [
      {
        summary: name,
        steps: [
          { name, distance: dist, duration: dist / 8, geometry: { coordinates: coords }, maneuver: { type: 'depart', bearing_after: 42, location: coords[0] }, intersections: [{ classes: [] }] },
          { name, distance: 0, duration: 0, geometry: { coordinates: [end, end] }, maneuver: { type: 'arrive', modifier: 'right', location: end }, intersections: [{}] },
        ],
      },
    ],
  };
}

const port = Number(opt('port', 0)) || (await freePort());
assert.ok(port >= PORT_FIRST && port <= PORT_LAST, 'cổng phải trong 20800–20899');
const shots = opt('shots', null);
if (shots) mkdirSync(shots, { recursive: true });
const srv = await startDevServer(port);
const { chromium } = loadPlaywright();
const browser = await chromium.launch();
let failed = false;
const check = (name, ok, detail) => {
  console.log(`  ${ok ? 'đạt ' : 'HỎNG'} ${name}${detail !== undefined ? `: ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failed = true;
};
const counts = { overpass: 0, overpassMain: 0, osrm: 0, valhalla: 0, maxConcurrent: 0 };
let concurrent = 0;
try {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 860 }, serviceWorkers: 'block', locale: 'vi-VN' });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1[:/]|localhost[:/])/, async (route) => {
    const url = route.request().url();
    if (url.startsWith('https://valhalla1.openstreetmap.de/')) {
      counts.valhalla++;
      return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error_code: 442, error: 'No path could be found' }) });
    }
    if (url.startsWith('https://router.project-osrm.org/')) {
      counts.osrm++;
      const body = { code: 'Ok', routes: [osrmRoute(FX.route.coords, 'Nguyễn Thị Minh Khai'), osrmRoute(FX.routeTurn.coords, 'Cách Mạng Tháng Tám')] };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (/\/api\/interpreter$/.test(url)) {
      counts.overpass++;
      concurrent++;
      counts.maxConcurrent = Math.max(counts.maxConcurrent, concurrent);
      const q = decodeURIComponent(route.request().postData() || '');
      const main = q.includes('[bbox:10.77000,106.68000,');
      if (main) counts.overpassMain++;
      await sleep(400); // máy chủ trả lời có độ trễ
      concurrent--;
      const body = main ? FX.overpass : { version: 0.6, osm3s: FX.overpass.osm3s, elements: [] };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.abort();
  });
  await ctx.addInitScript(
    ({ start, home }) => {
      globalThis.__BD_TEST__ = {};
      localStorage.setItem('banduong:places', JSON.stringify({ home, work: null, recents: [] }));
      let cb = null;
      const send = () =>
        cb &&
        cb({
          coords: { latitude: start[1], longitude: start[0], accuracy: 5, speed: 0, heading: null, altitude: null, altitudeAccuracy: null },
          timestamp: Date.now(),
        });
      navigator.geolocation.watchPosition = (ok) => {
        cb = ok;
        setTimeout(send, 200);
        return 1;
      };
      navigator.geolocation.getCurrentPosition = (ok) => setTimeout(() => ok && cb && send(), 200);
      navigator.geolocation.clearWatch = () => {};
      setInterval(send, 1000);
      try {
        speechSynthesis.speak = () => {};
      } catch {
        /* không có */
      }
    },
    {
      // GPS ở xa tuyến (ô 3557:360): lượt tải quanh xe không chạm ô của tuyến, nên chính bộ quét (trong worker) phải tải.
      start: [106.735, 10.815],
      home: { name: 'Nhà thử', address: 'Quận 3, TP. Hồ Chí Minh', coord: FX.route.coords.at(-1), adm: 2025 },
    }
  );
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  page.on('console', (m) => {
    // Ô bản đồ nền bị chặn (không có mạng): MapLibre ghi lỗi tải ô, không phải lỗi của ứng dụng.
    if (m.type() === 'error' && !/Failed to load resource|net::ERR_FAILED|AJAXError/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  await page.goto(`${srv.url}/index.html`, { waitUntil: 'load' });
  await sleep(1500);
  await page.evaluate(() => document.getElementById('chipHome').click());
  await page.waitForFunction(() => document.querySelectorAll('#routeList .route-card').length === 2, null, { timeout: 15000 });
  check('có hai thẻ tuyến', true);
  // Bộ quét: tải ô của tuyến (một truy vấn mỗi lần), xét xong thì thẻ tuyến có dòng "Trên tuyến: …".
  const lines = [];
  const t0 = Date.now();
  let line = '';
  while (Date.now() - t0 < 30000) {
    line = await page.evaluate(() => document.querySelector('#routeList .route-signs[data-route="0"]')?.textContent || '');
    if (line && lines.at(-1) !== line) lines.push(line);
    if (/^Trên tuyến: .*biển/.test(line) && !/đang quét/.test(line)) break;
    await sleep(250);
  }
  check('dòng trên thẻ tuyến đi từ "đang kiểm tra" tới kết quả', /^Trên tuyến: \d+ biển · giới hạn 50–60 km\/h( · 60 km\/h theo luật \(ước tính\))?$/.test(line), lines);
  check('không ghi "0 camera"', !lines.some((l) => /\b0 camera/.test(l)));
  // Lượt tải quanh xe được hai truy vấn cùng lúc (ô quanh xe và ô bên cạnh); bộ quét chỉ chen vào khi không còn lượt nào,
  // và không bao giờ hỏi lại ô vừa có (ô của tuyến được tải đúng một lần).
  check('Overpass: ô của tuyến chỉ được hỏi một lần, không quá hai truy vấn cùng lúc', counts.overpassMain === 1 && counts.maxConcurrent <= 2, counts);
  const alt = await page.evaluate(() => document.querySelector('#routeList .route-signs[data-route="1"]')?.textContent || '');
  check('tuyến thứ hai (chỉ dùng dữ liệu đã có) cũng có dòng tóm tắt', /^Trên tuyến: /.test(alt), alt);
  // Sau truy vấn, bộ quét nghỉ 3 giây rồi mới biết không còn ô nào phải tải.
  await page.waitForFunction(() => globalThis.__BD_TEST__.routeScan.snapshot().status === 'done', null, { timeout: 10000 }).catch(() => {});
  const scan = await page.evaluate(() => {
    const s = globalThis.__BD_TEST__.routeScan.snapshot();
    return { status: s.status, worker: globalThis.__BD_TEST__.routeScan.backend.constructor.name, items: s.results?.['0']?.items?.length ?? 0, fetched: s.fetched };
  });
  check('bộ quét xong, chạy trong worker, chính bộ quét tải ô của tuyến', scan.status === 'done' && scan.worker === 'WorkerBackend' && scan.items > 5 && scan.fetched === 1, scan);
  if (shots) await page.screenshot({ path: join(shots, '1-routes.png') });

  // Danh sách
  const btnText = await page.evaluate(() => document.getElementById('btnRouteSigns').textContent);
  check('nút "Biển báo trên tuyến (N)" dưới các thẻ', /^Biển báo trên tuyến \(\d+\)$/.test(btnText), btnText);
  await page.evaluate(() => document.getElementById('btnRouteSigns').click());
  await sleep(600);
  const panel = await page.evaluate(() => ({
    open: !document.getElementById('routeSignsPanel').hidden,
    rows: document.querySelectorAll('#rsList .rs-row').length,
    first: [...document.querySelectorAll('#rsList .rs-row')].slice(0, 4).map((b) => b.textContent),
    notes: [...document.querySelectorAll('#rsNotes p')].map((p) => p.textContent),
    minH: Math.min(...[...document.querySelectorAll('#rsList .rs-row')].map((b) => b.getBoundingClientRect().height)),
    scrollW: document.documentElement.scrollWidth,
  }));
  check('bảng mở, có các dòng', panel.open && panel.rows >= 10, { rows: panel.rows, first: panel.first });
  check('dòng cao ít nhất 56 px', panel.minH >= 56, panel.minH);
  check('có lời rào "không có trong danh sách không có nghĩa là không có"', panel.notes.some((n) => n.includes('không có nghĩa là không có biển hay camera')), panel.notes);
  check('có độ phủ giới hạn tốc độ', panel.notes.some((n) => /% quãng đường đã kiểm tra có dữ liệu giới hạn tốc độ/.test(n)));
  check('không tràn ngang', panel.scrollW <= 412, panel.scrollW);
  // Lọc "Biển cấm"
  await page.evaluate(() => document.querySelector('#rsFilters [data-filter="prohibit"]').click());
  await sleep(300);
  const ban = await page.evaluate(() => [...document.querySelectorAll('#rsList .rs-row')].map((b) => b.querySelector('.rs-title').textContent));
  check('lọc "Biển cấm": có cấm rẽ ở nút Cách Mạng Tháng Tám', ban.length >= 1 && ban.every((t) => /^Cấm/.test(t)), ban);
  await page.evaluate(() => document.querySelector('#rsFilters [data-filter="all"]').click());
  await sleep(300);
  if (shots) await page.screenshot({ path: join(shots, '2-panel.png') });
  // Chạm dòng thứ năm: bảng đóng, bản đồ bay tới chỗ đó.
  const target = await page.evaluate(() => {
    const rows = globalThis.__BD_TEST__.routeScan ? [...document.querySelectorAll('#rsList .rs-row')] : [];
    rows[4].click();
    return rows[4].querySelector('.rs-title').textContent;
  });
  await sleep(1500);
  const fly = await page.evaluate(() => {
    const m = globalThis.__BD_TEST__.map.map;
    const c = m.getCenter();
    return { center: [c.lng, c.lat], zoom: m.getZoom(), panel: !document.getElementById('routeSignsPanel').hidden };
  });
  check(`chạm "${target}": bảng đóng, bản đồ phóng tới mức ≥ 16`, !fly.panel && fly.zoom >= 16, fly);
  check('lớp bản đồ "Biển trên tuyến" có điểm', await page.evaluate(() => (globalThis.__BD_TEST__.map.data.routesigns.features || []).length > 5));

  // Dẫn đường (chạy thử)
  await page.evaluate(() => document.getElementById('btnSimulate').click());
  await page.waitForFunction(() => document.querySelector('#sheet .view[data-view="nav"]')?.hidden === false, null, { timeout: 10000 });
  let next = '';
  const t1 = Date.now();
  while (Date.now() - t1 < 20000) {
    next = await page.evaluate(() => (document.getElementById('btnNavSigns').hidden ? '' : document.getElementById('navRouteNext').textContent));
    if (/^Tiếp theo /.test(next)) break;
    await sleep(300);
  }
  check('dẫn đường: có dòng "Tiếp theo 160 m: …"', /^Tiếp theo \d[\d,]* (m|km): .+/.test(next), next);
  await sleep(3000);
  const next2 = await page.evaluate(() => document.getElementById('navRouteNext').textContent);
  check('khoảng cách tới mục kế tiếp được cập nhật', next2 && next2 !== next, [next, next2]);
  // Bố cục bảng dẫn đường: nút "Tiếp theo …" ở hàng riêng, không lấy chỗ của giờ đến nơi; biểu tượng khác nút Báo cáo.
  const layouts = [];
  for (const vp of [
    { name: 'màn hình xe 1024×600', width: 1024, height: 600, carUi: 'on' },
    { name: 'điện thoại 360×780', width: 360, height: 780, carUi: 'off' },
    { name: 'điện thoại 390×844', width: 390, height: 844, carUi: 'off' },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.evaluate((v) => {
      const sel = document.getElementById('optCarUi');
      sel.value = v;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, vp.carUi);
    await sleep(700);
    const m = await page.evaluate(() => {
      const r = (el) => el.getBoundingClientRect();
      const small = document.querySelector('#sheet .view[data-view="nav"] .eta small');
      const btn = document.getElementById('btnNavSigns');
      const remain = document.getElementById('navRemain');
      const next = document.getElementById('navRouteNext');
      const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const others = ['btnSteps', 'btnEndNav'].map((id) => r(document.getElementById(id)));
      const view = r(document.querySelector('#sheet .view[data-view="nav"]'));
      return {
        carClass: document.documentElement.classList.contains('car-ui'),
        etaFree: !overlaps(r(small), r(btn)) && !others.some((o) => overlaps(r(small), o)),
        remainFits: remain.scrollWidth <= remain.clientWidth + 1,
        btnWide: r(btn).width >= 0.8 * view.width,
        btnH: r(btn).height,
        nextW: next.clientWidth,
        icon: btn.querySelector('[data-icon]').dataset.icon,
        reportIcon: document.querySelector('#btnReport [data-icon]')?.dataset.icon || null,
        scrollW: document.documentElement.scrollWidth,
      };
    });
    layouts.push({ ...vp, ...m });
    if (shots) await page.screenshot({ path: join(shots, `5-nav-${vp.width}x${vp.height}.png`) });
  }
  check(
    'bảng dẫn đường (1024×600 màn hình xe, 360×780, 390×844): "đến nơi" không bị che, thời gian còn lại không bị cắt, nút "Tiếp theo" ở hàng riêng đủ rộng',
    layouts.every((l) => l.etaFree && l.remainFits && l.btnWide && l.btnH >= 48 && l.nextW >= 200 && l.scrollW <= l.width && l.carClass === (l.carUi === 'on')),
    layouts
  );
  check('nút Biển báo trên tuyến dùng biểu tượng khác nút Báo cáo', layouts.every((l) => l.icon === 'signpost' && l.icon !== l.reportIcon), layouts.map((l) => [l.icon, l.reportIcon]));
  await page.setViewportSize({ width: 412, height: 860 });
  await page.evaluate(() => {
    const sel = document.getElementById('optCarUi');
    sel.value = 'auto';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(500);
  await page.evaluate(() => document.getElementById('btnNavSigns').click());
  await sleep(800);
  const navPanel = await page.evaluate(() => ({
    open: !document.getElementById('routeSignsPanel').hidden,
    nextTag: [...document.querySelectorAll('#rsList .rs-next-tag')].filter((t) => !t.hidden).length,
    disabled: document.querySelectorAll('#rsList .rs-row[aria-disabled="true"]').length,
    rows: document.querySelectorAll('#rsList .rs-row').length,
    moving: !document.getElementById('rsMoving').hidden,
  }));
  check('bảng trong lúc dẫn đường: đúng một mục "Tiếp theo"; xe chạy thì không chạm được', navPanel.open && navPanel.nextTag === 1 && navPanel.disabled === navPanel.rows && navPanel.moving, navPanel);
  if (shots) await page.screenshot({ path: join(shots, '3-nav.png') });
  await page.evaluate(() => document.getElementById('btnRouteSignsBack').click());
  await sleep(300);
  if (shots) await page.screenshot({ path: join(shots, '4-nav-sheet.png') });
  await page.evaluate(() => document.getElementById('btnEndNav').click());
  await sleep(800);
  const after = await page.evaluate(() => ({
    status: globalThis.__BD_TEST__.routeScan.snapshot().status,
    features: (globalThis.__BD_TEST__.map.data.routesigns.features || []).length,
  }));
  check('kết thúc: bộ quét dừng, lớp bản đồ trống', after.status === 'idle' && after.features === 0, after);
  check('không có lỗi trang', errors.length === 0, errors.slice(0, 5));
  console.log('  truy vấn:', JSON.stringify(counts));
} finally {
  await browser.close();
  await srv.stop();
}
assert.equal(failed, false, 'có kiểm tra hỏng');
console.log('route-signs: đạt');
