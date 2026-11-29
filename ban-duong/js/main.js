// Điều phối toàn bộ ứng dụng: trạng thái màn hình, vòng xử lý mỗi lần định vị, và các thao tác của người dùng.

import { distance, formatClock, formatDistance, formatDuration, pointAtDistance } from './geo.js';
import { REPORT_TYPES, store } from './store.js';
import { LocationService } from './location.js';
import { MapView } from './mapview.js';
import { fetchRoutes, RouteError } from './routing.js';
import { CameraSayGate, RouteTracker } from './tracker.js';
import { clearRoadCache, freshnessText, RoadData } from './roaddata.js';
import { AlertEngine, describePoint, legalSignItems, overSpeedSay, signSpeech, SpeedMonitor } from './alerts.js';
import { PRIORITY, voice } from './voice.js';
import { ADM, reverseGeocode, searchPlaces } from './search.js';
import { modernizeAddressText } from './admin2025.js';
import { GLYPH_COLORS, glyphIcon, lineIcon, maneuverIcon } from './icons.js';
import { SignEngine } from './signengine.js';
import {
  estimateCaption,
  estimateText,
  estimateValue,
  maybeLimitSign,
  maybeZoneSign,
  MOTO_KINDS,
  MOTORWAY_MAX,
  SignedTracker,
  ZoneTracker,
} from './legalspeed.js';
import { codeLine, MAX_ROWS, summarize } from './routescan.js';
import { cardLine, LocalBackend, routeView, RouteScanner, scanState, sourceText, WorkerBackend } from './routescanctl.js';
import { categoryEnabled, formatNumberVi, lookupSign, SIGN_CATEGORIES } from './signs.js';
import { signSvg } from './signart.js';
import { CameraController, learnedCaption } from './camctl.js';
import { camBadge, initCamUi } from './camui.js';
import {
  CarWatch,
  createBleTransport,
  createSerialTransport,
  describeCarState,
  describeConnectError,
  detectSupport,
  ObdClient,
  ObdError,
  reopenSerial,
  requestBleDevice,
  requestSerialPort,
} from './obd.js';
import {
  alertsFrom,
  cameraStatus,
  createAppUpdate,
  createCarBridge,
  describeUpdate,
  maneuverFrom,
  obdStatus,
  positionFrom,
  RoadsMemo,
  ROADS_RADIUS_M,
  roadsNear,
  routeWindow,
} from './carbridge.js';
import { planPrompts, QuietGate, SHELL_VERSION, SW_RELOAD_TEXT, SwUpdateWatcher } from './appupdate.js';
import { detectApple, installHint, installSteps, iphoneNotes, requestPersistence, voiceMissingHint } from './ios.js';
import { inNativeApp } from './obdnative.js';
import {
  CommunityData,
  communitySummary,
  detailLines,
  withOwnInfo,
} from './community.js';
import { isoDate } from './communitydata.js';
import {
  captureHeading,
  exportForRepo,
  githubIssueUrl,
  localPointInfo,
  QUICK_TYPE,
  REPORT_MENU,
  reportLabel,
  reportMode,
  sendable,
  shareText,
  SPEED_CHOICES,
} from './report.js';

const $ = (id) => document.getElementById(id);

/** Tạo phần tử DOM. Chữ luôn đi qua textContent nên dữ liệu từ dịch vụ ngoài không chèn được HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v; // chỉ dùng cho SVG do ứng dụng tự sinh
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v != null) node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

const lowerFirst = (s) => (s ? s[0].toLocaleLowerCase('vi') + s.slice(1) : s);

const state = {
  mode: 'browse', // 'browse' | 'place' | 'routes' | 'nav' | 'drive'
  fix: null,
  place: null,
  routes: [],
  selected: 0,
  route: null,
  tracker: null,
  progress: null,
  simulate: false,
  simFactor: 1,
  rerouting: false,
  lastRerouteAt: 0,
  trip: null,
  dark: false,
  wakeLock: null,
  alertKey: null, // mục đang hiện trên thanh cảnh báo: 'p:<id điểm>' hoặc 's:<khoá biển>'
  alertQuiet: false, // biển đang hiện trên thanh là biển camera chưa xác nhận (viền nét đứt)
  alertSign: null, // { item, distance } khi thanh cảnh báo đang hiện một biển báo
  detail: null, // hộp chi tiết biển đang mở: { key, dist } (dist = dòng "Còn khoảng …")
  stripKey: '',
  limitSaid: new Map(), // giới hạn tốc độ (km/h) → lúc bộ máy biển báo vừa đọc (ms)
  lastFixAt: 0, // lúc nhận lần định vị gần nhất (đồng hồ máy, ms)
  lastMatch: null, // đoạn đường khớp gần nhất, dùng khi mất GPS mà xe vẫn báo tốc độ
  navIconKey: '',
  movingCount: 0,
  noAutoDriveUntil: 0,
  routeAbort: null,
  searchAbort: null,
  lastSavedPos: 0,
  // Cho màn hình Android Auto (js/carbridge.js): số đang hiện trên đồng hồ, vị trí đang hiện, mục trên thanh cảnh báo.
  speedFeed: null, // { kmh, source: 'gps'|'obd', sp (SpeedMonitor.update), at (ms) }
  zone: null, // { zone, src } của ZoneTracker (khu đông dân cư theo biển trên bản đồ), null khi không xét
  signed: null, // { active, n } của SignedTracker (biển tốc độ tối đa thật vừa đi qua), null khi không xét
  shown: null, // lần định vị đang hiện (đã bám tuyến khi dẫn đường)
  alertFeed: null, // { point: AlertEngine.update().active, signs: SignEngine.update() }
  camFeed: 'off', // trạng thái camera nhận diện biển theo hợp đồng (cameraStatus), cập nhật qua camctl.onChange
};

const locator = new LocationService();
// Dữ liệu cộng đồng (data/community.json); trong ứng dụng Android tải thêm bản trên GitHub Pages.
const community = new CommunityData({ native: () => inNativeApp() });
const roads = new RoadData();
const alerts = new AlertEngine();
const signs = new SignEngine();
let speedMon = new SpeedMonitor();
// Khu đông dân cư theo biển R.420/R.421 có trên bản đồ, cho "Giới hạn theo luật (ước tính)" (js/legalspeed.js).
const zoneTracker = new ZoneTracker();
const signedTracker = new SignedTracker(); // biển tốc độ tối đa thật vừa đi qua: không có ước tính
const ZONE_SIGN_NEAR = 500; // chỉ dựng danh sách biển khu đông dân cư khi có nút như vậy trong chừng này (m)
// Câu biển camera (có lời rào) sắp chen trước câu "Còn … mét, rẽ …": giữ lại tới sau câu rẽ (tracker.js).
const cameraSayGate = new CameraSayGate();

// Kết nối với ô tô qua bộ OBD-II.
const car = {
  support: detectSupport(),
  client: null,
  state: 'idle',
  info: null,
  snap: null,
  watch: new CarWatch(),
  dtc: null, // kết quả đọc mã lỗi gần nhất: { loading } | { codes } | { error }
  onlyAt: 0, // lần gần nhất cập nhật tốc độ chỉ bằng dữ liệu xe (lúc mất GPS)
};

const isDriving = () => state.mode === 'nav' || state.mode === 'drive';

// iPhone, iPad: trình duyệt nào, đã mở từ Màn hình chính chưa (js/ios.js). Trên máy khác ios = false.
const apple = detectApple();

// Camera nhận diện biển (thử nghiệm): kho biển đã học, bộ học, camera, bộ nhận diện và giới hạn tốc độ từ biển camera
// đều nằm trong camctl.js. Mọi thao tác với camera chỉ làm được khi xe đã đỗ (camctl.isParked()).
const camctl = new CameraController({
  store,
  roads,
  signs,
  getMode: () => state.mode,
  carStationary: () => carStationary(),
  // Tốc độ do xe báo (km/h, còn mới), để biết xe vừa chạy (chưa coi là đã đỗ), như carStationary().
  carSpeed: () => (car.snap?.speed != null && Date.now() - car.snap.speedTime < 5000 ? car.snap.speed : null),
  isSimulated: () => state.simulate === true, // "Chạy thử": không bao giờ mở camera
});
/** Xe đã đỗ (không ở chế độ lái, đứng yên ít nhất 5 giây): dùng cho các mục camera trong cài đặt. */
const isParked = () => camctl.isParked();

const map = new MapView($('map'), {
  onFollowChange: (mode) => $('btnLocate').classList.toggle('active', mode !== 'free'),
  onLongPress: (coord) => pickOnMap(coord),
  onPointClick: (props) => showPoint(props),
  onAltClick: (index) => selectRoute(index),
  onRouteSignClick: (key) => showRouteSignDetail(key),
});

// ---------- Tiện ích giao diện ----------

let toastTimer = null;
function toast(message, ms = 3200) {
  const t = $('toast');
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function syncLayout() {
  const root = document.documentElement;
  const sheetH = $('sheet').offsetHeight;
  root.style.setProperty('--sheet-h', `${sheetH}px`);
  if (root.classList.contains('car-ui')) {
    // Màn hình ô tô: thanh trên và bảng dưới là một cột bên trái, bản đồ dùng phần còn lại. Luôn chừa chỗ cho
    // đồng hồ tốc độ và dải biển ở góc dưới (16 + đồng hồ + 12 + dải 48 + 8 px) để mũi tên vị trí không bị che.
    const speedoH = parseFloat(getComputedStyle(root).getPropertyValue('--speedo-h')) || 84;
    map.setPadding(12, Math.round(16 + speedoH + 12 + 48 + 8), Math.round($('top').getBoundingClientRect().right));
  } else {
    map.setPadding($('top').offsetHeight + 8, sheetH);
  }
}

// Giao diện màn hình ô tô: bật tay, hoặc tự bật trên màn hình cảm ứng nằm ngang, rộng mà thấp (màn hình trên xe).
const CAR_QUERY = '(orientation: landscape) and (min-width: 800px) and (max-height: 760px) and (pointer: coarse)';
let carQuery = null;

function applyCarUi() {
  if (!carQuery && typeof window.matchMedia === 'function') {
    carQuery = window.matchMedia(CAR_QUERY);
    if (carQuery.addEventListener) carQuery.addEventListener('change', applyCarUi);
    else carQuery.addListener?.(applyCarUi);
  }
  const pref = store.settings.carUi;
  const on = pref === 'on' || (pref === 'auto' && Boolean(carQuery?.matches));
  const root = document.documentElement;
  if (root.classList.contains('car-ui') === on) return;
  root.classList.toggle('car-ui', on);
  syncLayout();
}

function setMode(mode) {
  state.mode = mode;
  for (const v of document.querySelectorAll('#sheet .view')) v.hidden = v.dataset.view !== mode;
  $('searchBar').hidden = mode === 'nav';
  $('navSign').hidden = mode !== 'nav';
  if (mode !== 'nav') $('navThen').hidden = true;
  if (mode !== 'nav' && mode !== 'drive') {
    renderAlert({ active: null });
    renderStrip(null);
  }
  updateWakeLock();
  renderIosHint();
  syncLayout();
  camctl.refresh(); // vào/ra chế độ lái: mở hoặc đóng camera nhận diện biển
  updatePrompts?.refresh(); // lời mời cập nhật ẩn khi đang lái
}

// Mỗi bảng/hộp thoại mở ra được ghi một mục vào lịch sử trình duyệt để nút Quay lại của điện thoại
// đóng bảng trên cùng thay vì thoát ứng dụng.
const overlayStack = [];
let ignorePop = false;

function openOverlay(id) {
  $(id).hidden = false;
  if (overlayStack.includes(id)) return;
  overlayStack.push(id);
  history.pushState({ overlay: overlayStack.length }, '');
}

/** Đóng mọi bảng đang mở (khi người dùng bấm nút đóng hoặc chọn xong). */
function closeOverlays() {
  const n = overlayStack.length;
  if (!n) return;
  const hadModal = overlayStack.includes('modal');
  for (const id of overlayStack) $(id).hidden = true;
  overlayStack.length = 0;
  ignorePop = true;
  history.go(-n);
  if (hadModal) restoreModalFocus();
}

/** Người dùng bấm nút Quay lại: chỉ đóng bảng trên cùng. */
function onPopState() {
  if (ignorePop) {
    ignorePop = false;
    return;
  }
  const id = overlayStack.pop();
  if (id) $(id).hidden = true;
  if (id === 'modal') restoreModalFocus();
}

// Hộp thoại (aria-modal): khi mở, đưa tiêu điểm bàn phím vào thẻ hộp thoại (không vào ô chọn hay công tắc, để không
// tự bật bàn phím ảo hay đổi gì); Tab chỉ đi vòng trong hộp thoại; khi đóng, trả tiêu điểm về nút đã mở nó.
let modalOpener = null;

function openModal(title, body) {
  if ($('modal').hidden) modalOpener = document.activeElement; // đổi hộp thoại này sang hộp khác: giữ nút mở ban đầu
  $('modalTitle').textContent = title;
  $('modalBody').replaceChildren(body);
  openOverlay('modal');
  $('modal').querySelector('.modal-card').focus({ preventScroll: true });
}

const usable = (e) => e instanceof HTMLElement && e !== document.body && e.isConnected && !e.disabled && e.getClientRects().length > 0;
const focusables = (root) =>
  [...root.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')].filter(
    (x) => usable(x) && x.tabIndex >= 0
  );

function restoreModalFocus() {
  const opener = modalOpener;
  modalOpener = null;
  const a = document.activeElement;
  // Người dùng đã tự chuyển tiêu điểm ra ngoài hộp thoại: để nguyên.
  if (a && a !== document.body && !$('modal').contains(a)) return;
  // Nút mở có thể đã bị ẩn (bảng Cài đặt đóng cùng) hay bị khoá: dùng nút đầu tiên của bảng còn mở bên dưới, không thì
  // nút Cài đặt.
  const under = overlayStack.length ? focusables($(overlayStack[overlayStack.length - 1]))[0] : null;
  const to = [opener, under, $('btnSettings')].find(usable);
  to?.focus({ preventScroll: true });
}

function trapModalTab(e) {
  if (e.key !== 'Tab' || $('modal').hidden) return;
  const card = $('modal').querySelector('.modal-card');
  const list = focusables(card);
  if (!list.length) {
    e.preventDefault();
    card.focus({ preventScroll: true });
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  const a = document.activeElement;
  if (!card.contains(a) || a === card) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && a === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && a === last) {
    e.preventDefault();
    first.focus();
  }
}

function wantDark() {
  const t = store.settings.theme;
  if (t === 'dark') return true;
  if (t === 'light') return false;
  const h = new Date().getHours();
  return h >= 18 || h < 6;
}

function applyTheme(force = false) {
  const dark = wantDark();
  if (!force && dark === state.dark) return;
  state.dark = dark;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]').content = dark ? '#17222e' : '#0a57a4';
  if (map.map) map.setTheme(dark);
}

function applyAudio() {
  const s = store.settings;
  voice.enabled = s.voice && !s.muted;
  voice.beeps = s.beeps && !s.muted;
  $('btnMute').firstElementChild.innerHTML = lineIcon(s.muted ? 'mute' : 'volume');
  $('btnMute').classList.toggle('off', s.muted);
  if (s.muted) voice.stop();
}

async function updateWakeLock() {
  const need =
    store.settings.keepAwake &&
    (state.mode === 'nav' || state.mode === 'drive') &&
    document.visibilityState === 'visible';
  try {
    if (need && !state.wakeLock && 'wakeLock' in navigator) {
      const lock = await navigator.wakeLock.request('screen');
      state.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (state.wakeLock === lock) state.wakeLock = null;
      });
    } else if (!need && state.wakeLock) {
      const lock = state.wakeLock;
      state.wakeLock = null;
      await lock.release();
    }
  } catch {
    /* thiết bị từ chối giữ màn hình sáng: không ảnh hưởng chức năng khác */
  }
}

// ---------- iPhone, iPad ----------

/** Gợi ý "thêm vào Màn hình chính": chỉ trên iOS khi chưa cài, chưa bị ẩn, và chỉ lúc không lái. */
function renderIosHint() {
  const box = $('iosHint');
  if (!box) return;
  const hint = installHint(apple, store.settings.iosHintDismissed);
  if (hint) $('iosHintText').textContent = hint.text;
  box.hidden = !hint || state.mode !== 'browse';
}

/** Hộp thoại các bước cài ra Màn hình chính. */
function showInstallSteps() {
  const list = el('ol', { class: 'ios-steps' });
  for (const step of installSteps(apple)) list.append(el('li', {}, step));
  openModal('Thêm vào Màn hình chính', el('div', { class: 'view' }, list));
}

