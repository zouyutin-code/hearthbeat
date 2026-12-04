#!/usr/bin/env python3
"""Pack src/app.dc.html into the bundled public/index.html.

public/index.html is a self-unpacking bundle: a loader script, a manifest of
embedded assets (React, the DC runtime, fonts) and the app template as a JSON
string. This script replaces only the template, so the app can be edited as
plain HTML in src/app.dc.html.

It also stamps the build (a short hash of the template) into the page as HB_BUILD and
writes it to public/version.json, so open copies of the app can tell a newer one is live.

Usage (from the project folder): python3 -I tools/build.py
"""
import hashlib
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src", "app.dc.html")
OUT = os.path.join(ROOT, "public", "index.html")

lines = open(OUT, encoding="utf-8").read().split("\n")
i = next(n for n, l in enumerate(lines) if '<script type="__bundler/template">' in l)
template = open(SRC, encoding="utf-8").read()
build = hashlib.sha256(template.encode("utf-8")).hexdigest()[:12]
template = template.replace("__HB_BUILD__", build)
lines[i + 1] = json.dumps(template, ensure_ascii=False).replace("</", "<\\u002F")
open(OUT, "w", encoding="utf-8").write("\n".join(lines))
open(os.path.join(ROOT, "public", "version.json"), "w", encoding="utf-8").write(json.dumps({"build": build}) + "\n")
print("built", os.path.relpath(OUT, ROOT), f"({len(template):,} chars of app template, build {build})")
