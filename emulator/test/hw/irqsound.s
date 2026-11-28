@ Pocket32 hardware test: IRQ handler + VBlankIntrWait (Thumb), DMA sound FIFO, LZ77.
@ Results in EWRAM: [0x02000000] frames, [0x02000004] LZ result (1 pass / 2 fail),
@                   [0x02000008] IRQ count, [0x0200000C] timer1 IRQ count
    .arm
    .section .text
    .global _start
_start:
    b main
    .fill 0x9c, 1, 0
    .ascii "HWTEST      "
    .ascii "PTST"
    .ascii "00"
    .byte 0x96, 0, 0
    .fill 7, 1, 0
    .byte 0, 0, 0, 0
main:
    ldr r0, =0x03007FFC
    ldr r1, =irq_handler
    str r1, [r0]
    mov r4, #0x04000000
    mov r0, #8                @ DISPSTAT: VBlank IRQ
    strh r0, [r4, #4]
    ldr r5, =0x04000200
    ldr r0, =0x0011           @ IE: VBlank + Timer1
    strh r0, [r5]
    mov r0, #1
    strh r0, [r5, #8]         @ IME

    mov r0, #0x80             @ master sound enable
    strh r0, [r4, #0x84]
    ldr r0, =0x0B04           @ DMA A 100%, L+R, timer 0, reset FIFO A
    strh r0, [r4, #0x82]
    ldr r0, =wave
    str r0, [r4, #0xBC]       @ DMA1SAD
    ldr r0, =0x040000A0
    str r0, [r4, #0xC0]       @ DMA1DAD
    ldr r0, =0xB6400000       @ enable|special|32-bit|repeat|dst fixed
    str r0, [r4, #0xC4]
    ldr r0, =0x0080FC00       @ timer0 16384 Hz
    str r0, [r4, #0x100]
    ldr r0, =0x00C40000       @ timer1 cascade + IRQ, reload 0 -> IRQ every 4 s
    ldr r0, =0x00C4FFC0       @ reload 0xFFC0: IRQ every 64 timer0 overflows
    str r0, [r4, #0x104]

    ldr r0, =lzdata
    ldr r1, =0x02010000
    swi 0x110000              @ LZ77UnCompWram
    ldr r0, =0x02010000
    ldr r1, =lzexpected
    ldr r2, =lzexpected_end
    mov r3, #1
cmp_loop:
    cmp r1, r2
    beq cmp_done
    ldrb r6, [r0], #1
    ldrb r7, [r1], #1
    cmp r6, r7
    movne r3, #2
    b cmp_loop
cmp_done:
    ldr r0, =0x02000004
    str r3, [r0]

    adr r0, thumb_loop + 1
    bx r0

irq_handler:
    ldr r0, =0x04000200
    ldrh r1, [r0, #2]
    ldrh r2, [r0]
    and r1, r1, r2
    strh r1, [r0, #2]
    ldr r0, =0x03007FF8
    ldrh r2, [r0]
    orr r2, r2, r1
    strh r2, [r0]
    ldr r0, =0x02000008
    ldr r2, [r0]
    add r2, r2, #1
    str r2, [r0]
    tst r1, #0x10
    ldrne r0, =0x0200000C
    ldrne r2, [r0]
    addne r2, r2, #1
    strne r2, [r0]
    bx lr
    .ltorg

    .thumb
    .align 2
thumb_loop:
    swi 5                     @ VBlankIntrWait
    ldr r0, =0x02000000
    ldr r1, [r0]
    add r1, #1
    str r1, [r0]
    b thumb_loop
    .ltorg

    .align 2
wave:
    .rept 1024
    .fill 16, 1, 0x60
    .fill 16, 1, 0xA0
    .endr
    .align 2
    .include "lzdata.inc"
    .align 2
