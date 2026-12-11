"""Repository layer: the only code that talks to the embedded Relate store.

Every answer is computed from the relationships stored in the graph at request
time. There are no cached verdicts and no expected-result fallbacks.
"""
from __future__ import annotations

import difflib
import re
import threading
import unicodedata
import uuid
from datetime import date
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

import relate

# One cascade hop: an Rx whose drug's class CAN_CAUSE an effect that the same
# published cascade says is OFTEN_TREATED_WITH the class of another Rx of the
# same patient. Both edges must belong to the same cascade id.
HOP = (
    "(x:Rx)-[:OF_DRUG]->(:Drug)-[:IN_CLASS]->(:DrugClass)-[cc:CAN_CAUSE]->(:Effect)"
    "-[tw:OFTEN_TREATED_WITH]->(:DrugClass)<-[:IN_CLASS]-(:Drug)<-[:OF_DRUG]-(y:Rx)"
)

Q_LINKS = """
MATCH (p:Patient {id: $pid})-[:HAS_RX]->(x:Rx)-[:OF_DRUG]->(d1:Drug)-[:IN_CLASS]->(c1:DrugClass)
      -[cc:CAN_CAUSE]->(e:Effect)-[tw:OFTEN_TREATED_WITH]->(c2:DrugClass)<-[:IN_CLASS]-(d2:Drug)
      <-[:OF_DRUG]-(y:Rx)<-[:HAS_RX]-(p)
WHERE x <> y AND cc.cascade_id = tw.cascade_id
MATCH (k:Cascade {id: cc.cascade_id})-[:CITED_IN]->(s:Source)
RETURN x.id AS index_rx, d1.generic AS index_drug, c1.id AS index_class, c1.label AS index_class_label,
       x.start AS index_start, e.id AS effect, e.label AS effect_label,
       y.id AS marker_rx, d2.generic AS marker_drug, c2.id AS marker_class, c2.label AS marker_class_label,
       y.start AS marker_start, k.id AS cascade_id, k.locator AS locator, k.note AS note,
       s.id AS source_id, s.citation AS citation, s.url AS url
ORDER BY index_start, index_rx, marker_rx, cascade_id
"""

Q_CHAINS = f"""
MATCH REPEATABLE ELEMENTS path = (s:Rx {{pid: $pid}})
  ({HOP} WHERE y.pid = x.pid AND cc.cascade_id = tw.cascade_id
      AND x.start IS NOT NULL AND y.start IS NOT NULL AND x.start < y.start){{2,6}}
  (t:Rx)
RETURN [n IN nodes(path) WHERE n:Rx | n.id] AS rx_chain
"""

Q_LOOPS = f"""
MATCH REPEATABLE ELEMENTS path = (s:Rx {{pid: $pid}})
  ({HOP} WHERE y.pid = x.pid AND cc.cascade_id = tw.cascade_id AND x <> y){{2,4}}
  (s)
RETURN [n IN nodes(path) WHERE n:Rx | n.id] AS rx_loop
"""

Q_MEDS = """
MATCH (p:Patient {id: $pid})-[:HAS_RX]->(r:Rx)
OPTIONAL MATCH (r)-[:OF_DRUG]->(d:Drug)
OPTIONAL MATCH (d)-[:IN_CLASS]->(c:DrugClass)
WITH r, d, collect(c.label) AS classes
ORDER BY d.generic
WITH r, collect(CASE WHEN d IS NULL THEN null ELSE {id: d.id, generic: d.generic, classes: classes} END) AS drugs
RETURN r.id AS rx, r.entered_as AS entered_as, r.start AS start, r.unmatched AS unmatched, drugs
ORDER BY coalesce(start, date('9999-12-31')), rx
"""

# Control 1: a flat side-effect list -- every adverse effect any of the
# patient's drugs can cause, with no link to the rest of the list.
Q_CONTROL_SIDE_EFFECTS = """
MATCH (p:Patient {id: $pid})-[:HAS_RX]->(:Rx)-[:OF_DRUG]->(d:Drug)-[:IN_CLASS]->(:DrugClass)-[:CAN_CAUSE]->(e:Effect)
RETURN count(DISTINCT [d.id, e.id]) AS flags
"""


class ConflictError(Exception):
    """Raised when a write was based on a stale revision or reuses an id."""


class NotFound(Exception):
    pass


class ValidationError(Exception):
    pass


def _iso(v: Any) -> Optional[str]:
    if v is None:
        return None
    return v.isoformat() if hasattr(v, "isoformat") else str(v)


