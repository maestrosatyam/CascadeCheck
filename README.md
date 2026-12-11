# <img src="docs/logo.svg" alt="" width="40" align="top"> Cascade Check

**Spot medicines that may exist to treat the side effects of other medicines.** Cascade Check traces time-ordered *prescribing cascades* through an embedded Relate graph. Every link cites the published consensus list it comes from.

> Synthetic patients only. Cascade Check is a review aid that produces questions for a prescriber. It is not medical advice and does not tell anyone to start, stop or change a medicine.

![Margaret's five-medicine cascade chain](docs/screenshot-chain.png)

## Use case

Older adults take many medicines from many clinicians, and medicines cause harm:

- **39%** of US adults aged 65+ took five or more prescription medicines (2009–2010) [3].
- Medicare beneficiaries saw a median of **two primary care physicians and five specialists, in four practices,** in a year (2000–2002 claims) [4].
- **34.5%** of US emergency department visits for adverse drug events were by adults 65+, and **43.6%** of those visits ended in hospital admission (2013–2014) [1].

A **prescribing cascade** is one way that harm compounds. A side effect of drug A is mistaken for a new condition and treated with drug B, which brings its own side effects. Cascades can be hard to see: the two drugs may come from different clinicians, weeks or months apart, and they are linked through a *symptom*, not a drug pair.

- **Common.** In hospitalised multimorbid older adults with polypharmacy, probable or possible cascades were found in **11–12%** of patients [5].
- **Measurable.** New calcium channel blocker users were about **twice as likely** as new ACE-inhibitor/ARB users to be dispensed a loop diuretic within 90 days (1.4% vs 0.7%; adjusted HR 1.68–2.40, an association) [6].
- **Already catalogued.** Expert consensus lists name the cascades that matter [10]. The prevalence study concludes: *"Practical tools are needed to assist prescribers"* [5].

**What Cascade Check does about it.** It turns those published lists into a graph. Then, for one patient's medication list, it traces the **time-ordered paths** where a later medicine *may* be treating an earlier one's side effect. That includes multi-step chains and loops, and every hop is cited. A side-effect list or a drug-pair checker can't show those paths. The output is a set of questions for the prescriber, prepared before a medication review or before a new prescription.

**Which relationships matter.** A cascade is a path, not a pair: *prescription → drug → drug class → can cause → adverse effect → often treated with → drug class → drug → later prescription*, where both middle edges come from the same published cascade and the second prescription starts after the first. Joining those hops end to end gives chains, and a path back to its start gives a loop.

**Who it's for:** a pharmacist or clinician preparing a medication review, such as the annual comprehensive medication review that Medicare Part D plans must offer eligible patients [11].

→ The evidence in detail, how each part of the design answers it, and the limits: **[Technical note: the problem, the evidence and the design](#technical-note-the-problem-the-evidence-and-the-design)**.

**In the demo:**

- Margaret's ibuprofen *may have* raised her blood pressure, which was then treated with amlodipine.
- Amlodipine may have caused ankle swelling, which was treated with furosemide.
- Furosemide may have caused incontinence, which was treated with oxybutynin.
- Oxybutynin may have caused confusion, which was treated with donepezil.
- Oxybutynin and donepezil also form a loop: each may worsen what the other treats.

## How it uses Relate

- **Mode: single file.** The store is `data/cascadecheck.rl`, committed in this repo.
- **Why this mode:**
  - The whole knowledge graph plus the demo patients is one small, inspectable file that a judge gets with `git clone`, with no server, account or key.
  - The app copies it to `.work/cascadecheck.rl` and writes only to that copy, so **Reset** is just a file copy.
  - A file store also makes the persistence proof concrete. The app closes the store, a separate process opens the same file read-only, and the app reopens it.
- **What the graph models.** Prescriptions, drugs, drug classes, adverse effects, the 23 published cascades and their sources, plus 224 brand and generic names used to recognise what was typed. Details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Relate features used:**
  - embedded Python binding (in-process, no server);
  - single-file persistence;
  - Cypher 25 **quantified path patterns** with `MATCH REPEATABLE ELEMENTS`: one query finds chains of 2–6 hops, and a second finds loops;
  - explicit **transactions**: every write is atomic and revision-checked, and "Before you prescribe" runs the new medicine inside a transaction that is **rolled back**;
  - uniqueness constraints on every id;
  - `read_only=True` opens for the inspector and for `python -m cascadecheck query`, which runs your own Cypher.

The chain query, exactly as the app runs it (`cascadecheck/repo.py`):

```cypher
MATCH REPEATABLE ELEMENTS path = (s:Rx {pid: $pid})
  ((x:Rx)-[:OF_DRUG]->(:Drug)-[:IN_CLASS]->(:DrugClass)-[cc:CAN_CAUSE]->(:Effect)
     -[tw:OFTEN_TREATED_WITH]->(:DrugClass)<-[:IN_CLASS]-(:Drug)<-[:OF_DRUG]-(y:Rx)
   WHERE y.pid = x.pid AND cc.cascade_id = tw.cascade_id
     AND x.start IS NOT NULL AND y.start IS NOT NULL AND x.start < y.start){2,6}
  (t:Rx)
RETURN [n IN nodes(path) WHERE n:Rx | n.id] AS rx_chain
```

## Setup and run

You need **Python 3.9 or newer**. It was tested on Linux x86_64 with Python 3.9.25, 3.12 and 3.14. The only dependency is the official `relate-db` 1.6.0 binary wheel. Wheels exist for Linux x86_64/aarch64, macOS Intel/Apple Silicon and Windows x64; nothing is compiled.

Clone this repository (GitHub's green **Code** button) and open a terminal inside it. First check that your Python is 3.9 or newer:

```bash
python3 --version
```

If it prints 3.8 or older, use a newer interpreter you have instead, for example `python3.12`. With an older Python, `pip` fails with *"No matching distribution found for relate-db==1.6.0"*.

macOS / Linux:

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install --only-binary=:all: --require-hashes -r requirements.txt
python -m cascadecheck serve
```

Windows (PowerShell):

```powershell
py -3.12 -m venv .venv          # or any installed 3.9+; `py --list` shows them
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass   # only if activation is blocked
.venv\Scripts\Activate.ps1
pip install --only-binary=:all: --require-hashes -r requirements.txt
python -m cascadecheck serve
```

Open **http://127.0.0.1:8765**. After `pip install`, no network is needed. If port 8765 is busy, use `python -m cascadecheck serve --port 8820` and open that port instead.

### What you should see first

Margaret (synthetic, 79) opens automatically, with the finding **"4 medicines may be treating side effects of other medicines"**. Below it is the five-medicine chain *ibuprofen → amlodipine → furosemide → oxybutynin → donepezil*, each hop with its gap in days and its ThinkCascades citation. Under that is the loop *oxybutynin ⇄ donepezil*.

Then try:

1. **Walter.**
   - Furosemide started *before* amlodipine, so that pair is listed under "Ruled out by timing".
   - "Tessalon Perles" was recognised as benzonatate but has no start date. Enter one (e.g. 2025-06-02) and the ACE-inhibitor cough cascade becomes time-consistent.
   - "Zyrtecc" is flagged **Not checked**. Click **Did you mean zyrtec (cetirizine)?**
2. **Rosa.**
   - No cascades. In **Before you prescribe**, type `Lasix 20 mg`.
   - The app shows it would start *amlodipine → peripheral edema → furosemide*. This was checked inside a Relate transaction and rolled back, so nothing was saved.

   ![Before you prescribe: Lasix checked in a rolled-back transaction](docs/screenshot-whatif.png)
3. **Prove it's on disk.** The app closes the store, runs `python -m cascadecheck inspect` in a separate process against the same file, shows that output and the file's SHA-256, then reopens.
4. **Reset demo data** restores the working copy from the committed baseline.

### Inspect the store without the app

```bash
python -m cascadecheck inspect                      # committed baseline, read-only (works even while the app runs)
python -m cascadecheck inspect --patient P-WALTER   # one patient
python -m cascadecheck inspect --store .work/cascadecheck.rl --json   # your working copy, as JSON
```

Some notes on the working copy:

- It exists only after you have run `serve` once.
- Relate locks a store while a process has it open, so stop the app before inspecting the working copy. The in-app **Prove it's on disk** button does this for you.
- To check the committed file: `(cd data && sha256sum -c cascadecheck.rl.sha256)`. On Windows, use `Get-FileHash data\cascadecheck.rl` and compare with `data\cascadecheck.rl.sha256`.

### Explore the graph with your own Cypher

`query` opens the store read-only (Relate refuses writes) and prints the rows. Stop the app first if you point it at `.work/`.

```bash
# Which published sources back the 23 cascades?
python -m cascadecheck query "MATCH (k:Cascade)-[:CITED_IN]->(s:Source) RETURN s.id AS source, count(k) AS cascades"

# What can furosemide cause, and what is that often treated with?
python -m cascadecheck query "MATCH (:Drug {generic:'furosemide'})-[:IN_CLASS]->()-[cc:CAN_CAUSE]->(e:Effect)-[tw:OFTEN_TREATED_WITH]->(m:DrugClass) WHERE cc.cascade_id = tw.cascade_id RETURN e.label AS can_cause, m.label AS often_treated_with, cc.cascade_id AS cascade"

# Every time-ordered cascade path in Walter's list, any length
python -m cascadecheck query "MATCH REPEATABLE ELEMENTS path = (s:Rx {pid:\$pid}) ((x:Rx)-[:OF_DRUG]->()-[:IN_CLASS]->()-[cc:CAN_CAUSE]->()-[tw:OFTEN_TREATED_WITH]->()<-[:IN_CLASS]-()<-[:OF_DRUG]-(y:Rx) WHERE y.pid = x.pid AND cc.cascade_id = tw.cascade_id AND x.start < y.start){1,6} (t) RETURN [n IN nodes(path) WHERE n:Rx | n.entered_as] AS path" --params '{"pid":"P-WALTER"}'
```

### Check your own list

Use **Check your own list** in the app to paste lines of `medicine name, YYYY-MM-DD`. The list is analysed with the same queries and stored in your working copy; **Reset** removes it. Use made-up lists only, never real patient data.

## Where the data lives

| Path | What |
|---|---|
| `data/cascadecheck.rl` | Committed Relate store (single file, baseline, never written by the app). Checksum in `data/cascadecheck.rl.sha256`. |
| `.work/cascadecheck.rl` | Your working copy. Created on first run, written by the app, replaced by Reset. Git-ignored. |
| `data/source/*.csv` | The cited knowledge base: `cascades.csv` (23 cascades with table/row locators), `drugs.csv`, `drug_classes.csv`, `sources.csv`. |
| `data/patients.json` | The three synthetic patients. |

Rebuild the store from those sources with `python -m cascadecheck build --out /tmp/rebuilt.rl`. `tests/test_baseline.py` checks that a rebuild gives the same answers as the committed file.

## Tests and measurements

```bash
pip install -r requirements-dev.txt
python -m pytest -q                  # 23 tests, real Relate engine, no mocks
python scripts/measure.py            # prints the table below (add --write to refresh evidence/measurements.json)
```

The tests cover the real Relate engine:

- chains, loops, ordering, date-needed and unrecognised names;
- what-if rollback;
- stale-revision (409) and id-collision writes;
- six concurrent writers, of which exactly one wins;
- reopen in a new process;
- reset;
- the committed store staying byte-identical.

Measured on the committed synthetic patients (`evidence/measurements.json`, Linux x86_64, Python 3.12):

| Patient | Medicines | Side-effect list flags | Pair lookup ignoring dates | Cascade Check: time-consistent | Ruled out by timing | Date needed | Chains / loops |
|---|---|---|---|---|---|---|---|
| Margaret | 8 | 8 | 5 | 4 | 1 | 0 | 1 / 1 |
| Walter | 7 (1 unrecognised) | 7 | 5 | 3 | 1 | 1 | 1 / 0 |
| Rosa | 4 | 2 | 0 | 0 | 0 | 0 | 0 / 0 |

- A cold start (new process, open store, analyse all three patients) takes about 0.2 s.
- One patient's analysis takes about 5–20 ms warm.

These are synthetic cases. They demonstrate behaviour; they don't measure clinical accuracy.

## Limitations

See also [section 6 of the technical note](#6-limitations-and-threats-to-validity).

- The app knows only the 23 cascades in `data/source/cascades.csv`. That is all 9 ThinkCascades items plus 14 from the 2025 list. "No pattern found" means none of *these* patterns, never "this list is safe".
- It matches at drug-class level. It does not consider dose, indication, kidney function or why a medicine was actually prescribed. A time-consistent link is a question for the prescriber, not a diagnosis.
- Name recognition is a curated 100-drug dictionary with fuzzy suggestions. Anything else is shown as "Not checked", never silently dropped.
- The app is single-user and local. Relate allows one process per store, so the inspector runs while the app is stopped, or through the in-app proof.

## Technical note: the problem, the evidence and the design

### 1. Problem definition
A prescribing cascade occurs when an adverse drug reaction is misinterpreted as a new medical condition and a second drug is prescribed to treat it [6, 7]. The second drug exposes the patient to its own adverse reactions, and the sequence can repeat. Cascades are one mechanism by which polypharmacy grows in older adults. An umbrella review calls them *"an underrecognized driver of inappropriate polypharmacy"* [8].

### 2. Scale of the underlying harm

| Measure | Figure | Source |
|---|---|---|
| Emergency department visits for adverse drug events, all ages, US 2013–2014 | 4.0 per 1,000 people per year; 27.3% ended in hospitalisation | [1] |
| Share of those visits by adults ≥65 | 34.5% (25.6% in 2005–2006); hospitalisation rate 43.6%, the highest of any age group | [1] |
| Emergency hospitalisations for adverse drug events, adults ≥65, US 2007–2009 | an estimated 99,628 per year (95% CI 55,531–143,724); 48.1% in adults ≥80 | [2] |
| Adults ≥65 taking ≥5 prescription medicines | 39.0% in 2009–2010 (12.8% in 1988); median 4 medicines | [3] |
| Physicians seen per Medicare beneficiary (2000–2002 claims) | median 2 primary care physicians and 5 specialists, in 4 practices, per year | [4] |

These rows describe adverse drug events, polypharmacy and fragmentation of care overall, not cascades specifically. The rows below are cascade-specific.

### 3. How common cascades are

| Setting | Finding | Source |
|---|---|---|
| 385 consecutive multimorbid older inpatients with polypharmacy (mean age 80) | Potential cascades in 39.4% (281 in 152 patients); probable or possible cascades in 11.4% (ThinkCascades) to 12.4%; exposed patients took a median of 12 daily drugs vs 9 | [5] |
| 41,086 adults ≥66 with hypertension newly dispensed a calcium channel blocker (Ontario) | Loop diuretic within 90 days in 1.4%, vs 0.7% (new ACE-inhibitor/ARB users) and 0.5% (unrelated new medicine). Adjusted HR vs ACE-inhibitor/ARB users 1.68 → 2.26 → 2.40 across months 1–3 | [6] |
| 44,884 older adults with dementia | After a cholinesterase inhibitor, 4.5% vs 3.1% received an anticholinergic for incontinence; adjusted HR 1.55 | [7] |
| Literature | 115 cascades with confirmed adverse reactions across 95 publications [9]; 84 adverse reactions potentially leading to cascades, across 156 primary studies plus 34 newer studies [8] | [8, 9] |

The cohort studies report associations in dispensing data, not confirmed causes.

The calcium channel blocker and cholinesterase inhibitor rows match hops in Margaret's demo:

- **CCB → edema → loop diuretic** is in her chain.
- **Cholinesterase inhibitor → incontinence → bladder anticholinergic** is one direction of her loop. The reverse direction, anticholinergic → cognitive impairment → cholinesterase inhibitor, comes from the consensus lists [10], not from this cohort.

### 4. Why cascades go unnoticed, and what Cascade Check does about each

| Why it's missed | Evidence | Design response in Cascade Check | Graph construct |
|---|---|---|---|
| The two drugs may be prescribed by different clinicians | Care is spread across a median of 2 primary care physicians and 5 specialists, in 4 practices [4] | Analyses the whole list as one graph, regardless of prescriber | `(:Patient)-[:HAS_RX]->(:Rx)` for every prescription |
| The link runs through a *condition*, not a drug pair, so pairwise interaction checks don't see it | Cascades are defined by a misinterpreted adverse reaction [6, 7] | Traverses drug → class → `CAN_CAUSE` → effect → `OFTEN_TREATED_WITH` → class → drug | Typed path through `:Effect` nodes, both edges from the same published cascade (`cascade_id`) |
| Order in time is the signal, and it can span months | The association grows across months 1–3 [6] | Requires the later drug to start after the earlier one; shows the gap in days; *rules out* reversed pairs instead of hiding them | `x.start < y.start` inside a quantified path pattern |
| A patient can have several cascades at once | 281 potential cascades in 152 patients [5] | Design choice: links that share a medicine are joined into chains of 2–6 hops, and loops are detected | `MATCH REPEATABLE ELEMENTS … {2,6}`, and `(s) … (s)` |
| Clinicians need a traceable reason, not a score | Consensus lists exist [10] | Every hop cites the source table and row; nothing is an opaque score | `(:Cascade)-[:CITED_IN]->(:Source)` |
| Some cascades can be prevented at the prescribing step | Dose-dependency information or recommendations to prevent or reverse were found for 52 of 115 cascades [9] | "Before you prescribe" tests a proposed drug in a transaction and rolls it back | Relate explicit transaction + `rollback()` |
| Most cascade research is retrospective and population-level | The most used identification method is prescription sequence symmetry analysis; the evidence is "largely retrospective" [8] | Works on one patient's list, locally, in milliseconds, with no data leaving the machine | Embedded single-file store |

### 5. Evaluation on the committed synthetic cases
Method: three synthetic patients (8, 7 and 4 medicines), each compared against two simpler controls over the *same* knowledge graph. The table below is produced by `python scripts/measure.py`; the raw output is in `evidence/measurements.json`.

| Patient | Control 1: side-effect list flags | Control 2: pair lookup ignoring dates | Cascade Check: time-consistent links | Ruled out by timing | Chains / loops |
|---|---|---|---|---|---|
| Margaret | 8 | 5 | 4 | 1 | 1 (5 medicines) / 1 |
| Walter | 7 | 5 | 3 | 1 | 1 (3 medicines) / 0 |
| Rosa | 2 | 0 | 0 | 0 | 0 / 0 |

- The side-effect list flags every risk and connects none.
- The pair lookup finds the right drug pairs, but can't tell a cascade from a pair started in the reverse order.
- Cascade Check keeps the time-consistent paths, explains each with a citation, and shows what it ruled out.

These are behavioural demonstrations on synthetic data. **They are not a measure of clinical sensitivity or specificity.**

### 6. Limitations and threats to validity
- **Coverage.** 23 cascades are encoded: all 9 ThinkCascades items and 14 of the 65 PIPC items. "No pattern found" never means "no cascade".
- **Granularity.** Matching is at drug-class level and day-level dates. Dose changes, indications, renal function and over-the-counter drugs are not modelled. Same-day starts are flagged "check the dates".
- **Causality.** A time-consistent link is a hypothesis for the prescriber, not a diagnosis. The cohort studies above report associations [6, 7].
- **Validation.** There is no clinical validation, and no claim of harm prevented or money saved.

### 7. References
1. Shehab N, et al. US emergency department visits for outpatient adverse drug events, 2013–2014. *JAMA* 2016;316(20):2115-25. [PMID 27893129](https://pubmed.ncbi.nlm.nih.gov/27893129/)
2. Budnitz DS, et al. Emergency hospitalizations for adverse drug events in older Americans. *N Engl J Med* 2011;365(21):2002-12. [PMID 22111719](https://pubmed.ncbi.nlm.nih.gov/22111719/)
3. Charlesworth CJ, et al. Polypharmacy among adults aged 65 years and older in the United States: 1988–2010. *J Gerontol A Biol Sci Med Sci* 2015;70(8):989-95. [PMID 25733718](https://pubmed.ncbi.nlm.nih.gov/25733718/)
4. Pham HH, et al. Care patterns in Medicare and their implications for pay for performance. *N Engl J Med* 2007;356(11):1130-9. [PMID 17360991](https://pubmed.ncbi.nlm.nih.gov/17360991/)
5. Daunt R, et al. Detection of potential prescribing cascades in multimorbid older patients hospitalised with acute illness: an observational prospective prevalence study. *Drugs Aging* 2025;42(6):535-46. [PMID 40183991](https://pubmed.ncbi.nlm.nih.gov/40183991/)
6. Savage RD, et al. Evaluation of a common prescribing cascade of calcium channel blockers and diuretics in older adults with hypertension. *JAMA Intern Med* 2020;180(5):643-51. [PMID 32091538](https://pubmed.ncbi.nlm.nih.gov/32091538/)
7. Gill SS, et al. A prescribing cascade involving cholinesterase inhibitors and anticholinergic drugs. *Arch Intern Med* 2005;165(7):808-13. [PMID 15824303](https://pubmed.ncbi.nlm.nih.gov/15824303/)
8. Carollo M, et al. Prescribing cascades: an umbrella review and updated systematic review. *Drugs Aging* 2026;43(5):397-424. [PMID 41949780](https://pubmed.ncbi.nlm.nih.gov/41949780/)
9. Adrien O, et al. Prescribing cascades with recommendations to prevent or reverse them: a systematic review. *Drugs Aging* 2023;40(12):1085-100. [PMID 37863868](https://pubmed.ncbi.nlm.nih.gov/37863868/) (correction: *Drugs Aging* 2025;42(7):675-86, PMID 40560467).
10. McCarthy LM, et al. ThinkCascades: a tool for identifying clinically important prescribing cascades affecting older people. *Drugs Aging* 2022;39(10):829-40. [PMID 36107399](https://pubmed.ncbi.nlm.nih.gov/36107399/). Rochon PA, et al. International expert panel's potentially inappropriate prescribing cascades list. *Eur Geriatr Med* 2025;16(5):1573-84. [PMID 40742670](https://pubmed.ncbi.nlm.nih.gov/40742670/) (CC BY 4.0).
11. 42 CFR 423.153(d), Medication therapy management programs. [eCFR](https://www.ecfr.gov/current/title-42/chapter-IV/subchapter-B/part-423/subpart-D/section-423.153)

## Sources and licences

- **Code:** MIT (see `LICENSE`).
- **Cascade definitions** are cited facts with table and row locators:
  - McCarthy LM et al., *ThinkCascades*, Drugs & Aging 2022 (PMC9477172);
  - Rochon PA et al., *International expert panel's potentially inappropriate prescribing cascades list*, Eur Geriatr Med 2025 (CC BY 4.0, PMC12712104).
- **Drug-to-class membership** follows the WHO ATC index (WHO Collaborating Centre for Drug Statistics Methodology), cited for non-commercial reference.
- **Data files** (`data/source/*.csv`, `data/patients.json`, `data/cascadecheck.rl`):
  - Cascade rows are short factual extracts with citations, not copies of the papers' text.
  - The PIPC 2025 list is CC BY 4.0 and attributed above.
  - ATC codes are © WHO Collaborating Centre for Drug Statistics Methodology and are included for non-commercial reference only.
  - The synthetic patients are original to this project and MIT-licensed with the code.
- **Third-party software:** `relate-db` 1.6.0 (Apache-2.0, Neo4j). Tests use `pytest` (MIT). The UI is hand-written HTML/CSS/JS with no external libraries, fonts or CDNs.
- Relate is a Neo4j product. This project is not endorsed by Neo4j.
