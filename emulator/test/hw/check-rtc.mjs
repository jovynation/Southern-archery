// Drives the cartridge RTC through the same GPIO sequences the Pokémon
// Ruby/Sapphire/Emerald driver (siirtc.c) uses, and checks the results.
import { GBA } from '../../src/gba.js';

const gba = new GBA();
const rom = new Uint8Array(0x200);
rom[0xb2] = 0x96;
rom.set(new TextEncoder().encode('SIIRTC_V001'), 0x100);
gba.loadROM(rom);
const bus = gba.bus;
const DATA = 0x080000c4, DIR = 0x080000c6, RE = 0x080000c8;
const SCK = 1, SIO = 2, CS = 4;
const w = (a, v) => bus.write16(a, v);
const r = (a) => bus.read16(a);

function writeCommand(value) {
  for (let i = 0; i < 8; i++) {
    const t = (value >> (7 - i)) & 1;
    w(DATA, (t << 1) | CS); w(DATA, (t << 1) | CS); w(DATA, (t << 1) | CS);
    w(DATA, (t << 1) | CS | SCK);
  }
}
function writeData(value) {
  for (let i = 0; i < 8; i++) {
    const t = (value >> i) & 1;
    w(DATA, (t << 1) | CS); w(DATA, (t << 1) | CS); w(DATA, (t << 1) | CS);
    w(DATA, (t << 1) | CS | SCK);
  }
}
function readData() {
  let value = 0;
  for (let i = 0; i < 8; i++) {
    for (let k = 0; k < 5; k++) w(DATA, CS);
    w(DATA, CS | SCK);
    const t = (r(DATA) & SIO) >> 1;
    value = (value >> 1) | (t << 7);
  }
  return value;
}
function begin() { w(DATA, SCK); w(DATA, SCK | CS); w(DIR, 7); }
function end() { w(DATA, SCK); w(DATA, SCK); }

w(RE, 1);
// SiiRtcGetStatus
begin(); writeCommand(0x63); w(DIR, 5); const status = readData(); end();
// SiiRtcSetStatus (24-hour)
begin(); writeCommand(0x62); writeData(0x40); end();
begin(); writeCommand(0x63); w(DIR, 5); const status2 = readData(); end();
// SiiRtcGetDateTime
begin(); writeCommand(0x65); w(DIR, 5);
const dt = []; for (let i = 0; i < 7; i++) dt.push(readData());
end();
// SiiRtcGetTime
begin(); writeCommand(0x67); w(DIR, 5);
const tm = []; for (let i = 0; i < 3; i++) tm.push(readData());
end();

const fromBcd = (v) => (v >> 4) * 10 + (v & 15);
const now = new Date();
const checks = [
  ['status reads 24-hour, no power failure', status === 0x40, status.toString(16)],
  ['status write round-trips', status2 === 0x40, status2.toString(16)],
  ['year', fromBcd(dt[0]) === now.getFullYear() % 100, dt[0].toString(16)],
  ['month', fromBcd(dt[1]) === now.getMonth() + 1, dt[1].toString(16)],
  ['day', fromBcd(dt[2]) === now.getDate(), dt[2].toString(16)],
  ['weekday', dt[3] === now.getDay(), dt[3]],
  ['hour', fromBcd(dt[4] & 0x7f) === now.getHours(), dt[4].toString(16)],
  ['minute', Math.abs(fromBcd(dt[5]) - now.getMinutes()) <= 1, dt[5].toString(16)],
  ['time-only command matches', tm[0] === dt[4] && tm[1] === dt[5], tm.map((x) => x.toString(16)).join(':')],
];
let ok = true;
for (const [name, pass, val] of checks) { console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: ${val}`); ok &&= pass; }
process.exit(ok ? 0 : 1);
