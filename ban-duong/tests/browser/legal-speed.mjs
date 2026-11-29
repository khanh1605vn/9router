// Kiểm thử trình duyệt (chạy tay, không thuộc npm test): "Giới hạn theo luật (ước tính)" trên ứng dụng thật.
//   node tests/browser/legal-speed.mjs [--port 20830] [--shots thư-mục]
// Giả lập mạng như tests/browser/route-signs.mjs: OSRM trả hai tuyến dựng trên đường thật của
// tests/fixtures/routescan-hcm.json, Overpass trả phần cắt dữ liệu thật đó cho ô 3556:359 và ô trống cho ô khác; mọi máy
// chủ khác bị chặn. Ở hai cỡ màn hình (1024×600 giao diện màn hình xe, 390×844 điện thoại):
// thẻ tuyến có "… theo luật (ước tính)" → danh sách có dòng "Giới hạn theo luật (ước tính): N km/h" vẽ bằng chữ →
// "Chạy thử": biển giới hạn xám nét đứt "ước tính", viền đồng hồ cam khi quá mức, không bao giờ đỏ, không đọc → tắt
// tính năng thì không còn ước tính. Cổng: 20830–20849; máy chủ thử và Chromium luôn được dừng khi xong hay khi lỗi.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { APP, loadPlaywright, startDevServer } from './lib/harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const PORT_FIRST = 20830;
const PORT_LAST = 20849;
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
  throw new Error('Không còn cổng trống trong 20830–20849');
}

/** Một tuyến theo cấu trúc trả lời của OSRM; tốc độ dự kiến 20 m/s (72 km/h) để "Chạy thử" vượt mức ước tính. */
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
    duration: dist / 20,
    legs: [
      {
        summary: name,
        steps: [
          { name, distance: dist, duration: dist / 20, geometry: { coordinates: coords }, maneuver: { type: 'depart', bearing_after: 42, location: coords[0] }, intersections: [{ classes: [] }] },
          { name, distance: 0, duration: 0, geometry: { coordinates: [end, end] }, maneuver: { type: 'arrive', modifier: 'right', location: end }, intersections: [{}] },
        ],
      },
    ],
  };
}

const port = Number(opt('port', 0)) || (await freePort());
assert.ok(port >= PORT_FIRST && port <= PORT_LAST, 'cổng phải trong 20830–20849');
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

