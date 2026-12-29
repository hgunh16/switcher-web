// I/O 스위처(SWITCHER_M) 블루투스 데이터 형식. 화면·통신과 무관한 순수 함수만 둔다.
const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;

export const SERVICE = {
  battery: uuid('150a'),
  control: uuid('150b'),
  schedule: uuid('150c'),
  info: uuid('150e'),
};

// 특성마다 [서비스, 특성]
export const CHAR = {
  battery: [SERVICE.battery, uuid('15aa')],
  control: [SERVICE.control, uuid('15ba')],
  finger: [SERVICE.control, uuid('15bb')],
  scheduleWrite: [SERVICE.schedule, uuid('15ca')],
  scheduleTable: [SERVICE.schedule, uuid('25ca')],
  clock: [SERVICE.info, uuid('45ea')],
};

export const MAX_SCHEDULES = 10;
const SLOT_SIZE = 5;

/** gang: 0(첫 번째) | 1(두 번째). reversed: 기기를 거꾸로 달아 켜기/끄기가 반대인 경우 */
export function controlByte(gang, on, reversed = false) {
  if (gang !== 0 && gang !== 1) throw new RangeError('스위치 번호 오류');
  return gang * 2 + (on !== reversed ? 0 : 1);
}

/** level: 0 짧게, 1 중간, 2 길게. test면 저장하지 않고 한 번 움직인다. */
export function fingerByte(level, test) {
  if (![0, 1, 2].includes(level)) throw new RangeError('손가락 길이 오류');
  return (level << 4) | (test ? 1 : 0);
}

/** 요일은 월=0 … 일=6 */
export const weekday = (date) => (date.getDay() + 6) % 7;

export const clockBytes = (now) => [weekday(now), now.getHours(), now.getMinutes()];

/** 예약: { id: 0~9, days: [월=0…일=6], enabled, hour, minute, gang, on } */
export function encodeSchedule(s, now, reversed = false) {
  const inRange = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  if (!inRange(s.id, MAX_SCHEDULES - 1) || !inRange(s.hour, 23) || !inRange(s.minute, 59)
      || !inRange(s.gang, 1) || !s.days.length || !s.days.every((d) => inRange(d, 6))) {
    throw new RangeError('예약 값 오류');
  }
  let mask = s.enabled ? 1 : 0;
  for (const d of s.days) mask |= 0x80 >> d;
  return [0x00, s.id, mask, s.hour, s.minute, s.gang, s.on !== reversed ? 0 : 1, ...version(now)];
}

/** last: 마지막 남은 예약을 지우는 경우 */
export function encodeRemoval(id, last, now) {
  if (!Number.isInteger(id) || id < 0 || id >= MAX_SCHEDULES) throw new RangeError('예약 번호 오류');
  return [0x01, id, 0, 0, 0, 0, 0, ...(last ? [0xff, 0xff, 0xff] : version(now))];
}

const version = (now) => [now.getHours(), now.getMinutes(), now.getSeconds()];

export function decodeSchedules(bytes, reversed = false) {
  if (bytes.length !== MAX_SCHEDULES * SLOT_SIZE) {
    throw new Error(`예약 표 길이가 다릅니다 (${bytes.length}바이트)`);
  }
  const list = [];
  for (let id = 0; id < MAX_SCHEDULES; id++) {
    const [mask, hour, minute, gang, action] = bytes.slice(id * SLOT_SIZE, (id + 1) * SLOT_SIZE);
    if (hour > 23 || minute > 59) continue; // ff = 빈 칸
    const days = [0, 1, 2, 3, 4, 5, 6].filter((d) => mask & (0x80 >> d));
    list.push({ id, days, enabled: !!(mask & 1), hour, minute, gang, on: (action === 0) !== reversed });
  }
  return list;
}

export function freeId(list) {
  for (let id = 0; id < MAX_SCHEDULES; id++) if (!list.some((s) => s.id === id)) return id;
  return -1;
}

/** 같은 스위치·같은 시각·겹치는 요일의 다른 예약 */
export const findConflict = (list, s) => list.find((o) => o.id !== s.id && o.gang === s.gang
  && o.hour === s.hour && o.minute === s.minute && o.days.some((d) => s.days.includes(d)));

export const sameSchedule = (a, b) => !!a && !!b && a.id === b.id && a.enabled === b.enabled
  && a.hour === b.hour && a.minute === b.minute && a.gang === b.gang && a.on === b.on
  && [...a.days].sort().join() === [...b.days].sort().join();