def _parse_date(text: Optional[str]) -> Optional[date]:
    if text in (None, ""):
        return None
    try:
        return date.fromisoformat(str(text))
    except ValueError:
        raise ValidationError(f"start must be an ISO date like 2025-03-04, got {text!r}")


_ZERO_WIDTH = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\ufeff"), None)
_DOSE_TO_END = re.compile(r"\b\d+(\.\d+)?\s*(mg|mcg|g|ml|units?|iu|%)\b.*$")
_LEADING_DOSE = re.compile(r"^\s*\d+(\.\d+)?\s*(mg|mcg|g|ml|units?|iu|%)\b\s*")
_SEPARATORS = re.compile(r"\s*(?:/|\+|&|,|\band\b|\bwith\b)\s*")
# Formulation suffixes are dropped on both sides ("Inderal LA" and "Inderal" both -> "inderal").
_FORMULATION = {"tablet", "tablets", "tab", "tabs", "capsule", "capsules", "cap", "caps", "er", "xl", "xr", "sr",
                "cr", "la", "cc", "dr", "ec", "odt", "perles", "oral", "solution", "suspension"}
# Instruction words may follow a name; they are not ingredients, so they are not "unmatched".
_INSTRUCTIONS = {"daily", "once", "twice", "bd", "bid", "tid", "tds", "qd", "qds", "prn", "as", "needed", "at",
                 "night", "nightly", "bedtime", "morning", "evening", "every", "day", "a", "per", "take", "by",
                 "mouth", "po", "times"}


def fold(text: str) -> str:
    """Unicode-fold, drop zero-width characters and accents, lower-case."""
    t = unicodedata.normalize("NFKC", text or "").translate(_ZERO_WIDTH)
    t = "".join(ch for ch in unicodedata.normalize("NFKD", t) if not unicodedata.combining(ch))
    return t.lower().strip()


def clean(text: str) -> str:
    """Remove dose, numbers and a trailing indication: 'Lasix 40 mg for swelling' -> 'lasix'."""
    t = re.sub(r"\bfor\b.*$", "", fold(text))
    t = _LEADING_DOSE.sub("", t)
    t = _DOSE_TO_END.sub("", t)
    return re.sub(r"\b\d[\d./]*", " ", t)


def _tokens(text: str) -> List[str]:
    out = []
    for tok in re.findall(r"[a-z]+(?:-[a-z]+)*", text):
        parts = tok.split("-")
        while len(parts) > 1 and parts[-1] in _FORMULATION:
            parts.pop()
        tok = "-".join(parts)
        if tok not in _FORMULATION:
            out.append(tok)
    return out


def normalise_name(text: str) -> str:
    """Alias key for one name: 'Toprol-XL' -> 'toprol', 'Lasix 40 mg once daily' -> 'lasix'."""
    return " ".join(_tokens(clean(text)))


