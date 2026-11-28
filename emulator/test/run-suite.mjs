// npm test: builds and runs the in-repo hardware tests. If GBA_TESTS_DIR points
// at a checkout of github.com/jsmolka/gba-tests, those ROMs are run as well.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runRom } from './run.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const hw = path.join(here, 'hw');
let failed = 0;

const rom = path.join(hw, 'irqsound.gba');
if (!fs.existsSync(rom)) {
  try {
    execFileSync('python3', ['lz77.py'], { cwd: hw, stdio: ['ignore', fs.openSync(path.join(hw, 'lzdata.inc'), 'w'), 'inherit'] });
    execFileSync('arm-none-eabi-as', ['-mcpu=arm7tdmi', '-o', 'irqsound.o', 'irqsound.s'], { cwd: hw });
    execFileSync('arm-none-eabi-ld', ['-Ttext=0x08000000', '-o', 'irqsound.elf', 'irqsound.o'], { cwd: hw });
    execFileSync('arm-none-eabi-objcopy', ['-O', 'binary', 'irqsound.elf', 'irqsound.gba'], { cwd: hw });
    fs.rmSync(path.join(hw, 'irqsound.o')); fs.rmSync(path.join(hw, 'irqsound.elf'));
  } catch {
    console.log('SKIP  irqsound.gba (needs python3 and binutils-arm-none-eabi)');
  }
}

const checks = ['check-rtc.mjs', 'check-bag.mjs'];
if (fs.existsSync(rom)) checks.unshift('check-irqsound.mjs', 'check-state.mjs');
for (const c of checks) {
  console.log(`\n# ${c}`);
  const r = spawnSync(process.execPath, [path.join(hw, c)], { stdio: 'inherit' });
  if (r.status !== 0) failed++;
}

const dir = process.env.GBA_TESTS_DIR;
if (dir) {
  console.log('\n# jsmolka/gba-tests (r12 holds the first failing test, 0 = all passed)');
  for (const t of ['arm/arm', 'thumb/thumb', 'memory/memory', 'bios/bios', 'save/sram', 'save/flash64', 'save/flash128', 'save/none']) {
    const file = path.join(dir, `${t}.gba`);
    if (!fs.existsSync(file)) continue;
    const { gba } = runRom(file, 120, { quiet: true });
    const r12 = gba.cpu.r[12];
    console.log(`${r12 === 0 ? 'PASS' : 'FAIL'}  ${t}${r12 ? ` (test ${r12})` : ''}`);
    if (r12 !== 0) failed++;
  }
}

console.log(failed ? `\n${failed} test group(s) failed` : '\nAll tests passed');
process.exit(failed ? 1 : 0);
