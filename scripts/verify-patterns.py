#!/usr/bin/env python3
"""Verify FLEngine byte-patch manifests: uniqueness, orig match, dry-run apply.

Usage:
  python scripts/verify-patterns.py patches/*.json [--file refs/FLEngine_x64.dll] [--apply-copy OUT]

Manifest: {flVersion, file, sha256, patches:[{id,kind,pattern,offsetFromMatch,orig,new,note}]}
pattern/orig/new are hex strings, '??' = wildcard nibble pair in pattern.
Exit codes: 0 all ok, 2 usage/format, 3 hash mismatch, 4 pattern not unique/not found, 5 orig mismatch.
"""
import argparse, hashlib, json, pathlib, re, sys

def hexbytes(s):
    s = s.replace(' ', '')
    out = []
    for i in range(0, len(s), 2):
        t = s[i:i+2]
        if len(t) != 2:
            raise ValueError('odd hex')
        out.append(t.lower())
    return out

def find_all(data, pat):
    rx = b''.join(b'.' if t == '??' else re.escape(bytes([int(t, 16)])) for t in pat)
    return [m.start() for m in re.finditer(rx, data, re.DOTALL)]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('manifests', nargs='+')
    ap.add_argument('--file')
    ap.add_argument('--apply-copy')
    a = ap.parse_args()
    ok = True
    for mf in a.manifests:
        man = json.loads(pathlib.Path(mf).read_text(encoding='utf-8'))
        file = a.file or man['file']
        data = pathlib.Path(file).read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        print(f'== {mf}  file={file}')
        print(f'   sha256 {digest} {"OK" if digest == man["sha256"] else "MISMATCH"}')
        if digest != man['sha256']:
            ok = False
        out = bytearray(data)
        for p in man.get('patches', []):
            if p.get('kind') != 'bytes':
                print(f'   ! {p["id"]}: unsupported kind {p.get("kind")}')
                ok = False
                continue
            pat = hexbytes(p['pattern']); orig = hexbytes(p['orig']); new = hexbytes(p['new'])
            hits = find_all(data, pat)
            uniq = len(hits) == 1
            print(f'   {p["id"]}: pattern {len(pat)}B unique={uniq} hits={len(hits)}')
            if not uniq:
                ok = False
                continue
            at = hits[0] + int(p.get('offsetFromMatch', 0))
            got = data[at:at + len(orig)]
            match = got.hex() == ''.join(orig)
            print(f'      at 0x{at:X} orig {"OK" if match else "MISMATCH got " + got.hex()}')
            if not match or len(orig) != len(new):
                ok = False
                continue
            if not (5 <= len(new) <= 15):
                print(f'      warn: patch length {len(new)} outside 5..15')
            out[at:at + len(new)] = bytes(int(t, 16) for t in new)
        if a.apply_copy:
            pathlib.Path(a.apply_copy).write_bytes(out)
            print(f'   wrote {a.apply_copy}')
    return 0 if ok else 4

if __name__ == '__main__':
    sys.exit(main())