/** Mục "Trên iPhone" trong Cài đặt (chỉ hiện trên iPhone, iPad). */
function renderIosNotes() {
  const box = $('iosBox');
  if (!box) return;
  box.hidden = !apple.ios;
  if (!apple.ios) return;
  $('iosNotes').replaceChildren(...iphoneNotes(apple).map((t) => el('p', { class: 'note' }, t)));
  $('btnIosSteps').hidden = apple.standalone;
}

// ---------- Điểm cảnh báo trên bản đồ ----------

const reportPoints = () =>
  store.reports.map((r) => {
    const info = localPointInfo(r);
    return {
      id: r.id,
      kind: 'report',
      type: r.type,
      coord: r.coord,
      direction: Number.isInteger(r.direction) ? r.direction : null,
      // Trị số của "Tốc độ tối đa thay đổi", "Camera bắn tốc độ": biển thật cho "Giới hạn theo luật" (pointLimit).
      ...(Number.isFinite(r.value) ? { value: r.value } : {}),
      ...(info ? { info } : {}),
    };
  });

/** Điểm tự đánh dấu dùng để cảnh báo khi lái (bỏ loại chỉ để gửi đi, như "Biển báo đã tháo"). */
const warnReportPoints = () => reportPoints().filter((p) => REPORT_TYPES[p.type]?.warn !== false);

/** Điểm dữ liệu cộng đồng (tắt công tắc "Dùng dữ liệu cộng đồng" thì không có). */
const communityOn = () => store.settings.communityData !== false;

const COMMUNITY_OFF_TEXT = 'Dữ liệu cộng đồng: đang tắt, ứng dụng không tải tệp này.';

/** Câu "Dữ liệu cộng đồng: N điểm, cập nhật …" trong phần cài đặt (đang tắt thì nói rõ là không tải). */
function renderCommunityLine() {
  const line = $('communityLine');
  if (line) line.textContent = communityOn() ? communitySummary(community) : COMMUNITY_OFF_TEXT;
}

/** Câu "Dữ liệu đường quanh đây cập nhật lúc …" trong phần cài đặt (quanh xe; chưa có GPS thì quanh tâm bản đồ). */
function renderRoadFreshness() {
  const el = $('roadFreshness');
  const coord = state.fix?.coord || (map.map ? map.center : null);
  if (el && coord) el.textContent = freshnessText(roads.freshness(coord));
}

function refreshPoints() {
  if (!$('settingsPanel').hidden) renderRoadFreshness();
  const list = [
    ...roads.allPoints().map((p) => ({ ...p, icon: describePoint(p).icon })),
    ...reportPoints().map((p) => ({ ...p, icon: REPORT_TYPES[p.type].icon })),
    ...(communityOn() ? community.points : []),
  ];
  map.setPoints(list);
}

function showPoint(props) {
  const report = store.reports.find((r) => r.id === props.id);
  if (report) {
    const when = new Date(report.time);
    const body = el(
      'div',
      { class: 'view' },
      el('p', { class: 'sub' }, `Bạn đánh dấu lúc ${formatClock(when)} ngày ${when.toLocaleDateString('vi-VN')}.`),
      REPORT_TYPES[report.type]?.warn === false
        ? el('p', { class: 'note' }, 'Loại này chỉ để gửi cho chủ ứng dụng sửa bản đồ, ứng dụng không nhắc khi lái.')
        : null,
      sendable(report.type) && reportMode(currentKmh()) === 'full' ? sendBox(report) : null,
      el(
        'button',
        {
          class: 'btn danger',
          type: 'button',
          onclick: () => {
            store.removeReport(report.id);
            closeOverlays();
            toast('Đã xoá điểm đánh dấu.');
          },
        },
        el('span', { html: lineIcon('trash', 18) }),
        el('span', {}, 'Xoá điểm này')
      )
    );
    openModal(reportLabel(report), body);
    return;
  }
  const shared = community.points.find((p) => p.id === props.id);
  if (shared) {
    openModal(
      shared.info.title,
      el('div', { class: 'view' }, ...detailLines(shared).map((t) => el('p', { class: 'sub' }, t)))
    );
    return;
  }
  const point = roads.allPoints().find((p) => p.id === props.id);
  if (!point) return;
  openModal(
    describePoint(point).title,
    el('p', { class: 'sub' }, 'Nguồn: dữ liệu mở OpenStreetMap. Vị trí thực tế có thể đã thay đổi.')
  );
}

/** Lưu một điểm đánh dấu tại vị trí hiện tại (chưa có GPS thì tâm bản đồ), kèm hướng xe chạy nếu biết. */
function saveReport(type, extra = {}) {
  const coord = state.fix?.coord || map.center;
  const direction = state.fix ? captureHeading(state.fix) : null;
  const report = store.addReport(type, coord, { ...extra, ...(direction != null ? { direction } : {}) });
  voice.chime('done');
  return report;
}

/**
 * Nút "Báo cáo". Đang chạy nhanh hơn QUICK_KMH: chỉ một nút lớn "Camera ở đây" (lưu trên máy, không gửi gì). Đứng yên
 * hoặc đi chậm: chọn loại, lưu trên máy, rồi có thể gửi cho chủ ứng dụng.
 */
function openReport() {
  voice.unlock();
  if (reportMode(currentKmh()) === 'quick') openQuickReport();
  else openFullReport();
}

function openQuickReport() {
  const btn = el(
    'button',
    {
      class: 'btn primary report-quick',
      type: 'button',
      onclick: () => {
        saveReport(QUICK_TYPE);
        closeOverlays();
        toast('Đã lưu camera trên thiết bị này. Khi dừng xe, chạm vào điểm trên bản đồ để gửi cho chủ ứng dụng.');
      },
    },
    el('span', { html: glyphIcon('camera', 30) }),
    el('span', {}, 'Camera ở đây')
  );
  openModal(
    'Báo cáo',
    el('div', { class: 'view' }, btn, el('p', { class: 'note' }, 'Đang chạy xe: chỉ lưu nhanh. Dừng xe để chọn loại khác và gửi đi.'))
  );
}

function openFullReport() {
  const where = state.fix ? 'tại vị trí hiện tại của bạn' : 'tại tâm bản đồ (chưa có vị trí GPS)';
  const tile = (type, onclick) => {
    const def = REPORT_TYPES[type];
    const badge = el('span', { class: 'report-badge', html: glyphIcon(def.icon, 26) });
    badge.style.background = GLYPH_COLORS[def.icon];
    return el('button', { class: 'report-btn', type: 'button', onclick }, badge, el('span', {}, def.label));
  };
  const done = (report) => {
    toast(`Đã lưu: ${reportLabel(report)}.`);
    if (sendable(report.type)) openSendReport(report);
    else closeOverlays();
  };
  const main = el('div', { class: 'report-grid' });
  for (const type of REPORT_MENU) {
    main.append(
      tile(type, () => {
        if (type === 'speed') openSpeedChoice();
        else if (type === 'signnew') openSignCode();
        else done(saveReport(type));
      })
    );
  }
  const local = el('div', { class: 'report-grid' });
  const localTypes = Object.keys(REPORT_TYPES).filter((type) => !REPORT_MENU.includes(type));
  for (const type of localTypes) local.append(tile(type, () => done(saveReport(type))));
  // Trong nhóm này có loại vẫn gửi được (camera phạt nguội, điểm nguy hiểm): ghi rõ, để tiêu đề không nói sai.
  const sendLocal = localTypes.filter((type) => sendable(type)).map((type) => REPORT_TYPES[type].label.toLowerCase());
  const localNote = sendLocal.length
    ? `Loại ${sendLocal.join(', ')} gửi được cho chủ ứng dụng; các loại còn lại chỉ lưu trên thiết bị này.`
    : 'Các loại này chỉ lưu trên thiết bị này.';
  openModal(
    'Báo cáo',
    el(
      'div',
      { class: 'view', 'data-report': 'full' },
      el('p', { class: 'sub' }, `Điểm được đặt ${where} và lưu trên thiết bị này; lần sau đi qua, ứng dụng sẽ nhắc bạn. Sau đó bạn có thể gửi cho chủ ứng dụng để thêm vào dữ liệu cộng đồng.`),
      main,
      el('h3', { class: 'report-h' }, 'Loại khác'),
      el('p', { class: 'note' }, localNote),
      local
    )
  );
}

function openSpeedChoice() {
  const grid = el('div', { class: 'report-grid speed-grid' });
  for (const v of SPEED_CHOICES) {
    grid.append(
      el(
        'button',
        {
          class: 'report-btn speed-btn',
          type: 'button',
          onclick: () => {
            const report = saveReport('speed', { value: v });
            toast(`Đã lưu: ${reportLabel(report)}.`);
            openSendReport(report);
          },
        },
        el('b', {}, String(v)),
        el('span', {}, 'km/h')
      )
    );
  }
  openModal('Tốc độ tối đa mới', el('div', { class: 'view', 'data-report': 'full' }, el('p', { class: 'sub' }, 'Chọn số ghi trên biển mới.'), grid));
}

function openSignCode() {
  const input = el('input', {
    class: 'report-code',
    type: 'text',
    inputmode: 'text',
    autocomplete: 'off',
    maxlength: '8',
    placeholder: 'Ví dụ P.103a',
    'aria-label': 'Mã biển (nếu biết)',
  });
  const save = () => {
    const code = input.value.trim();
    const report = saveReport('signnew', code ? { code } : {});
    toast(code && !report.code ? 'Mã biển không đúng dạng, đã lưu không kèm mã.' : `Đã lưu: ${reportLabel(report)}.`);
    openSendReport(report);
  };
  openModal(
    'Biển báo mới',
    el(
      'div',
      { class: 'view', 'data-report': 'full' },
      el('p', { class: 'sub' }, 'Nếu biết mã biển (in ở QCVN 41:2024, ví dụ P.103a, W.207b) thì ghi vào; không biết thì để trống.'),
      input,
      el('button', { class: 'btn primary', type: 'button', onclick: save }, el('span', {}, 'Lưu'))
    )
  );
}

