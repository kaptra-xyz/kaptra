#!/usr/bin/env python3
"""Builds the Asset Store edition of the Unity package as a .unitypackage.

    python3 games/unity/assetstore/build.py [out.unitypackage]

Layout inside the project: Assets/Kaptra Game Currency/{Runtime,Samples/Clicker,Documentation}.
Import it into an empty Unity 2022.3+ project, then upload that folder with
Asset Store Publishing Tools (Tools > Asset Store > Uploader).
"""
import hashlib, io, os, sys, tarfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
UPM = os.path.join(HERE, "..", "com.kaptra.currency")
ROOT = "Assets/Kaptra Game Currency"

def guid(path):
    return hashlib.md5(("kaptra-assetstore/" + path).encode()).hexdigest()

def meta(kind, g):
    head = f"fileFormatVersion: 2\nguid: {g}\n"
    tail = "  externalObjects: {}\n  userData: \n  assetBundleName: \n  assetBundleVariant: \n"
    if kind == "dir": return head + "folderAsset: yes\nDefaultImporter:\n" + tail
    if kind == "cs": return head + "MonoImporter:\n  serializedVersion: 2\n  defaultReferences: []\n  executionOrder: 0\n  icon: {instanceID: 0}\n" + tail
    if kind == "asmdef": return head + "AssemblyDefinitionImporter:\n" + tail
    if kind == "scene": return head + "DefaultImporter:\n" + tail
    return head + "TextScriptImporter:\n" + tail

def read(p):
    with open(p, "rb") as f: return f.read()

files = {}  # unity path -> bytes
for name in sorted(os.listdir(os.path.join(UPM, "Runtime"))):
    if name.endswith((".cs", ".asmdef")):
        files[f"{ROOT}/Runtime/{name}"] = read(os.path.join(UPM, "Runtime", name))
sample = "KaptraClickerExample.cs"
files[f"{ROOT}/Samples/Clicker/{sample}"] = read(os.path.join(UPM, "Samples~", "Clicker", sample))
files[f"{ROOT}/Samples/Clicker/Kaptra.Currency.Samples.asmdef"] = b'{\n  "name": "Kaptra.Currency.Samples",\n  "references": ["Kaptra.Currency"],\n  "autoReferenced": false\n}\n'
script_guid = guid(f"{ROOT}/Samples/Clicker/{sample}")
files[f"{ROOT}/Samples/Clicker/Clicker.unity"] = read(os.path.join(HERE, "Clicker.unity.template")).replace(b"SCRIPT_GUID", script_guid.encode())
files[f"{ROOT}/Documentation/Kaptra Game Currency.md"] = read(os.path.join(HERE, "Documentation.md"))

dirs = set()
for p in files:
    parts = p.split("/")
    for i in range(2, len(parts)):
        dirs.add("/".join(parts[:i]))

out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "KaptraGameCurrency.unitypackage")
now = int(time.time())
def add(tar, name, data):
    ti = tarfile.TarInfo(name); ti.size = len(data); ti.mtime = now; ti.mode = 0o644
    tar.addfile(ti, io.BytesIO(data))
with tarfile.open(out, "w:gz") as tar:
    for d in sorted(dirs):
        g = guid(d)
        add(tar, f"{g}/asset.meta", meta("dir", g).encode())
        add(tar, f"{g}/pathname", d.encode())
    for p, data in sorted(files.items()):
        g = guid(p)
        kind = "cs" if p.endswith(".cs") else "asmdef" if p.endswith(".asmdef") else "scene" if p.endswith(".unity") else "text"
        add(tar, f"{g}/asset", data)
        add(tar, f"{g}/asset.meta", meta(kind, g).encode())
        add(tar, f"{g}/pathname", p.encode())
print(out)
for p in sorted(files): print("  " + p)
