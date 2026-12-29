import { Switcher } from './ble.js';

const $ = (id) => document.getElementById(id);
const demo = new URLSearchParams(location.search).has('demo');
const KEY = demo ? 'switcher-demo' : 'switcher';
const DAYS = ['월', '화', '수', '목', '금', '토', '일'];

const saved = {
  gangs: 0, deviceId: '', room: '우리집', names: ['스위치 1', '스위치 2'], reversed: false,
  last: [null, null], // 마지막으로 보낸 명령 { on, at }. 기기는 실제 상태를 알려 주지 않는다.
  ...read(),
};
function read() { try { return JSON.parse(localStorage.getItem(KEY)) ?? {}; } catch { return {}; } }
function save(patch = {}) {
  Object.assign(saved, patch);
  try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* 저장 못 해도 이번 사용에는 지장 없음 */ }
}

const bluetooth = demo ? new (await import('./mock.js')).MockBluetooth({ delay: 250, remembered: !!read().deviceId }) : navigator.bluetooth;
const sw = bluetooth && new Switcher(bluetooth);
const gangList = () => (saved.gangs === 2 ? [0, 1] : [0]);
const gangName = (g) => saved.names[g] || `스위치 ${g + 1}`;

// ── 공통 ──
let toastTimer;
function toast(text, onRepick) {
  const box = $('toast');
  box.firstElementChild.textContent = text;
  box.lastElementChild.hidden = !onRepick;
  box.lastElementChild.onclick = onRepick ?? null;
  box.classList.add('show');
  clearTimeout(toastTimer);
  if (!onRepick) toastTimer = setTimeout(hideToast, 4500);
}
const hideToast = () => $('toast').classList.remove('show');

/** 기기를 다시 골라야 하면 버튼을 보여 주고, 고른 뒤 하려던 일을 이어서 한다. */
function fail(error, retry) {
  if (error.code !== 'pick') return toast(error.message);
  toast('스위처를 한 번만 다시 선택해 주세요.', async () => {
    try { await choose(); hideToast(); retry?.(); } catch (e) { toast(pickMessage(e)); }
  });
}
function pickMessage(e) {
  if (e.name === 'NotFoundError' || /cancel/i.test(e.message ?? '')) return '선택하지 않았어요. 목록에 없으면 스위처 가까이에서 다시 찾아 주세요.';
  return '블루투스를 쓸 수 없어요. 휴대폰 블루투스가 켜져 있고 이 앱에 허용돼 있는지 확인해 주세요.';
}
async function choose() {
  const device = await sw.pick();
  save({ deviceId: device.id });
}
async function busy(buttons, job) {
  buttons.forEach((b) => { b.disabled = true; });
  try { return await job(); } finally { buttons.forEach((b) => { b.disabled = false; }); }
}

function show(page) {
  for (const s of document.querySelectorAll('.page')) s.hidden = s.id !== page;
  const tabbed = ['home', 'timers', 'settings'].includes(page);
  $('tabs').hidden = !tabbed;
  for (const b of $('tabs').children) b.toggleAttribute('aria-current', b.dataset.tab === page);
  $('tabs').querySelector('[aria-current]')?.setAttribute('aria-current', 'page');
  scrollTo(0, 0);
  if (page === 'home') drawHome();
  if (page === 'timers') loadTimers();
  if (page === 'settings') drawSettings();
}