/** Các nút gửi một điểm cho chủ ứng dụng: chia sẻ hoặc chép chữ (Zalo…), và mở trang tạo issue trên GitHub. */
function sendBox(report) {
  const text = shareText(report);
  const share = async () => {
    try {
      if (typeof navigator.share === 'function') {
        await navigator.share({ title: 'Báo cáo Bạn Đường', text });
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return; // người dùng tự đóng hộp chia sẻ
    }
    try {
      await navigator.clipboard.writeText(text);
      toast('Đã chép nội dung báo cáo. Dán vào Zalo hoặc tin nhắn để gửi cho chủ ứng dụng.');
    } catch {
      toast('Không chép được. Hãy dùng nút “Gửi qua GitHub”.');
    }
  };
  return el(
    'div',
    { class: 'report-send' },
    el('h3', { class: 'report-h' }, 'Gửi cho chủ ứng dụng'),
    el('pre', { class: 'report-text' }, text),
    el(
      'div',
      { class: 'row wrap' },
      el('button', { class: 'btn primary', type: 'button', onclick: share }, el('span', { html: lineIcon('share', 18) }), el('span', {}, 'Chia sẻ hoặc chép')),
      el('a', { class: 'btn', href: githubIssueUrl(report), target: '_blank', rel: 'noopener noreferrer' }, el('span', {}, 'Gửi qua GitHub'))
    ),
    el(
      'p',
      { class: 'note' },
      GITHUB_PRIVACY_NOTE
    )
  );
}

// Lời nhắc dưới hộp gửi: issue GitHub công khai có giờ tạo, gắn với tài khoản, nên gửi ngay tại chỗ là công khai
// "tài khoản này ở đây lúc này", dù nội dung không có giờ phút.
const GITHUB_PRIVACY_NOTE =
  'Chỉ gửi ngày, vị trí và hướng xe chạy; nội dung không có tên, số điện thoại hay giờ phút. Issue trên GitHub là ' +
  'công khai, hiện tên tài khoản GitHub của bạn và giờ tạo issue: ai đọc cũng biết bạn ở chỗ này lúc nào. Nếu ngại, ' +
  'hãy gửi sau, hoặc gửi riêng cho chủ ứng dụng qua Zalo hay tệp xuất. Chủ ứng dụng kiểm tra tại chỗ trước khi thêm ' +
  'vào dữ liệu cộng đồng.';

function openSendReport(report) {
  openModal(`Đã lưu: ${reportLabel(report)}`, el('div', { class: 'view', 'data-report': 'full' }, sendBox(report)));
}

/** Đang mở phần báo cáo đầy đủ mà xe bắt đầu chạy nhanh: thu về nút "Camera ở đây". */
function guardReportWhileMoving() {
  if ($('modal').hidden || reportMode(currentKmh()) !== 'quick') return;
  if ($('modalBody').querySelector('[data-report="full"]')) openQuickReport();
  else for (const n of $('modalBody').querySelectorAll('.report-send')) n.hidden = true; // hộp chi tiết một điểm
}

// ---------- Tốc độ và cảnh báo ----------

function renderSpeed(fix, sp, source = 'gps') {
  state.speedFeed = { kmh: fix.speed * 3.6, source, sp, at: Date.now() };
  $('speedo').hidden = false;
  $('speedValue').textContent = String(Math.round(fix.speed * 3.6));
  const box = $('speedBox');
  box.classList.toggle('near', sp.level === 'near');
  box.classList.toggle('over', sp.level === 'over');
  // Giới hạn theo luật (ước tính): chỉ khi không có giới hạn thật (sp.est chỉ có khi sp.limit là null). Quá mức ước tính
  // chỉ đổi viền đồng hồ (nét đứt cam), không đỏ, không đọc, không kêu bíp.
  const est = sp.limit == null ? sp.est || null : null;
  box.classList.toggle('est-near', Boolean(est) && sp.estLevel === 'near');
  box.classList.toggle('est-over', Boolean(est) && sp.estLevel === 'over');
  const sign = $('limitSign');
  sign.hidden = sp.limit == null && !est;
  if (sp.limit != null) $('limitValue').textContent = String(sp.limit);
  else if (est) $('limitValue').textContent = estimateValue(est);
  sign.classList.toggle('custom', sp.limit != null && sp.source === 'custom');
  sign.classList.toggle('estimate', Boolean(est));
  sign.classList.toggle('motorway', Boolean(est?.mw));
  if (est) {
    const label = estimateText(est);
    if (sign.getAttribute('aria-label') !== label) sign.setAttribute('aria-label', label);
    sign.setAttribute('role', 'img');
  } else {
    sign.removeAttribute('aria-label');
    sign.removeAttribute('role');
  }
  // Giới hạn lấy từ biển do camera ghi nhận (thấp hơn bản đồ): ghi rõ "Camera" trên biển giới hạn.
  const cam = sp.limit != null && sp.source === 'camera';
  sign.classList.toggle('camera', cam);
  let src = $('limitSrc');
  if (!src && (cam || est)) {
    src = el('small', { id: 'limitSrc', class: 'limit-src' });
    sign.append(src);
  }
  if (src) {
    const caption = cam ? 'Camera' : est ? estimateCaption(est) : '';
    if (src.textContent !== caption) src.textContent = caption;
    src.hidden = !cam && !est;
  }
}

/** Tuỳ chọn "Giới hạn theo luật (ước tính)" cho SpeedMonitor.update, hoặc null khi tắt. */
function legalOpts(s) {
  if (s.legalLimit === false) return null;
  return {
    on: true,
    motoKind: s.motoKind === 'moped' ? 'moped' : 'motorcycle',
    zone: state.zone,
    signed: state.signed?.active === true, // vừa qua biển tốc độ tối đa thật: không có ước tính
  };
}

/**
 * Cập nhật khu đông dân cư (biển R.420/R.421) và biển tốc độ tối đa thật vừa đi qua (P.127 của bản đồ, điểm cộng
 * đồng, điểm tự đánh dấu, camera có ghi giới hạn; hết ở nút giao kế tiếp hay DP.134/DP.135) cho "Giới hạn theo luật
 * (ước tính)", sau updateSigns (cùng hành lang). Chỉ dựng danh sách biển (mapItems, mọi nhóm biển bật, nên vẫn chạy khi
 * người dùng tắt nhóm "Biển tốc độ, khu đông dân cư") khi quanh xe có nút có thể là biển như vậy; nút giao chỉ xét khi
 * đang có biển tốc độ tối đa còn hiệu lực hay sắp tới.
 */
function updateZone(fix, s, driving) {
  if (s.legalLimit === false || !driving) {
    resetZone();
    return;
  }
  let items = [];
  try {
    const corr = signs.lastCorridor;
    if (corr) {
      const signsNear = roads.featsNear(fix.coord, ZONE_SIGN_NEAR).some((f) => maybeZoneSign(f.tags) || maybeLimitSign(f.tags));
      const points = [
        ...roads.pointsNear(fix.coord, ZONE_SIGN_NEAR),
        ...warnReportPoints(),
        ...(communityOn() ? community.near(fix.coord, ZONE_SIGN_NEAR) : []),
      ];
      const junctions = signedTracker.active || [...signedTracker.pending.values()].some((p) => p.code === 'P.127');
      items = legalSignItems(corr, roads, { vehicle: s.vehicle, now: new Date(), points, signs: signsNear, junctions });
    }
  } catch {
    items = null; // lỗi dữ liệu: lần này không xét, giữ dự đoán theo quãng đã đi
  }
  const dir = speedMon.dir;
  state.zone = zoneTracker.update(fix, speedMon.way, items, { dir });
  state.signed = signedTracker.update(fix, speedMon.way, items, { dir });
}

/** Bắt đầu lại trạng thái khu đông dân cư và biển tốc độ đã qua (đổi chuyến, đổi loại xe, tắt tính năng). */
function resetZone() {
  zoneTracker.reset();
  signedTracker.reset();
  state.zone = null;
  state.signed = null;
}

// Đang lái mà chừng này (ms) không có lần định vị mới, cũng không có tốc độ mới từ xe, thì đồng hồ thôi hiện số cũ.
// Bằng thời hạn bộ OBD giữ số tốc độ; dài hơn khoảng cách thường gặp giữa hai lần định vị dưới cầu vượt, giữa nhà cao.
const SPEED_STALE_MS = 5000;

/**
 * Mất GPS (trong hầm…) mà xe cũng không còn báo tốc độ (lỗi đường truyền, tắt "Dùng tốc độ từ xe", mất kết nối):
 * đồng hồ hiện "–" và bỏ màu "gần/quá tốc độ", không giữ mãi con số và màu đỏ đã cũ. Đồng hồ và biển giới hạn vẫn ở
 * chỗ cũ để bố cục không xê dịch. Lần định vị mới (onFix) hoặc tốc độ mới của xe (onCarData) hiện lại số.
 */
function markSpeedStale() {
  if (!isDriving() || $('speedo').hidden || !state.fix || state.fix.simulated) return;
  const now = Date.now();
  if (now - state.lastFixAt <= SPEED_STALE_MS) return;
  const snap = car.snap;
  const carFresh = store.settings.obdUseSpeed && carReady() && snap?.speed != null && now - snap.speedTime < SPEED_STALE_MS;
  if (carFresh) return;
  $('speedValue').textContent = '–';
  $('speedBox').classList.remove('near', 'over', 'est-near', 'est-over');
}

/** Âm báo và lời nhắc về tốc độ (dùng cho cả định vị GPS lẫn tốc độ từ xe khi mất GPS). */
function speakSpeed(sp) {
  if (sp.sound === 'voice') {
    voice.chime('over');
    voice.speak(overSpeedSay(sp), PRIORITY.alert); // giới hạn từ camera thì câu có "(camera ghi nhận)"
  } else if (sp.sound === 'beep') voice.chime('over');
  else if (sp.announce && store.settings.speakLimit) {
    // Bộ máy biển báo vừa báo trước đúng giới hạn này thì không đọc lại khi xe sang đoạn đường mới.
    const said = state.limitSaid.get(sp.announce);
    if (said == null || Date.now() - said > 60e3) {
      voice.speak(`Giới hạn tốc độ ${sp.announce} ki lô mét trên giờ`, PRIORITY.info);
    }
  }
}

const NO_SIGNS = Object.freeze({ active: null, upcoming: [], fired: [], say: null });
let signFault = false;

/**
 * Biển báo phía trước. Bộ máy biển báo đọc dữ liệu do cộng đồng nhập: nếu một bản ghi lạ làm nó lỗi thì bỏ qua
 * lần này, để cảnh báo camera, quá tốc độ và chỉ dẫn vẫn chạy như thường.
 */
function updateSigns(fix, s, nav) {
  try {
    // Biển do camera ghi nhận đi cùng biển bản đồ; bộ máy tự bỏ chúng khi tắt "Báo biển do camera ghi nhận".
    return signs.update(fix, roads, s, { vehicle: s.vehicle, nav, now: new Date(), learned: camctl.learned });
  } catch (err) {
    if (!signFault) {
      signFault = true;
      console.warn('Bộ máy biển báo gặp lỗi, tạm bỏ qua:', err);
    }
    return NO_SIGNS;
  }
}

/** Hai mục là cùng một biển (cùng mã và trị số), để dải biển kế tiếp không lặp lại biển trên thanh cảnh báo. */
const sameSign = (a, b) =>
  a.key === b.key || ((a.code ?? a.kind) === (b.code ?? b.kind) && (a.value ?? null) === (b.value ?? null));

/**
 * Thanh cảnh báo vàng, dùng chung cho điểm cảnh báo (camera, trạm thu phí, điểm tự đánh dấu) và biển báo
 * phía trước: mục nào gần hơn thì hiện, mục còn lại vẫn được đọc. Với biển báo, ô biểu tượng là hình biển.
 */
function renderAlert(pointResult, signResult = null) {
  const bar = $('alertBar');
  const p = pointResult?.active || null;
  const s = signResult?.active || null;
  state.alertFeed = p || signResult ? { point: p, signs: signResult } : null;
  let show = null;
  if (p && (!s || p.distance <= s.distance)) {
    show = { key: `p:${p.point.id}`, distance: p.distance, reach: p.reach, info: p.info };
  } else if (s) {
    show = { key: `s:${s.item.key}`, distance: s.distance, reach: s.reach, sign: s.item };
  }
  syncSignDetail(show);
  if (!show) {
    if (!bar.hidden) {
      bar.hidden = true;
      syncLayout();
    }
    state.alertKey = null;
    state.alertQuiet = false;
    state.alertSign = null;
    return;
  }
  const quiet = Boolean(show.sign?.quiet);
  if (state.alertKey !== show.key || state.alertQuiet !== quiet) {
    state.alertKey = show.key;
    state.alertQuiet = quiet;
    const icon = $('alertIcon');
    icon.classList.toggle('is-sign', Boolean(show.sign));
    // Biển do camera ghi nhận (hoặc nhập từ tệp): huy hiệu camera nhỏ; chưa xác nhận thì viền nét đứt và chú thích.
    const learned = Boolean(show.sign?.src);
    bar.classList.toggle('learned', learned);
    bar.classList.toggle('quiet', quiet);
    if (show.sign) {
      // SVG do signart.js sinh từ hằng số nội bộ; trị số trên biển đã được lọc theo mẫu số.
      icon.innerHTML = signSvg(show.sign.art, { size: 50, value: show.sign.value });
      if (learned) icon.append(camBadge());
      const cap = learnedCaption(show.sign);
      $('alertTitle').replaceChildren(show.sign.title, ...(cap ? [el('small', { class: 'alert-cap' }, cap)] : []));
    } else {
      icon.innerHTML = glyphIcon(show.info.icon, 26);
      $('alertTitle').textContent = show.info.title;
    }
    bar.classList.toggle('tappable', Boolean(show.sign));
    if (show.sign) bar.tabIndex = 0;
    else bar.removeAttribute('tabindex');
  }
  state.alertSign = show.sign ? { item: show.sign, distance: show.distance } : null;
  $('alertDist').textContent = formatDistance(show.distance);
  const done = show.reach > 0 ? 1 - Math.min(1, show.distance / show.reach) : 0;
  $('alertMeter').style.width = `${Math.round(100 * Math.max(0, done))}%`;
  if (bar.hidden) {
    bar.hidden = false;
    syncLayout();
    updatePrompts?.refresh(); // cảnh báo hiện: lời mời cập nhật nhường chỗ ngay
  }
}

/** Dải nhỏ phía trên đồng hồ tốc độ: tối đa 2 biển kế tiếp, khác với biển đang hiện trên thanh cảnh báo. */
function renderStrip(signResult) {
  const strip = $('signStrip');
  const shown = state.alertSign?.item || null;
  const items =
    isDriving() && signResult ? signResult.upcoming.filter((it) => !shown || !sameSign(it, shown)).slice(0, 2) : [];
  const key = items.map((it) => `${it.key}${it.quiet ? '~' : ''}`).join('|');
  if (key !== state.stripKey) {
    state.stripKey = key;
    strip.replaceChildren(
      ...items.map((it) => {
        const art = el('span', { class: 'strip-art', html: signSvg(it.art, { size: 40, value: it.value, title: it.title }) });
        if (it.src) art.append(camBadge());
        const cls = ['strip-item', it.src ? 'learned' : '', it.quiet ? 'quiet' : ''].filter(Boolean).join(' ');
        return el('div', { class: cls, title: learnedCaption(it) }, art, el('b', { class: 'strip-dist' }));
      })
    );
  }
  items.forEach((it, i) => {
    strip.children[i].lastChild.textContent = formatDistance(it.distance);
  });
  strip.hidden = items.length === 0;
}

// Câu phải có ở mọi chỗ giải thích một biển do camera ghi nhận (PLAN §7).
const OBEY_REAL_SIGNS = 'Luôn tuân theo biển báo và hiệu lệnh thực tế trên đường.';

/** "Còn khoảng 140 m": số và đơn vị luôn nằm cùng một dòng. */
const detailDistText = (d) => `Còn khoảng ${formatDistance(d).replace(/ (?=\S+$)/, '\u00a0')}`;

/** Bấm vào thanh cảnh báo khi đang hiện biển báo: xem chi tiết biển. */
function showSignDetail() {
  const cur = state.alertSign;
  if (!cur) return;
  const { item, distance: d } = cur;
  // "Biển … theo QCVN 41:2024" hay "Tương ứng biển …" (mục suy ra, thông tin tương đương biển): js/routescan.js.
  const code = codeLine(item);
  const dist = el('p', { class: 'sign-detail-dist' }, detailDistText(d));
  // Biển do camera ghi nhận hoặc nhập từ tệp: ghi chú của bộ máy biển báo đã nói rõ nguồn và độ tin cậy.
  let source = 'Nguồn: dữ liệu OpenStreetMap. Luôn tuân theo biển báo thực tế trên đường.';
  let note = item.note;
  if (item.src) {
    source = item.src === 'import' ? 'Nguồn: tệp đã nhập.' : 'Nguồn: camera trên xe.';
    if (!note || !note.includes(OBEY_REAL_SIGNS)) note = [note, OBEY_REAL_SIGNS].filter(Boolean).join(' ');
  }
  const cap = learnedCaption(item);
  openModal(
    item.title,
    el(
      'div',
      { class: 'view' },
      el(
        'div',
        { class: 'sign-detail' },
        el('span', { class: 'sign-detail-art', html: signSvg(item.art, { size: 88, value: item.value, title: item.title }) }),
        el('div', { class: 'min0' }, code ? el('p', { class: 'sub' }, code) : null, dist)
      ),
      cap ? el('p', { class: 'sub learned-cap' }, cap) : null,
      note ? el('p', { class: 'note' }, note) : null,
      el('p', { class: 'note' }, source)
    )
  );
  // Khoảng cách được cập nhật theo thanh cảnh báo; biển rời thanh (đã đi qua) thì hộp tự đóng.
  state.detail = { key: `s:${item.key}`, dist };
}

/** Giữ hộp chi tiết biển khớp với thanh cảnh báo: cập nhật khoảng cách, tự đóng khi biển không còn trên thanh. */
function syncSignDetail(show) {
  const detail = state.detail;
  if (!detail) return;
  if ($('modal').hidden || !detail.dist.isConnected) {
    state.detail = null; // người dùng đã đóng, hoặc hộp đang hiện nội dung khác
    return;
  }
  if (show?.key === detail.key) {
    detail.dist.textContent = detailDistText(show.distance);
    return;
  }
  state.detail = null;
  if (overlayStack.length === 1 && overlayStack[0] === 'modal') closeOverlays();
}

// ---------- Biển báo trên tuyến (js/routescan.js, js/routescanctl.js) ----------

// Bộ đếm mỗi ngày của bộ quét nằm trong localStorage; trình duyệt chặn bộ nhớ thì vẫn chạy (chỉ đếm trong phiên).
const safeStorage = {
  getItem: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  setItem: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* bỏ qua */
    }
  },
};
/** Xe đang chạy (đang lái, từ 2 m/s): danh sách chỉ để xem, không chạm. */
const movingNow = () => isDriving() && (state.fix?.speed || 0) >= 2;

/** Không có worker: xét ngay trên trang; xe đang chạy thì nghỉ 250 ms giữa hai đoạn để bản đồ không giật. */
const localScanBackend = () => new LocalBackend({ roads, pace: () => (movingNow() ? 250 : 0) });

function makeScanBackend() {
  try {
    if (typeof Worker === 'function') return new WorkerBackend();
  } catch {
    /* trình duyệt không chạy được module worker */
  }
  return localScanBackend();
}

const routeScan = new RouteScanner({
  roads,
  makeBackend: makeScanBackend,
  enabled: () => store.settings.routeScan !== false,
  storage: safeStorage,
  // Trang bị ẩn thì không tải, trừ khi đang chiếu lên màn hình xe (Android Auto, khoá màn hình điện thoại khi lái):
  // như obdShouldPause. carBridge khai báo phía dưới; hàm này chỉ được gọi sau khi đã có tuyến.
  visible: () => {
    if (typeof document === 'undefined' || !document.hidden) return true;
    try {
      return Boolean(carBridge?.carConnected);
    } catch {
      return false;
    }
  },
});
let scanFellBack = false;
// Worker hỏng: chuyển sang chạy trên trang một lần (hỏng tiếp thì thôi, vẫn giữ kết quả đã có).
routeScan.fallback = () => {
  if (scanFellBack) return null;
  scanFellBack = true;
  return localScanBackend();
};

const RS_FILTERS = {
  all: () => true,
  camera: (r) => r.group === 'camera',
  limit: (r) => r.group === 'limit',
  prohibit: (r) => r.group === 'prohibit',
  other: (r) => !['camera', 'limit', 'prohibit'].includes(r.group),
};
const RS_CHUNK = 40; // số dòng vẽ mỗi khung hình
const RS_DISCLAIMER =
  'Chỉ gồm những gì có trong dữ liệu OpenStreetMap, dữ liệu cộng đồng và điểm bạn tự đánh dấu. Không có trong danh sách ' +
  'không có nghĩa là không có biển hay camera. Luôn tuân theo biển báo thực tế trên đường.';
const rs = {
  rows: [], // danh sách của tuyến chính (tuyến đang chọn, hay tuyến đang dẫn đường)
  res: null, // kết quả của tuyến chính dùng cho tóm tắt (routeView: ước tính đã tính lại với điểm là biển thật)
  filter: 'all',
  timer: null,
  lastRender: 0,
  mapTimer: null,
  lastMap: 0,
  nodes: new Map(), // khoá dòng → { li, dist, tag } của bảng đang mở (cập nhật khoảng cách khi dẫn đường)
  drawGen: 0,
  signature: '',
  mapFirst: -1, // dòng đầu tiên trên lớp bản đồ (tuyến dài quá MAX_ROWS mục)
};
const svgCache = new Map();
/** SVG hình biển (signart.js, từ hằng số nội bộ; trị số đã lọc theo mẫu số), nhớ lại theo hình và trị số. */
function cachedSign(art, value, size = 40) {
  const k = JSON.stringify([art, value ?? null, size]);
  let svg = svgCache.get(k);
  if (!svg) {
    svg = signSvg(art, { size, value });
    if (svgCache.size > 300) svgCache.clear();
    svgCache.set(k, svg);
  }
  return svg;
}

/** Tuyến của một mã trong bộ quét: 'nav' khi đang dẫn đường, không thì số thứ tự thẻ tuyến. */
const scanRouteOf = (id) => (id === 'nav' ? state.route : state.routes[Number(id)]) || null;
/** Các cài đặt làm thay đổi kết quả xét (loại xe, nhóm biển, nhóm điểm). */
const scanSignature = () => {
  const s = store.settings;
  return JSON.stringify([s.vehicle, s.legalLimit !== false, s.motoKind, ...SIGN_CATEGORIES.map((c) => categoryEnabled(c.key, s))]);
};

/**
 * Các dòng của tuyến id (biển từ bộ quét, điểm bản đồ dọc tuyến, điểm tự đánh dấu, điểm cộng đồng) và kết quả dùng
 * cho tóm tắt (routeView: ước tính tính lại khi có điểm là biển tốc độ tối đa thật) → { rows, res }.
 */
function viewFor(snap, id) {
  const res = snap.results?.[id];
  const route = scanRouteOf(id);
  if (!res || !route) return { rows: [], res: res || null };
  const points = [...(snap.points || []), ...warnReportPoints(), ...(communityOn() ? community.points : [])];
  const v = routeView(res, route, points, store.settings);
  const rows = v.rows.map((r) => (r.coord ? r : { ...r, coord: pointAtDistance(route.coords, route.cum, r.s).point }));
  return { rows, res: v.res };
}

