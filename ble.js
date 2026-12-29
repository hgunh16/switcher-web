import {
  CHAR, SERVICE, clockBytes, controlByte, decodeSchedules, encodeRemoval, encodeSchedule,
  fingerByte, findConflict, freeId, sameSchedule,
} from './protocol.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class SwitcherError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => { onTimeout?.(); reject(new SwitcherError('timeout', '응답 시간 초과')); }, ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export class Switcher {
  constructor(bluetooth, { timing = {} } = {}) {
    this.bt = bluetooth;
    this.t = { connect: 9000, io: 6000, adv: 6000, retry: 1200, gap: 1500, settle: 400, idle: 12000, ...timing };
    this.device = null;
    this.restored = false; // 새로 열린 페이지에서 되찾은 기기인지
    this.queue = Promise.resolve();
    this.chars = new Map();
    this.clockSet = false;
    this.reversed = false;
    this.onstate = () => {};
  }

  /** 기기 선택 창. 반드시 버튼을 누른 직후에 불러야 한다. */
  async pick() {
    const device = await this.bt.requestDevice({
      filters: [{ namePrefix: 'SWITCHER' }],
      optionalServices: Object.values(SERVICE),
    });
    this.#use(device, false);
    return device;
  }

  /** 예전에 고른 기기를 되찾는다. 지원하지 않는 브라우저면 false. */
  async restore(savedId) {
    if (!savedId || typeof this.bt.getDevices !== 'function') return false;
    try {
      const all = (await this.bt.getDevices()).filter(Boolean);
      const device = all.find((d) => d.id === savedId);
      if (!device) return false;
      this.#use(device, true);
      return true;
    } catch { return false; }
  }

  #use(device, restored) {
    if (this.device && this.device !== device) this.disconnect();
    this.device = device;
    this.restored = restored;
    this.needPick = false;
    this.#reset();
    device.addEventListener('gattserverdisconnected', () => {
      if (this.device !== device) return;
      this.#reset();
      this.onstate('idle');
    });
  }

  #reset() { this.chars.clear(); this.clockSet = false; }

  disconnect() {
    clearTimeout(this.idleTimer);
    try { if (this.device?.gatt.connected) this.device.gatt.disconnect(); } catch { /* 이미 끊김 */ }
    this.#reset();
  }

  /** 되찾은 기기 객체가 낡았을 수 있어 새로 받아 본다. */
  async #refresh() {
    try {
      const fresh = (await this.bt.getDevices()).find((d) => d?.id === this.device.id);
      if (fresh && fresh !== this.device) this.#use(fresh, true);
    } catch { /* 있던 객체로 계속 */ }
  }

  /** 되찾은 기기는 신호를 한 번 받은 뒤에야 연결되는 브라우저가 있다 (Bluefy, Chrome). */
  async #waitForSignal() {
    if (typeof this.device.watchAdvertisements !== 'function') return;
    const stop = new AbortController();
    try {
      await withTimeout(new Promise((resolve, reject) => {
        this.device.addEventListener('advertisementreceived', resolve, { once: true });
        this.device.watchAdvertisements({ signal: stop.signal }).catch(reject);
      }), this.t.adv);
    } catch { /* 신호를 못 받아도 연결은 시도한다 */ } finally { stop.abort(); }
  }

  async #connect(first) {
    if (this.device.gatt.connected) return;
    this.onstate('connecting');
    if (this.restored) await (first ? this.#waitForSignal() : this.#refresh());
    const { gatt } = this.device;
    await withTimeout(gatt.connect(), this.t.connect, () => gatt.disconnect()); // 대기 중인 연결 시도도 취소
    this.restored = false;
    this.onstate('connected');
  }

  async #char([service, char]) {
    if (!this.chars.has(char)) {
      const s = await withTimeout(this.device.gatt.getPrimaryService(service), this.t.io);
      this.chars.set(char, await withTimeout(s.getCharacteristic(char), this.t.io));
    }
    return this.chars.get(char);
  }

  async #read(which) {
    const view = await withTimeout((await this.#char(which)).readValue(), this.t.io);
    return [...new Uint8Array(view.buffer, view.byteOffset, view.byteLength)];
  }

  async #write(which, bytes) {
    const c = await this.#char(which);
    const data = Uint8Array.from(bytes);
    await withTimeout(c.writeValueWithResponse ? c.writeValueWithResponse(data) : c.writeValue(data), this.t.io);
  }

  /** 작업을 한 번에 하나씩 실행한다. 모든 작업은 다시 실행해도 결과가 같으므로 끊기면 재시도한다. */
  #run(job) {
    const task = this.queue.then(async () => {
      if (!this.device) throw new SwitcherError('pick', '스위처를 먼저 선택해 주세요.');
      if (this.needPick) throw new SwitcherError('pick', '스위처를 다시 선택해 주세요.');
      clearTimeout(this.idleTimer);
      let last;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await sleep(this.t.retry);
        try {
          await this.#connect(attempt === 0);
          const result = await job();
          this.idleTimer = setTimeout(() => this.disconnect(), this.t.idle);
          return result;
        } catch (e) {
          last = e;
          if (e instanceof SwitcherError && e.code !== 'timeout') break;
          if (e.name === 'NotFoundError') { last = new SwitcherError('unsupported', '이 기기에서 해당 기능을 찾지 못했어요.'); break; }
          this.disconnect();
          if (e.code === 'timeout' && attempt) break; // 멀리 있을 때 너무 오래 기다리지 않게
        }
      }
      this.onstate('idle');
      if (last instanceof SwitcherError && last.code !== 'timeout') {
        this.idleTimer = setTimeout(() => this.disconnect(), this.t.idle);
        throw last;
      }
      if (this.restored) this.needPick = true;
      if (this.needPick) throw new SwitcherError('pick', '스위처를 다시 선택해 주세요.');
      const err = new SwitcherError('connect', '스위처에 연결하지 못했어요. 가까이 가서 다시 눌러 주세요.');
      err.cause = last;
      throw err;
    });
    this.queue = task.catch(() => {});
    return task;
  }

  async #syncClock() {
    if (this.clockSet) return;
    await this.#write(CHAR.clock, clockBytes(new Date()));
    this.clockSet = true;
  }

  /** gangs: 움직일 스위치 번호 배열 */
  press(gangs, on) {
    return this.#run(async () => {
      for (const [i, gang] of gangs.entries()) {
        if (i) await sleep(this.t.gap); // 앞 손가락이 다 움직일 때까지
        await this.#write(CHAR.control, [controlByte(gang, on, this.reversed)]);
      }
    });
  }

  /** 배터리를 읽고, 하는 김에 내장 시계도 맞춘다 (시계가 틀리면 예약이 엉뚱한 때 작동한다). */
  battery() {
    return this.#run(async () => {
      const [percent] = await this.#read(CHAR.battery);
      try { await this.#syncClock(); } catch { /* 예약 화면에서 다시 맞춘다 */ }
      return percent;
    });
  }

  finger() { return this.#run(async () => (await this.#read(CHAR.finger))[0]); }
  tryFinger(level) { return this.#run(() => this.#write(CHAR.finger, [fingerByte(level, true)])); }
  saveFinger(level) {
    return this.#run(async () => {
      await this.#write(CHAR.finger, [fingerByte(level, false)]);
      await sleep(this.t.settle);
      if ((await this.#read(CHAR.finger))[0] !== level) throw new SwitcherError('verify', '저장되지 않았어요. 다시 시도해 주세요.');
    });
  }

  #table = async () => decodeSchedules(await this.#read(CHAR.scheduleTable), this.reversed);

  schedules() { return this.#run(async () => { await this.#syncClock(); return this.#table(); }); }

  /** id가 없으면 새 예약. 저장 뒤 기기에서 다시 읽어 확인한 목록을 돌려준다. */
  saveSchedule(input) {
    let id = input.id; // 재시도해도 같은 칸에 쓰도록 기억
    return this.#run(async () => {
      await this.#syncClock();
      const before = await this.#table();
      id ??= freeId(before);
      if (id < 0) throw new SwitcherError('full', '예약은 10개까지 저장할 수 있어요.');
      const s = { ...input, id };
      if (findConflict(before, s)) throw new SwitcherError('conflict', '같은 시각에 이미 예약이 있어요. 시간이나 요일을 바꿔 주세요.');
      await this.#write(CHAR.scheduleWrite, encodeSchedule(s, new Date(), this.reversed));
      await sleep(this.t.settle);
      const after = await this.#table();
      if (!sameSchedule(after.find((o) => o.id === id), s)) throw new SwitcherError('verify', '저장되지 않았어요. 다시 시도해 주세요.');
      return after;
    });
  }

  removeSchedule(id) {
    return this.#run(async () => {
      const before = await this.#table();
      if (!before.some((o) => o.id === id)) return before;
      await this.#write(CHAR.scheduleWrite, encodeRemoval(id, before.length <= 1, new Date()));
      await sleep(this.t.settle);
      const after = await this.#table();
      if (after.some((o) => o.id === id)) throw new SwitcherError('verify', '지워지지 않았어요. 다시 시도해 주세요.');
      return after;
    });
  }
}
