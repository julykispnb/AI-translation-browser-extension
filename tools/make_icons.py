#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成扩展图标：渐变圆角方块 + 白色 "A" 字形（纯标准库，无需 Pillow）。"""
import math
import os
import struct
import zlib

SS = 4  # 超采样倍数


def lerp(a, b, t):
    return a + (b - a) * t


def hex2rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def seg_dist(px, py, x1, y1, x2, y2):
    dx, dy = x2 - x1, y2 - y1
    l2 = dx * dx + dy * dy
    if l2 == 0:
        return math.hypot(px - x1, py - y1)
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / l2))
    return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))


def rounded_rect_alpha(x, y, w, h, r):
    """点 (x,y) 在圆角矩形内的覆盖率（含 1px 抗锯齿）。"""
    cx = min(max(x, r), w - r)
    cy = min(max(y, r), h - r)
    d = math.hypot(x - cx, y - cy)
    return max(0.0, min(1.0, r - d + 0.5)) if (x < r or x > w - r or y < r or y > h - r) else 1.0


def render(size):
    W = size * SS
    c1 = hex2rgb("#4C7CF7")
    c2 = hex2rgb("#8A5CF6")
    radius = W * 0.23

    # RGBA float buffer
    buf = [[[0.0, 0.0, 0.0, 0.0] for _ in range(W)] for _ in range(W)]

    for y in range(W):
        t = y / (W - 1)
        r = lerp(c1[0], c2[0], t) / 255.0
        g = lerp(c1[1], c2[1], t) / 255.0
        b = lerp(c1[2], c2[2], t) / 255.0
        for x in range(W):
            a = rounded_rect_alpha(x + 0.5, y + 0.5, W, W, radius)
            if a > 0:
                buf[y][x] = [r, g, b, a]

    # 白色 "A"：两斜笔 + 横笔（圆头）
    hw = W * 0.062          # 半笔宽
    apex = (W * 0.50, W * 0.17)
    lfoot = (W * 0.235, W * 0.825)
    rfoot = (W * 0.765, W * 0.825)
    bar = ((W * 0.325, W * 0.635), (W * 0.675, W * 0.635))
    strokes = [(apex, lfoot), (apex, rfoot), bar]

    for y in range(W):
        row = buf[y]
        for x in range(W):
            px, py = x + 0.5, y + 0.5
            best = 1e9
            for (x1, y1), (x2, y2) in strokes:
                d = seg_dist(px, py, x1, y1, x2, y2)
                if d < best:
                    best = d
            cov = max(0.0, min(1.0, hw - best + 0.5))
            if cov > 0:
                dst = row[x]
                a = cov
                na = a + dst[3] * (1 - a)
                if na > 0:
                    dst[0] = (1.0 * a + dst[0] * dst[3] * (1 - a)) / na
                    dst[1] = (1.0 * a + dst[1] * dst[3] * (1 - a)) / na
                    dst[2] = (1.0 * a + dst[2] * dst[3] * (1 - a)) / na
                dst[3] = na

    # 下采样
    out = bytearray()
    for y in range(size):
        out.append(0)  # filter type 0
        for x in range(size):
            ar = ag = ab = aa = 0.0
            for dy in range(SS):
                for dx in range(SS):
                    p = buf[y * SS + dy][x * SS + dx]
                    a = p[3]
                    ar += p[0] * a
                    ag += p[1] * a
                    ab += p[2] * a
                    aa += a
            n = SS * SS
            if aa > 0:
                ar, ag, ab = ar / aa, ag / aa, ab / aa
            else:
                ar = ag = ab = 0.0
            aa /= n
            out += bytes([
                int(round(max(0, min(1, ar)) * 255)),
                int(round(max(0, min(1, ag)) * 255)),
                int(round(max(0, min(1, ab)) * 255)),
                int(round(max(0, min(1, aa)) * 255)),
            ])
    return bytes(out)


def write_png(path, size, raw):
    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
           + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)


if __name__ == "__main__":
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(root, "icons")
    os.makedirs(out_dir, exist_ok=True)
    for s in (16, 32, 48, 128):
        write_png(os.path.join(out_dir, f"icon{s}.png"), s, render(s))
        print("wrote", f"icons/icon{s}.png")
