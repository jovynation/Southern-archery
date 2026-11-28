# GBA BIOS-compatible LZ77 (type 0x10) compressor used to build test data.
import sys
def compress(data):
    out = bytearray([0x10, len(data) & 0xff, (len(data) >> 8) & 0xff, (len(data) >> 16) & 0xff])
    i = 0
    while i < len(data):
        flag_pos = len(out); out.append(0); flags = 0
        for b in range(8):
            if i >= len(data): break
            best_len, best_disp = 0, 0
            for disp in range(2, min(i, 4096) + 1):   # disp >= 2 keeps it VRAM-safe
                l = 0
                while l < 18 and i + l < len(data) and data[i + l] == data[i - disp + l]: l += 1
                if l > best_len: best_len, best_disp = l, disp
            if best_len >= 3:
                flags |= 0x80 >> b
                d = best_disp - 1
                out += bytes([((best_len - 3) << 4) | (d >> 8), d & 0xff])
                i += best_len
            else:
                out.append(data[i]); i += 1
        out[flag_pos] = flags
    while len(out) % 4: out.append(0)
    return bytes(out)
data = (b"ABCABCABCABC hello hello hello GBA " * 6) + bytes(range(64)) + b"tail-end!!"
comp = compress(data)
def emit(name, b):
    print(f"{name}:")
    for k in range(0, len(b), 16):
        print("    .byte " + ",".join(str(x) for x in b[k:k+16]))
    print(f"{name}_end:")
emit("lzdata", comp); emit("lzexpected", data)
