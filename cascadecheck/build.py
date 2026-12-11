"""Build the committed baseline store from the cited CSV sources and the synthetic patients.

    python -m cascadecheck build            # writes data/cascadecheck.rl (refuses to overwrite)
    python -m cascadecheck build --force    # rebuild in place
"""
from __future__ import annotations

import csv
import os
import shutil
import hashlib
import json
from pathlib import Path
from typing import Dict, List

import relate

from .repo import Repo, normalise_name

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
SRC = DATA / "source"


def _rows(name: str, src: Path = SRC) -> List[Dict[str, str]]:
    with open(src / name, newline="", encoding="utf-8") as f:
        return [{k.strip(): (v or "").strip() for k, v in r.items()} for r in csv.DictReader(f)]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def build(out: Path, force: bool = False, src: Path = SRC, patients_path: Path = DATA / "patients.json") -> Dict[str, int]:
    final = Path(out)
    if final.exists():
        if not force:
            raise SystemExit(f"{final} exists; pass --force to rebuild")
        if final.is_dir():
            raise SystemExit(f"{final} is a directory; refusing to replace it")
    # Build into a temporary file and swap it in only after every step succeeded,
    # so a failed build never damages the existing store.
    # (the temporary name keeps the .rl suffix: Relate treats other paths as directory stores)
    out = final.with_name(final.stem + ".building.rl")
    if out.is_dir():
        shutil.rmtree(out)
    elif out.exists():
        out.unlink()

    sources = _rows("sources.csv", src)
    classes = _rows("drug_classes.csv", src)
    drugs = _rows("drugs.csv", src)
    cascades = _rows("cascades.csv", src)
    patients = json.loads(Path(patients_path).read_text(encoding="utf-8"))

    conn = relate.connect(str(out))
    try:
        q = lambda cypher_, **p: list(conn.execute(cypher_, p))  # noqa: E731
        for label, prop in [("Patient", "id"), ("Rx", "id"), ("Drug", "id"), ("DrugClass", "id"), ("Effect", "id"),
                            ("Cascade", "id"), ("Source", "id"), ("Alias", "name"), ("Meta", "id")]:
            q(f"CREATE CONSTRAINT {label.lower()}_{prop}_unique IF NOT EXISTS FOR (n:{label}) REQUIRE n.{prop} IS UNIQUE")
        conn.autocommit = False
        q("CREATE (:Meta {id: 'store', revision: 0, app: 'cascadecheck', kb: 'see data/source/*.csv',"
          " synthetic_patients: true})")
        for s in sources:
            q("CREATE (:Source {id: $id, citation: $c, url: $u, access_note: $a})",
              id=s["source_id"], c=s["citation"], u=s["url"], a=s.get("access_note", ""))
        for c in classes:
            q("CREATE (:DrugClass {id: $id, label: $l, description: $d, classification: $s})",
              id=c["class_id"], l=c["label"], d=c.get("description_short", ""), s=c.get("classification_source", ""))
        alias_seen: Dict[str, str] = {}
        for d in drugs:
            q("CREATE (:Drug {id: $id, generic: $g, atc: $atc})", id=d["drug_id"], g=d["generic_name"], atc=d.get("atc_code", ""))
            for cid in filter(None, (x.strip() for x in d["class_ids"].split(";"))):
                n = q("MATCH (d:Drug {id: $d}), (c:DrugClass {id: $c}) CREATE (d)-[:IN_CLASS]->(c) RETURN 1 AS ok", d=d["drug_id"], c=cid)
                if not n:
                    raise SystemExit(f"drug {d['drug_id']} references unknown class {cid}")
            names = [d["generic_name"]] + [b for b in d.get("brand_aliases", "").split(";") if b.strip()]
            for raw in names:
                a = normalise_name(raw)
                if not a:
                    continue
                if a in alias_seen and alias_seen[a] != d["drug_id"]:
                    raise SystemExit(f"alias {a!r} maps to both {alias_seen[a]} and {d['drug_id']}")
                if a in alias_seen:
                    continue
                alias_seen[a] = d["drug_id"]
                q("MATCH (d:Drug {id: $d}) CREATE (:Alias {name: $a, kind: $k})-[:NAME_OF]->(d)",
                  d=d["drug_id"], a=a, k="generic" if raw == d["generic_name"] else "brand")
        effects = {}
        for k in cascades:
            effects.setdefault(k["adverse_effect_id"], k["adverse_effect_label"])
        for eid, label in effects.items():
            q("CREATE (:Effect {id: $id, label: $l})", id=eid, l=label)
        for k in cascades:
            p = dict(k=k["cascade_id"], i=k["index_class_id"], e=k["adverse_effect_id"], m=k["marker_class_id"],
                     s=k["source_id"], loc=k.get("source_locator", ""), note=k.get("note", ""))
            ok = q("""MATCH (i:DrugClass {id: $i}), (e:Effect {id: $e}), (m:DrugClass {id: $m}), (s:Source {id: $s})
                      CREATE (c:Cascade {id: $k, locator: $loc, note: $note})-[:CITED_IN]->(s),
                             (c)-[:INDEX_CLASS]->(i), (c)-[:VIA]->(e), (c)-[:MARKER_CLASS]->(m),
                             (i)-[:CAN_CAUSE {cascade_id: $k, source_id: $s}]->(e),
                             (e)-[:OFTEN_TREATED_WITH {cascade_id: $k, source_id: $s}]->(m)
                      RETURN 1 AS ok""", **p)
            if not ok:
                raise SystemExit(f"cascade {k['cascade_id']} references an unknown class/effect/source")
        for order, pt in enumerate(patients["patients"]):
            q("CREATE (:Patient {id: $id, name: $n, age: $a, blurb: $b, conditions: $c, sort: $o, synthetic: true})",
              id=pt["id"], n=pt["name"], a=pt["age"], b=pt.get("blurb", ""), c=pt.get("conditions", []), o=order)
        conn.commit()
        conn.autocommit = True
        conn.close()
    except BaseException:
        try:
            conn.close()
        finally:
            out.unlink(missing_ok=True)
        raise

    try:
        repo = Repo(out)
    except Exception:
        out.unlink(missing_ok=True)
        raise
    try:
        for pt in patients["patients"]:
            for m in pt["meds"]:
                repo.add_med(pt["id"], m["entered_as"], m.get("start"), repo.revision(), rx_id=m["rx"])
        repo.q("MATCH (m:Meta {id: 'store'}) SET m.revision = 0")
        stats = repo.stats()
    except BaseException:
        repo.close()
        out.unlink(missing_ok=True)
        raise
    repo.close()
    os.replace(out, final)
    digest = sha256(final)
    final.with_name(final.name + ".sha256").write_text(f"{digest}  {final.name}\n")
    return {"sources": len(sources), "classes": len(classes), "drugs": len(drugs), "cascades": len(cascades),
            "patients": len(patients["patients"]), "aliases": len(alias_seen), "stats": stats, "sha256": digest}
