#!/usr/bin/env python3
"""Lay out and zip the Windows 7 archive. Usage: pack.py SRC PKG OUT.zip

SRC is this folder. PKG already holds web/, server/, bin32/, bin64/, firefox32/, firefox64/ and driver/zadig-2.9.exe.
.bat files go out in CP866 with CRLF, README in UTF-8 with a BOM: Win7 cmd and Notepad read them that way.
"""
import os, shutil, sys, zipfile

SRC, PKG, OUT = sys.argv[1:4]
DROP = ('updater.exe', 'updater.ini', 'update-settings.ini', 'maintenanceservice.exe', 'maintenanceservice_installer.exe',
        'crashreporter.exe', 'pingsender.exe', 'minidump-analyzer.exe')


def text(name):
    with open(os.path.join(SRC, name), encoding='utf-8') as f:
        return f.read()


for b in ('START.bat', 'DIAG.bat'):
    with open(os.path.join(PKG, b), 'wb') as f:
        f.write(text(b).replace('\n', '\r\n').encode('cp866'))
with open(os.path.join(PKG, 'README.txt'), 'wb') as f:
    f.write(b'\xef\xbb\xbf' + text('README.txt').replace('\n', '\r\n').encode('utf-8'))
os.makedirs(os.path.join(PKG, 'profile'), exist_ok=True)
shutil.copy(os.path.join(SRC, 'user.js'), os.path.join(PKG, 'profile'))
shutil.copy(os.path.join(SRC, 'zadig.ini'), os.path.join(PKG, 'driver'))
for ff in ('firefox32', 'firefox64'):
    d = os.path.join(PKG, ff)
    for n in DROP:
        p = os.path.join(d, n)
        if os.path.exists(p):
            os.remove(p)
    os.makedirs(os.path.join(d, 'distribution'), exist_ok=True)
    shutil.copy(os.path.join(SRC, 'policies.json'), os.path.join(d, 'distribution'))

n = 0
with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for d, ds, fs in os.walk(PKG):
        ds.sort()
        for f in sorted(fs):
            if f in ('stop.flag', 'scoped.log', 'diag.txt') or f.endswith('.test.js'):
                continue
            p = os.path.join(d, f)
            z.write(p, os.path.join('TO1112-Win7', os.path.relpath(p, PKG)))
            n += 1
print(n, 'files', os.path.getsize(OUT) >> 20, 'MB')