/** Bắt đầu xét biển trên tuyến: mode 'preview' (các thẻ tuyến) hoặc 'nav' (tuyến đang dẫn đường). */
function startRouteScan(mode, keepBudget = false) {
  map.clearRouteSigns();
  rs.rows = [];
  rs.res = null;
  rs.signature = scanSignature();
  const s = store.settings;
  const opts = { vehicle: s.vehicle, settings: { ...s }, departAt: Date.now(), mode, keepBudget };
  if (mode === 'nav') {
    if (!state.route) return;
    routeScan.start([{ id: 'nav', route: state.route }], { ...opts, primaryId: 'nav', keepBudget: true });
  } else {
    routeScan.start(
      state.routes.map((route, i) => ({ id: String(i), route })),
      { ...opts, primaryId: String(state.selected) }
    );
  }
  renderRouteSigns(true);
}

function stopRouteScan() {
  routeScan.cancel();
  map.clearRouteSigns();
  rs.rows = [];
  rs.res = null;
  rs.nodes.clear();
  $('btnRouteSigns').hidden = true;
  $('btnNavSigns').hidden = true;
  rs.mapFirst = -1;
}

/** Vẽ lại (tối đa mỗi 500 ms): dòng trên thẻ tuyến, nút, lớp bản đồ, bảng đang mở. */
function scheduleRouteSigns() {
  if (rs.timer) return;
  const wait = Math.max(0, 500 - (Date.now() - rs.lastRender));
  rs.timer = setTimeout(() => {
    rs.timer = null;
    renderRouteSigns();
  }, wait);
}

function renderRouteSigns(force = false) {
  rs.lastRender = Date.now();
  const snap = routeScan.snapshot();
  const id = snap.primaryId;
  if (id == null) return;
  if (state.mode === 'routes') {
    for (const node of document.querySelectorAll('#routeList .route-signs')) {
      const rid = node.dataset.route;
      if (rid === id) continue; // tuyến chính: ngay dưới đây
      const v = viewFor(snap, rid);
      const text = cardLine(snap, rid, v.rows, { legal: store.settings.legalLimit !== false, res: v.res });
      if (node.textContent !== text) node.textContent = text;
    }
  }
  const view = viewFor(snap, id);
  rs.rows = view.rows;
  rs.res = view.res;
  if (state.mode === 'routes') {
    const card = document.querySelector(`#routeList .route-signs[data-route="${id}"]`);
    const text = cardLine(snap, id, rs.rows, { legal: store.settings.legalLimit !== false, res: view.res });
    if (card && card.textContent !== text) card.textContent = text;
    const btn = $('btnRouteSigns');
    btn.hidden = !snap.results?.[id];
    $('btnRouteSignsText').textContent = rs.rows.length ? `Biển báo trên tuyến (${rs.rows.length})` : 'Biển báo trên tuyến';
  }
  // Bản đồ: tối đa mỗi 2 giây trong lúc quét.
  const now = Date.now();
  if (force || now - rs.lastMap >= 2000) {
    rs.lastMap = now;
    drawRouteSignsMap();
  } else if (!rs.mapTimer) {
    rs.mapTimer = setTimeout(() => {
      rs.mapTimer = null;
      rs.lastMap = Date.now();
      drawRouteSignsMap();
    }, 2000 - (now - rs.lastMap));
  }
  if (!$('routeSignsPanel').hidden) renderRouteSignsPanel(false);
  renderNavNext();
}

/** Chỉ số dòng đầu tiên còn ở phía trước xe (đang dẫn đường), hoặc 0. */
function firstAheadIndex() {
  if (state.mode !== 'nav' || !state.progress) return 0;
  const at = state.progress.s - 30;
  const i = rs.rows.findIndex((r) => r.s >= at);
  return i < 0 ? rs.rows.length : i;
}

/**
 * Lớp bản đồ: mọi dòng khi không quá MAX_ROWS; nhiều hơn thì MAX_ROWS dòng tính từ dòng đầu tiên còn ở phía trước xe
 * (đang dẫn đường), vẽ lại khi xe đi qua bớt dòng (onFix).
 */
function drawRouteSignsMap() {
  map.setRouteSignsVisible(store.settings.routeSignsMap !== false);
  if (routeScan.snapshot().primaryId == null) return;
  const first = rs.rows.length > MAX_ROWS ? firstAheadIndex() : 0;
  rs.mapFirst = first;
  map.setRouteSigns(rs.rows.slice(first, first + MAX_ROWS));
}

const kmText = (m) => formatDistance(m).replace(' ', '\u00a0');

/** Các ghi chú đầu bảng: phần đã kiểm tra, độ phủ giới hạn tốc độ, lời rào. */
function routeSignNotes(snap, res, rows) {
  const notes = [];
  if (!res) {
    notes.push({ text: 'Đang kiểm tra biển báo trên tuyến…', strong: true });
  } else {
    const st = scanState(snap, res);
    const legal = store.settings.legalLimit !== false;
    const sum = summarize(rows, res.profile, { ...res, legal });
    if (st.scanning || res.missing > 0) notes.push({ text: `Đã kiểm tra ${kmText(res.evaluated)}/${kmText(res.total)} tuyến.`, strong: true });
    if (snap.status === 'paused') notes.push({ text: 'Máy chủ bản đồ đang bận, sẽ kiểm tra tiếp sau.', strong: true });
    else if (snap.status === 'offline') notes.push({ text: 'Đang mất mạng: chỉ dùng dữ liệu đã lưu trên máy.', strong: true });
    else if (snap.status === 'full') {
      notes.push({ text: 'Bộ nhớ máy đầy: không lưu được dữ liệu bản đồ mới nên đã thôi tải. Chỉ dùng dữ liệu đã có trên máy.', strong: true });
    } else if (snap.status === 'saver') {
      notes.push({ text: 'Điện thoại đang bật Tiết kiệm dữ liệu: chỉ dùng dữ liệu đã có trên máy, tải thêm khi bắt đầu dẫn đường.' });
    } else if (snap.status === 'off') notes.push({ text: 'Đang tắt “Kiểm tra biển báo trên tuyến” trong Cài đặt: chỉ dùng dữ liệu đã có trên máy.' });
    else if (snap.status === 'capped') {
      notes.push({ text: 'Đã tải đủ lượt cho phép lúc này: phần còn lại được kiểm tra khi xe tới gần hoặc vào hôm sau.' });
    }
    if (!st.scanning && res.missing > 0) {
      notes.push({ text: `Chưa có dữ liệu cho khoảng ${Math.round((100 * res.missing) / Math.max(1, res.total))}% tuyến.` });
    }
    if (snap.gaveUp > 0) notes.push({ text: `${snap.gaveUp} ô dữ liệu tải hỏng nhiều lần, chuyến này không thử lại.` });
    const day = routeScan.dayCount();
    if (day.n > 0) {
      const mb = day.bytes / 1e6;
      const size = mb < 1 ? 'dưới 1 MB' : `khoảng ${formatNumberVi(Math.round(mb), 0)} MB`;
      notes.push({ text: `Hôm nay đã tải ${day.n} ô dữ liệu dọc tuyến (${size}).` });
    }
    if (res.evaluated > 0) {
      const estOnly = legal && sum.estCoverage > 0;
      notes.push({
        text:
          sum.limitCoverage > 0
            ? `${Math.round(100 * sum.limitCoverage)}% quãng đường đã kiểm tra có dữ liệu giới hạn tốc độ.`
            : estOnly
              ? 'Chưa có biển giới hạn tốc độ trên tuyến này trong dữ liệu bản đồ. Giới hạn hiện ra là theo luật (ước tính); luôn theo biển thực tế.'
              : 'Chưa có dữ liệu giới hạn tốc độ trên tuyến này. Hãy dùng Tốc độ tối đa tự đặt trong Cài đặt.',
      });
      // Chỉ phần không biết trong hay ngoài khu đông dân cư mới là "lấy mức trong khu đông dân cư"; cao tốc và đoạn đã
      // biết khu (thẻ VN:urban/VN:rural, biển R.420/R.421) có câu riêng hoặc không cần câu này.
      if (estOnly && sum.estUnknownCoverage > 0) {
        notes.push({
          text: `${Math.max(1, Math.round(100 * sum.estUnknownCoverage))}% quãng đường đã kiểm tra chỉ có giới hạn theo luật (ước tính) và không rõ trong hay ngoài khu đông dân cư: ứng dụng lấy mức trong khu đông dân cư (thấp hơn).`,
        });
      }
      if (legal && sum.estMotorway) {
        notes.push({ text: `Đoạn cao tốc không có giới hạn trong dữ liệu: tốc độ theo biển của tuyến, tối đa ${MOTORWAY_MAX} km/h.` });
      }
    }
    if (rows.some((r) => r.derived)) {
      notes.push({ text: 'Nhiều mục suy ra từ bản đồ (đèn tín hiệu, vòng xuyến, đường một chiều…), không phải biển thật được nhập vào bản đồ.' });
    }
    if (rows.some((r) => r.stale)) notes.push({ text: 'Một số đoạn dùng dữ liệu đã lưu từ lâu, đang chờ tải bản mới.' });
    notes.push({ text: 'Lệnh cấm theo giờ được xét theo giờ dự kiến xe tới từng chỗ (ước tính, xe đi chậm hơn thì có thể khác).' });
  }
  notes.push({ text: RS_DISCLAIMER });
  return notes;
}

/** Một dòng của bảng. nav: { at } khi đang dẫn đường. */
function routeSignRow(r, nav, moving) {
  const art = el('span', { class: 'rs-art' });
  if (r.estimate) {
    // Giới hạn theo luật (ước tính): đĩa xám viền nét đứt, chữ thuần (không phải hình biển P.127).
    art.append(el('span', { class: r.motorway ? 'rs-est motorway' : 'rs-est', 'aria-hidden': 'true' }, r.motorway ? `≤${MOTORWAY_MAX}` : String(r.value ?? '')));
  } else if (r.art) art.innerHTML = cachedSign(r.art, r.value);
  else {
    const icon = r.icon || 'hazard';
    art.append(el('span', { class: 'rs-glyph', style: `background:${GLYPH_COLORS[icon] || GLYPH_COLORS.hazard}`, html: glyphIcon(icon, 26) }));
  }
  const meta = [
    r.estimate ? 'Theo Thông tư 38/2024/TT-BGTVT, bản đồ không có biển ở đây' : codeLine(r),
    r.estimate ? null : sourceText(r),
    r.note && r.group === 'camera' ? r.note : null,
    r.stale ? 'dữ liệu cũ' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const text = el('span', { class: 'rs-text' }, el('span', { class: 'rs-title' }, r.title), meta ? el('span', { class: 'rs-meta' }, meta) : null);
  if (r.turnAgainst) text.append(el('span', { class: 'rs-meta rs-warn' }, 'Tuyến này đi đúng hướng bị cấm ở đây. Hãy theo biển thực tế và tìm đường khác nếu cần.'));
  const tag = el('span', { class: 'rs-next-tag' }, 'Tiếp theo');
  tag.hidden = true;
  text.prepend(tag);
  const dist = el('span', { class: 'rs-dist' }, formatDistance(nav ? r.s - nav.at : r.s));
  const btn = el(
    'button',
    { class: 'rs-row', type: 'button', 'aria-disabled': moving ? 'true' : null, onclick: () => tapRouteSign(r.key) },
    art,
    text,
    dist
  );
  const li = el('li', {}, btn);
  rs.nodes.set(r.key, { li, btn, dist, tag, s: r.s });
  return li;
}

/** Vẽ bảng "Biển báo trên tuyến" (từng phần RS_CHUNK dòng mỗi khung hình, tối đa MAX_ROWS dòng). */
function renderRouteSignsPanel(scroll = false) {
  const snap = routeScan.snapshot();
  const id = snap.primaryId;
  const res = rs.res && snap.results?.[id] ? rs.res : snap.results?.[id];
  const rows = rs.rows;
  $('routeSignsTitle').textContent = rows.length ? `Biển báo trên tuyến (${rows.length})` : 'Biển báo trên tuyến';
  $('rsNotes').replaceChildren(...routeSignNotes(snap, res, rows).map((n) => el('p', { class: n.strong ? 'rs-strong' : '' }, n.text)));
  for (const b of $('rsFilters').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.filter === rs.filter));
  const nav = state.mode === 'nav' && state.progress ? { at: state.progress.s } : null;
  const moving = movingNow();
  $('rsMoving').hidden = !moving;
  const shown = rows.filter(RS_FILTERS[rs.filter] || RS_FILTERS.all).filter((r) => !nav || r.s >= nav.at - 30);
  const list = $('rsList');
  // Cùng các dòng như lần vẽ trước (chỉ khác ghi chú, khoảng cách): khỏi vẽ lại, giữ chỗ đang cuộn.
  const key = `${rs.filter}|${shown.map((r) => `${r.key}~${r.title}~${r.also?.join('') || ''}`).join('|')}`;
  if (!scroll && key === rs.listKey) {
    markRouteSignProgress();
    return;
  }
  rs.listKey = key;
  const body = list.closest('.panel-body');
  const keepTop = body ? body.scrollTop : 0;
  list.replaceChildren();
  rs.nodes.clear();
  const gen = ++rs.drawGen;
  const total = Math.min(shown.length, MAX_ROWS);
  const more = shown.length - total;
  $('rsMore').hidden = more <= 0;
  // Các mục xa hơn chưa có trong bảng (và có thể chưa có trên bản đồ): hiện dần khi xe đi tới.
  $('rsMore').textContent = more > 0 ? `Còn ${more} mục nữa ở xa hơn trên tuyến, sẽ hiện khi xe đi tới gần.` : '';
  if (!shown.length) list.append(el('li', { class: 'note' }, res ? 'Chưa có mục nào trong dữ liệu ở phần đã kiểm tra.' : ''));
  let i = 0;
  const step = () => {
    if (gen !== rs.drawGen) return;
    const frag = document.createDocumentFragment();
    for (const end = Math.min(total, i + RS_CHUNK); i < end; i++) frag.append(routeSignRow(shown[i], nav, moving));
    list.append(frag);
    if (i < total) requestAnimationFrame(step);
    else {
      markRouteSignProgress();
      if (!scroll && body) body.scrollTop = keepTop;
      if (scroll && nav) {
        const next = shown.find((r) => r.s >= nav.at - 10);
        rs.nodes.get(next?.key)?.li.scrollIntoView({ block: 'center' });
      }
    }
  };
  step();
}

/** Đang dẫn đường: khoảng cách từ xe, ẩn mục đã qua, đánh dấu "Tiếp theo" (chỉ đổi chữ, không vẽ lại bảng). */
function markRouteSignProgress() {
  const nav = state.mode === 'nav' && state.progress ? state.progress.s : null;
  let nextSet = false;
  const moving = movingNow();
  for (const [, n] of rs.nodes) {
    if (moving) n.btn.setAttribute('aria-disabled', 'true');
    else n.btn.removeAttribute('aria-disabled');
    if (nav == null) continue;
    const ahead = n.s - nav;
    n.li.hidden = ahead < -30;
    const isNext = !nextSet && ahead >= -10;
    if (isNext) nextSet = true;
    n.tag.hidden = !isNext;
    n.btn.classList.toggle('next', isNext);
    n.dist.textContent = formatDistance(Math.max(0, ahead));
  }
  if ($('rsMoving')) $('rsMoving').hidden = !moving || $('routeSignsPanel').hidden;
}

/**
 * Nút "Tiếp theo 350 m: …" (mục kế tiếp của Biển báo trên tuyến) ở hàng riêng của bảng dẫn đường; chưa có mục nào
 * phía trước thì ghi "Biển báo trên tuyến". Chạm vào thì mở danh sách.
 */
function renderNavNext() {
  const btn = $('btnNavSigns');
  const line = $('navRouteNext');
  const snap = routeScan.snapshot();
  if (state.mode !== 'nav' || snap.primaryId !== 'nav' || !snap.results?.nav) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const at = state.progress ? state.progress.s : null;
  const next = at == null ? null : rs.rows.find((r) => r.s >= at - 10);
  // Khoảng cách đứng trước để luôn thấy được khi tên dài bị cắt bớt (tối đa hai dòng).
  const text = next ? `Tiếp theo ${formatDistance(Math.max(0, next.s - at))}: ${next.title}` : 'Biển báo trên tuyến';
  if (line.textContent !== text) line.textContent = text;
}

function openRouteSigns() {
  rs.listKey = '';
  renderRouteSignsPanel(true);
  openOverlay('routeSignsPanel');
}

/** Chạm vào một dòng: bay tới chỗ đó trên bản đồ (không khi xe đang chạy). */
function tapRouteSign(key) {
  if (movingNow()) {
    toast('Dừng xe để xem trên bản đồ.');
    return;
  }
  const r = rs.rows.find((x) => x.key === key);
  if (!r || !Array.isArray(r.coord)) return;
  closeOverlays();
  map.flyTo(r.coord, 17);
  map.highlight(r.coord);
}

