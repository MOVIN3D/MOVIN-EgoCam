#!/usr/bin/env python3
"""Put the built viewer into the official Electron app for macOS and write it as a zip, without a Mac.

    npx vite build                      (VITE_HANDS=0 to leave the hand panel out)
    python tools/build_mac_zip.py <electron-vX-darwin-arm64.zip> <out.zip>

electron-builder refuses to build for macOS anywhere but on macOS. The app itself is only files, though: the
Electron zip is copied entry by entry (so the symbolic links inside its frameworks survive, which unpacking
on Windows would break), the app's files go under Contents/Resources/app, and Info.plist gets the name,
identifier, version and icon.

The result is NOT signed. Changing Info.plist breaks the ad-hoc signature Electron ships with, and Apple
Silicon runs nothing without one, so whoever receives the zip signs it on their Mac once:

    xattr -cr "MOVIN + EgoCam.app"
    codesign --force --deep --sign - "MOVIN + EgoCam.app"

Needs Pillow (for the .icns).
"""
import io
import json
import os
import plistlib
import sys
import time
import zipfile

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = 'MOVIN + EgoCam.app'
SRC_APP = 'Electron.app/'


def entry(name, mode=0o100644):
    zi = zipfile.ZipInfo(name, time.localtime()[:6])
    zi.create_system = 3  # unix: the mode below is kept when unpacked on a Mac
    zi.external_attr = mode << 16
    zi.compress_type = zipfile.ZIP_DEFLATED
    return zi


def main():
    src, out = sys.argv[1], sys.argv[2]
    pkg = json.load(open(os.path.join(ROOT, 'package.json'), encoding='utf-8'))
    if not os.path.exists(os.path.join(ROOT, 'dist', 'index.html')):
        sys.exit('dist/ is missing: run "npx vite build" first')
    links = files = 0
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zout:
        for zi in zin.infolist():
            if not zi.filename.startswith(SRC_APP):
                continue  # licence and version files beside the app
            rel = zi.filename[len(SRC_APP):]
            if rel == 'Contents/Resources/default_app.asar':
                continue  # Electron's placeholder app; ours goes in Resources/app
            data = zin.read(zi)
            if rel == 'Contents/Info.plist':
                p = plistlib.loads(data)
                p['CFBundleName'] = p['CFBundleDisplayName'] = pkg['build']['productName']
                p['CFBundleIdentifier'] = pkg['build']['appId']
                p['CFBundleShortVersionString'] = p['CFBundleVersion'] = pkg['version']
                p['CFBundleIconFile'] = 'icon.icns'
                data = plistlib.dumps(p)
            new = zipfile.ZipInfo(APP + '/' + rel, zi.date_time)
            new.create_system, new.external_attr = 3, zi.external_attr
            is_link = (zi.external_attr >> 16) & 0o170000 == 0o120000
            new.compress_type = zipfile.ZIP_STORED if is_link or zi.is_dir() else zipfile.ZIP_DEFLATED
            zout.writestr(new, data)
            links += is_link
            files += 1
        # the icon
        buf = io.BytesIO()
        Image.open(os.path.join(ROOT, 'build', 'icon.png')).convert('RGBA').save(buf, format='ICNS')
        zout.writestr(entry(f'{APP}/Contents/Resources/icon.icns'), buf.getvalue())
        # the app: what the Windows build packs too (package.json "build.files")
        app = f'{APP}/Contents/Resources/app'
        zout.writestr(entry(f'{app}/package.json'), json.dumps({k: pkg[k] for k in ('name', 'version', 'main') if k in pkg}, indent=2))
        added = 0
        for top in ('electron', 'dist'):
            for folder, _, names in os.walk(os.path.join(ROOT, top)):
                for n in names:
                    path = os.path.join(folder, n)
                    rel = os.path.relpath(path, ROOT).replace(os.sep, '/')
                    with open(path, 'rb') as f:
                        zout.writestr(entry(f'{app}/{rel}'), f.read())
                    added += 1
    print(f'{out}: {files} Electron entries ({links} symbolic links kept), {added} app files, {os.path.getsize(out) / 1e6:.1f} MB')


if __name__ == '__main__':
    main()
