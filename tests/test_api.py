"""HTTP API tests: real server on an ephemeral port, real Relate store, no mocks."""
import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

from cascadecheck.build import build, sha256
from cascadecheck.server import App, make_handler

MINI = Path(__file__).parent / "fixtures" / "mini"


@pytest.fixture()
def server(tmp_path):
    base = tmp_path / "base.rl"
    build(base, src=MINI, patients_path=MINI / "patients.json")
    base_digest = sha256(base)
    app = App(baseline=base, work=tmp_path / "work" / "w.rl")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}", app, base, base_digest
    httpd.shutdown()
    httpd.server_close()
    app.shutdown()


def call(url, method="GET", body=None):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def test_read_routes_and_404(server):
    url, *_ = server
    s, b = call(url + "/api/patients")
    assert s == 200 and b["patients"][0]["id"] == "P1"
    s, b = call(url + "/api/patients/P1")
    assert s == 200 and b["chains"] and b["queries"]["chains"].startswith("MATCH REPEATABLE ELEMENTS")
    assert call(url + "/api/patients/NOPE")[0] == 404
    assert call(url + "/api/nope")[0] == 404
    s, b = call(url + "/api/meta")
    assert s == 200 and b["store_mode"] == "single file"


def test_writes_conflicts_reset_and_baseline_untouched(server):
    url, app, base, base_digest = server
    rev = call(url + "/api/patients/P1")[1]["revision"]
    s, b = call(url + "/api/patients/P1/meds", "POST", {"entered_as": "Lasix", "start": "2026-01-01", "expected_revision": rev})
    assert s == 201 and b["revision"] == rev + 1
    s, b = call(url + "/api/patients/P1/meds", "POST", {"entered_as": "Lasix", "start": "2026-01-01", "expected_revision": rev})
    assert s == 409 and b["revision"] == rev + 1
    assert call(url + "/api/patients/P1/meds", "POST", b"not json")[0] == 400
    assert call(url + "/api/patients/P1/meds", "POST", {"entered_as": "", "expected_revision": rev + 1})[0] == 400
    assert call(url + "/api/rx/NOPE", "PATCH", {"start": "2025-01-01", "expected_revision": rev + 1})[0] == 404
    # what-if leaves no trace
    s, w = call(url + "/api/patients/P1/whatif", "POST", {"entered_as": "Ditropan", "start": "2026-02-01"})
    assert s == 200 and w["rolled_back"] and w["revision"] == rev + 1
    # proof: a separate process reads the saved write from disk
    s, p = call(url + "/api/patients/P1/proof", "POST", {})
    assert s == 200 and p["exit_code"] == 0 and "Lasix" in p["stdout"]
    # reset restores the baseline; the committed baseline bytes never change
    s, r = call(url + "/api/reset", "POST", {})
    assert s == 200 and r["revision"] == 0
    meds = call(url + "/api/patients/P1")[1]["meds"]
    assert not any(m["entered_as"] == "Lasix" for m in meds)
    assert sha256(base) == base_digest


def test_concurrent_writers_one_wins(server):
    url, *_ = server
    rev = call(url + "/api/patients/P1")[1]["revision"]
    results = []

    def w(i):
        results.append(call(url + "/api/patients/P1/meds", "POST",
                            {"entered_as": f"Norvasc {i} mg", "start": "2026-03-01", "expected_revision": rev})[0])

    ts = [threading.Thread(target=w, args=(i,)) for i in range(6)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert sorted(results) == [201] + [409] * 5
    assert call(url + "/api/patients/P1")[1]["revision"] == rev + 1


def test_writes_require_json_content_type(server):
    url, *_ = server
    req = urllib.request.Request(url + "/api/reset", data=b"{}", method="POST", headers={"Content-Type": "text/plain"})
    try:
        urllib.request.urlopen(req, timeout=10)
        raise AssertionError("expected 415")
    except urllib.error.HTTPError as e:
        assert e.code == 415


def test_user_list_create_analyse_delete(server):
    url, *_ = server
    rev = call(url + "/api/patients")[1]["revision"]
    s, b = call(url + "/api/patients", "POST", {"name": "My list", "expected_revision": rev, "meds": [
        {"entered_as": "Norvasc 5 mg", "start": "2025-03-04"}, {"entered_as": "Lasix 20 mg", "start": "2025-05-12"},
        {"entered_as": "Ditropan 5 mg", "start": "2025-08-19"}]})
    assert s == 201
    pid = b["patient"]
    a = call(url + f"/api/patients/{pid}")[1]
    assert a["patient"]["user_entered"] is True and len(a["chains"][0]) == 3
    assert call(url + "/api/patients", "POST", {"name": "x", "meds": [], "expected_revision": a["revision"]})[0] == 400
    assert call(url + "/api/patients", "POST", {"name": "x", "meds": [{"entered_as": "Lasix", "start": "5/12/25"}],
                                                "expected_revision": a["revision"]})[0] == 400
    assert call(url + "/api/patients/P1", "DELETE", {"expected_revision": a["revision"]})[0] == 400  # demo patient
    s, d = call(url + f"/api/patients/{pid}", "DELETE", {"expected_revision": a["revision"]})
    assert s == 200 and call(url + f"/api/patients/{pid}")[0] == 404
