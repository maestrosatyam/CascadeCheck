"""Engine tests on a tiny fixture KB, against the real embedded Relate engine (no mocks)."""
import json
import subprocess
import sys
from pathlib import Path

import pytest

from cascadecheck.build import build
from cascadecheck.repo import ConflictError, Repo, ValidationError

ROOT = Path(__file__).resolve().parent.parent
MINI = Path(__file__).parent / "fixtures" / "mini"


@pytest.fixture()
def store(tmp_path):
    out = tmp_path / "mini.rl"
    build(out, src=MINI, patients_path=MINI / "patients.json")
    return out


def test_chain_loop_order_and_unchecked(store):
    r = Repo(store)
    try:
        a = r.analysis("P1")
    finally:
        r.close()
    status = {(l["index_drug"], l["marker_drug"]): l["status"] for l in a["links"]}
    assert status[("amlodipine", "furosemide")] == "TIME_CONSISTENT"
    assert status[("donepezil", "oxybutynin")] == "RULED_OUT_BY_ORDER"
    assert a["chains"] == [["P1-RX1", "P1-RX2", "P1-RX3", "P1-RX4"]]
    assert a["loops"] == [["P1-RX3", "P1-RX4"]]
    assert [m["entered_as"] for m in a["unchecked"]] == ["Zyrtecc 10mg"]
    assert a["controls"]["order_blind_pair_lookup"] == 4
    assert a["controls"]["cascade_check_time_consistent"] == 3


def test_reopen_in_new_process_sees_same_result(store):
    r = Repo(store)
    before = r.analysis("P1")["links"]
    r.close()
    out = subprocess.run([sys.executable, "-m", "cascadecheck", "inspect", "--store", str(store), "--json"],
                         cwd=str(ROOT), capture_output=True, text=True, check=True).stdout
    after = json.loads(out)["reports"][0]["links"]
    assert [(l["index_rx"], l["marker_rx"], l["status"]) for l in after] == \
           [(l["index_rx"], l["marker_rx"], l["status"]) for l in before]


def test_what_if_rolls_back(store):
    r = Repo(store)
    try:
        rev = r.revision()
        w = r.what_if("P1", "Ditropan 5 mg", "2026-01-10")
        assert w["rolled_back"] and w["recognised"]
        # oxybutynin after furosemide and after donepezil -> new cascade hops
        assert {(l["index_drug"], l["marker_drug"]) for l in w["new_links"]} >= {("furosemide", "oxybutynin")}
        assert r.revision() == rev
        assert len(r.meds("P1")) == 5
    finally:
        r.close()


def test_write_persists_and_conflicts(store):
    r = Repo(store)
    rev = r.revision()
    res = r.add_med("P1", "Norvasc 10 mg", "2026-02-01", rev)
    assert res["revision"] == rev + 1 and res["drug_id"] == "amlodipine"
    with pytest.raises(ConflictError):
        r.add_med("P1", "Lasix", "2026-02-02", rev)  # stale revision
    with pytest.raises(ConflictError):
        r.add_med("P1", "Lasix", "2026-02-02", rev + 1, rx_id="P1-RX1")  # id reuse
    with pytest.raises(ValidationError):
        r.add_med("P1", "Lasix", "02/02/2026", rev + 1)
    assert r.revision() == rev + 1  # failed writes changed nothing
    r.close()
    r2 = Repo(store)
    try:
        assert any(m["entered_as"] == "Norvasc 10 mg" for m in r2.meds("P1"))
    finally:
        r2.close()


def test_fix_unrecognised_name_flips_to_checked(store):
    r = Repo(store)
    try:
        a = r.analysis("P1")
        rx = a["unchecked"][0]["rx"]
        r.update_rx(rx, a["revision"], drug_id="oxybutynin")
        assert r.analysis("P1")["unchecked"] == []
    finally:
        r.close()


def test_date_needed_then_supplied(store):
    r = Repo(store)
    try:
        rev = r.revision()
        r.add_med("P1", "furosemide", None, rev)
        a = r.analysis("P1")
        assert any(l["status"] == "DATE_NEEDED" for l in a["links"])
        rx = [m["rx"] for m in a["meds"] if m["start"] is None and m["checked"]][0]
        r.update_rx(rx, a["revision"], start="2025-04-01")
        assert not any(l["status"] == "DATE_NEEDED" for l in r.analysis("P1")["links"])
    finally:
        r.close()