/** Chạm vào biển trên tuyến trên bản đồ: hộp chi tiết. */
function showRouteSignDetail(key) {
  const r = rs.rows.find((x) => x.key === key);
  if (!r) return;
  const at = state.mode === 'nav' && state.progress ? state.progress.s : null;
  const distText = at == null ? `Cách đầu tuyến ${formatDistance(r.s)}` : r.s >= at ? detailDistText(r.s - at) : 'Đã đi qua';
  const art = r.art
    ? el('span', { class: 'sign-detail-art', html: signSvg(r.art, { size: 88, value: r.value, title: r.title }) })
    : el('span', { class: 'sign-detail-art rs-glyph', style: `background:${GLYPH_COLORS[r.icon] || GLYPH_COLORS.hazard}`, html: glyphIcon(r.icon || 'hazard', 44) });
  const code = codeLine(r);
  openModal(
    r.title,
    el(
      'div',
      { class: 'view' },
      el('div', { class: 'sign-detail' }, art, el('div', { class: 'min0' }, code ? el('p', { class: 'sub' }, code) : null, el('p', { class: 'sign-detail-dist' }, distText))),
      r.turnAgainst ? el('p', { class: 'note rs-warn' }, 'Tuyến này đi đúng hướng bị cấm ở đây. Hãy theo biển thực tế và tìm đường khác nếu cần.') : null,
      r.note ? el('p', { class: 'note' }, r.note) : null,
      r.stale ? el('p', { class: 'note' }, 'Dữ liệu của đoạn này đã lưu từ lâu, đang chờ tải bản mới.') : null,
      el('p', { class: 'note' }, `Nguồn: ${sourceText(r)}. ${OBEY_REAL_SIGNS}`)
    )
  );
}

// ---------- Dẫn đường ----------

function renderNav(p) {
  const next = p.next || p.step;
  $('navDist').textContent = p.next ? formatDistance(p.distToNext) : '';
  $('navInstr').textContent = next.text;
  const key = JSON.stringify(next.icon);
  if (key !== state.navIconKey) {
    state.navIconKey = key;
    $('navIcon').innerHTML = maneuverIcon(next.icon);
  }
  $('navSign').classList.toggle('expressway', Boolean(p.step.expressway));

  const stepS = state.tracker.stepS;
  const after = state.route.steps[p.stepIndex + 2];
  const then = $('navThen');
  if (after && stepS[p.stepIndex + 2] - stepS[p.stepIndex + 1] < 250) {
    then.replaceChildren(
      el('span', {}, 'Sau đó'),
      el('span', { html: maneuverIcon(after.icon, 22) }),
      el('span', {}, lowerFirst(after.short))
    );
    then.hidden = false;
  } else then.hidden = true;

  $('navEta').textContent = formatClock(new Date(Date.now() + p.remainingDuration * 1000));
  $('navRemain').textContent = `${formatDuration(p.remainingDuration)} · ${formatDistance(p.remainingDistance)}`;
}

function renderSteps() {
  const list = $('stepList');
  list.replaceChildren();
  const steps = state.route?.steps || [];
  const current = (state.progress?.stepIndex ?? -1) + 1;
  steps.forEach((st, i) => {
    list.append(
      el(
        'li',
        { class: i === current ? 'step current' : 'step' },
        el('span', { class: 'step-icon', html: maneuverIcon(st.icon, 28) }),
        el('span', { class: 'step-text' }, st.text),
        el('span', { class: 'step-dist' }, i > 0 ? formatDistance(steps[i - 1].distance) : '')
      )
    );
  });
}

function beginRoute(route) {
  state.route = route;
  state.tracker = new RouteTracker(route);
  state.progress = null;
  state.navIconKey = '';
  map.setRoutes([route], 0);
  startRouteScan('nav'); // giờ khởi hành thật: luật theo giờ xét theo giờ dự kiến tới từng đoạn
  map.setDestination(state.place.coord);
  // Trước khi có định vị đầu tiên: hiện sẵn chỗ rẽ đầu tiên.
  const first = route.steps[1] || route.steps[0];
  $('navDist').textContent = formatDistance(route.steps[0].distance);
  $('navInstr').textContent = first.text;
  $('navIcon').innerHTML = maneuverIcon(first.icon);
  $('navEta').textContent = formatClock(new Date(Date.now() + route.duration * 1000));
  $('navRemain').textContent = `${formatDuration(route.duration)} · ${formatDistance(route.distance)}`;
}

function startNav(simulate) {
  const route = state.routes[state.selected];
  if (!route) return;
  voice.unlock();
  state.simulate = simulate;
  state.simFactor = 1;
  beginRoute(route);
  setMode('nav');
  map.setFollow('drive');
  startTrip();
  $('btnSimSpeed').hidden = !simulate;
  $('btnSimSpeed').textContent = '×1';
  if (simulate) {
    speedMon = new SpeedMonitor();
    resetZone();
    camctl.resetLimit();
    locator.startSimulation(route, 1);
  } else if (state.fix) onFix(state.fix);
  else toast('Chưa có vị trí GPS. Chỉ dẫn sẽ bắt đầu khi có tín hiệu.');
}

function endNav(arrived = false) {
  const wasSim = state.simulate;
  closeOverlays();
  $('btnSimSpeed').hidden = true;
  locator.stopSimulation();
  state.simulate = false;
  state.route = null;
  state.tracker = null;
  state.progress = null;
  stopRouteScan();
  map.clearRoutes();
  map.setDestination(null);
  map.setNearTurn(false);
  if (!arrived) voice.stop(); // đến nơi thì để máy đọc hết câu báo đến nơi
  const summary = finishTrip();
  setMode('browse');
  map.setFollow('north');
  if (wasSim) {
    // Xoá vị trí mô phỏng; mũi tên sẽ hiện lại khi có GPS thật.
    state.fix = null;
    map.hidePuck();
    $('speedo').hidden = true;
    speedMon = new SpeedMonitor();
    resetZone();
    camctl.resetLimit();
    locator.resumeReal();
  }
  if (summary) showSummary(summary, arrived ? 'Bạn đã đến nơi' : 'Kết thúc chuyến đi');
}

async function reroute() {
  if (state.rerouting || state.simulate || Date.now() - state.lastRerouteAt < 8000) return;
  state.rerouting = true;
  toast('Bạn đã đi lệch tuyến. Đang tìm lại đường…');
  voice.speak('Đang tìm lại đường', PRIORITY.turn);
  try {
    const fix = state.fix;
    const { routes } = await fetchRoutes(fix.coord, state.place.coord, {
      vehicle: store.settings.vehicle,
      avoidTolls: store.settings.avoidTolls,
      heading: fix.speed > 3 ? fix.heading : null,
    });
    if (state.mode === 'nav') beginRoute(routes[0]);
  } catch (err) {
    toast(err instanceof RouteError ? err.message : 'Chưa tìm lại được đường. Sẽ thử lại.');
  } finally {
    state.rerouting = false;
    state.lastRerouteAt = Date.now();
  }
}

// ---------- Chế độ lái tự do (không đặt điểm đến) ----------

function startDrive(auto = false) {
  voice.unlock();
  state.simulate = false;
  // Tự vào chế độ lái vì xe đã chạy: đóng mọi bảng đang mở (Cài đặt, danh sách biển camera, kiểm tra camera…) để
  // bản đồ, biển báo và đồng hồ tốc độ hiện ra mà người lái không phải chạm máy. Đóng hộp thoại thì camui tự đóng
  // màn hình kiểm tra camera (theo dõi #modal).
  if (auto) closeOverlays();
  setMode('drive');
  map.setFollow('drive');
  startTrip();
  if (auto) toast('Bạn đang di chuyển — đã bật chế độ lái.');
}

function endDrive() {
  const summary = finishTrip();
  setMode('browse');
  map.setFollow('north');
  state.noAutoDriveUntil = Date.now() + 10 * 60e3; // người dùng vừa chủ động tắt: đừng tự bật lại ngay
  if (summary) showSummary(summary, 'Kết thúc chuyến đi');
}

// ---------- Thống kê chuyến đi ----------

function startTrip() {
  state.trip = { t0: null, last: null, distance: 0, moving: 0, max: 0, simulated: state.simulate };
  signs.reset();
  car.watch.reset();
  state.limitSaid.clear();
  cameraSayGate.reset();
  resetZone();
  camctl.newTrip(); // bộ học, bộ chọn mức tải và giới hạn tốc độ camera bắt đầu lại
}

function updateTrip(fix) {
  const t = state.trip;
  if (!t) return;
  if (t.last) {
    const dt = fix.time - t.last.time;
    if (dt > 0 && dt < 15000 && fix.speed > 0.8) {
      t.distance += distance(t.last.coord, fix.coord);
      t.moving += dt;
    }
  } else t.t0 = fix.time;
  t.max = Math.max(t.max, fix.speed);
  t.last = fix;
  if (state.mode === 'drive') {
    $('driveDist').textContent = formatDistance(t.distance);
    $('driveInfo').textContent =
      t.moving > 20000
        ? `${formatDuration(t.moving / 1000)} · trung bình ${Math.round((t.distance / t.moving) * 3600)} km/h`
        : 'Đang theo dõi tốc độ và điểm cảnh báo';
  }
}

function finishTrip() {
  const t = state.trip;
  state.trip = null;
  resetZone();
  if (!t || !t.last || t.distance < 100) return null;
  const summary = {
    time: Date.now(),
    distance: Math.round(t.distance),
    duration: Math.round((t.last.time - t.t0) / 1000),
    avg: t.moving > 0 ? Math.round((t.distance / t.moving) * 3600) : 0,
    max: Math.round(t.max * 3.6),
    simulated: t.simulated,
  };
  if (!t.simulated && t.distance > 300) store.addTrip(summary);
  return summary;
}

function showSummary(s, title) {
  const stat = (value, label) => el('div', { class: 'stat' }, el('b', {}, value), el('span', {}, label));
  openModal(
    title,
    el(
      'div',
      { class: 'view' },
      el(
        'div',
        { class: 'stats' },
        stat(formatDistance(s.distance), 'Quãng đường'),
        stat(formatDuration(s.duration), 'Thời gian'),
        stat(`${s.avg} km/h`, 'Tốc độ trung bình'),
        stat(`${s.max} km/h`, 'Tốc độ cao nhất')
      ),
      s.simulated ? el('p', { class: 'sub' }, 'Đây là chuyến chạy thử nên không được lưu vào nhật ký.') : null
    )
  );
}

// ---------- Vòng xử lý mỗi lần định vị ----------

function onFix(fix) {
  state.fix = fix;
  state.lastFixAt = Date.now();
  const driving = isDriving();
  let shown = fix;
  let nav = null;

  if (state.mode === 'nav' && state.tracker) {
    const p = state.tracker.update(fix);
    state.progress = p;
    if (p.onRoute) {
      // Bám mũi tên vào tuyến để không bị giật theo sai số GPS.
      shown = { ...fix, coord: p.snapped, heading: fix.speed > 1 ? p.routeBearing : fix.heading };
      nav = { route: state.route, seg: state.tracker.seg, s: p.s };
    }
    renderNav(p);
    map.setProgress(state.tracker.total ? p.s / state.tracker.total : 0);
    // Biển báo trên tuyến: tải trước các ô phía trước xe (tối đa mỗi 5 giây), chữ "Tiếp theo trên tuyến".
    if (p.onRoute && Date.now() - (state.scanAt || 0) >= 5000) {
      state.scanAt = Date.now();
      routeScan.progress(p.s);
    }
    renderNavNext();
    if (!$('routeSignsPanel').hidden) markRouteSignProgress();
    // Tuyến dài (quá MAX_ROWS mục): lớp bản đồ trượt theo xe.
    if (rs.rows.length > MAX_ROWS && Math.abs(firstAheadIndex() - rs.mapFirst) >= 20) drawRouteSignsMap();
    map.setNearTurn(p.next != null && p.distToNext < 160);
    if (p.cue) {
      // Chỉ câu rẽ ngay được ngắt câu cảnh báo đang đọc (câu đó được đọc lại sau); câu "Còn … mét" thì xếp hàng.
      const urgent = p.cue.level === 'near';
      if (urgent) voice.chime('turn');
      voice.speak(p.cue.text, PRIORITY.turn, { urgent });
    }
    if (p.arrived) {
      map.setPuck(shown);
      state.shown = shown;
      setTimeout(() => state.mode === 'nav' && endNav(true), 1200);
      return;
    }
    if (p.offRoute) reroute();
  }

  map.setPuck(shown);
  state.shown = shown;
  roads.ensureAround(fix.coord, fix.speed > 2 ? fix.heading : null);

  const s = store.settings;
  const match = roads.matchWay(fix, state.progress?.step?.name || '', { vehicle: s.vehicle });
  state.lastMatch = match;
  // Có tốc độ do xe báo (bộ OBD) thì đồng hồ và cảnh báo quá tốc độ dùng số đó, chính xác hơn GPS.
  const kmh = fix.simulated ? null : carSpeed(); // chạy thử thì giữ tốc độ mô phỏng
  const speedFix = kmh == null ? fix : { ...fix, speed: kmh / 3.6 };
  const sr = driving ? updateSigns(fix, s, nav) : null;
  // Sau updateSigns (cùng hành lang của lần định vị này): bộ học biển, giới hạn tốc độ từ biển camera, bật/tắt camera.
  // Lần định vị "Chạy thử" không được học và không dùng biển camera.
  camctl.onFix(fix, { match, carSpeed: kmh });
  updateZone(fix, s, driving);
  const sp = speedMon.update(speedFix, match, {
    vehicle: s.vehicle,
    tolerance: s.overTolerance,
    customMax: s.customMax,
    hasData: roads.hasData(fix.coord),
    camera: camctl.speedLimit, // chỉ hạ, không bao giờ nâng giới hạn
    camSpeed: s.camSpeed,
    legal: legalOpts(s), // ước tính theo luật: chỉ hiện, không đọc, không kêu bíp
  });
  renderSpeed(speedFix, sp, kmh == null ? 'gps' : 'obd');

  if (driving) {
    // Đường ngang đường sắt nay do bộ máy biển báo đọc, nên không đưa vào bộ cảnh báo điểm nữa.
    // Điểm bản đồ, điểm tự đánh dấu và dữ liệu cộng đồng đi qua cùng một bộ cảnh báo. AlertEngine lọc theo hướng
    // trước (điểm có hướng chỉ báo cho xe chạy đúng chiều), rồi mới gộp các điểm là cùng một thứ (bản đồ thắng, rồi
    // cộng đồng, rồi tự đánh dấu): camera của chiều bên kia không làm mất cảnh báo của chiều xe đang đi.
    const osm = roads.pointsNear(fix.coord, 1300).filter((p) => p.kind !== 'rail');
    const shared = communityOn() ? community.near(fix.coord, 1300) : [];
    const near = [...osm, ...warnReportPoints(), ...shared];
    // Camera tốc độ không ghi giới hạn: tên trên thanh cảnh báo kèm giới hạn của đường đang đi (chỉ hiện, không đọc).
    const result = withOwnInfo(alerts.update(fix, near, s, nav, { roadLimit: speedMon.limit }));
    const signSay = signSpeech(sr, s); // tắt "Đọc giới hạn tốc độ khi thay đổi" thì câu này không có biển tốc độ
    if (s.speakLimit !== false) {
      for (const it of sr.fired) {
        // Biển camera đọc kèm lời rào, không thay được câu "Giới hạn tốc độ …" của bản đồ.
        if (it.code === 'P.127' && it.value != null && !it.src) state.limitSaid.set(it.value, Date.now());
      }
    }
    speakSpeed(sp);
    renderAlert(result, sr);
    renderStrip(sr);
    const navOn = state.mode === 'nav' && state.tracker && state.progress;
    const signSays = cameraSayGate.step({
      say: signSay,
      items: sr.fired,
      tracker: navOn ? state.tracker : null,
      progress: navOn ? state.progress : null,
      cue: navOn ? state.progress.cue : null,
    });
    if (result.fired || signSays.length) voice.chime('alert');
    if (result.fired) voice.speak(result.say, PRIORITY.alert);
    for (const say of signSays) voice.speak(say, PRIORITY.alert);
    updateTrip(fix);
  } else if (state.mode === 'browse') {
    // Đang chạy xe mà chưa bật chế độ lái thì tự bật để vẫn có cảnh báo.
    const mayAuto = !fix.simulated && Date.now() > state.noAutoDriveUntil;
    state.movingCount = mayAuto && fix.speed >= 4 ? state.movingCount + 1 : 0;
    if (state.movingCount >= 4) {
      state.movingCount = 0;
      startDrive(true);
    }
  }

  guardReportWhileMoving();

  if (!fix.simulated) {
    const status = $('gpsStatus');
    status.classList.remove('warn');
    status.textContent =
      fix.accuracy > 50
        ? `Tín hiệu GPS yếu (sai số khoảng ${Math.round(fix.accuracy)} m)`
        : `Đã có vị trí (sai số khoảng ${Math.max(1, Math.round(fix.accuracy))} m)`;
    if (Date.now() - state.lastSavedPos > 30000) {
      state.lastSavedPos = Date.now();
      try {
        localStorage.setItem('banduong:lastpos', JSON.stringify(fix.coord));
      } catch {
        /* bỏ qua */
      }
    }
  }
  carBridge?.publish(carFeed);
}

