#!/usr/bin/env python3
"""Example script skill: a tiny local note list.

Usage:
  notes.py list [--limit 20] [--tag work]
  notes.py search [--limit 20] -- "query"
  notes.py add [--tag work --tag idea] [--pinned] -- "note text"
  notes.py delete <id>

The server runs this script with a clean environment (only PATH, HOME and the secrets declared in
the manifest). HOME is the skill's private runtime folder, so the notes file lives there. Whatever
the script prints becomes the tool result; a non-zero exit code marks the call as failed.
"""
import argparse, json, os, sys, time, uuid

STORE = os.path.join(os.environ.get("HOME") or ".", "notes.json")
MAX_NOTES = 500
MAX_TEXT = 2000


def load():
    try:
        with open(STORE, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def save(notes):
    tmp = STORE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(notes, f, ensure_ascii=False, indent=1)
    os.replace(tmp, STORE)  # atomic: a crash never leaves a half-written file


def ordered(notes):
    return sorted(notes, key=lambda n: (not n.get("pinned"), -n.get("at", 0)))


def show(notes):
    print(json.dumps(notes, ensure_ascii=False, indent=1))


def main():
    p = argparse.ArgumentParser(prog="notes")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("list"); s.add_argument("--limit", type=int, default=20); s.add_argument("--tag")
    s = sub.add_parser("search"); s.add_argument("--limit", type=int, default=20); s.add_argument("query")
    s = sub.add_parser("add"); s.add_argument("--tag", action="append", default=[]); s.add_argument("--pinned", action="store_true"); s.add_argument("text")
    s = sub.add_parser("delete"); s.add_argument("id")
    o = p.parse_args()
    notes = load()
    if o.cmd == "list":
        rows = [n for n in ordered(notes) if not o.tag or o.tag in n.get("tags", [])]
        show(rows[: max(1, min(o.limit, 200))])
    elif o.cmd == "search":
        q = o.query.casefold()
        show([n for n in ordered(notes) if q in n.get("text", "").casefold()][: max(1, min(o.limit, 200))])
    elif o.cmd == "add":
        text = o.text.strip()
        if not text:
            sys.exit("Note text is empty")
        if len(text) > MAX_TEXT:
            sys.exit(f"Note text is longer than {MAX_TEXT} characters")
        if len(notes) >= MAX_NOTES:
            sys.exit(f"The note list is full ({MAX_NOTES}); delete some notes first")
        note = {"id": uuid.uuid4().hex[:12], "text": text, "tags": sorted(set(t.strip() for t in o.tag if t.strip()))[:10], "pinned": o.pinned, "at": int(time.time())}
        notes.append(note)
        save(notes)
        show(note)
    elif o.cmd == "delete":
        left = [n for n in notes if n.get("id") != o.id]
        if len(left) == len(notes):
            sys.exit(f"No note with id {o.id}")
        save(left)
        print(json.dumps({"deleted": o.id, "remaining": len(left)}))


main()