# ---- regression cases: edge cases found while testing ----

def test_combination_product_and_partial_names(store):
    r = Repo(store)
    try:
        rev = r.revision()
        res = r.add_med("P1", "Norvasc and Lasix 5/40 mg", "2026-01-05", rev)
        assert sorted(res["drug_ids"]) == ["amlodipine", "furosemide"] and res["unmatched"] is None
        res = r.add_med("P1", "Ditropan PM", "2026-01-06", res["revision"])
        assert res["drug_ids"] == ["oxybutynin"] and res["unmatched"] == "pm"
        meds = {m["entered_as"]: m for m in r.meds("P1")}
        assert meds["Ditropan PM"]["partial"] and meds["Ditropan PM"]["checked"]
        assert meds["Norvasc and Lasix 5/40 mg"]["generic"] == "amlodipine + furosemide"
        assert any(m["entered_as"] == "Ditropan PM" for m in r.analysis("P1")["unchecked"])
    finally:
        r.close()


def test_unicode_dose_first_and_formulation_names(store):
    r = Repo(store)
    try:
        for text, want in [("Ｌａｓｉｘ", ["furosemide"]), ("Las​ix", ["furosemide"]),
                           ("5 mg aricept at night", ["donepezil"]), ("Ditropan XL 10 mg", ["oxybutynin"]),
                           ("Nórvasc", ["amlodipine"])]:
            got = r.resolve(text)
            assert got["drug_ids"] == want and got["unmatched"] is None, (text, got)
        assert r.resolve("Zyrtecc")["drug_ids"] == []
    finally:
        r.close()


def test_same_day_start_is_date_needed_not_ruled_out(store):
    r = Repo(store)
    try:
        rev = r.revision()
        r.add_med("P1", "Lasix", "2025-03-01", rev)  # same day as Norvasc
        same = [l for l in r.analysis("P1")["links"] if l.get("reason") == "same_day"]
        assert same and all(l["status"] == "DATE_NEEDED" for l in same)
    finally:
        r.close()


def test_bad_revision_type_is_validation_error(store):
    r = Repo(store)
    try:
        for bad in ("abc", [1], True, 1.5):
            with pytest.raises(ValidationError):
                r.add_med("P1", "Lasix", "2026-01-01", bad)
    finally:
        r.close()


def test_duplicate_ids_fail_build_and_keep_previous_store(tmp_path):
    import json as _json
    import relate as _relate
    pts = _json.loads((MINI / "patients.json").read_text())
    pts["patients"].append(dict(pts["patients"][0]))  # duplicate patient id
    bad = tmp_path / "dup.json"
    bad.write_text(_json.dumps(pts))
    out = tmp_path / "s.rl"
    build(out, src=MINI, patients_path=MINI / "patients.json")
    before = out.read_bytes()
    with pytest.raises(Exception):
        build(out, force=True, src=MINI, patients_path=bad)
    assert out.read_bytes() == before, "a failed build must not damage the existing store"


def test_add_drug_keeps_recognised_ingredient(store):
    r = Repo(store)
    try:
        res = r.add_med("P1", "Ditropan PM", "2026-01-06", r.revision())
        r.update_rx(res["rx"], res["revision"], add_drug_id="donepezil")
        m = [x for x in r.meds("P1") if x["rx"] == res["rx"]][0]
        assert sorted(m["drug_ids"]) == ["donepezil", "oxybutynin"] and not m["partial"]
    finally:
        r.close()


def test_query_cli_is_read_only(store):
    import subprocess, sys
    ok = subprocess.run([sys.executable, "-m", "cascadecheck", "query", "--store", str(store), "--json",
                         "MATCH (p:Patient) RETURN p.id AS id"], cwd=str(ROOT), capture_output=True, text=True)
    assert ok.returncode == 0 and '"P1"' in ok.stdout
    bad = subprocess.run([sys.executable, "-m", "cascadecheck", "query", "--store", str(store), "CREATE (:X)"],
                         cwd=str(ROOT), capture_output=True, text=True)
    assert bad.returncode == 1 and "WriteOnReadOnly" in bad.stderr
