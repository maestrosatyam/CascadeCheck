"""Checks against the committed store data/cascadecheck.rl, opened read-only (never modified)."""
import threading
from pathlib import Path

import pytest
import relate

from cascadecheck.build import build, sha256
from cascadecheck.repo import Repo

ROOT = Path(__file__).resolve().parent.parent
STORE = ROOT / "data" / "cascadecheck.rl"


@pytest.fixture(scope="module")
def ro():
    before = sha256(STORE)
    r = Repo.__new__(Repo)
    r.path, r.lock = STORE, threading.RLock()
    r.conn = relate.connect(str(STORE), read_only=True)
    yield r
    r.close()
    assert sha256(STORE) == before, "tests must never modify the committed store"


def names(a):
    m = {x["rx"]: x["generic"] for x in a["meds"]}
    return m


def test_checksum_file_matches():
    recorded = (ROOT / "data" / "cascadecheck.rl.sha256").read_text().split()[0]
    assert recorded == sha256(STORE)


def test_margaret_five_medicine_chain_and_loop(ro):
    a = ro.analysis("P-MARGARET")
    n = names(a)
    assert [[n[x] for x in c] for c in a["chains"]] == [["ibuprofen", "amlodipine", "furosemide", "oxybutynin", "donepezil"]]
    assert [[n[x] for x in lp] for lp in a["loops"]] == [["oxybutynin", "donepezil"]]
    assert all(l["citation"] and l["url"].startswith("https://") for l in a["links"])


def test_walter_order_date_and_unrecognised(ro):
    a = ro.analysis("P-WALTER")
    st = {(l["index_drug"], l["marker_drug"]): l["status"] for l in a["links"]}
    assert st[("amlodipine", "furosemide")] == "RULED_OUT_BY_ORDER"  # furosemide came first
    assert st[("lisinopril", "benzonatate")] == "DATE_NEEDED"
    assert [m["entered_as"] for m in a["unchecked"]] == ["Zyrtecc 10mg"]
    assert a["unchecked"][0]["suggestions"][0]["generic"] == "cetirizine"


def test_rosa_clean_but_what_if_would_start_cascade(tmp_path):
    # what-if needs a writable store: use a private copy, never the baseline
    work = tmp_path / "w.rl"
    work.write_bytes(STORE.read_bytes())
    r = Repo(work)
    try:
        assert r.analysis("P-ROSA")["links"] == []
        w = r.what_if("P-ROSA", "Lasix 20 mg", "2026-12-10")
        assert w["rolled_back"]
        assert [(l["index_drug"], l["effect_label"], l["marker_drug"]) for l in w["new_links"]] == \
               [("amlodipine", "Peripheral edema", "furosemide")]
        assert r.analysis("P-ROSA")["links"] == []
    finally:
        r.close()


def test_rebuild_from_sources_gives_same_answers(tmp_path):
    out = tmp_path / "rebuilt.rl"
    build(out)
    a, b = Repo(out), None
    try:
        rebuilt = {p["id"]: a.analysis(p["id"]) for p in a.patients()}
    finally:
        a.close()
    b = Repo.__new__(Repo)
    b.path, b.lock = STORE, threading.RLock()
    b.conn = relate.connect(str(STORE), read_only=True)
    try:
        for pid, ra in rebuilt.items():
            ca = b.analysis(pid)
            key = lambda x: [(l["index_rx"], l["marker_rx"], l["cascade_id"], l["status"]) for l in x["links"]]  # noqa: E731
            assert key(ra) == key(ca) and ra["chains"] == ca["chains"] and ra["loops"] == ca["loops"]
    finally:
        b.close()
