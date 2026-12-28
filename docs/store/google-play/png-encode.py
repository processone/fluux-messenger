#!/usr/bin/env python3
"""Rewrites 8-bit PNGs in place as the colour type Google Play asks for, without changing pixels.

Usage: png-encode.py rgb  FILE...   screenshots and the feature graphic: 24-bit RGB, no alpha
       png-encode.py rgba FILE...   the app icon: 32-bit RGBA with a fully opaque alpha channel
Only the standard library is needed. Input must be non-interlaced 8-bit RGB or RGBA, as adb screencap
and rsvg-convert produce; anything else stops with an error instead of guessing.
"""
import struct
import sys
import zlib


def read(path):
    data = open(path, 'rb').read()
    pos, idat, header = 8, b'', None
    while pos < len(data):
        size, kind = struct.unpack('>I4s', data[pos:pos + 8])
        chunk = data[pos + 8:pos + 8 + size]
        if kind == b'IHDR':
            header = struct.unpack('>IIBBBBB', chunk)
        elif kind == b'IDAT':
            idat += chunk
        pos += 12 + size
    width, height, depth, colour, _, _, interlace = header
    if depth != 8 or colour not in (2, 6) or interlace:
        sys.exit(f'{path}: need non-interlaced 8-bit RGB or RGBA, got depth {depth}, type {colour}, interlace {interlace}')
    channels = 3 if colour == 2 else 4
    raw, stride, rows, previous, offset = zlib.decompress(idat), width * channels, [], bytearray(width * channels), 0
    for _ in range(height):
        method = raw[offset]
        line = bytearray(raw[offset + 1:offset + 1 + stride])
        offset += 1 + stride
        for i in range(stride):
            a = line[i - channels] if i >= channels else 0
            b = previous[i]
            c = previous[i - channels] if i >= channels else 0
            if method == 1:
                line[i] = (line[i] + a) & 255
            elif method == 2:
                line[i] = (line[i] + b) & 255
            elif method == 3:
                line[i] = (line[i] + ((a + b) >> 1)) & 255
            elif method == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(line)
        previous = line
    return width, height, channels, rows


def chunk(kind, body):
    return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))


def write(path, width, height, channels, rows, target):
    out = bytearray()
    for row in rows:
        out.append(0)
        for x in range(width):
            pixel = row[x * channels:x * channels + 3]
            alpha = row[x * channels + 3] if channels == 4 else 255
            if target == 'rgb' and alpha != 255:
                sys.exit(f'{path}: pixel {x} is not fully opaque, so dropping alpha would change the picture')
            out += pixel + (b'\xff' if target == 'rgba' else b'')
    colour = 2 if target == 'rgb' else 6
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, colour, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(out), 9)) + chunk(b'IEND', b'')
    open(path, 'wb').write(png)


if __name__ == '__main__':
    if len(sys.argv) < 3 or sys.argv[1] not in ('rgb', 'rgba'):
        sys.exit(__doc__)
    for path in sys.argv[2:]:
        write(path, *read(path)[:2], *read(path)[2:], sys.argv[1])
