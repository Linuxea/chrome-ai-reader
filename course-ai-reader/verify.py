#!/usr/bin/env python3
"""Validate the generated course modules."""
import json
import os
import re
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
MODS = os.path.join(BASE, "modules")

TAGS = ["section", "div", "button", "p", "h1", "h2", "h3", "h4", "pre", "code", "span", "ul", "li"]
ALLOWED_ONCLICK = {
    "selectOption", "checkQuiz", "resetQuiz", "checkDnD", "resetDnD",
    "checkBugLine", "showLayer", "showArchDesc",
}

problems = []
summary = []

for fn in sorted(os.listdir(MODS)):
    if not fn.endswith(".html"):
        continue
    path = os.path.join(MODS, fn)
    s = open(path, encoding="utf-8").read()

    # 1. tag balance
    for t in TAGS:
        o = len(re.findall(r"<" + t + r"[\s>]", s))
        c = len(re.findall(r"</" + t + r">", s))
        if o != c:
            problems.append(f"{fn}: UNBALANCED <{t}> open={o} close={c}")

    # 2. no script/style
    for bad in ("<script", "<style"):
        if bad in s:
            problems.append(f"{fn}: contains {bad}")

    # 3. exactly one section root with the right id
    ids = re.findall(r'<section class="module" id="(module-\d+)"', s)
    if len(ids) != 1:
        problems.append(f"{fn}: expected 1 module section, found {len(ids)}")
    m = re.search(r"module-(\d+)", fn)
    if m and ids and ids[0] != f"module-{m.group(1)}":
        problems.append(f"{fn}: section id {ids[0]} does not match filename")

    # 4. data-steps JSON parses
    for raw in re.findall(r"data-steps='([^']*)'", s):
        txt = raw.replace("&apos;", "'").replace("&quot;", '"')
        try:
            steps = json.loads(txt)
        except Exception as e:
            problems.append(f"{fn}: BAD data-steps JSON: {e}")
            continue
        for st in steps:
            for k in ("highlight", "label", "from", "to"):
                if k in st and isinstance(st[k], str) and "'" in st[k]:
                    problems.append(f"{fn}: apostrophe in data-steps {k}: {st[k]!r}")

    # 5. onclick targets exist in main.js
    for fn_name in re.findall(r"onclick=\"([A-Za-z_$][\w$]*)\s*\(", s):
        if fn_name not in ALLOWED_ONCLICK:
            problems.append(f"{fn}: onclick calls unknown function {fn_name}")

    # 6. quiz blocks have the required data attributes
    for blk in re.findall(r'<div class="quiz-question-block"([^>]*)>', s):
        if "data-correct=" not in blk:
            problems.append(f"{fn}: quiz block missing data-correct")
        if "data-explanation-right=" not in blk:
            problems.append(f"{fn}: quiz block missing data-explanation-right")
        if "data-explanation-wrong=" not in blk:
            problems.append(f"{fn}: quiz block missing data-explanation-wrong")

    # 7. counts
    counts = {
        "screens": len(re.findall(r'class="[^"]*\bscreen\b', s)),
        "translation": len(re.findall(r'class="[^"]*\btranslation-block\b', s)),
        "quiz-q": len(re.findall(r'class="[^"]*\bquiz-question-block\b', s)),
        "chat": len(re.findall(r'class="[^"]*\bchat-window\b', s)),
        "flow": len(re.findall(r'class="[^"]*\bflow-animation\b', s)),
        "arch": len(re.findall(r'class="[^"]*\barch-diagram\b', s)),
        "bug": len(re.findall(r'class="[^"]*\bbug-challenge\b', s)),
        "terms": len(re.findall(r'class="[^"]*\bterm\b', s)),
        "callouts": len(re.findall(r'class="[^"]*\bcallout\s', s)),
        "cards": len(re.findall(r'class="[^"]*\bpattern-card\b', s)),
        "icons": len(re.findall(r'class="[^"]*\bicon-row\b', s)),
        "badges": len(re.findall(r'class="[^"]*\bbadge-item\b', s)),
        "steps": len(re.findall(r'class="[^"]*\bstep-card\b', s)),
        "tree": len(re.findall(r'class="[^"]*\bfile-tree\b', s)),
    }
    summary.append((fn, counts, len(s)))

print("=== MODULE SUMMARY ===")
for fn, c, size in summary:
    print(f"{fn:28} size={size:6} " + " ".join(f"{k}={v}" for k, v in c.items()))

print("\n=== REQUIRED ELEMENT CHECK ===")
totals = {}
for fn, c, _ in summary:
    for k, v in c.items():
        totals[k] = totals.get(k, 0) + v
for k, v in totals.items():
    print(f"{k}: {v}")

# per-module requirements
for fn, c, _ in summary:
    need = []
    if c["translation"] < 1:
        need.append("code-translation")
    if c["quiz-q"] < 1:
        need.append("quiz")
    if c["terms"] < 5:
        need.append("too-few-tooltips")
    if not (c["chat"] or c["flow"] or c["arch"] or c["bug"] or c["cards"]
            or c["icons"] or c["badges"] or c["steps"] or c["tree"]):
        need.append("no-interactive")
    if need:
        problems.append(f"{fn}: MISSING {', '.join(need)}")

print("\n=== PROBLEMS ===")
if problems:
    for p in problems:
        print(" -", p)
    sys.exit(1)
print(" none ✓")