// ---------- Địa điểm, tìm kiếm, chọn tuyến ----------

/**
 * Địa chỉ để hiện: địa điểm lưu từ trước năm 2025 (Nhà, Cơ quan, tìm gần đây) còn tên tỉnh cũ hay quận/huyện thì đổi
 * sang dạng sau sắp xếp, kèm gợi ý ngắn "trước đây: …" (js/admin2025.js).
 */
function placeAddress(place) {
  if (place.adm === ADM) return { address: place.address || '', hint: place.hint || '' };
  const { address, hint } = modernizeAddressText(place.address);
  return { address, hint: place.hint || hint };
}

function showPlace(place, fly = true) {
  state.place = place;
  $('placeName').textContent = place.name;
  const far = state.fix ? `Cách bạn ${formatDistance(distance(state.fix.coord, place.coord))}` : '';
  const { address, hint } = placeAddress(place);
  $('placeAddress').textContent = [address, hint, far].filter(Boolean).join(' · ');
  stopRouteScan();
  map.clearRoutes();
  map.setDestination(place.coord);
  setMode('place');
  if (fly) map.flyTo(place.coord, 15.5);
}

function closePlace() {
  state.routeAbort?.abort();
  state.place = null;
  state.routes = [];
  stopRouteScan();
  map.clearRoutes();
  map.setDestination(null);
  setMode('browse');
}

async function pickOnMap(coord) {
  if (state.mode === 'nav' || state.mode === 'routes') return;
  showPlace({ name: 'Điểm đã chọn', address: `${coord[1].toFixed(5)}, ${coord[0].toFixed(5)}`, coord }, false);
  try {
    const place = await reverseGeocode(coord);
    if (state.place && state.place.coord === coord) showPlace(place, false);
  } catch {
    /* giữ nguyên toạ độ nếu không tra được tên */
  }
}

function setVehicleButtons() {
  const moto = store.settings.vehicle === 'moto';
  for (const [id, on] of [['vehCar', !moto], ['vehMoto', moto], ['setCar', !moto], ['setMoto', moto]]) {
    $(id).setAttribute('aria-pressed', String(on));
  }
  // "Loại xe máy" chỉ có nghĩa khi đi xe máy (chỉ dùng cho giới hạn theo luật).
  $('optMotoKindRow').hidden = !moto;
}

function renderRoutes() {
  const list = $('routeList');
  list.replaceChildren();
  state.routes.forEach((r, i) => {
    const tags = el('div', { class: 'tags' });
    if (r.hasMotorway) tags.append(el('span', { class: 'tag green' }, 'Cao tốc'));
    if (r.hasToll) tags.append(el('span', { class: 'tag' }, 'Thu phí'));
    if (r.hasFerry) tags.append(el('span', { class: 'tag' }, 'Phà'));
    list.append(
      el(
        'button',
        { class: 'route-card', type: 'button', 'aria-pressed': String(i === state.selected), onclick: () => selectRoute(i) },
        el('div', { class: 'route-time' }, formatDuration(r.duration)),
        el('div', { class: 'route-meta' }, formatDistance(r.distance)),
        r.summary ? el('div', { class: 'route-via' }, `Qua ${r.summary}`) : null,
        tags.childElementCount ? tags : null,
        // "Trên tuyến: 3 camera · 12 biển · giới hạn 40–80 km/h" (renderRouteSigns điền, chỉ đổi chữ)
        el('div', { class: 'route-signs', 'data-route': String(i) })
      )
    );
  });
}

function selectRoute(index) {
  if (state.mode !== 'routes' || !state.routes[index]) return;
  state.selected = index;
  renderRoutes();
  map.setRoutes(state.routes, index);
  startRouteScan('preview', true); // tuyến vừa chọn được tải thêm dữ liệu; vẫn tính chung số ô đã tải
}

async function planRoute() {
  const place = state.place;
  if (!place) return;
  const origin = state.fix?.coord || map.center;
  if (!state.fix) toast('Chưa có vị trí GPS — tạm lấy tâm bản đồ làm điểm xuất phát.');
  state.routes = [];
  stopRouteScan();
  $('routesTitle').textContent = `Đến ${place.name}`;
  $('routesNote').textContent = 'Đang tìm đường…';
  $('routeList').replaceChildren();
  $('btnStart').disabled = true;
  $('btnSimulate').disabled = true;
  setVehicleButtons();
  setMode('routes');

  state.routeAbort?.abort();
  const abort = (state.routeAbort = new AbortController());
  try {
    const moto = store.settings.vehicle === 'moto';
    const { routes, relaxed } = await fetchRoutes(origin, place.coord, {
      vehicle: store.settings.vehicle,
      avoidTolls: store.settings.avoidTolls,
      signal: abort.signal,
    });
    if (abort.signal.aborted || state.mode !== 'routes') return;
    state.routes = routes;
    state.selected = 0;
    const notes = [`${routes.length} tuyến cho ${moto ? 'xe máy' : 'ô tô'}`];
    if (relaxed) notes.push(moto ? 'không tìm được tuyến tránh cao tốc, hãy kiểm tra kỹ trước khi đi' : 'không tránh được hết đường thu phí');
    else if (moto) notes.push('đã tránh đường cao tốc');
    $('routesNote').textContent = `${notes.join(' · ')}.`;
    $('btnStart').disabled = false;
    $('btnSimulate').disabled = false;
    renderRoutes();
    map.setRoutes(routes, 0);
    startRouteScan('preview');
    syncLayout();
    map.fitRoute(routes[0].coords);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    $('routesNote').textContent = err instanceof RouteError ? err.message : 'Không tìm được đường. Hãy thử lại.';
    syncLayout();
  }
}

function goSaved(slot) {
  const place = store.places[slot];
  if (!place) {
    toast(`Chưa lưu địa chỉ ${slot === 'home' ? 'Nhà' : 'Cơ quan'}. Hãy tìm địa điểm rồi bấm nút lưu.`);
    openSearch();
    return;
  }
  showPlace(place, false);
  planRoute();
}

function resultRow(place, icon, onPick, shown = placeAddress(place)) {
  const far = state.fix ? formatDistance(distance(state.fix.coord, place.coord)) : '';
  const { address, hint } = shown;
  const addr = [address, hint].filter(Boolean).join(' · ');
  return el(
    'button',
    { class: 'result', type: 'button', onclick: onPick },
    el('span', { class: 'result-icon', html: lineIcon(icon, 20) }),
    el(
      'span',
      { class: 'result-text' },
      el('div', { class: 'result-name' }, place.name),
      addr ? el('div', { class: 'result-addr' }, addr) : null
    ),
    far ? el('span', { class: 'result-dist' }, far) : null
  );
}

function pickResult(place) {
  store.addRecent(place);
  closeOverlays();
  showPlace(place);
}

function renderSearchHome() {
  const body = $('searchBody');
  body.replaceChildren();
  const saved = [
    ['home', 'Nhà', 'home'],
    ['work', 'Cơ quan', 'work'],
  ].filter(([slot]) => store.places[slot]);
  if (saved.length) {
    body.append(el('div', { class: 'list-label' }, 'Đã lưu'));
    for (const [slot, label, icon] of saved) {
      const p = store.places[slot];
      const { address, hint } = placeAddress(p);
      const shown = { address: [p.name, address].filter(Boolean).join(', '), hint };
      body.append(resultRow({ ...p, name: label }, icon, () => pickResult(p), shown));
    }
  }
  if (store.places.recents.length) {
    body.append(el('div', { class: 'list-label' }, 'Tìm gần đây'));
    for (const p of store.places.recents) body.append(resultRow(p, 'recent', () => pickResult(p)));
  }
  if (!body.childElementCount) {
    body.append(el('p', { class: 'empty' }, 'Gõ tên địa điểm, địa chỉ hoặc toạ độ (ví dụ: 10.7769, 106.7009). Bạn cũng có thể nhấn giữ trên bản đồ để chọn điểm đến.'));
  }
}

async function runSearch(query, thorough) {
  const q = query.trim();
  state.searchAbort?.abort();
  if (q.length < 2) {
    renderSearchHome();
    return;
  }
  const abort = (state.searchAbort = new AbortController());
  const body = $('searchBody');
  if (thorough) body.replaceChildren(el('p', { class: 'empty' }, 'Đang tìm…'));
  try {
    const results = await searchPlaces(q, { near: state.fix?.coord || map.center, signal: abort.signal, thorough });
    if (abort.signal.aborted) return;
    body.replaceChildren();
    if (!results.length) {
      body.append(el('p', { class: 'empty' }, thorough ? 'Không tìm thấy địa điểm phù hợp. Hãy thử từ khoá khác.' : 'Chưa có gợi ý. Bấm tìm để tra kỹ hơn.'));
      return;
    }
    for (const p of results) body.append(resultRow(p, 'pin', () => pickResult(p)));
  } catch (err) {
    if (err?.name === 'AbortError') return;
    body.replaceChildren(el('p', { class: 'empty' }, 'Không kết nối được dịch vụ tìm kiếm. Hãy kiểm tra mạng rồi thử lại.'));
  }
}

function openSearch() {
  openOverlay('searchPanel');
  const input = $('searchInput');
  input.value = '';
  renderSearchHome();
  input.focus();
}

// ---------- Kết nối với ô tô (bộ OBD-II) ----------

const UNSUPPORTED = {
  insecure: 'Cần mở ứng dụng bằng địa chỉ https:// thì mới dùng được Bluetooth.',
  ios: 'iPhone và iPad chưa hỗ trợ Bluetooth trên web, kể cả Chrome trên iPhone. Kết nối ô tô chỉ dùng được trên Android hoặc máy tính.',
  webview: 'Trang đang mở bên trong ứng dụng khác (Zalo, Facebook…), nơi không có Bluetooth. Hãy mở trang bằng Chrome.',
  firefox: 'Firefox không hỗ trợ Bluetooth trên web. Hãy dùng Chrome hoặc Samsung Internet trên Android.',
  other: 'Trình duyệt này không hỗ trợ Bluetooth trên web. Hãy dùng Chrome hoặc Samsung Internet trên Android.',
  noble: 'Điện thoại này không hỗ trợ Bluetooth Low Energy.',
  nobt: 'Điện thoại này không hỗ trợ Bluetooth cho bộ OBD.',
};

const carReady = () => car.client != null && car.state === 'ready';
/** Đang có phiên kết nối (kể cả đang kết nối lại); trạng thái lỗi coi như đã dừng. */
const carBusy = () => car.client != null && car.state !== 'idle' && car.state !== 'error';

/** Tốc độ do xe báo (km/h) nếu còn mới (dưới 1,5 giây) và người dùng cho phép dùng; không thì null. */
function carSpeed() {
  const snap = car.snap;
  if (!store.settings.obdUseSpeed || !carReady() || !snap || snap.speed == null) return null;
  return Date.now() - snap.speedTime < 1500 ? snap.speed : null;
}

/** Xe đang đứng yên: theo tốc độ của xe nếu có, không thì theo GPS. */
function carStationary() {
  const snap = car.snap;
  if (snap?.speed != null && Date.now() - snap.speedTime < 5000) return snap.speed < 1;
  return !state.fix || state.fix.speed < 1;
}

/** Dòng ngắn ở bảng dưới khi đang lái: "1.850 vòng/phút · 88 °C · 13,9 V". */
function carLine(snap) {
  if (!snap) return '';
  const parts = [];
  if (snap.rpm != null) parts.push(`${formatNumberVi(Math.round(snap.rpm), 0)} vòng/phút`);
  if (snap.coolant != null) parts.push(`${Math.round(snap.coolant)} °C`);
  if (snap.voltage != null) parts.push(`${formatNumberVi(snap.voltage, 1)} V`);
  return parts.join(' · ');
}

/** Số liệu đầy đủ trong phần cài đặt. */
function carReadout(snap) {
  if (!snap) return '';
  const parts = [];
  if (snap.speed != null) parts.push(`${Math.round(snap.speed)} km/h`);
  if (snap.rpm != null) parts.push(`${formatNumberVi(Math.round(snap.rpm), 0)} vòng/phút`);
  if (snap.coolant != null) parts.push(`nước làm mát ${Math.round(snap.coolant)} °C`);
  if (snap.fuel != null) parts.push(`nhiên liệu ${Math.round(snap.fuel)} %`);
  if (snap.voltage != null) parts.push(`ắc quy ${formatNumberVi(snap.voltage, 1)} V`);
  return parts.join(' · ');
}

function carStatusText() {
  return describeCarState(car.state, car.info, { name: car.client?.name, adapter: car.snap?.adapter });
}

/** Phần "Kết nối với ô tô" trong cài đặt. Tên và chuỗi phiên bản của thiết bị chỉ đi qua textContent. */
function renderObdPanel() {
  const sup = car.support;
  const busy = carBusy();
  let status = carStatusText();
  if (!car.client && !sup.ble) {
    status = UNSUPPORTED[sup.reason || 'other'];
    if (sup.serial) status += ' Vẫn dùng được bộ OBD Bluetooth thường đã ghép đôi.';
  }
  $('obdStatus').textContent = status;
  $('obdStatus').classList.toggle('ok', carReady());
  const live = carReady() ? carReadout(car.snap) : '';
  $('obdLive').textContent = live;
  $('obdLive').hidden = !live;
  $('btnObdBle').hidden = busy || !sup.ble;
  $('btnObdAll').hidden = busy || !sup.ble;
  $('btnObdSerial').hidden = busy || !sup.serial;
  $('btnObdStop').hidden = !busy;
  const canRead = carReady() && carStationary() && !car.dtc?.loading;
  $('btnObdDtc').disabled = !canRead;
  $('obdDtcHint').textContent =
    carReady() && !carStationary()
      ? 'Hãy dừng xe hẳn rồi mới đọc mã lỗi.'
      : 'Chỉ đọc được khi đã kết nối và xe đang đứng yên.';
}

/** Kết quả đọc mã lỗi: chỉ vẽ lại khi kết quả đổi. */
function renderDtc() {
  const box = $('obdDtc');
  const r = car.dtc;
  if (!r) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const never = el(
    'p',
    { class: 'note' },
    'Ứng dụng chỉ đọc, không bao giờ xoá mã lỗi. Mã lỗi cho biết hệ thống nào cần kiểm tra; hãy nhờ thợ hoặc gara xem khi đèn báo lỗi động cơ sáng.'
  );
  if (r.loading) box.replaceChildren(el('p', { class: 'note' }, 'Đang đọc mã lỗi…'));
  else if (r.error) box.replaceChildren(el('p', { class: 'note warn' }, r.error));
  else if (!r.codes.length) box.replaceChildren(el('p', { class: 'note' }, 'Xe không lưu mã lỗi nào.'), never);
  else box.replaceChildren(el('ul', { class: 'dtc-list' }, ...r.codes.map((c) => el('li', {}, c))), never);
}

/** Cập nhật mọi chỗ hiện trạng thái xe. Phần cài đặt chỉ vẽ lại khi đang mở. */
function renderCar() {
  const line = carReady() ? carLine(car.snap) : '';
  for (const id of ['navCar', 'driveCar']) {
    const node = $(id);
    if (node.textContent !== line) node.textContent = line;
    node.hidden = !line;
  }
  if (!$('settingsPanel').hidden) renderObdPanel();
}

/**
 * Bọc transport của bộ OBD: nếu bị ngắt ("Ngắt kết nối") trong lúc đang mở kết nối dở thì khi việc mở xong,
 * kết nối được đóng lại ngay. Không thì cổng nối tiếp vẫn mở và bị khoá (lần kết nối sau lỗi cho tới khi tải lại
 * trang), hoặc Bluetooth vẫn nối với bộ đọc sau khi người dùng đã ngắt.
 */
function closeIfStopped(transport) {
  let opening = null;
  let stopped = false;
  return {
    get kind() {
      return transport.kind;
    },
    get name() {
      return transport.name;
    },
    async connect(handlers) {
      stopped = false;
      const job = (opening = transport.connect(handlers));
      try {
        await job;
      } catch (err) {
        if (stopped) await transport.disconnect().catch(() => {}); // có thể đã nối được một phần
        throw err;
      } finally {
        if (opening === job) opening = null;
      }
      if (stopped) {
        await transport.disconnect().catch(() => {});
        throw new Error('Đã ngắt kết nối.');
      }
    },
    write: (text) => transport.write(text),
    async disconnect() {
      if (opening) stopped = true;
      await transport.disconnect();
    },
  };
}

