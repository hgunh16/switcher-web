import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../protocol.js';
import { Switcher } from '../ble.js';
import { MockBluetooth } from '../mock.js';

const now = new Date(2026, 11, 30, 21, 5, 9); // 수요일
const timing = { connect: 200, io: 200, adv: 20, retry: 1, gap: 1, settle: 1, idle: 5 };
const s = { id: 3, days: [0, 6], enabled: true, hour: 23, minute: 30, gang: 1, on: false };
async function ready(opts) {
  const bt = new MockBluetooth({ delay: 0, ...opts });
  const sw = new Switcher(bt, { timing });
  await sw.pick();
  return { bt, sw };
}

test('켜기/끄기 바이트: 00 01 02 03, 반전', () => {
  assert.deepEqual([P.controlByte(0, true), P.controlByte(0, false), P.controlByte(1, true), P.controlByte(1, false)], [0, 1, 2, 3]);
  assert.equal(P.controlByte(1, true, true), 3);
  assert.throws(() => P.controlByte(2, true));
});
test('손가락 길이: 시험 01 11 21, 저장 00 10 20', () => {
  assert.deepEqual([0, 1, 2].map((l) => P.fingerByte(l, true)), [0x01, 0x11, 0x21]);
  assert.deepEqual([0, 1, 2].map((l) => P.fingerByte(l, false)), [0x00, 0x10, 0x20]);
});
test('시계: 월=0, 일=6', () => {
  assert.deepEqual(P.clockBytes(now), [2, 21, 5]);
  assert.equal(P.weekday(new Date(2026, 11, 28)), 0);
  assert.equal(P.weekday(new Date(2026, 11, 27)), 6);
});
test('예약 쓰기와 삭제 10바이트', () => {
  assert.deepEqual(P.encodeSchedule(s, now), [0, 3, 0b10000011, 23, 30, 1, 1, 21, 5, 9]);
  assert.deepEqual(P.encodeRemoval(3, false, now), [1, 3, 0, 0, 0, 0, 0, 21, 5, 9]);
  assert.deepEqual(P.encodeRemoval(0, true, now), [1, 0, 0, 0, 0, 0, 0, 255, 255, 255]);
  assert.throws(() => P.encodeSchedule({ ...s, days: [] }, now));
});
test('예약 표 읽기', () => {
  const t = new Array(50).fill(255);
  assert.deepEqual(P.decodeSchedules(t), []);
  t.splice(15, 5, 0b10000011, 23, 30, 1, 1);
  assert.deepEqual(P.decodeSchedules(t), [s]);
  assert.equal(P.decodeSchedules(t, true)[0].on, true);
  assert.throws(() => P.decodeSchedules([1, 2]));
});
test('전체 켜기는 두 명령을 차례로 보냄', async () => {
  const { bt, sw } = await ready();
  await sw.press([0, 1], true);
  assert.deepEqual(bt.writes, [['15ba', [0]], ['15ba', [2]]]);
});
test('연결 2회 실패 후 성공, 3회 실패면 오류', async () => {
  const a = await ready({ failConnects: 2 });
  await a.sw.press([0], false);
  assert.deepEqual(a.bt.writes, [['15ba', [1]]]);
  const b = await ready({ failConnects: 9 });
  await assert.rejects(b.sw.press([0], true), { code: 'connect' });
  assert.deepEqual(b.bt.writes, []);
});
test('연결이 끊긴 뒤 다시 눌러도 동작', async () => {
  const { bt, sw } = await ready();
  await sw.press([0], true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bt.device.gatt.connected, false);
  await sw.press([0], false);
  assert.equal(bt.writes.length, 2);
});
test('예약 추가·겹침·수정·삭제, 반전 상태 포함', async () => {
  for (const reversed of [false, true]) {
    const { bt, sw } = await ready();
    sw.reversed = reversed;
    const { id, ...fresh } = s;
    let list = await sw.saveSchedule(fresh);
    assert.deepEqual(list, [{ ...s, id: 0 }]);
    assert.equal(bt.writes[0][0], '45ea', '예약보다 시계를 먼저 맞춘다');
    await assert.rejects(sw.saveSchedule(fresh), { code: 'conflict' });
    list = await sw.saveSchedule({ ...s, id: 0, enabled: false });
    assert.equal(list[0].enabled, false);
    assert.deepEqual(await sw.removeSchedule(0), []);
    assert.deepEqual(bt.writes.at(-1)[1].slice(-3), [255, 255, 255]);
  }
});
test('예약 11개째는 거절', async () => {
  const { sw } = await ready();
  for (let i = 0; i < 10; i++) await sw.saveSchedule({ ...s, id: undefined, minute: i });
  await assert.rejects(sw.saveSchedule({ ...s, id: undefined, minute: 40 }), { code: 'full' });
});
test('손가락 길이는 시험만으로 저장되지 않음', async () => {
  const { sw } = await ready();
  await sw.tryFinger(2);
  assert.equal(await sw.finger(), 1);
  await sw.saveFinger(2);
  assert.equal(await sw.finger(), 2);
});
test('되찾은 기기 연결 실패 시 다시 선택 안내', async () => {
  const bt = new MockBluetooth({ delay: 0, failConnects: 9 });
  bt.getDevices = async () => [bt.device];
  const sw = new Switcher(bt, { timing });
  assert.equal(await sw.restore('demo'), true);
  await assert.rejects(sw.press([0], true), { code: 'pick' });
});
test('페이지를 다시 열어도 신호를 받은 뒤 재선택 없이 켜짐', async () => {
  const bt = new MockBluetooth({ delay: 0, remembered: true });
  const sw = new Switcher(bt, { timing });
  assert.equal(await sw.restore('demo'), true);
  await sw.press([0], true);
  assert.deepEqual(bt.writes, [['15ba', [0]]]);
});
test('다시 선택하면 하려던 일을 이어서 할 수 있음', async () => {
  const bt = new MockBluetooth({ delay: 0, failConnects: 3 });
  bt.getDevices = async () => [bt.device];
  const sw = new Switcher(bt, { timing });
  await sw.restore('demo');
  await assert.rejects(sw.press([0], true), { code: 'pick' });
  await sw.pick();
  await sw.press([0], true);
  assert.equal(bt.writes.length, 1);
});
