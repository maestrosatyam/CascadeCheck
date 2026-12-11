"""Command line: python -m cascadecheck {serve|inspect|build}"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _inspect(store: Path, patient: str | None, as_json: bool) -> int:
    import relate

    from .repo import Repo

    if not store.exists():
        hint = " (the working copy is created the first time you run `python -m cascadecheck serve`)" if ".work" in str(store) else ""
        print(f"no store at {store}{hint}", file=sys.stderr)
        return 2
    repo = Repo.__new__(Repo)  # read-only open, same queries as the app
    import threading

    repo.path, repo.lock = store, threading.RLock()
    try:
        repo.conn = relate.connect(str(store), read_only=True)
    except relate.OperationalError as e:
        if "locked" in str(e):
            print(f"{store} is open in another process (probably `python -m cascadecheck serve`).\n"
                  "Relate allows one process per store: stop the app first, or use the app's "
                  "'Prove it's on disk' button, which closes the store and runs this inspector for you.",
                  file=sys.stderr)
            return 3
        raise
    try:
        stats = repo.stats()
        pids = [patient] if patient else [p["id"] for p in repo.patients()]
        reports = [repo.analysis(pid) for pid in pids]
    finally:
        repo.close()
    if as_json:
        print(json.dumps({"store": str(store), "stats": stats, "reports": reports}, default=str, indent=1))
        return 0
    print(f"store: {store}  (opened read-only by a separate process, relate {relate.__version__})")
    print("nodes: " + ", ".join(f"{r['label']}={r['n']}" for r in stats["nodes"]))
    print("relationships: " + ", ".join(f"{r['type']}={r['n']}" for r in stats["relationships"]))
    print(f"revision: {stats['revision']}")
    for rep in reports:
        p = rep["patient"]
        print(f"\n== {p['name']} ({p['id']}), age {p['age']}: {len(rep['meds'])} medicines")
        names = {m["rx"]: (m["generic"] or m["entered_as"]) for m in rep["meds"]}
        for m in rep["meds"]:
            flag = "" if m["checked"] else "   <- NOT CHECKED (unrecognised name)"
            if m.get("partial"):
                flag = f"   <- PARTLY CHECKED ({m['generic']}; not recognised: {m['unmatched']!r})"
            print(f"   {m['rx']:<16} {str(m['start'] or 'date ?'):<11} {m['entered_as']}{flag}")
        for l in rep["links"]:
            print(f"   [{l['status']}] {l['index_drug']} ({l['index_start'] or '?'}) -CAN_CAUSE-> {l['effect_label']}"
                  f" -OFTEN_TREATED_WITH-> {l['marker_drug']} ({l['marker_start'] or '?'})"
                  f"   source: {l['source_id']} {l['locator']}")
        for c in rep["chains"]:
            print("   CHAIN: " + " -> ".join(names.get(x, x) for x in c))
        for lp in rep["loops"]:
            print("   LOOP:  " + " <-> ".join(names.get(x, x) for x in lp))
        if not rep["links"]:
            print("   no published cascade pattern found in this list")
    return 0


def _query(store: Path, cypher: str, params: str | None, as_json: bool) -> int:
    """Run any Cypher read-only against a store and print the rows."""
    import relate

    try:
        bound = json.loads(params) if params else {}
    except json.JSONDecodeError as e:
        print(f"--params must be a JSON object, e.g. '{{\"pid\": \"P-WALTER\"}}' ({e})", file=sys.stderr)
        return 2
    if not isinstance(bound, dict):
        print("--params must be a JSON object", file=sys.stderr)
        return 2
    if not store.exists():
        print(f"no store at {store}", file=sys.stderr)
        return 2
    try:
        conn = relate.connect(str(store), read_only=True)
    except relate.OperationalError as e:
        hint = (" It is open in another process (probably the app): stop the app, or query the committed "
                "baseline instead." if "locked" in str(e) else "")
        print(f"cannot open {store}: {e}.{hint}", file=sys.stderr)
        return 3
    try:
        rows = [r.data() for r in conn.execute(cypher, bound)]
    except relate.Error as e:
        print(f"{type(e).__name__}: {e}", file=sys.stderr)
        return 1
    finally:
        conn.close()
    if as_json:
        print(json.dumps(rows, default=str, indent=1))
        return 0
    if not rows:
        print("(no rows)")
        return 0
    cols = list(rows[0].keys())
    cells = [[str(r.get(c)) for c in cols] for r in rows]
    width = [min(120, max(len(c), *(len(x[i]) for x in cells))) for i, c in enumerate(cols)]
    print(" | ".join(c.ljust(w) for c, w in zip(cols, width)))
    print("-+-".join("-" * w for w in width))
    for x in cells:
        print(" | ".join(v[:120].ljust(w) for v, w in zip(x, width)))
    print(f"({len(rows)} rows)")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="cascadecheck")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve", help="run the local web app")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=8765)
    i = sub.add_parser("inspect", help="read a store from disk in this process, read-only")
    i.add_argument("--store", type=Path, default=ROOT / "data" / "cascadecheck.rl")
    i.add_argument("--patient")
    i.add_argument("--json", action="store_true")
    qy = sub.add_parser("query", help="run your own Cypher read-only against the store")
    qy.add_argument("cypher")
    qy.add_argument("--store", type=Path, default=ROOT / "data" / "cascadecheck.rl")
    qy.add_argument("--params", help='JSON object of parameters, e.g. \'{"pid": "P-WALTER"}\'')
    qy.add_argument("--json", action="store_true")
    b = sub.add_parser("build", help="rebuild the baseline store from data/source and data/patients.json")
    b.add_argument("--out", type=Path, default=ROOT / "data" / "cascadecheck.rl")
    b.add_argument("--force", action="store_true")
    a = ap.parse_args(argv)
    if a.cmd == "serve":
        from .server import serve

        serve(a.host, a.port)
        return 0
    if a.cmd == "inspect":
        return _inspect(a.store, a.patient, a.json)
    if a.cmd == "query":
        return _query(a.store, a.cypher, a.params, a.json)
    if a.cmd == "build":
        from .build import build

        print(json.dumps(build(a.out, a.force), indent=1, default=str))
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