/** Bắt đầu phiên OBD với một transport đã chọn. quiet: tự kết nối lúc mở ứng dụng, không báo lỗi. */
async function startObd(transport, { serial = false, quiet = false } = {}) {
  const old = car.client;
  car.client = null;
  if (old) await old.stop().catch(() => {});
  const client = new ObdClient(closeIfStopped(transport));
  Object.assign(car, { client, state: 'idle', info: null, snap: null, dtc: null });
  // Chỉ lần tự mở lại lúc khởi động là im lặng; đã kết nối được rồi mà sau đó mất hẳn thì vẫn báo.
  let mute = quiet;
  // "Đã kết nối với xe." chỉ báo lần đầu của phiên: những lần vào lại 'ready' sau đó (xe vừa nổ máy lại, đường
  // truyền hết lỗi, bộ đọc tự nối lại) đã hiện ở dòng trạng thái và dòng số liệu, không cần hiện thêm khi đang lái.
  let greeted = false;
  client.onState((st, info) => {
    if (car.client !== client) return;
    const was = car.state;
    car.state = st;
    car.info = info;
    if (st === 'ready' && was !== 'ready') {
      mute = false;
      if (serial && !store.settings.obdAutoSerial) store.set('obdAutoSerial', true);
      if (!greeted) toast('Đã kết nối với xe.');
      greeted = true;
    } else if (st === 'error' && !mute) toast(info?.message || 'Không kết nối được với bộ OBD.', 5000);
    renderCar();
    renderObdPanel();
  });
  client.onData((snap) => onCarData(client, snap));
  client.setPaused(obdShouldPause());
  client.start();
  renderObdPanel();
}

/** Không làm gì khi người dùng tự đóng hộp chọn thiết bị; lỗi khác thì báo bằng câu dễ hiểu. */
function onPickError(err) {
  const cancelled =
    err?.name === 'AbortError' || (err?.name === 'NotFoundError' && /cancel|no port selected/i.test(String(err?.message)));
  if (!cancelled) toast(describeConnectError(err), 5000);
}

/** Bộ OBD Bluetooth Low Energy. requestDevice() được gọi đồng bộ ngay trong lần bấm. */
function connectBle(all) {
  let pick;
  try {
    pick = requestBleDevice(all);
  } catch (err) {
    pick = Promise.reject(err);
  }
  voice.unlock();
  pick.then((device) => startObd(createBleTransport(device)), onPickError);
}

/** Bộ OBD Bluetooth thường (SPP) đã ghép đôi, qua Web Serial. requestPort() cũng gọi ngay trong lần bấm. */
function connectSerial() {
  let pick;
  try {
    pick = requestSerialPort();
  } catch (err) {
    pick = Promise.reject(err);
  }
  voice.unlock();
  pick.then((port) => startObd(createSerialTransport(port), { serial: true }), onPickError);
}

async function stopObd() {
  const client = car.client;
  Object.assign(car, { client: null, state: 'idle', info: null, snap: null, dtc: null });
  if (store.settings.obdAutoSerial) store.set('obdAutoSerial', false);
  renderCar();
  renderObdPanel();
  renderDtc();
  if (client) await client.stop().catch(() => {});
}

/** Mở lại bộ OBD Bluetooth thường đã dùng lần trước (trình duyệt cho phép mà không cần chạm). */
async function reopenCar() {
  if (!store.settings.obdAutoSerial || !car.support.serial || car.client) return;
  const transport = await reopenSerial().catch(() => null);
  if (transport && !car.client) startObd(transport, { serial: true, quiet: true });
}

async function readCarDtcs() {
  const client = car.client;
  if (!carReady() || !carStationary()) return;
  car.dtc = { loading: true };
  renderDtc();
  renderObdPanel();
  let result;
  try {
    result = { codes: await client.readDtcs() };
  } catch (err) {
    result = { error: err instanceof ObdError ? err.message : 'Không đọc được mã lỗi từ xe.' };
  }
  if (car.client !== client) return;
  car.dtc = result;
  renderDtc();
  renderObdPanel();
}

function onCarData(client, snap) {
  if (car.client !== client) return;
  car.snap = snap;
  renderCar();
  camctl.tick(); // tốc độ của xe: xe đã đỗ chưa
  const now = Date.now();
  const warn = car.watch.update(snap, now).say;
  if (warn) {
    voice.chime('alert');
    voice.speak(warn, PRIORITY.alert);
    toast(warn, 6000);
  }
  // Mất GPS (trong hầm…) mà xe vẫn báo tốc độ: cập nhật đồng hồ và cảnh báo quá tốc độ theo đoạn đường khớp gần nhất.
  // Giới hạn của đường và giới hạn camera (camctl.speedLimit) đều được giữ suốt lúc mất GPS, dù xe đi bao xa: biển
  // P.127 ở cửa hầm phải còn hiệu lực trong cả hầm (hầm hầu như không có nút giao). Camera chỉ hạ giới hạn (SpeedMonitor
  // lấy số thấp hơn), nên giữ lâu chỉ có thể nhắc thừa, không bao giờ làm mất lời nhắc quá tốc độ. Có lại GPS thì
  // CameraLimit.update xét lại (nhảy quá 300 m, đổi đường, nút giao).
  if (!isDriving() || !state.fix || state.fix.simulated || now - state.lastFixAt <= 3000 || now - car.onlyAt < 1000) return;
  const kmh = carSpeed();
  if (kmh == null) return;
  car.onlyAt = now;
  const s = store.settings;
  const f = { ...state.fix, speed: kmh / 3.6, time: now };
  const sp = speedMon.update(f, state.lastMatch, {
    vehicle: s.vehicle,
    tolerance: s.overTolerance,
    customMax: s.customMax,
    hasData: true,
    camera: camctl.speedLimit,
    camSpeed: s.camSpeed,
    legal: legalOpts(s), // dùng lại khu đông dân cư đã biết (state.zone), không cập nhật khi mất GPS
  });
  renderSpeed(f, sp, 'obd');
  speakSpeed(sp);
  carBridge?.publish(carFeed);
}

// ---------- Màn hình Android Auto ----------

// Chỉ có khi trang chạy trong ứng dụng Android (đối tượng kênh do ứng dụng gắn vào); trên trình duyệt thường là null và mọi lệnh
// carBridge?.… không làm gì.
const carBridge = createCarBridge();
const carRoads = carBridge ? new RoadsMemo() : null;
// Tự cập nhật ứng dụng Android (carbridge.js, AppUpdate): chỉ có trong bản cài của ứng dụng; trình duyệt thường là null.
const appUpdate = createAppUpdate();
// Bản web mới (service worker mới đã nắm trang): mời tải lại thay vì để mã cũ và tệp mới lẫn nhau. Có cả trong ứng dụng.
// Service worker mới cùng bản với mã trang (SHELL_VERSION) thì không mời: trang đã chạy mã mới.
const swWatch = 'serviceWorker' in navigator ? new SwUpdateWatcher(navigator.serviceWorker, { pageVersion: SHELL_VERSION }) : null;
// Lời mời cập nhật chỉ hiện khi xe đứng yên, không dẫn đường, không có cảnh báo (appupdate.js, QuietGate). Trong ứng dụng
// Android phải thấy tốc độ thật dưới ngưỡng mới hiện: chưa có GPS/OBD thì không biết xe có đang chạy không.
const quietGate = new QuietGate({ requireSpeed: Boolean(carBridge || appUpdate) });
let updatePrompts = null;

/** Tốc độ còn mới (km/h): ưu tiên số của xe (OBD), rồi GPS; không có thì null. */
function currentKmh() {
  const now = Date.now();
  const snap = car.snap;
  if (snap?.speed != null && Number.isFinite(snap.speed) && now - snap.speedTime < SPEED_STALE_MS) return snap.speed;
  const fix = state.fix;
  if (fix && Number.isFinite(fix.speed) && now - state.lastFixAt <= SPEED_STALE_MS) return fix.speed * 3.6;
  return null;
}

/**
 * Gắn giao diện cập nhật:
 * - nút nổi trên cùng của ứng dụng Android (#appUpdate: #btnAppUpdate, #appUpdateText, #btnAppUpdateLater);
 * - nút nổi "Đã có bản mới, bấm để tải lại" của bản web (#swUpdate: #btnSwReload, #btnSwLater);
 * - phần "Phiên bản ứng dụng" trong Cài đặt (#appUpdateBox: #appUpdateLine, #appUpdateNote, #btnAppUpdateCheck,
 *   #btnAppUpdateInstall), chỉ trong ứng dụng.
 * Chữ luôn qua textContent. Nút nổi không bao giờ lấy tiêu điểm và chỉ hiện khi xe đứng yên: trong lúc chạy, lời mời
 * được giữ lại tới lần dừng sau. Trả { refresh() }: gọi mỗi giây và khi đổi chế độ, cảnh báo.
 */
function mountUpdatePrompts(updater, sw) {
  let quiet = false;
  let pillKey = null;
  const box = $('appUpdateBox');
  if (box && updater) box.hidden = false;
  const swText = $('swUpdateText');
  if (swText) swText.textContent = SW_RELOAD_TEXT;

  const renderPills = () => {
    const d = updater ? describeUpdate(updater.status, updater.support) : null;
    const plan = planPrompts({ nativePill: Boolean(d?.pill), swVisible: Boolean(sw?.visible), quiet });
    const key = `${plan.native}|${plan.sw}|${d?.pillText}|${d?.action}|${d?.actionLabel}|${d?.canDismiss}`;
    if (key === pillKey) return;
    pillKey = key;
    const pill = $('appUpdate');
    if (pill) pill.hidden = !plan.native;
    if (d) {
      const pillText = $('appUpdateText');
      if (pillText) pillText.textContent = d.pillText;
      const pillBtn = $('btnAppUpdate');
      if (pillBtn) {
        pillBtn.disabled = !d.action;
        pillBtn.setAttribute('aria-label', d.action ? `${d.pillText}. Bấm để ${d.actionLabel.toLocaleLowerCase('vi')}.` : d.pillText);
      }
      const later = $('btnAppUpdateLater');
      if (later) later.hidden = !d.canDismiss;
    }
    const swPill = $('swUpdate');
    if (swPill) swPill.hidden = !plan.sw;
  };

  const renderBox = () => {
    if (!updater) return;
    const d = describeUpdate(updater.status, updater.support);
    const line = $('appUpdateLine');
    if (line) line.textContent = d.line;
    const note = $('appUpdateNote');
    if (note) {
      note.textContent = d.note ? `Có gì mới: ${d.note}` : '';
      note.hidden = !d.note;
    }
    const check = $('btnAppUpdateCheck');
    if (check) check.disabled = d.busy;
    const inst = $('btnAppUpdateInstall');
    if (inst) {
      inst.hidden = !d.action;
      const label = inst.querySelector('span:last-child') || inst;
      label.textContent = d.actionLabel;
    }
  };

  const refresh = () => {
    quiet = quietGate.update({ driving: isDriving(), kmh: currentKmh(), alert: !$('alertBar').hidden });
    renderPills();
    // Hỏi bản web mới chỉ khi xe đứng yên, trang đang hiện và có mạng: bản mới không thay giữa chuyến.
    sw?.tick({ allowCheck: quiet && !document.hidden && navigator.onLine !== false });
  };

  if (updater) {
    // Máy tự từ chối mở hộp thoại cài khi xe đang chạy (mã "driving"); nút nổi thì chỉ hiện lúc xe đứng yên.
    const install = () => updater.install();
    $('btnAppUpdate')?.addEventListener('click', install);
    $('btnAppUpdateInstall')?.addEventListener('click', install);
    $('btnAppUpdateLater')?.addEventListener('click', () => updater.dismiss());
    $('btnAppUpdateCheck')?.addEventListener('click', () => updater.check());
    updater.onChange(() => {
      renderBox();
      renderPills();
    });
  }
  if (sw) {
    $('btnSwReload')?.addEventListener('click', () => {
      if (!sw.reload({ quiet })) toast('Hãy dừng xe rồi bấm tải lại.');
    });
    $('btnSwLater')?.addEventListener('click', () => sw.dismiss());
    sw.onChange(renderPills);
  }
  renderBox();
  renderPills();
  return { refresh };
}

// Bộ OBD thôi hỏi xe khi trang bị ẩn (đỡ tốn pin), trừ khi đang chiếu lên màn hình xe: lúc đó điện thoại thường khoá
// màn hình hoặc mở ứng dụng khác, mà màn hình xe vẫn cần tốc độ.
const obdShouldPause = () => document.hidden && !carBridge?.carConnected;
function applyObdPause() {
  car.client?.setPaused(obdShouldPause());
}
carBridge?.onChange(applyObdPause);
carBridge?.onChange(() => routeScan.wake()); // vừa nối màn hình xe khi trang đang ẩn: bộ quét tải tiếp

/**
 * Dữ liệu thô cho thông điệp "state" lên màn hình xe (carbridge.js tự kiểm tra và giới hạn). Cầu nối chỉ gọi hàm này
 * khi tới lượt gửi (tối đa 4 lần/giây). Tốc độ, giới hạn và cảnh báo là đúng những gì đồng hồ tốc độ, thanh cảnh báo
 * vàng và dải biển đang hiện.
 */
function carFeed() {
  const now = Date.now();
  const fix = state.fix;
  const sf = state.speedFeed;
  const fresh = Boolean(fix && sf && now - sf.at <= SPEED_STALE_MS);
  const shown = fix ? state.shown || fix : null;
  const nav = state.mode === 'nav' && state.route ? state.route : null;
  return {
    speed: fresh ? sf.kmh : null,
    speedSource: fresh ? sf.source : null,
    limit: fix ? (sf?.sp?.limit ?? null) : null,
    overSpeed: fresh && sf.sp?.level === 'over',
    // Giới hạn theo luật (ước tính): trường riêng, màn hình xe vẽ khác hẳn biển thật; không bao giờ làm overSpeed.
    estLimit: fix && sf?.sp?.est && sf.sp.limit == null ? (sf.sp.est.mw ? sf.sp.est.max : sf.sp.est.n) : null,
    estMotorway: Boolean(fix && sf?.sp?.est?.mw),
    estOver: fresh && sf.sp?.estLevel === 'over',
    position: shown ? positionFrom(shown, fix.accuracy, state.lastFixAt) : null,
    alerts: isDriving() && state.alertFeed ? alertsFrom(state.alertFeed.point, state.alertFeed.signs) : [],
    maneuver: nav ? maneuverFrom(nav, state.progress) : null,
    route: nav ? routeWindow(nav, state.progress?.s ?? 0) : [],
    nearbyRoads: shown
      ? carRoads.get(shown.coord, now, () => roadsNear(roads.waysNear(shown.coord, ROADS_RADIUS_M), shown.coord))
      : [],
    camera: state.camFeed,
    obd: obdStatus(car.state, car.client != null),
  };
}

// ---------- Cài đặt ----------

// Hình biển minh hoạ cho từng nhóm biển trong cài đặt: [mã biển, trị số].
const CATEGORY_ART = {
  speed: ['P.127', 50],
  prohibit: ['P.123a'],
  priority: ['R.122'],
  danger: ['W.201a'],
  signals: ['W.209'],
  calming: ['W.221b'],
  rail: ['W.210'],
  crossing: ['W.224'],
  info: ['I.407a'],
};

// Giữ id cũ "optRail" cho công tắc đường sắt (khoá cài đặt alertRail có từ trước).
const signOptId = (c) => (c.setting === 'alertRail' ? 'optRail' : `opt-${c.setting}`);

/** Sinh các công tắc "Biển báo phía trước" từ SIGN_CATEGORIES. */
function buildSignOptions() {
  const box = $('signOpts');
  for (const c of SIGN_CATEGORIES) {
    const [main, detail] = c.label.split(': ');
    const [code, value] = CATEGORY_ART[c.key] || [];
    const entry = code ? lookupSign(code) : null;
    const input = el('input', { id: signOptId(c), type: 'checkbox', class: 'switch' });
    input.addEventListener('change', (e) => store.set(c.setting, e.target.checked));
    box.append(
      el(
        'label',
        { class: 'opt sign-opt' },
        entry ? el('i', { class: 'opt-art', html: signSvg(entry.art, { size: 34, value }) }) : null,
        el('span', {}, main, detail ? el('small', {}, detail[0].toLocaleUpperCase('vi') + detail.slice(1)) : null),
        input
      )
    );
  }
}

