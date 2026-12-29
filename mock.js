// 연습 모드(?demo=1)와 테스트에서 쓰는 가짜 스위처. 실제 블루투스는 쓰지 않는다.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (uuid) => uuid.slice(4, 8);

export class MockBluetooth {
  constructor({ delay = 150, failConnects = 0, remembered = false } = {}) {
    this.delay = delay;
    this.failConnects = failConnects;
    this.writes = []; // ['15ba', [0]] 형태의 기록
    this.table = new Uint8Array(50).fill(0xff);
    this.values = { '15aa': [76], '15bb': [1], '45ea': [0, 0, 0] };
    this.device = this.#makeDevice();
    // 새로 열린 페이지 흉내: 신호를 받기 전에는 연결을 거부한다
    if (remembered) {
      this.getDevices = async () => [this.device];
      this.locked = true;
      this.device.watchAdvertisements = async () => {
        setTimeout(() => { this.locked = false; this.device.dispatchEvent(new Event('advertisementreceived')); }, this.delay);
      };
    }
  }

  async requestDevice() { await wait(this.delay); return this.device; }

  #makeDevice() {
    const device = new EventTarget();
    const layout = { '150a': ['15aa'], '150b': ['15ba', '15bb'], '150c': ['15ca', '25ca'], '150e': ['45ea'] };
    const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundError' });
    const gatt = {
      connected: false,
      connect: async () => {
        await wait(this.delay);
        if (this.locked) throw new Error('Error: 2 (모의)');
        if (this.failConnects > 0) { this.failConnects--; throw new Error('연결 실패(모의)'); }
        gatt.connected = true;
      },
      disconnect: () => {
        if (!gatt.connected) return;
        gatt.connected = false;
        device.dispatchEvent(new Event('gattserverdisconnected'));
      },
      getPrimaryService: async (s) => {
        const chars = layout[short(s)];
        if (!chars) throw notFound();
        return {
          getCharacteristic: async (c) => {
            if (!chars.includes(short(c))) throw notFound();
            return this.#char(short(c), gatt);
          },
        };
      },
    };
    return Object.assign(device, { id: 'demo', name: 'SWITCHER_M', gatt });
  }

  #char(id, gatt) {
    const need = async () => { await wait(this.delay); if (!gatt.connected) throw new Error('연결 끊김(모의)'); };
    return {
      readValue: async () => {
        await need();
        return new DataView(Uint8Array.from(id === '25ca' ? this.table : this.values[id]).buffer);
      },
      writeValueWithResponse: async (data) => {
        await need();
        const b = [...data];
        this.writes.push([id, b]);
        if (id === '15bb') { if (!(b[0] & 1)) this.values[id] = [b[0] >> 4]; }
        else if (id === '15ca') this.table.set(b[0] === 0 ? b.slice(2, 7) : [255, 255, 255, 255, 255], b[1] * 5);
        else if (id === '45ea') this.values[id] = b;
      },
    };
  }
}