async function run(vp) {
  const tag = `${vp.width}x${vp.height}`;
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: 'block', locale: 'vi-VN', colorScheme: vp.dark ? 'dark' : 'light' });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1[:/]|localhost[:/])/, async (route) => {
    const url = route.request().url();
    if (url.startsWith('https://valhalla1.openstreetmap.de/')) {
      return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error_code: 442, error: 'No path could be found' }) });
    }
    if (url.startsWith('https://router.project-osrm.org/')) {
      const body = { code: 'Ok', routes: [osrmRoute(FX.route.coords, 'Nguyễn Thị Minh Khai'), osrmRoute(FX.routeTurn.coords, 'Cách Mạng Tháng Tám')] };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (/\/api\/interpreter$/.test(url)) {
      const q = decodeURIComponent(route.request().postData() || '');
      const main = q.includes('[bbox:10.77000,106.68000,');
      const body = main ? FX.overpass : { version: 0.6, osm3s: FX.overpass.osm3s, elements: [] };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.abort();
  });
  await ctx.addInitScript(
    ({ start, home, carUi }) => {
      globalThis.__BD_TEST__ = {};
      globalThis.__SPOKEN__ = [];
      localStorage.setItem('banduong:places', JSON.stringify({ home, work: null, recents: [] }));
      const saved = JSON.parse(localStorage.getItem('banduong:settings') || '{}');
      localStorage.setItem('banduong:settings', JSON.stringify({ ...saved, carUi }));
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
      try {
        speechSynthesis.speak = (u) => globalThis.__SPOKEN__.push(String(u?.text ?? ''));
      } catch {
        /* không có */
      }
    },
    {
      start: [106.735, 10.815],
      home: { name: 'Nhà thử', address: 'Quận 3, TP. Hồ Chí Minh', coord: FX.route.coords.at(-1), adm: 2025 },
      carUi: vp.carUi,
    }
  );
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource|net::ERR_FAILED|AJAXError/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  try {
    await page.goto(`${srv.url}/index.html`, { waitUntil: 'load' });
    await sleep(1500);
    check(`${tag}: giao diện màn hình xe ${vp.carUi === 'on' ? 'bật' : 'tắt'}`, (await page.evaluate(() => document.documentElement.classList.contains('car-ui'))) === (vp.carUi === 'on'));
    await page.evaluate(() => document.getElementById('chipHome').click());
    await page.waitForFunction(() => document.querySelectorAll('#routeList .route-card').length === 2, null, { timeout: 15000 });
    let line = '';
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      line = await page.evaluate(() => document.querySelector('#routeList .route-signs[data-route="0"]')?.textContent || '');
      if (/theo luật \(ước tính\)/.test(line) && !/đang quét/.test(line)) break;
      await sleep(250);
    }
    check(`${tag}: thẻ tuyến ghi "… theo luật (ước tính)" sau giới hạn thật`, /^Trên tuyến: \d+ biển · giới hạn 50–60 km\/h · 60 km\/h theo luật \(ước tính\)$/.test(line), line);
    if (shots) {
      const card = await page.$('#routeList .route-card');
      await page.screenshot({ path: join(shots, `${tag}-1-route-card.png`) });
      if (card) await card.screenshot({ path: join(shots, `${tag}-1b-route-card-crop.png`) });
    }

    // Danh sách "Biển báo trên tuyến"
    await page.evaluate(() => document.getElementById('btnRouteSigns').click());
    await sleep(700);
    const list = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#rsList .rs-row')];
      const est = rows.filter((b) => b.querySelector('.rs-est'));
      const notes = [...document.querySelectorAll('#rsNotes p')].map((p) => p.textContent);
      return {
        rows: rows.length,
        est: est.map((b) => ({
          title: b.querySelector('.rs-title').textContent,
          badge: b.querySelector('.rs-est').textContent,
          textOnly: [...b.querySelector('.rs-est').childNodes].every((n) => n.nodeType === 3),
          meta: b.querySelector('.rs-meta')?.textContent || '',
          dashed: getComputedStyle(b.querySelector('.rs-est')).borderTopStyle,
        })),
        notes,
        scrollW: document.documentElement.scrollWidth,
      };
    });
    check(`${tag}: danh sách có dòng ước tính vẽ bằng chữ, viền nét đứt`, list.est.length >= 1 && list.est.every((r) => /^Giới hạn theo luật \(ước tính\): \d+ km\/h$/.test(r.title) && r.textOnly && r.dashed === 'dashed' && /Thông tư 38\/2024/.test(r.meta)), list.est);
    check(`${tag}: ghi chú về phần chỉ có ước tính`, list.notes.some((n) => /quãng đường đã kiểm tra chỉ có giới hạn theo luật \(ước tính\)/.test(n)), list.notes);
    check(`${tag}: không tràn ngang`, list.scrollW <= vp.width, list.scrollW);
    // Cuộn tới dòng ước tính đầu tiên rồi chụp.
    await page.evaluate(() => [...document.querySelectorAll('#rsList .rs-row')].find((b) => b.querySelector('.rs-est'))?.scrollIntoView({ block: 'center' }));
    await sleep(300);
    if (shots) await page.screenshot({ path: join(shots, `${tag}-2-route-signs-list.png`) });
    const mapEst = await page.evaluate(() => (globalThis.__BD_TEST__.map.data.routesigns.features || []).filter((f) => /legal/.test(f.properties.key)).length);
    check(`${tag}: dòng ước tính không vẽ lên bản đồ`, mapEst === 0, mapEst);
    await page.evaluate(() => document.getElementById('btnRouteSignsBack')?.click());
    await sleep(300);

    // Chạy thử: biển giới hạn xám nét đứt "ước tính".
    await page.evaluate(() => document.getElementById('btnSimulate').click());
    await page.waitForFunction(() => document.querySelector('#sheet .view[data-view="nav"]')?.hidden === false, null, { timeout: 10000 });
    await page.evaluate(() => {
      document.getElementById('btnSimSpeed').click(); // ×2
      document.getElementById('btnSimSpeed').click(); // ×5
    });
    const seen = { real: false, est: false, estOver: false, redOnEst: false };
    let badge = null;
    const t1 = Date.now();
    while (Date.now() - t1 < 60000) {
      const b = await page.evaluate(() => {
        const sign = document.getElementById('limitSign');
        const box = document.getElementById('speedBox');
        const cs = getComputedStyle(sign);
        return {
          hidden: sign.hidden,
          cls: sign.className,
          value: document.getElementById('limitValue').textContent,
          caption: document.getElementById('limitSrc')?.hidden === false ? document.getElementById('limitSrc').textContent : null,
          aria: sign.getAttribute('aria-label'),
          border: `${cs.borderTopStyle} ${cs.borderTopColor}`,
          bg: cs.backgroundColor,
          box: box.className,
          redBox: box.classList.contains('over'),
          outline: getComputedStyle(box).outlineStyle,
          speed: document.getElementById('speedValue').textContent,
        };
      });
      if (!b.hidden && !/estimate/.test(b.cls)) seen.real = true;
      if (!b.hidden && /estimate/.test(b.cls)) {
        seen.est = true;
        if (b.redBox) seen.redOnEst = true;
        if (/est-over/.test(b.box) && !seen.estOver) {
          seen.estOver = true;
          badge = b;
          if (shots) {
            await page.screenshot({ path: join(shots, `${tag}-3-badge-estimate.png`) });
            const sp = await page.$('#speedo');
            if (sp) await sp.screenshot({ path: join(shots, `${tag}-3b-badge-crop.png`) });
          }
        }
        badge = badge || b;
      } else if (!b.hidden && seen.real && !seen.realShot && shots) {
        seen.realShot = true;
        const sp = await page.$('#speedo');
        if (sp) await sp.screenshot({ path: join(shots, `${tag}-4-badge-real-crop.png`) });
      }
      if (seen.real && seen.estOver && (seen.realShot || !shots)) break;
      await sleep(150);
    }
    check(`${tag}: có biển giới hạn thật trên đoạn có dữ liệu`, seen.real);
    check(
      `${tag}: biển ước tính xám, viền nét đứt, chữ "ước tính", nhãn trợ năng giải thích`,
      seen.est && badge && /^\d+$/.test(badge.value) && badge.caption === 'ước tính' && /^dashed /.test(badge.border) && !/rgb\(213, 32, 42\)/.test(badge.border) && /ước tính/.test(badge.aria || ''),
      badge
    );
    check(`${tag}: quá mức ước tính: viền đồng hồ cam nét đứt, không đỏ`, seen.estOver && badge.outline === 'dashed' && !seen.redOnEst, badge && { box: badge.box, outline: badge.outline, speed: badge.speed });
    const spoken = await page.evaluate(() => globalThis.__SPOKEN__);
    check(`${tag}: không có câu đọc nào nói tới ước tính`, !spoken.some((t) => /ước tính|theo luật/.test(t)), spoken);

    // Tắt tính năng: không còn biển ước tính.
    await page.evaluate(() => {
      const box = document.getElementById('optLegalLimit');
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(1500);
    const off = await page.evaluate(() => ({ cls: document.getElementById('limitSign').className, box: document.getElementById('speedBox').className }));
    check(`${tag}: tắt "Giới hạn theo luật (ước tính)": không còn ước tính`, !/estimate/.test(off.cls) && !/est-/.test(off.box), off);
    await page.evaluate(() => document.getElementById('btnEndNav').click());
    await sleep(500);
    check(`${tag}: không có lỗi trang`, errors.length === 0, errors.slice(0, 5));
  } finally {
    await ctx.close();
  }
}

try {
  await run({ width: 1024, height: 600, carUi: 'on' });
  await run({ width: 390, height: 844, carUi: 'off' });
} finally {
  await browser.close();
  await srv.stop();
}
assert.equal(failed, false, 'có kiểm tra hỏng');
console.log('legal-speed: đạt');
