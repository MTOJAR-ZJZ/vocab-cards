# -*- coding: utf-8 -*-
"""把 src/notes/<词表>.txt 的词条文案合并回 src/seed/<词表>.json。

notes 行格式（例句可 1~3 组，总段数 = 2 + 2k，即 4 / 6 / 8 段）：
单词|||词性与主要含义|||例句英文|||例句中文翻译|||例句英文|||例句中文翻译
"""
import glob
import io
import json
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
SEED_DIR = os.path.join(ROOT, "seed")
NOTES_DIR = os.path.join(ROOT, "notes")


def load_notes(path):
    notes = {}
    with io.open(path, encoding="utf-8") as f:
        for ln, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            parts = line.split("|||")
            n = len(parts)
            if n < 4 or n % 2 != 0:
                raise SystemExit("格式错误 %s:%d 共 %d 段（应为 4/6/8 段）：%s" % (
                    os.path.basename(path), ln, n, parts[0][:40]))
            term = parts[0].strip()
            segs = [p.strip() for p in parts[1:]]
            if not all(segs):
                raise SystemExit("空段落 %s:%d %s" % (os.path.basename(path), ln, term))
            if "|||" in "".join(segs):
                raise SystemExit("内容含分隔符 %s:%d %s" % (os.path.basename(path), ln, term))
            notes[term] = "\n".join(segs)
    return notes


total_cards = 0
total_hit = 0
for spath in sorted(glob.glob(os.path.join(SEED_DIR, "*.json"))):
    name = os.path.basename(spath)
    npath = os.path.join(NOTES_DIR, name.replace(".json", ".txt"))
    if not os.path.exists(npath):
        print("[skip]", name, "无对应 notes")
        continue
    notes = load_notes(npath)
    data = json.load(io.open(spath, encoding="utf-8"))
    used = set()
    miss = []
    for sub in data["subs"]:
        new_cards = []
        for term, old_note in sub["cards"]:
            total_cards += 1
            if term in notes:
                new_cards.append([term, notes[term]])
                used.add(term)
                total_hit += 1
            else:
                new_cards.append([term, old_note])
                miss.append(term)
        sub["cards"] = new_cards
    unused = [t for t in notes if t not in used]
    json.dump(data, io.open(spath, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("[ok]", name, "cards", sum(len(s["cards"]) for s in data["subs"]), "notes", len(notes),
          "miss", len(miss), "unused", len(unused))
    if miss:
        print("   未匹配:", "、".join(miss[:8]))
    if unused:
        print("   多余:", "、".join(unused[:8]))

print("TOTAL cards=%d updated=%d" % (total_cards, total_hit))
