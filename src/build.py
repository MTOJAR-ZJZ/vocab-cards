#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 src/seed/*.json 注入 src/template.html，生成可直接打开的单文件 index.html。

batch 规则（与 template.html 的 buildInitialState / mergeSeedUpgrade 对应）：
- 高频词汇 / 中频词汇：全部进主库（batch 1，初始 L3 待学）
- 低频词汇：全部进待补充池（batch 2，刷新词库时按分组轮流补充）
"""
import glob
import json
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
SEED_DIR = os.path.join(ROOT, "seed")
TEMPLATE = os.path.join(ROOT, "template.html")
OUTPUT = os.path.join(os.path.dirname(ROOT), "index.html")
PENDING_DOMAINS = {"低频词汇"}  # 这些词表整体进待补充池

domains = []
for path in sorted(glob.glob(os.path.join(SEED_DIR, "*.json"))):
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    subs = []
    for sub in data["subs"]:
        cards = []
        for pair in sub["cards"]:
            term, note = pair[0].strip(), pair[1].strip()
            batch = 2 if data["name"] in PENDING_DOMAINS else 1
            cards.append({"term": term, "note": note, "batch": batch})
        subs.append({"name": sub["name"], "cards": cards})
    domains.append({"name": data["name"], "subs": subs})

with open(TEMPLATE, "r", encoding="utf-8") as f:
    html = f.read()

seed_json = json.dumps(domains, ensure_ascii=False, separators=(",", ":"))
placeholder = "/*__SEED_JSON__*/[]"
if placeholder not in html:
    raise SystemExit("template.html 中找不到种子占位符")
html = html.replace(placeholder, seed_json, 1)

with open(OUTPUT, "w", encoding="utf-8") as f:
    f.write(html)

# 若仓库含 Cloudflare 部署目录 public/，同步输出一份保证线上产物一致
PUBLIC_OUT = os.path.join(os.path.dirname(ROOT), "public", "index.html")
if os.path.isdir(os.path.dirname(PUBLIC_OUT)):
    with open(PUBLIC_OUT, "w", encoding="utf-8") as f:
        f.write(html)

sub_count = sum(len(d["subs"]) for d in domains)
card_count = sum(len(s["cards"]) for d in domains for s in d["subs"])
main_count = sum(1 for d in domains for s in d["subs"] for c in s["cards"] if c["batch"] == 1)
print("built", OUTPUT)
print("domains=%d subs=%d cards=%d main=%d pending=%d" % (
    len(domains), sub_count, card_count, main_count, card_count - main_count))