function renderSettings() {
  const s = store.settings;
  $('optAvoidTolls').checked = s.avoidTolls;
  $('optVoice').checked = s.voice;
  $('optBeeps').checked = s.beeps;
  $('optSpeakLimit').checked = s.speakLimit;
  $('optTolerance').value = String(s.overTolerance);
  $('optCustomMax').value = String(s.customMax);
  if (!MOTO_KINDS.includes(s.motoKind)) store.set('motoKind', 'motorcycle');
  $('optLegalLimit').checked = s.legalLimit !== false;
  $('optMotoKind').value = store.settings.motoKind;
  $('optCamera').checked = s.alertCamera;
  $('optToll').checked = s.alertToll;
  $('optReport').checked = s.alertReport;
  $('optCommunity').checked = s.communityData !== false;
  renderCommunityLine();
  for (const c of SIGN_CATEGORIES) $(signOptId(c)).checked = categoryEnabled(c.key, s);
  $('optRouteScan').checked = s.routeScan !== false;
  $('optRouteSignsMap').checked = s.routeSignsMap !== false;
  $('optObdSpeed').checked = s.obdUseSpeed;
  $('optCarUi').value = s.carUi;
  $('optTheme').value = s.theme;
  $('optAwake').checked = s.keepAwake;
  setVehicleButtons();
  renderObdPanel();
  renderDtc();

  const n = store.reports.length;
  $('reportCount').textContent = n
    ? `Bạn đang có ${n} điểm đánh dấu trên thiết bị này. Xuất tệp để sao lưu hoặc gửi cho người khác; nhập tệp để thêm điểm từ người khác.`
    : 'Bạn chưa đánh dấu điểm nào. Bấm nút “Báo cáo” trên bản đồ khi đi qua nơi cần nhớ.';
  $('btnExport').disabled = n === 0;
  $('btnExportRepo').disabled = !store.reports.some((r) => sendable(r.type) && REPORT_TYPES[r.type]);
  renderRoadFreshness();

  const hint = $('voiceState').querySelector('small');
  hint.textContent = voice.hasVietnamese === false ? voiceMissingHint(apple) : 'Bấm để nghe thử.';
  renderIosNotes();

  const trips = $('tripList');
  trips.replaceChildren();
  if (!store.trips.length) trips.append(el('p', { class: 'note' }, 'Chưa có chuyến đi nào được ghi lại.'));
  for (const t of store.trips.slice(0, 6)) {
    const d = new Date(t.time);
    trips.append(
      el(
        'div',
        { class: 'trip' },
        el('b', {}, `${d.toLocaleDateString('vi-VN')} ${formatClock(d)}`),
        el('span', {}, `${formatDistance(t.distance)} · ${formatDuration(t.duration)} · cao nhất ${t.max} km/h`)
      )
    );
  }
}

function bindSettings() {
  const toggles = {
    optAvoidTolls: 'avoidTolls',
    optVoice: 'voice',
    optBeeps: 'beeps',
    optSpeakLimit: 'speakLimit',
    optCamera: 'alertCamera',
    optToll: 'alertToll',
    optReport: 'alertReport',
    optCommunity: 'communityData',
    optObdSpeed: 'obdUseSpeed',
    optAwake: 'keepAwake',
  };
  for (const [id, key] of Object.entries(toggles)) {
    $(id).addEventListener('change', (e) => {
      store.set(key, e.target.checked);
      applyAudio();
      updateWakeLock();
    });
  }
  $('optRouteScan').addEventListener('change', (e) => {
    store.set('routeScan', e.target.checked);
    routeScan.wake();
  });
  $('optRouteSignsMap').addEventListener('change', (e) => {
    store.set('routeSignsMap', e.target.checked);
    drawRouteSignsMap();
  });
  $('optTolerance').addEventListener('change', (e) => store.set('overTolerance', Number(e.target.value)));
  $('optCustomMax').addEventListener('change', (e) => store.set('customMax', Number(e.target.value)));
  $('optLegalLimit').addEventListener('change', (e) => {
    store.set('legalLimit', e.target.checked);
    resetZone();
  });
  $('optMotoKind').addEventListener('change', (e) => store.set('motoKind', MOTO_KINDS.includes(e.target.value) ? e.target.value : 'motorcycle'));
  $('optTheme').addEventListener('change', (e) => {
    store.set('theme', e.target.value);
    applyTheme();
  });
  $('optCarUi').addEventListener('change', (e) => {
    store.set('carUi', e.target.value);
    applyCarUi();
  });

  buildSignOptions();
  // Hộp chọn thiết bị phải được mở ngay trong lần bấm, nên các hàm này không chờ gì trước khi gọi.
  $('btnObdBle').addEventListener('click', () => connectBle(false));
  $('btnObdAll').addEventListener('click', () => connectBle(true));
  $('btnObdSerial').addEventListener('click', connectSerial);
  $('btnObdStop').addEventListener('click', stopObd);
  $('btnObdDtc').addEventListener('click', readCarDtcs);

  const setVehicle = (v, replan) => {
    store.set('vehicle', v);
    setVehicleButtons();
    speedMon = new SpeedMonitor();
    resetZone();
    camctl.resetLimit();
    if (replan && state.mode === 'routes') planRoute();
  };
  $('setCar').addEventListener('click', () => setVehicle('car', false));
  $('setMoto').addEventListener('click', () => setVehicle('moto', false));
  $('vehCar').addEventListener('click', () => setVehicle('car', true));
  $('vehMoto').addEventListener('click', () => setVehicle('moto', true));

  $('btnVoiceTest').addEventListener('click', () => {
    voice.unlock();
    const wasEnabled = voice.enabled;
    voice.enabled = true;
    const ok = voice.speak('Xin chào. Bạn Đường sẽ nhắc bạn khi sắp rẽ và khi có cảnh báo phía trước.', PRIORITY.turn);
    voice.enabled = wasEnabled;
    if (!ok) toast('Trình duyệt này không hỗ trợ giọng đọc.');
  });

  $('btnExport').addEventListener('click', () => {
    const data = { app: 'ban-duong', version: 1, reports: store.reports };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = el('a', { href: url, download: `ban-duong-diem-danh-dau-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });
  // Tệp cho chủ ứng dụng: các điểm gửi vào kho được, theo định dạng mục của data/community.json (không có giờ phút).
  $('btnExportRepo').addEventListener('click', () => {
    const data = exportForRepo(store.reports, { today: isoDate() });
    if (!data.items.length) {
      toast('Chưa có điểm nào gửi vào dữ liệu cộng đồng được.');
      return;
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = el('a', { href: url, download: `ban-duong-bao-cao-${data.exported}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });
  $('btnImport').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const added = store.importReports(Array.isArray(data) ? data : data?.reports);
      toast(added ? `Đã thêm ${added} điểm đánh dấu.` : 'Tệp không có điểm mới nào.');
      renderSettings();
    } catch {
      toast('Không đọc được tệp. Hãy chọn tệp .json do Bạn Đường xuất ra.');
    }
  });

  $('btnClearCache').addEventListener('click', async () => {
    await clearRoadCache();
    toast('Đã xoá dữ liệu đường đã lưu. Dữ liệu mới sẽ được tải khi bạn di chuyển.');
  });
}

// ---------- Khởi động ----------

function bind() {
  for (const node of document.querySelectorAll('[data-icon]')) {
    node.innerHTML = lineIcon(node.dataset.icon, Number(node.dataset.size) || 24);
  }
  // Âm thanh chỉ phát được sau lần chạm đầu tiên. iOS chỉ tính lần bấm xong (click, pointerup), không tính lúc vừa đặt
  // ngón tay xuống, nên nghe cả mấy sự kiện. Không bao giờ thôi nghe: sau cuộc gọi hay Siri, iOS có thể dừng âm báo,
  // và lần chạm sau (kể cả chạm bản đồ) mở lại. Đã sẵn sàng thì chỉ đọc một thuộc tính rồi thôi.
  const unlockAudio = () => {
    if (!voice.unlocked) voice.unlock();
  };
  for (const t of ['pointerdown', 'pointerup', 'click', 'keydown']) window.addEventListener(t, unlockAudio, true);
  window.addEventListener('popstate', onPopState);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeOverlays();
    trapModalTab(e);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') voice.wake();
    routeScan.wake(); // trang hiện lại: bộ quét tải tiếp (trang ẩn thì không tải)
    updateWakeLock();
    applyObdPause(); // trang bị ẩn thì thôi hỏi xe để đỡ tốn pin, trừ khi đang chiếu lên màn hình xe
  });

  $('alertBar').addEventListener('click', showSignDetail);
  $('alertBar').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') showSignDetail();
  });

  $('btnSearch').addEventListener('click', openSearch);
  $('btnSearchBack').addEventListener('click', () => closeOverlays());
  let debounce = null;
  $('searchInput').addEventListener('input', (e) => {
    clearTimeout(debounce);
    debounce = setTimeout(() => runSearch(e.target.value, false), 350);
  });
  $('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(debounce);
    runSearch($('searchInput').value, true);
    $('searchInput').blur();
  });

  $('btnSettings').addEventListener('click', () => {
    renderSettings();
    openOverlay('settingsPanel');
  });
  $('btnSettingsBack').addEventListener('click', () => closeOverlays());
  $('btnIosHint').addEventListener('click', showInstallSteps);
  $('btnIosHintClose').addEventListener('click', () => {
    store.set('iosHintDismissed', true);
    renderIosHint();
  });
  $('btnIosSteps').addEventListener('click', showInstallSteps);
  $('btnSteps').addEventListener('click', () => {
    renderSteps();
    openOverlay('stepsPanel');
  });
  $('btnStepsBack').addEventListener('click', () => closeOverlays());
  $('btnRouteSigns').addEventListener('click', openRouteSigns);
  $('btnNavSigns').addEventListener('click', openRouteSigns);
  $('btnRouteSignsBack').addEventListener('click', () => closeOverlays());
  $('rsFilters').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    rs.filter = b.dataset.filter;
    renderRouteSignsPanel(false);
  });
  window.addEventListener('online', () => routeScan.wake());
  $('btnModalClose').addEventListener('click', () => closeOverlays());
  $('modal').addEventListener('click', (e) => {
    if (e.target === $('modal')) closeOverlays();
  });

  $('btnMute').addEventListener('click', () => {
    store.set('muted', !store.settings.muted);
    applyAudio();
    toast(store.settings.muted ? 'Đã tắt âm thanh.' : 'Đã bật âm thanh.');
  });
  $('btnReport').addEventListener('click', openReport);
  $('btnLocate').addEventListener('click', () => {
    if (!state.fix) {
      toast('Chưa có vị trí. Hãy bật GPS và cho phép trang này dùng vị trí.');
      locator.stop();
      locator.start();
      return;
    }
    map.setFollow(state.mode === 'nav' || state.mode === 'drive' ? 'drive' : 'north');
  });

  $('chipHome').addEventListener('click', () => goSaved('home'));
  $('chipWork').addEventListener('click', () => goSaved('work'));
  $('btnDrive').addEventListener('click', () => startDrive(false));
  $('btnEndDrive').addEventListener('click', endDrive);

  $('btnPlaceClose').addEventListener('click', closePlace);
  $('btnRoute').addEventListener('click', planRoute);
  $('btnSaveHome').addEventListener('click', () => {
    store.savePlace('home', state.place);
    toast('Đã lưu làm địa chỉ Nhà.');
  });
  $('btnSaveWork').addEventListener('click', () => {
    store.savePlace('work', state.place);
    toast('Đã lưu làm địa chỉ Cơ quan.');
  });

  $('btnRoutesClose').addEventListener('click', () => {
    state.routeAbort?.abort();
    if (state.place) showPlace(state.place);
    else closePlace();
  });
  $('btnStart').addEventListener('click', () => startNav(false));
  $('btnSimulate').addEventListener('click', () => startNav(true));
  $('btnEndNav').addEventListener('click', () => endNav(false));
  $('btnSimSpeed').addEventListener('click', () => {
    state.simFactor = state.simFactor === 1 ? 2 : state.simFactor === 2 ? 5 : 1;
    locator.setSimulationFactor(state.simFactor);
    $('btnSimSpeed').textContent = `×${state.simFactor}`;
  });

  bindSettings();
}

async function boot() {
  document.documentElement.setAttribute('data-booted', ''); // js/compat.js: mã ứng dụng đã chạy được
  bind();
  carBridge?.start(); // chỉ khi chạy trong ứng dụng Android
  updatePrompts = mountUpdatePrompts(appUpdate, swWatch);
  appUpdate?.start();
  swWatch?.start(); // trước register(): biết trang đã có service worker nắm từ trước chưa

  applyAudio();
  applyCarUi();
  renderIosHint();
  // Mở từ Màn hình chính trên iPhone: xin giữ dữ liệu lâu dài (không hiện hộp hỏi nào).
  if (apple.ios && apple.standalone) requestPersistence();
  state.dark = wantDark();
  document.documentElement.dataset.theme = state.dark ? 'dark' : 'light';

  let center = [106.2, 16.2]; // toàn cảnh Việt Nam cho tới khi có GPS
  let zoom = 4.8;
  try {
    const saved = JSON.parse(localStorage.getItem('banduong:lastpos') || 'null');
    if (Array.isArray(saved) && Number.isFinite(saved[0]) && Number.isFinite(saved[1])) {
      center = saved;
      zoom = 14;
    }
  } catch {
    /* bỏ qua */
  }

  try {
    await map.init({ dark: state.dark, center, zoom });
  } catch (err) {
    console.error(err);
    $('gpsStatus').classList.add('warn');
    $('gpsStatus').textContent = 'Thiết bị hoặc trình duyệt này không hiển thị được bản đồ (cần hỗ trợ WebGL).';
    return;
  }

  new ResizeObserver(syncLayout).observe($('sheet'));
  new ResizeObserver(syncLayout).observe($('top'));
  syncLayout();
  refreshPoints();

  roads.onUpdate(refreshPoints);
  // Biển báo trên tuyến: lượt tải quanh xe lưu xong một ô thì xét lại các đoạn cần ô đó; kết quả mới thì vẽ lại.
  roads.onStored((key) => routeScan.stored([key]));
  routeScan.onChange(scheduleRouteSigns);
  let communityWas = communityOn();
  store.onChange((what) => {
    if (what === 'reports') {
      refreshPoints();
      scheduleRouteSigns();
    }
    // Đổi loại xe hay nhóm biển khi đang xem tuyến hoặc đang dẫn đường: xét lại (dữ liệu đã lưu, không tải thêm).
    if (what === 'settings' && scanSignature() !== rs.signature && routeScan.snapshot().primaryId != null) {
      if (state.mode === 'nav') startRouteScan('nav');
      else if (state.mode === 'routes' && state.routes.length) startRouteScan('preview', true);
    }
    if (what === 'settings' && communityOn() !== communityWas) {
      communityWas = communityOn();
      // Tắt "Dùng dữ liệu cộng đồng" thì thôi tải hẳn (không chỉ ẩn điểm): ứng dụng Android không liên lạc GitHub Pages.
      if (communityWas) community.start();
      else community.stop();
      refreshPoints();
      renderCommunityLine();
    }
  });
  community.onChange(() => {
    refreshPoints();
    scheduleRouteSigns();
    renderCommunityLine();
  });
  // Tải ngay rồi mỗi 6 giờ; lỗi mạng thì dùng bản đã lưu. Công tắc "Dùng dữ liệu cộng đồng" tắt thì không tải.
  if (communityOn()) community.start();
  camctl.init(); // không mở camera: chỉ đọc kho biển đã học và labels.json
  if (carBridge) {
    state.camFeed = cameraStatus(camctl.state);
    camctl.onChange((st) => (state.camFeed = cameraStatus(st)));
  }
  initCamUi(camctl, { store, map, openModal, closeOverlays, toast }); // mục Cài đặt, nút camera, danh sách biển đã học
  // Bộ chạy thử trên trình duyệt (tests/browser) đặt sẵn globalThis.__BD_TEST__ để đọc bộ điều phối camera.
  if (globalThis.__BD_TEST__ && typeof globalThis.__BD_TEST__ === 'object') {
    Object.assign(globalThis.__BD_TEST__, { controller: camctl, map, routeScan });
  }
  locator.on(onFix);
  locator.onError((err) => {
    const status = $('gpsStatus');
    status.classList.add('warn');
    status.textContent = err.message;
  });
  locator.start();
  reopenCar();
  setInterval(() => {
    markSpeedStale();
    camctl.tick();
    carBridge?.publish(carFeed); // tốc độ cũ, trạng thái camera và OBD; giữ nhịp tối thiểu cho màn hình xe
    updatePrompts?.refresh(); // lời mời cập nhật: hiện khi xe dừng đủ lâu, ẩn khi chạy
  }, 1000);

  setInterval(() => {
    applyTheme();
    if (store.pruneReports()) refreshPoints();
  }, 5 * 60e3);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker
      .register('sw.js')
      .then((reg) => swWatch?.attach(reg))
      .catch(() => {});
  }
}

boot();
