"""Measure Cascade Check against two simpler controls on the committed synthetic patients.

    python scripts/measure.py            # prints a table
    python scripts/measure.py --write    # also refreshes evidence/measurements.json

All numbers are computed live from data/cascadecheck.rl (opened read-only).
Synthetic patients demonstrate behaviour; they do not establish clinical accuracy.
"""
from __future__ import annotations

import json
import platform
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import relate  # noqa: E402

from cascadecheck.repo import Repo  # noqa: E402

STORE = ROOT / "data" / "cascadecheck.rl"


def open_ro(path: Path) -> Repo:
    r = Repo.__new__(Repo)
    r.path, r.lock = path, threading.RLock()
    r.conn = relate.connect(str(path), read_only=True)
    return r


def main() -> int:
    # Cold start: a fresh interpreter that imports, opens the store and analyses every patient.
    t0 = time.time()
    subprocess.run([sys.executable, "-m", "cascadecheck", "inspect", "--json"], cwd=str(ROOT),
                   check=True, capture_output=True)
    cold = round(time.time() - t0, 2)

    repo = open_ro(STORE)
    rows = []
    try:
        for p in repo.patients():
            t1 = time.time()
            a = repo.analysis(p["id"])
            ms = round((time.time() - t1) * 1000, 1)
            c = a["controls"]
            rows.append({
                "patient": p["id"], "medicines": len(a["meds"]), "unchecked": len(a["unchecked"]),
                "side_effect_list_flags": c["side_effect_list_flags"],
                "order_blind_pair_lookup": c["order_blind_pair_lookup"],
                "time_consistent_links": c["cascade_check_time_consistent"],
                "date_needed": c["cascade_check_date_needed"],
                "ruled_out_by_order": c["ruled_out_by_order"],
                "chains": len(a["chains"]), "longest_chain_medicines": max([len(x) for x in a["chains"]] or [0]),
                "loops": len(a["loops"]), "analysis_ms_warm": ms,
            })
        stats = repo.stats()
    finally:
        repo.close()

    out = {
        "store": str(STORE.relative_to(ROOT)), "relate_version": relate.__version__,
        "python": platform.python_version(), "platform": platform.platform(),
        "cold_start_seconds_all_patients_new_process": cold, "patients": rows, "graph": stats,
        "note": "Synthetic patients. Controls: (1) flat side-effect list per drug; (2) order-blind lookup of "
                "published index/marker class pairs. Cascade Check = same published pairs, required to be "
                "connected through the shared adverse effect AND time-ordered by stored start dates.",
    }
    if "--write" in sys.argv:
        ev = ROOT / "evidence"
        ev.mkdir(exist_ok=True)
        (ev / "measurements.json").write_text(json.dumps(out, indent=1, default=str))
    hdr = ["patient", "medicines", "unchecked", "side_effect_list_flags", "order_blind_pair_lookup",
           "time_consistent_links", "date_needed", "ruled_out_by_order", "chains", "loops", "analysis_ms_warm"]
    print(" | ".join(hdr))
    for r in rows:
        print(" | ".join(str(r[h]) for h in hdr))
    print(f"cold start (new process, open store, analyse all patients): {cold}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
