"""Builds src-tauri/icons/icon.ico: the simplified note at 16-48 px, the detailed one at 64 and 256 px.
Each image is rendered at its own size (render.mjs), so nothing is shrunk from a large bitmap."""
import struct, sys
from pathlib import Path
here = Path(__file__).parent / 'png'
entries = [(16, 'frost-icon-small-16.png'), (24, 'frost-icon-small-24.png'), (32, 'frost-icon-small-32.png'),
           (48, 'frost-icon-small-48.png'), (64, 'frost-icon-64.png'), (256, 'frost-icon-256.png')]
blobs = [(s, (here / f).read_bytes()) for s, f in entries]
for s, b in blobs:
    assert b[:8] == b'\x89PNG\r\n\x1a\n' and struct.unpack('>II', b[16:24]) == (s, s), f'{s}: not a {s}x{s} PNG'
out = bytearray(struct.pack('<HHH', 0, 1, len(blobs)))
off = 6 + 16 * len(blobs)
for s, b in blobs:
    out += struct.pack('<BBBBHHII', s % 256, s % 256, 0, 0, 1, 32, len(b), off); off += len(b)
for _, b in blobs: out += b
Path(sys.argv[1]).write_bytes(out)
print('wrote', sys.argv[1], len(out), 'bytes,', [s for s, _ in blobs])