// ── 스위치 ──
function drawHome() {
  $('room').textContent = saved.room || '우리집';
  $('all').hidden = saved.gangs !== 2;
  $('plate').replaceChildren(...gangList().map((g) => {
    const last = saved.last[g];
    const box = document.createElement('div');
    box.className = 'gang';
    const title = document.createElement('h2');
    title.textContent = gangName(g);
    const rocker = document.createElement('div');
    rocker.className = 'rocker';
    for (const on of [true, false]) {
      const b = document.createElement('button');
      b.textContent = on ? '켜기' : '끄기';
      b.dataset.on = on ? '1' : '0';
      b.dataset.gang = g;
      b.setAttribute('aria-label', `${gangName(g)} ${b.textContent}`);
      b.classList.toggle('last', last?.on === on);
      b.onclick = () => press([g], on);
      rocker.append(b);
    }
    const note = document.createElement('p');
    if (last) note.textContent = `${when(last.at)}에 ${last.on ? '켰어요' : '껐어요'}`;
    box.append(title, rocker, note);
    return box;
  }));
  paintRoom();
}
const paintRoom = () => document.body.classList.toggle('lit', gangList().some((g) => saved.last[g]?.on));
function when(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

async function press(gangs, on) {
  hideToast();
  const buttons = [...document.querySelectorAll('#home .rocker button, #all button')];
  buttons.filter((b) => gangs.includes(+b.dataset.gang) && b.dataset.on === (on ? '1' : '0')).forEach((b) => b.classList.add('busy'));
  try {
    await busy(buttons, () => sw.press(gangs, on));
    for (const g of gangs) saved.last[g] = { on, at: Date.now() };
    save();
    if (!batteryRead) readBattery();
  } catch (e) { fail(e, () => press(gangs, on)); }
  if (!$('home').hidden) drawHome();
}
for (const b of $('all').children) b.onclick = () => press([0, 1], b.dataset.all === 'on');

let batteryRead = false;
async function readBattery(tapped) {
  try {
    const percent = await sw.battery();
    batteryRead = true;
    $('battery').textContent = `배터리 ${percent}%`;
    $('battery').classList.toggle('low', percent <= 15);
    if (tapped && percent <= 15) toast('배터리가 얼마 안 남았어요. 스위처를 충전해 주세요.');
  } catch (e) { if (tapped) fail(e, () => readBattery(true)); }
}
$('battery').onclick = () => busy([$('battery')], () => readBattery(true));

// ── 예약 ──
let timers = null;
function daysText(days) {
  const key = [...days].sort().join('');
  return { '0123456': '매일', '01234': '평일', '56': '주말' }[key] ?? days.map((d) => DAYS[d]).join(' ');
}
function drawTimers(message) {
  const rows = [...(timers ?? [])].sort((a, b) => a.hour - b.hour || a.minute - b.minute).map((t) => {
    const li = document.createElement('li');
    const open = document.createElement('button');
    open.className = `open${t.enabled ? '' : ' off'}`;
    const time = document.createElement('b');
    time.textContent = `${t.hour < 12 ? '오전' : '오후'} ${t.hour % 12 || 12}:${String(t.minute).padStart(2, '0')}`;
    open.append(time, `${daysText(t.days)}, ${saved.gangs === 2 ? `${gangName(t.gang)} ` : ''}${t.on ? '켜기' : '끄기'}`);
    open.onclick = () => edit(t);
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', `${time.textContent} 예약 사용`);
    toggle.checked = t.enabled;
    toggle.onchange = () => changeTimers([toggle], () => sw.saveSchedule({ ...t, enabled: toggle.checked }));
    li.append(open, toggle);
    return li;
  });
  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = message ?? '아직 예약이 없어요. 자기 전 끄기부터 만들어 보세요.';
    rows.push(li);
  }
  $('list').replaceChildren(...rows);
  $('add').disabled = !timers;
}
async function changeTimers(controls, job) {
  try { timers = await busy(controls, job); drawTimers(); } catch (e) { drawTimers(); fail(e, loadTimers); }
}
async function loadTimers() {
  if (!timers) drawTimers('스위처에서 예약을 불러오는 중이에요…');
  try { timers = await busy([$('reload')], () => sw.schedules()); drawTimers(); } catch (e) {
    if (!timers) drawTimers('예약을 불러오지 못했어요.');
    fail(e, loadTimers);
  }
}
$('reload').onclick = loadTimers;

const radios = (name) => [...document.querySelectorAll(`input[name="${name}"]`)];
const picked = (name) => radios(name).find((r) => r.checked)?.value;
const setRadio = (name, value) => radios(name).forEach((r) => { r.checked = r.value === String(value); });
function option(type, name, value, text) {
  const label = document.createElement('label');
  const input = Object.assign(document.createElement('input'), { type, name, value });
  const span = document.createElement('span');
  span.textContent = text;
  label.append(input, span);
  return label;
}
$('e-days').append(...DAYS.map((d, i) => option('checkbox', 'e-day', i, d)));

let editing;
function edit(t) {
  editing = t ?? { days: [0, 1, 2, 3, 4, 5, 6], enabled: true, hour: 23, minute: 0, gang: 0, on: false };
  $('editor-title').textContent = t ? '예약 수정' : '새 예약';
  $('e-time').value = `${String(editing.hour).padStart(2, '0')}:${String(editing.minute).padStart(2, '0')}`;
  radios('e-day').forEach((c) => { c.checked = editing.days.includes(+c.value); });
  $('e-gang').replaceChildren(...[0, 1].map((g) => option('radio', 'e-gang', g, gangName(g))));
  $('e-gang').hidden = saved.gangs !== 2;
  setRadio('e-gang', editing.gang);
  setRadio('e-on', editing.on ? 1 : 0);
  $('e-delete').hidden = !t;
  $('e-error').textContent = '';
  $('editor').showModal();
}
$('add').onclick = () => edit();
$('e-close').onclick = () => $('editor').close();
$('editor').querySelector('form').onsubmit = (e) => { e.preventDefault(); $('e-save').click(); };

