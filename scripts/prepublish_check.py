#!/usr/bin/env python3
"""Checks the tracked tree before it is published.

Reports: likely secrets, IP addresses that are not documentation ranges,
Cyrillic text in code comments, and AI-attribution or process notes.
Exit code 1 when something is found.

    python3 scripts/prepublish_check.py            # tracked files at HEAD
    python3 scripts/prepublish_check.py --history  # also every commit on every branch
"""
import os
import re
import subprocess
import sys

ROOT = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=True).stdout.strip()
os.chdir(ROOT)

SKIP = re.compile(r"(package-lock\.json|\.min\.js|/dist/|wallet-core\.js|\.pb\.go|\.pb\.gw\.go|\.png|\.jpg|\.svg|\.ico|\.woff2?|go\.sum|scripts/prepublish_check\.py)$|/dist/")
SECRETS = [
    ("private key block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("npm token", re.compile(r"\bnpm_[A-Za-z0-9]{30,}")),
    ("GitHub token", re.compile(r"\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})")),
    ("Telegram bot token", re.compile(r"\b[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}")),
    ("Stripe key", re.compile(r"\b(sk|rk)_live_[A-Za-z0-9]{10,}|\bwhsec_[A-Za-z0-9]{10,}")),
    ("AWS key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Anthropic/OpenAI key", re.compile(r"\bsk-(ant-)?[A-Za-z0-9_-]{40,}")),
    ("PyPI token", re.compile(r"\bpypi-[A-Za-z0-9_-]{30,}")),
    ("Slack token", re.compile(r"\bxox[abpr]-[A-Za-z0-9-]{10,}")),
    ("Google API key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("assigned secret", re.compile(r"(?i)\b(secret|password|passwd|api_?key|auth_?token|mnemonic)\b\s*[:=]\s*[\"'][A-Za-z0-9+/_=.-]{16,}[\"']")),
]
IP = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
IP_OK = re.compile(r"^(127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|1\.1\.1\.1|1\.2\.3\.4|8\.8\.8\.8|255\.|93\.184\.216\.34)")
CYR = re.compile("[\u0400-\u04FF]{2,}")  # a single letter is a deliberate homoglyph example
NOTES = re.compile(r"(?i)(co-authored-by|generated (with|by) (claude|ai|chatgpt)|written (with|by) (claude|ai)|claude\.ai/code|claude-session|project-thread|/mnt/project-files|decided by the project owner|security audit 20\d\d)")
SLASH = {".go", ".ts", ".js", ".mjs", ".cjs", ".swift", ".cs", ".proto", ".gd", ".java", ".kt", ".c", ".h", ".css", ".tsx", ".jsx"}
HASH = {".py", ".sh", ".yml", ".yaml", ".toml", ".cfg", ".conf", ".service"}


def comment_part(path, line):
    ext = os.path.splitext(path)[1]
    s = line.strip()
    if ext in SLASH:
        if s.startswith(("//", "/*", "*")):
            return s
        m = re.search(r"\s//\s(.*)$", line)
        return m.group(1) if m else ""
    if ext in HASH or os.path.basename(path) in ("Makefile", "Dockerfile"):
        i = line.find("#")
        return line[i:] if i >= 0 else ""
    if ext == ".html":
        return " ".join(re.findall(r"<!--(.*?)-->", line))
    return ""


def scan_text(name, path, text, out):
    for n, line in enumerate(text.split("\n"), 1):
        for label, rx in SECRETS:
            if rx.search(line):
                out.append(f"{name}:{n}: {label}")
        for ip in IP.findall(line):
            if not IP_OK.match(ip) and all(p == "0" or (not p.startswith("0") and int(p) <= 255) for p in ip.split(".")) and not re.search(r"\d\." + re.escape(ip), line):
                out.append(f"{name}:{n}: IP address {ip}")
        if NOTES.search(line):
            out.append(f"{name}:{n}: process/attribution note")
        c = comment_part(path, line)
        if c and CYR.search(c):
            out.append(f"{name}:{n}: Cyrillic in a comment")


def main():
    out = []
    for f in subprocess.run(["git", "ls-files"], capture_output=True, text=True).stdout.split("\n"):
        if not f or SKIP.search(f):
            continue
        try:
            text = open(f, encoding="utf-8").read()
        except (UnicodeDecodeError, FileNotFoundError, IsADirectoryError):
            continue
        scan_text(f, f, text, out)
    if "--history" in sys.argv:
        log = subprocess.run(["git", "log", "--all", "-p", "--no-color", "--format=commit %H%n%an <%ae>%n%B"],
                             capture_output=True, text=True, errors="replace").stdout
        commit = "?"
        for n, line in enumerate(log.split("\n"), 1):
            if line.startswith("commit "):
                commit = line[7:19]
            if line.startswith("+") or not line.startswith(("-", " ", "@", "diff", "index")):
                for label, rx in SECRETS:
                    if rx.search(line):
                        out.append(f"history {commit}: {label}")
        authors = sorted(set(subprocess.run(["git", "log", "--all", "--format=%an <%ae>"], capture_output=True, text=True).stdout.split("\n")) - {""})
        print("Authors in history:", *authors, sep="\n  ")
    for line in out:
        print(line)
    print(f"{len(out)} finding(s)")
    sys.exit(1 if out else 0)


if __name__ == "__main__":
    main()
