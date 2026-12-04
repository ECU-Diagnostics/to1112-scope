#!/usr/bin/env python3
"""Print the 8x16 ASCII font (32..126) as Lua hex-string lines for daemon/ui.lua.
Source: kbd default8x16.psfu (VGA font). Usage: gen_font.py [psf.gz]"""
import gzip, struct, sys
p = sys.argv[1] if len(sys.argv) > 1 else '/usr/share/kbd/consolefonts/default8x16.psfu.gz'
d = gzip.open(p).read()
magic, ver, hs, flags, n, cs, h, w = struct.unpack('<8I', d[:32])
assert magic == 0x864ab572 and w == 8 and h == 16
g = [d[hs + i * cs: hs + (i + 1) * cs] for i in range(n)]
rows = []
for c in range(32, 127, 8):
    rows.append('"' + ''.join(g[x].hex() if x < 127 else '00' * 16 for x in range(c, c + 8)) + '"')
print('local FONTHEX = {')
print(',\n'.join('  ' + r for r in rows) + ',')
print('}')
if '-v' in sys.argv:
    for r in g[ord('A')]:
        print(format(r, '08b').replace('0', '.').replace('1', '#'))