async function commit(job, done) {
  $('e-error').textContent = '';
  const label = $('e-save').textContent;
  $('e-save').textContent = '스위처에 저장하는 중…';
  try {
    timers = await busy([$('e-save'), $('e-delete')], job);
    drawTimers();
    $('editor').close();
    toast(done);
  } catch (e) {
    if (e.code === 'pick') { $('editor').close(); fail(e, loadTimers); } else $('e-error').textContent = e.message;
  } finally { $('e-save').textContent = label; }
}
$('e-save').onclick = () => {
  const [hour, minute] = $('e-time').value.split(':').map(Number);
  const days = radios('e-day').filter((c) => c.checked).map((c) => +c.value);
  if (!$('e-time').value) { $('e-error').textContent = '시각을 골라 주세요.'; return; }
  if (!days.length) { $('e-error').textContent = '요일을 하나 이상 골라 주세요.'; return; }
  const next = { ...editing, hour, minute, days, gang: +picked('e-gang'), on: picked('e-on') === '1', enabled: true };
  commit(() => sw.saveSchedule(next), '스위처에 저장했어요.');
};
$('e-delete').onclick = () => commit(() => sw.removeSchedule(editing.id), '예약을 지웠어요.');

// ── 설정 ──
function drawSettings() {
  $('name-room').value = saved.room;
  $('name-0').value = saved.names[0];
  $('name-1').value = saved.names[1];
  $('row-name0').firstElementChild.textContent = saved.gangs === 2 ? '첫 번째 스위치' : '스위치';
  $('row-name1').hidden = saved.gangs !== 2;
  $('two').checked = saved.gangs === 2;
  $('reversed').checked = saved.reversed;
  loadFinger();
}
async function loadFinger() {
  try { setRadio('finger', await sw.finger()); } catch (e) { fail(e, loadFinger); }
}
$('name-room').onchange = (e) => save({ room: e.target.value.trim() });
[0, 1].forEach((g) => { $(`name-${g}`).onchange = (e) => { saved.names[g] = e.target.value.trim(); save(); }; });
$('two').onchange = (e) => { save({ gangs: e.target.checked ? 2 : 1 }); drawSettings(); paintRoom(); };
$('reversed').onchange = (e) => {
  save({ reversed: e.target.checked });
  sw.reversed = saved.reversed;
  timers = null; // 예약의 켜기/끄기 뜻도 바뀐다
};
const fingerJob = (job, done) => async () => {
  const level = picked('finger');
  if (level === undefined) return toast('길이를 먼저 골라 주세요.');
  try { await busy([$('finger-try'), $('finger-save')], () => job(+level)); toast(done); } catch (e) { fail(e, loadFinger); }
};
$('finger-try').onclick = fingerJob((l) => sw.tryFinger(l), '한 번 움직였어요. 잘 눌리면 저장해 주세요.');
$('finger-save').onclick = fingerJob((l) => sw.saveFinger(l), '저장했어요.');
$('repick').onclick = async () => {
  try { await choose(); timers = null; batteryRead = false; $('battery').textContent = '배터리 –'; toast('스위처를 바꿨어요.'); loadFinger(); } catch (e) { toast(pickMessage(e)); }
};

// ── 첫 설정 ──
$('find').onclick = async () => {
  const gangs = +picked('gangs');
  $('setup-error').textContent = '';
  if (!gangs) { $('setup-error').textContent = '스위치 개수를 먼저 골라 주세요.'; return; }
  try {
    await busy([$('find')], choose);
    save({ gangs });
    show('home');
    readBattery(true);
  } catch (e) { $('setup-error').textContent = pickMessage(e); }
};
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); } catch { $('address').select(); document.execCommand('copy'); }
  $('copy').textContent = '복사했어요';
};

for (const b of $('tabs').children) b.onclick = () => { hideToast(); show(b.dataset.tab); };

if (!sw) {
  $('address').value = location.href;
  show('unsupported');
} else {
  sw.reversed = saved.reversed;
  addEventListener('pagehide', () => sw.disconnect());
  const found = await sw.restore(saved.deviceId);
  const known = saved.gangs && saved.deviceId;
  show(known ? 'home' : 'setup');
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('ready')));
  if (known) {
    if (found) readBattery(true); // 버튼을 누르기 전에 미리 연결해 둔다
    else fail({ code: 'pick' }, () => readBattery(true));
  }
}
