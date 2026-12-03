#!/usr/bin/env python3
"""Verify the actual PE icon group against the expected ICO before release.

Reads numeric RT_GROUP_ICON (14) and referenced RT_ICON (3) from an EXE
without executing it. Compare dimensions and payloads, not PE resource IDs.
"""
import argparse
import struct
from pathlib import Path


def ico_frames(data):
    reserved, kind, length = struct.unpack_from('<HHH', data)
    if (reserved, kind) != (0, 1) or not length:
        raise ValueError('Not an ICO')
    frames = {}
    for idx in range(length):
        w, h, _, _, _, depth, size, offset = struct.unpack_from('<BBBBHHII', data, 6 + idx * 16)
        frames[(w or 256, h or 256, depth)] = data[offset:offset + size]
    return frames


def pe_groups(data):
    pe = struct.unpack_from('<I', data, 0x3c)[0]
    if data[:2] != b'MZ' or data[pe:pe + 4] != b'PE\0\0':
        raise ValueError('Not a PE image')
    sections = struct.unpack_from('<H', data, pe + 6)[0]
    optional_size = struct.unpack_from('<H', data, pe + 20)[0]
    opt = pe + 24
    magic = struct.unpack_from('<H', data, opt)[0]
    if magic not in (0x10b, 0x20b):
        raise ValueError('Unknown PE optional header')
    resources, _ = struct.unpack_from('<II', data, opt + (96 if magic == 0x10b else 112) + 16)
    mappings = [struct.unpack_from('<IIII', data, opt + optional_size + 40 * i + 8) for i in range(sections)]

    def offset(rva):
        for virtual, address, span, physical in mappings:
            if address <= rva < address + max(virtual, span):
                return physical + rva - address
        raise ValueError(f'Unmapped RVA {rva:#x}')

    base = offset(resources)

    def entries(node):
        named, ids = struct.unpack_from('<HH', data, base + node + 12)
        return dict(struct.unpack_from('<II', data, base + node + 16 + i * 8) for i in range(named + ids))

    def payloads(kind):
        node = entries(0)[kind] & 0x7fff_ffff
        for item, langs in entries(node).items():
            for lang, entry in entries(langs & 0x7fff_ffff).items():
                rva, size = struct.unpack_from('<II', data, base + entry)
                pos = offset(rva)
                yield (item, lang), data[pos:pos + size]

    icons = dict(payloads(3))
    for (group, lang), body in payloads(14):
        reserved, kind, length = struct.unpack_from('<HHH', body)
        if (reserved, kind) != (0, 1):
            raise ValueError('Invalid RT_GROUP_ICON')
        frames = {}
        for idx in range(length):
            w, h, _, _, _, depth, size, icon_id = struct.unpack_from('<BBBBHHIH', body, 6 + idx * 14)
            bits = icons.get((icon_id, lang)) or next(v for (i, _), v in icons.items() if i == icon_id)
            if len(bits) != size:
                raise ValueError('RT_ICON byte length differs from group')
            frames[(w or 256, h or 256, depth)] = bits
        yield group, lang, frames


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('exe', type=Path)
    parser.add_argument('expected', type=Path, nargs='?')
    args = parser.parse_args()
    groups = list(pe_groups(args.exe.read_bytes()))
    for group, lang, frames in groups:
        print(f'{args.exe.name} group {group} lang {lang:#x}: ' + ', '.join(f'{w}x{h}/{depth}' for w, h, depth in sorted(frames)))
    if args.expected:
        expected = ico_frames(args.expected.read_bytes())
        if not groups:
            raise SystemExit(f'{args.exe.name}: no PE icon groups')
        primary = groups[0][0]
        for group, lang, frames in groups:
            if group == primary and frames != expected:
                raise SystemExit(f'{args.exe.name}: group {group} lang {lang:#x} does not match {args.expected}')
        print(f'{args.exe.name}: verified {len(expected)} matching PE icon frames in all primary-group languages')


if __name__ == '__main__':
    main()
