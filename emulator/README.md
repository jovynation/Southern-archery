# Pocket32

A Game Boy Advance emulator that runs in the browser. You load a ROM from your
own device; it is never uploaded anywhere. No BIOS file is needed.

## Use it

Open `dist/index.html` in a browser (or host it anywhere as a static file) and
choose **Load ROM**. `.gba` files and `.zip` files containing one both work.

| Control      | Keyboard        | Touch / gamepad                  |
|--------------|-----------------|----------------------------------|
| D-pad        | Arrow keys      | On-screen pad / D-pad, left stick |
| A / B        | X / Z           | On-screen A, B / east, south     |
| L / R        | A / S           | On-screen L, R / bumpers         |
| Start        | Enter           | On-screen Start / Start          |
| Select       | Backspace       | On-screen Select / Back          |
| Fast-forward | hold Space      | ⏩ button / right trigger         |
| Pause        | P               | Pause button                     |

**Saves.** In-game saves are written to the browser's IndexedDB (with a
localStorage copy) about a second after the game saves. Use **Menu → Export
save** to download a `.zip` holding a standard `.sav` file, which other
emulators (mGBA, etc.) can read; **Import save** accepts `.sav` or `.zip`.

**Save states and resume.** **Menu → Save state / Load state** keeps one
snapshot per game. A resume point is also stored automatically every 30 seconds
and whenever the page is hidden, and offered the next time the game loads.
Loading a state never overwrites your in-game save.

## Bag editor (Pokémon)

**Menu → Edit bag** opens an editor for the bag, the PC item storage and money
in the English versions of Pokémon Ruby, Sapphire, Emerald, FireRed and
LeafGreen. You can change any item's quantity, add items, remove items, and set
your money. The game pauses while the editor is open.

- Edits go straight into the game's memory. Save in the game afterwards to keep
  them. If the game's own bag screen is open, close and reopen it to see a change.
- Quantities are capped at the game's limits: 99 per bag slot (999 for berries)
  in Ruby, Sapphire and Emerald, 999 in FireRed and LeafGreen, 999 in the PC,
  and 1 for key items. Money tops out at ₽999,999.
- Item names, pockets and prices are read from the ROM's own item table, and
  the save layouts and quantity encryption come from the pret decompilations.
- Tested in Emerald: edited items and money appear in the in-game Bag and on
  the Trainer Card. FireRed/LeafGreen and Ruby/Sapphire use layouts verified
  against the decompilations but haven't been run with a real cartridge. If the
  bag in memory doesn't look valid, the editor shows nothing rather than
  writing anything.

## What is emulated

- **CPU**: ARM7TDMI interpreter, ARM and Thumb, including banked modes and the
  ARMv4 edge cases (empty register lists, unaligned loads, base write-back).
- **Graphics**: scanline renderer for modes 0–5, affine backgrounds, regular
  and affine sprites, windows (including the object window), alpha blending,
  brightness effects and mosaic.
- **Sound**: both square channels (with sweep), the wave channel, noise, and
  the two DMA sound FIFOs driven by timers 0/1.
- **System**: DMA (immediate, VBlank, HBlank, sound FIFO), four timers with
  cascade, interrupts, halt, wait-state timing, keypad interrupt, and a serial
  port that behaves like an unplugged link cable.
- **BIOS**: high-level emulation of the BIOS calls, including IntrWait,
  division, square root, arctangent, CpuSet, affine setup, and the LZ77,
  Huffman, RLE and diff decompressors.
- **Cartridge**: SRAM, Flash 64 KB, Flash 128 KB (bank switching), EEPROM, and
  the Seiko S-3511 real-time clock used by Pokémon Ruby, Sapphire and Emerald.
  The save type is detected from the library strings inside the ROM.

Not emulated: link cable and wireless adapter play, the GB Player rumble, solar
and tilt sensors, cycle-exact prefetch timing, and self-modifying code inside
the CPU pipeline. The Classic NES Series ports depend on that last one.

## Develop

```sh
npm run build                     # bundles to dist/ (uses esbuild via npx)
npm test                          # in-repo hardware tests
GBA_TESTS_DIR=../gba-tests npm test   # also run github.com/jsmolka/gba-tests
node test/run.mjs game.gba 600 shot.png --keys=300:START:5   # headless run + screenshot
```

`npm test` builds `test/hw/irqsound.gba` from assembly when `python3` and
`binutils-arm-none-eabi` are installed. That ROM checks interrupts,
`VBlankIntrWait`, LZ77 decompression and DMA-fed FIFO audio. The other checks
are the real-time clock, driven with the GPIO sequences Pokémon's clock driver
uses, save-state round trips, and the bag editor on a synthetic Emerald-shaped
cartridge.

Results at the time of writing: all of jsmolka's arm, thumb, memory, bios and
save suites pass, as do the 50,000 randomized FuzzARM tests and every
ARMWrestler page.

Pokémon Emerald (USA/Europe) was played headlessly from power-on through the
intro, naming, the moving truck, Littleroot Town, setting the wall clock (RTC),
meeting the rival, Route 101, choosing a starter, the first battle and
Professor Birch's lab. An in-game save was written to flash, and after a cold
boot from that save file, Continue resumed the game.

### Playing a game from a script

`test/drive.mjs` runs a game headlessly from a list of steps, which is handy for
reproducing a bug report:

```sh
node test/drive.mjs game.gba out/ "wait 700; START 300; A*4 60; shot title; hold UP 32; state s1"
node test/drive.mjs game.gba out/ "talk; pos here; shot after" --load=out/s1.state
```

`shot` writes a PNG, `state` a save state, and `battery` the save memory. `pos`
and `talk` read Pokémon Emerald's RAM: `pos` prints the player's map position
and `talk` presses A until the current cutscene ends.

### Performance

Emerald waits for VBlank in a busy loop instead of halting, so the CPU detects
idle loops: a short backward branch whose body made no stores, read no timer
counters, and left every register unchanged jumps straight to the next hardware
event. Headless, Emerald's overworld runs at about 400 fps on a server core;
the browser page holds a steady 60 fps.

### Layout

```
src/cpu.js      ARM7TDMI interpreter
src/bus.js      memory map and access timing
src/gba.js      I/O registers, interrupts, scheduler
src/ppu.js      graphics
src/apu.js      sound
src/dma.js      DMA channels
src/timers.js   timers
src/cart.js     save chips and real-time clock
src/hle.js      BIOS replacement
src/state.js    save states
src/pokemon.js  bag, PC item and money editor for Gen 3 Pokémon
web/            page template, input, audio output, storage
```
