"""Local web app: python -m cascadecheck serve  ->  http://127.0.0.1:8765

Standard library only (plus relate-db). Serves static/ and a narrow JSON API.
The UI never sends Cypher.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional, Tuple
from urllib.parse import unquote, urlparse

import relate

from .build import sha256
from .repo import ConflictError, NotFound, Repo, ValidationError

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
BASELINE = Path(os.environ.get("CASCADECHECK_BASELINE", ROOT / "data" / "cascadecheck.rl"))
WORK = Path(os.environ.get("CASCADECHECK_WORK", ROOT / ".work" / "cascadecheck.rl"))


class App:
    def __init__(self, baseline: Path = BASELINE, work: Path = WORK):
        self.baseline, self.work = Path(baseline), Path(work)
        if not self.baseline.exists():
            raise SystemExit(f"baseline store missing: {self.baseline} (run: python -m cascadecheck build)")
        if not self.work.exists():
            self._copy_baseline()
        # Relate connections are thread-affine (DB-API threadsafety=1): one
        # dedicated thread owns the connection and runs every store call, which
        # also serialises writers.
        self._db = ThreadPoolExecutor(max_workers=1, thread_name_prefix="relate-store")
        self.repo = self.call(lambda: Repo(self.work))

    def call(self, fn):
        return self._db.submit(fn).result()

    def shutdown(self) -> None:
        self.call(self.repo.close)
        self._db.shutdown()

    def _copy_baseline(self) -> None:
        self.work.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.work.with_suffix(".rl.tmp")
        shutil.copyfile(self.baseline, tmp)
        tmp.replace(self.work)

    def reset(self) -> Dict[str, Any]:
        with self.repo.lock:
            self.repo.close()
            self._copy_baseline()
            self.repo.open()
            return {"reset": True, "revision": self.repo.revision(), "sha256": sha256(self.baseline)}

    def proof(self, pid: str) -> Dict[str, Any]:
        """Close the store, prove a separate process can read it from disk, reopen."""
        with self.repo.lock:
            self.repo.close()
            t0 = time.time()
            try:
                digest = sha256(self.work)
                # relative to the project when possible, so the printed path never exposes a home directory
                cmd = [sys.executable, "-m", "cascadecheck", "inspect", "--store", self._rel(self.work), "--patient", pid]
                p = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True, timeout=60)
            finally:
                self.repo.open()
            return {
                "command": "python -m cascadecheck inspect --store " + self._rel(self.work) + " --patient " + pid,
                "exit_code": p.returncode,
                "stdout": p.stdout[-6000:],
                "stderr": p.stderr[-2000:],
                "sha256": digest,
                "bytes": self.work.stat().st_size,
                "seconds": round(time.time() - t0, 2),
                "revision": self.repo.revision(),
            }

    @staticmethod
    def _rel(p: Path) -> str:
        try:
            return str(p.resolve().relative_to(ROOT))
        except ValueError:
            return str(p)

    def meta(self) -> Dict[str, Any]:
        return {
            "relate_version": relate.__version__,
            "store_mode": "single file",
            "baseline": self._rel(self.baseline),
            "baseline_sha256": sha256(self.baseline),
            "working_copy": self._rel(self.work),
            "stats": self.repo.stats(),
        }


class UnsupportedMedia(Exception):
    pass


def make_handler(app: App):
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(STATIC), **kw)

        def log_message(self, fmt, *args):  # keep the console quiet but useful
            first = args[0] if args and isinstance(args[0], str) else ""
            if "/api/" in first or fmt.startswith("code "):
                sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            super().end_headers()

        def _json(self, status: int, body: Any) -> None:
            data = json.dumps(body, default=str).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self) -> Dict[str, Any]:
            # State-changing requests must be JSON: a cross-site HTML form cannot send this
            # content type without a CORS preflight, which this server never grants.
            ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if ctype != "application/json":
                raise UnsupportedMedia("send writes as Content-Type: application/json")
            n = int(self.headers.get("Content-Length") or 0)
            if n > 64_000:
                raise ValidationError("request too large")
            if not n:
                return {}
            try:
                body = json.loads(self.rfile.read(n))
            except json.JSONDecodeError:
                raise ValidationError("body must be JSON")
            if not isinstance(body, dict):
                raise ValidationError("body must be a JSON object")
            return body

        def _route(self, method: str) -> Optional[Tuple[int, Any]]:
            parts = [unquote(p) for p in urlparse(self.path).path.strip("/").split("/")]
            if not parts or parts[0] != "api":
                return None
            r = app.repo
            p = parts[1:]
            if method == "GET" and p == ["meta"]:
                return 200, app.meta()
            if method == "GET" and p == ["patients"]:
                return 200, {"patients": r.patients(), "revision": r.revision()}
            if method == "GET" and len(p) == 2 and p[0] == "patients":
                return 200, r.analysis(p[1])
            if method == "GET" and len(p) == 2 and p[0] == "suggest":
                return 200, {"suggestions": r.suggest(p[1])}
            body = self._parsed_body
            if method == "POST" and p == ["patients"]:
                return 201, r.create_patient(str(body.get("name", "")), body.get("meds"),
                                             body.get("expected_revision"), body.get("age"))
            if method == "DELETE" and len(p) == 2 and p[0] == "patients":
                return 200, r.delete_patient(p[1], body.get("expected_revision"))
            if method == "POST" and p == ["reset"]:
                return 200, app.reset()
            if method == "POST" and len(p) == 3 and p[0] == "patients" and p[2] == "whatif":
                return 200, r.what_if(p[1], str(body.get("entered_as", "")), body.get("start"))
            if method == "POST" and len(p) == 3 and p[0] == "patients" and p[2] == "meds":
                return 201, r.add_med(p[1], str(body.get("entered_as", "")), body.get("start"),
                                      body.get("expected_revision"), body.get("drug_id"))
            if method == "POST" and len(p) == 3 and p[0] == "patients" and p[2] == "proof":
                return 200, app.proof(p[1])
            if method == "PATCH" and len(p) == 2 and p[0] == "rx":
                return 200, r.update_rx(p[1], body.get("expected_revision"), body.get("start"), body.get("drug_id"),
                                       body.get("add_drug_id"))
            if method == "DELETE" and len(p) == 2 and p[0] == "rx":
                return 200, r.remove_rx(p[1], body.get("expected_revision"))
            return 404, {"error": "unknown route"}

        def _dispatch(self, method: str) -> None:
            try:
                self._parsed_body = self._body() if method in ("POST", "PATCH", "DELETE") else {}
                res = app.call(lambda: self._route(method))
            except NotFound as e:
                return self._json(404, {"error": str(e)})
            except ConflictError as e:
                return self._json(409, {"error": str(e), "revision": app.call(app.repo.revision)})
            except ValidationError as e:
                return self._json(400, {"error": str(e)})
            except UnsupportedMedia as e:
                return self._json(415, {"error": str(e)})
            except Exception as e:  # surface engine errors honestly
                return self._json(500, {"error": f"{type(e).__name__}: {e}"})
            if res is None:
                if method == "GET":
                    return super().do_GET()
                return self._json(404, {"error": "not found"})
            self._json(*res)

        def do_GET(self):
            self._dispatch("GET")

        def do_POST(self):
            self._dispatch("POST")

        def do_PATCH(self):
            self._dispatch("PATCH")

        def do_DELETE(self):
            self._dispatch("DELETE")

    return Handler


def serve(host: str = "127.0.0.1", port: int = 8765) -> None:
    app = App()
    httpd = ThreadingHTTPServer((host, port), make_handler(app))
    print(f"Cascade Check is running: http://{host}:{port}  (store: {app.work})", flush=True)
    print("Synthetic patients only. A review aid, not medical advice. Ctrl+C to stop.", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        app.shutdown()