class Repo:
    """Owns exactly one connection to one Relate store."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.RLock()
        self.conn: Optional[relate.Connection] = None
        self.open()

    # ---- lifecycle ---------------------------------------------------
    def open(self) -> None:
        with self.lock:
            if self.conn is None:
                self.conn = relate.connect(str(self.path))

    def close(self) -> None:
        with self.lock:
            if self.conn is not None:
                self.conn.close()
                self.conn = None

    def q(self, cypher: str, **params: Any) -> List[Dict[str, Any]]:
        with self.lock:
            assert self.conn is not None, "store is closed"
            return [r.data() for r in self.conn.execute(cypher, params)]

    # ---- revision (optimistic concurrency) ---------------------------
    def revision(self) -> int:
        rows = self.q("MATCH (m:Meta {id: 'store'}) RETURN m.revision AS rev")
        return int(rows[0]["rev"]) if rows else 0

    def _bump(self) -> int:
        rows = self.q("MATCH (m:Meta {id: 'store'}) SET m.revision = m.revision + 1 RETURN m.revision AS rev")
        return int(rows[0]["rev"])

    def _check_rev(self, expected: Optional[int]) -> None:
        if expected is None:
            raise ValidationError("expected_revision is required for writes")
        if isinstance(expected, bool) or not isinstance(expected, int):
            raise ValidationError("expected_revision must be an integer")
        current = self.revision()
        if expected != current:
            raise ConflictError(f"store is at revision {current}, request was based on {expected}; reload and retry")

    def _tx(self):
        repo = self

        class _Tx:
            def __enter__(self_inner):
                repo.lock.acquire()
                repo.conn.autocommit = False
                return repo

            def __exit__(self_inner, exc_type, exc, tb):
                try:
                    if exc_type is None:
                        repo.conn.commit()
                    else:
                        repo.conn.rollback()
                finally:
                    repo.conn.autocommit = True
                    repo.lock.release()
                return False

        return _Tx()

    # ---- reads -------------------------------------------------------
    def patients(self) -> List[Dict[str, Any]]:
        return self.q(
            """MATCH (p:Patient) OPTIONAL MATCH (p)-[:HAS_RX]->(r:Rx)
               RETURN p.id AS id, p.name AS name, p.age AS age, p.blurb AS blurb, p.sort AS sort,
                      coalesce(p.user_entered, false) AS user_entered, count(r) AS med_count
               ORDER BY sort, id"""
        )

    def patient(self, pid: str) -> Dict[str, Any]:
        rows = self.q(
            "MATCH (p:Patient {id: $pid}) RETURN p.id AS id, p.name AS name, p.age AS age, "
            "p.blurb AS blurb, p.conditions AS conditions, coalesce(p.user_entered, false) AS user_entered",
            pid=pid,
        )
        if not rows:
            raise NotFound(f"no patient {pid}")
        return rows[0]

    def meds(self, pid: str) -> List[Dict[str, Any]]:
        out = []
        for r in self.q(Q_MEDS, pid=pid):
            drugs = [d for d in r.pop("drugs") if d]
            r["start"] = _iso(r["start"])
            r["drug_ids"] = [d["id"] for d in drugs]
            r["drug_id"] = drugs[0]["id"] if drugs else None
            r["generic"] = " + ".join(d["generic"] for d in drugs) or None
            r["classes"] = sorted({c for d in drugs for c in d["classes"]})
            r["checked"] = bool(drugs)
            # partial: some ingredient or word was recognised, the rest ("unmatched") was not
            r["partial"] = bool(drugs) and bool(r["unmatched"])
            if not r["checked"] or r["partial"]:
                r["suggestions"] = self.suggest(r["unmatched"] or r["entered_as"])
            out.append(r)
        return out

    def analysis(self, pid: str) -> Dict[str, Any]:
        self.patient(pid)
        links = []
        for r in self.q(Q_LINKS, pid=pid):
            a, b = r["index_start"], r["marker_start"]
            if a is None or b is None:
                status, gap, r["reason"] = "DATE_NEEDED", None, "missing_date"
            elif a == b:  # same day: order unknown at day precision
                status, gap, r["reason"] = "DATE_NEEDED", 0, "same_day"
            elif a < b:
                status, gap = "TIME_CONSISTENT", (b - a).days
            else:
                status, gap = "RULED_OUT_BY_ORDER", (b - a).days
            r.update(index_start=_iso(a), marker_start=_iso(b), status=status, gap_days=gap)
            links.append(r)

        chains = self._maximal([r["rx_chain"] for r in self.q(Q_CHAINS, pid=pid)])
        loops = self._canonical_loops([r["rx_loop"] for r in self.q(Q_LOOPS, pid=pid)])
        meds = self.meds(pid)
        side = self.q(Q_CONTROL_SIDE_EFFECTS, pid=pid)[0]["flags"]
        pair_blind = len({(l["index_rx"], l["marker_rx"], l["cascade_id"]) for l in links})
        found = [l for l in links if l["status"] == "TIME_CONSISTENT"]
        return {
            "patient": self.patient(pid),
            "meds": meds,
            "links": links,
            "chains": chains,
            "loops": loops,
            "unchecked": [m for m in meds if not m["checked"] or m["partial"]],
            "controls": {
                "side_effect_list_flags": side,
                "order_blind_pair_lookup": pair_blind,
                "cascade_check_time_consistent": len(found),
                "cascade_check_date_needed": sum(1 for l in links if l["status"] == "DATE_NEEDED"),
                "ruled_out_by_order": sum(1 for l in links if l["status"] == "RULED_OUT_BY_ORDER"),
            },
            "revision": self.revision(),
            "queries": {"links": Q_LINKS.strip(), "chains": Q_CHAINS.strip(), "loops": Q_LOOPS.strip()},
        }

    @staticmethod
    def _maximal(chains: Iterable[List[str]]) -> List[List[str]]:
        """Keep only chains that are not a contiguous sub-chain of a longer one."""
        uniq = sorted({tuple(c) for c in chains}, key=lambda c: (-len(c), c))
        keep: List[tuple] = []
        for c in uniq:
            s = "|" + "|".join(c) + "|"
            if not any(s in "|" + "|".join(k) + "|" for k in keep):
                keep.append(c)
        return [list(c) for c in keep]

    @staticmethod
    def _canonical_loops(loops: Iterable[List[str]]) -> List[List[str]]:
        """Collapse rotations and repeats: [a,b,a] and [b,a,b] -> one loop [a,b]."""
        seen = {}
        for lp in loops:
            body = lp[:-1]
            # shortest repeating unit
            for n in range(1, len(body) + 1):
                if len(body) % n == 0 and body[:n] * (len(body) // n) == body:
                    body = body[:n]
                    break
            if len(set(body)) != len(body) or len(body) < 2:
                continue
            i = body.index(min(body))
            key = tuple(body[i:] + body[:i])
            seen[key] = list(key)
        return sorted(seen.values())

    # ---- name resolution ---------------------------------------------
    def _aliases(self) -> Dict[str, Dict[str, str]]:
        rows = self.q("MATCH (a:Alias)-[:NAME_OF]->(d:Drug) RETURN a.name AS name, d.id AS id, d.generic AS generic")
        return {r["name"]: r for r in rows}

    def resolve(self, text: str) -> Dict[str, Any]:
        """Map typed text to drugs. Never drops an ingredient silently.

        Returns {"drug_ids": [...], "unmatched": "words not recognised" or None}.
        'Lisinopril and hydrochlorothiazide 20/12.5 mg' -> two drugs; 'Advil PM' -> ibuprofen + unmatched 'pm'.
        """
        aliases = self._aliases()
        base = clean(text)
        whole = " ".join(_tokens(base.replace("/", "-")))
        if whole in aliases:  # e.g. 'Carbidopa/Levodopa' -> 'carbidopa-levodopa'
            return {"drug_ids": [aliases[whole]["id"]], "unmatched": None}
        ids: List[str] = []
        unmatched: List[str] = []
        for part in filter(None, (x.strip() for x in _SEPARATORS.split(base))):
            toks = _tokens(part)
            if not toks:
                continue
            for k in range(len(toks), 0, -1):
                key = " ".join(toks[:k])
                if key in aliases:
                    if aliases[key]["id"] not in ids:
                        ids.append(aliases[key]["id"])
                    rest = [t for t in toks[k:] if t not in _INSTRUCTIONS]
                    if rest:
                        unmatched.append(" ".join(rest))
                    break
            else:
                rest = [t for t in toks if t not in _INSTRUCTIONS]
                if rest:
                    unmatched.append(" ".join(rest))
        return {"drug_ids": ids, "unmatched": ", ".join(unmatched) or None}

    def suggest(self, text: str, n: int = 3) -> List[Dict[str, str]]:
        lookup = self._aliases()
        out, seen = [], set()
        for word in (_tokens(clean(text)) or [fold(text)])[:3]:
            for h in difflib.get_close_matches(word, list(lookup), n=n * 2, cutoff=0.6):
                r = lookup[h]
                if r["id"] not in seen:
                    seen.add(r["id"])
                    out.append({"drug_id": r["id"], "generic": r["generic"], "matched": h})
        return out[:n]

    # ---- writes ------------------------------------------------------
    def _new_rx_id(self, pid: str) -> str:
        rows = self.q("MATCH (r:Rx {pid: $pid}) RETURN count(r) AS n", pid=pid)
        n = rows[0]["n"] + 1
        while self.q("MATCH (r:Rx {id: $id}) RETURN r.id AS id", id=f"{pid}-RX{n}"):
            n += 1
        return f"{pid}-RX{n}"

    def _insert_rx(self, pid: str, entered_as: str, start: Optional[date], drug_ids: List[str],
                   unmatched: Optional[str], rx_id: Optional[str] = None) -> str:
        if not entered_as or not entered_as.strip():
            raise ValidationError("medicine name is required")
        if len(entered_as) > 120:
            raise ValidationError("medicine name is too long")
        self.patient(pid)
        rx_id = rx_id or self._new_rx_id(pid)
        if self.q("MATCH (r:Rx {id: $id}) RETURN r.id AS id", id=rx_id):
            raise ConflictError(f"rx id {rx_id} already exists")
        self.q(
            """MATCH (p:Patient {id: $pid})
               CREATE (p)-[:HAS_RX]->(:Rx {id: $id, pid: $pid, entered_as: $entered, start: $start,
                                           unmatched: $unmatched})""",
            pid=pid, id=rx_id, entered=entered_as.strip(), start=start, unmatched=unmatched,
        )
        for d in drug_ids:
            self.q("MATCH (r:Rx {id: $id}), (d:Drug {id: $d}) CREATE (r)-[:OF_DRUG]->(d)", id=rx_id, d=d)
        return rx_id

    def create_patient(self, name: str, meds: List[Dict[str, Any]], expected_revision: Optional[int],
                       age: Optional[int] = None) -> Dict[str, Any]:
        """A list typed or pasted by the user. Stored like the demo patients, flagged user_entered."""
        name = (name or "").strip()
        if not name:
            raise ValidationError("a label for the list is required")
        if len(name) > 60:
            raise ValidationError("label is too long (60 characters max)")
        if age is not None and (isinstance(age, bool) or not isinstance(age, int) or not 0 < age < 130):
            raise ValidationError("age must be a whole number of years")
        if not isinstance(meds, list) or not 1 <= len(meds) <= 40:
            raise ValidationError("add between 1 and 40 medicines")
        rows = []
        for i, m in enumerate(meds, 1):
            if not isinstance(m, dict) or not str(m.get("entered_as", "")).strip():
                raise ValidationError(f"medicine {i} needs a name")
            rows.append((str(m["entered_as"]), _parse_date(m.get("start"))))
        with self._tx():
            self._check_rev(expected_revision)
            n = self.q("MATCH (p:Patient {user_entered: true}) RETURN count(p) AS n")[0]["n"] + 1
            while self.q("MATCH (p:Patient {id: $id}) RETURN p.id AS id", id=f"P-LIST{n}"):
                n += 1
            pid = f"P-LIST{n}"
            sort = self.q("MATCH (p:Patient) RETURN coalesce(max(p.sort), 0) + 1 AS s")[0]["s"]
            self.q("""CREATE (:Patient {id: $id, name: $name, age: $age, blurb: $blurb, conditions: [],
                                        sort: $sort, synthetic: false, user_entered: true})""",
                   id=pid, name=name, age=age, sort=sort,
                   blurb="Entered in this app. Use made-up lists only, never real patient data.")
            for i, (entered, start) in enumerate(rows, 1):
                res = self.resolve(entered)
                self._insert_rx(pid, entered, start, res["drug_ids"], res["unmatched"], f"{pid}-RX{i}")
            rev = self._bump()
        return {"patient": pid, "revision": rev}

    def delete_patient(self, pid: str, expected_revision: Optional[int]) -> Dict[str, Any]:
        with self._tx():
            self._check_rev(expected_revision)
            rows = self.q("MATCH (p:Patient {id: $id}) RETURN p.user_entered AS u", id=pid)
            if not rows:
                raise NotFound(f"no patient {pid}")
            if not rows[0]["u"]:
                raise ValidationError("demo patients can't be deleted (use Reset to undo changes)")
            self.q("MATCH (p:Patient {id: $id}) OPTIONAL MATCH (p)-[:HAS_RX]->(r:Rx) DETACH DELETE p, r", id=pid)
            rev = self._bump()
        return {"deleted": pid, "revision": rev}

    def add_med(self, pid: str, entered_as: str, start: Optional[str], expected_revision: Optional[int],
                drug_id: Optional[str] = None, rx_id: Optional[str] = None) -> Dict[str, Any]:
        start_d = _parse_date(start)
        with self._tx():
            self._check_rev(expected_revision)
            if drug_id:
                if not self.q("MATCH (d:Drug {id: $d}) RETURN d.id AS id", d=drug_id):
                    raise ValidationError(f"unknown drug id {drug_id}")
                res = {"drug_ids": [drug_id], "unmatched": None}
            else:
                res = self.resolve(entered_as)
            new_id = self._insert_rx(pid, entered_as, start_d, res["drug_ids"], res["unmatched"], rx_id)
            rev = self._bump()
        return {"rx": new_id, "drug_id": (res["drug_ids"] or [None])[0], "drug_ids": res["drug_ids"],
                "unmatched": res["unmatched"], "revision": rev}

    def what_if(self, pid: str, entered_as: str, start: Optional[str]) -> Dict[str, Any]:
        """Add the medicine inside a transaction, read the new analysis, roll back."""
        start_d = _parse_date(start) or date.today()
        before = self.analysis(pid)
        before_keys = {(l["index_rx"], l["marker_rx"], l["cascade_id"]) for l in before["links"]}
        with self.lock:
            self.conn.autocommit = False
            try:
                res = self.resolve(entered_as)
                rx_id = self._insert_rx(pid, entered_as, start_d, res["drug_ids"], res["unmatched"],
                                        f"{pid}-WHATIF-{uuid.uuid4().hex[:8]}")
                generic = " + ".join(r["g"] for r in self.q(
                    "MATCH (d:Drug) WHERE d.id IN $ids RETURN d.generic AS g ORDER BY g", ids=res["drug_ids"])) or None
                after = self.analysis(pid)
            finally:
                self.conn.rollback()
                self.conn.autocommit = True
        new_links = [l for l in after["links"] if (l["index_rx"], l["marker_rx"], l["cascade_id"]) not in before_keys]
        still = self.q("MATCH (r:Rx {id: $id}) RETURN count(r) AS n", id=rx_id)[0]["n"]
        return {
            "proposed": {"rx": rx_id, "entered_as": entered_as, "drug_id": (res["drug_ids"] or [None])[0],
                         "drug_ids": res["drug_ids"], "generic": generic, "unmatched": res["unmatched"],
                         "start": _iso(start_d)},
            "recognised": bool(res["drug_ids"]),
            "new_links": new_links,
            "new_chains": [c for c in after["chains"] if rx_id in c],
            "new_loops": [lp for lp in after["loops"] if rx_id in lp],
            "rolled_back": still == 0,
            "revision": self.revision(),
        }

    def update_rx(self, rx_id: str, expected_revision: Optional[int], start: Optional[str] = None,
                  drug_id: Optional[str] = None, add_drug_id: Optional[str] = None) -> Dict[str, Any]:
        """drug_id replaces every recognised ingredient; add_drug_id adds one and keeps the rest."""
        with self._tx():
            self._check_rev(expected_revision)
            if not self.q("MATCH (r:Rx {id: $id}) RETURN r.id AS id", id=rx_id):
                raise NotFound(f"no rx {rx_id}")
            if start is not None:
                self.q("MATCH (r:Rx {id: $id}) SET r.start = $s", id=rx_id, s=_parse_date(start))
            if drug_id is not None:
                if not self.q("MATCH (d:Drug {id: $d}) RETURN d.id AS id", d=drug_id):
                    raise ValidationError(f"unknown drug id {drug_id}")
                self.q("MATCH (r:Rx {id: $id})-[o:OF_DRUG]->() DELETE o", id=rx_id)
                self.q("MATCH (r:Rx {id: $id}), (d:Drug {id: $d}) CREATE (r)-[:OF_DRUG]->(d)", id=rx_id, d=drug_id)
                self.q("MATCH (r:Rx {id: $id}) SET r.unmatched = null", id=rx_id)
            if add_drug_id is not None:
                if not self.q("MATCH (d:Drug {id: $d}) RETURN d.id AS id", d=add_drug_id):
                    raise ValidationError(f"unknown drug id {add_drug_id}")
                self.q("""MATCH (r:Rx {id: $id}), (d:Drug {id: $d})
                          WHERE NOT (r)-[:OF_DRUG]->(d)
                          CREATE (r)-[:OF_DRUG]->(d)""", id=rx_id, d=add_drug_id)
                self.q("MATCH (r:Rx {id: $id}) SET r.unmatched = null", id=rx_id)
            rev = self._bump()
        return {"rx": rx_id, "revision": rev}

    def remove_rx(self, rx_id: str, expected_revision: Optional[int]) -> Dict[str, Any]:
        with self._tx():
            self._check_rev(expected_revision)
            if not self.q("MATCH (r:Rx {id: $id}) RETURN r.id AS id", id=rx_id):
                raise NotFound(f"no rx {rx_id}")
            self.q("MATCH (r:Rx {id: $id}) DETACH DELETE r", id=rx_id)
            rev = self._bump()
        return {"rx": rx_id, "revision": rev}

    def stats(self) -> Dict[str, Any]:
        counts = self.q(
            """MATCH (n) WITH labels(n)[0] AS label, count(*) AS n RETURN label, n ORDER BY label"""
        )
        rels = self.q("MATCH ()-[r]->() RETURN type(r) AS type, count(*) AS n ORDER BY type")
        return {"nodes": counts, "relationships": rels, "revision": self.revision()}
