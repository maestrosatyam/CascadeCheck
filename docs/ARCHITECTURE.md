# Architecture

One local Python process. Relate runs embedded, inside that process, on a single-file store. There is no server to deploy, no account, no API key and no network call on the critical path.

```mermaid
flowchart LR
  subgraph Browser
    UI["Single page UI<br/>static/ (vanilla JS, no CDN)"]
  end
  subgraph "python -m cascadecheck serve"
    API["JSON API<br/>server.py (stdlib http.server)"]
    DBT["One store thread<br/>owns the Relate connection"]
    REPO["Repository<br/>repo.py: parameterized Cypher only"]
  end
  BASE[("data/cascadecheck.rl<br/>committed baseline")]
  WORK[(".work/cascadecheck.rl<br/>working copy")]
  INSPECT["python -m cascadecheck inspect<br/>separate process, read-only"]
  UI -- "fetch /api/*" --> API --> DBT --> REPO --> WORK
  BASE -- "copy on first run / Reset" --> WORK
  API -- "Prove it's on disk: close, spawn, reopen" --> INSPECT
  INSPECT -. "read_only=True" .-> WORK
```

## Graph model

```
(:Patient)-[:HAS_RX]->(:Rx {start, entered_as})-[:OF_DRUG]->(:Drug)-[:IN_CLASS]->(:DrugClass)
(:DrugClass)-[:CAN_CAUSE {cascade_id, source_id}]->(:Effect)-[:OFTEN_TREATED_WITH {cascade_id, source_id}]->(:DrugClass)
(:Cascade)-[:INDEX_CLASS]->(:DrugClass), (:Cascade)-[:VIA]->(:Effect), (:Cascade)-[:MARKER_CLASS]->(:DrugClass), (:Cascade)-[:CITED_IN]->(:Source)
(:Alias {name})-[:NAME_OF]->(:Drug)          # generic and brand names, used to resolve what was typed
(:Meta {id:'store', revision})                # optimistic concurrency for writes
(:Cascade)-[:INDEX_CLASS|VIA|MARKER_CLASS]->() # descriptive copy for browsing; traversals use the cascade_id edges above
```

- **Why `Rx` nodes, not `TAKES` edges.** Each prescription is its own node with its own start date. A chain query can then require each hop to start after the previous one, and two prescriptions of the same drug stay distinct.
- **Why edges carry `cascade_id`.** `CAN_CAUSE` and `OFTEN_TREATED_WITH` exist once per published cascade. A hop counts only when both edges come from the *same* published cascade (`cc.cascade_id = tw.cascade_id`). Otherwise a class that causes edema plus a different class that is treated for edema would be stitched into an unpublished pattern.

## The three traversals (repo.py)

1. **Links.** One-hop cascades within one patient. Each link is classified from the stored start dates as `TIME_CONSISTENT`, `DATE_NEEDED` or `RULED_OUT_BY_ORDER`.
2. **Chains.** A Cypher 25 quantified path pattern repeats the hop 2–6 times, with each hop starting after the previous one:

   ```cypher
   MATCH REPEATABLE ELEMENTS path = (s:Rx {pid: $pid})
     ((x:Rx)-[:OF_DRUG]->(:Drug)-[:IN_CLASS]->(:DrugClass)-[cc:CAN_CAUSE]->(:Effect)
        -[tw:OFTEN_TREATED_WITH]->(:DrugClass)<-[:IN_CLASS]-(:Drug)<-[:OF_DRUG]-(y:Rx)
      WHERE y.pid = x.pid AND cc.cascade_id = tw.cascade_id
        AND x.start IS NOT NULL AND y.start IS NOT NULL AND x.start < y.start){2,6}
     (t:Rx)
   RETURN [n IN nodes(path) WHERE n:Rx | n.id] AS rx_chain
   ```

   `REPEATABLE ELEMENTS` is required. Consecutive hops share the middle drug's `OF_DRUG`/`IN_CLASS` relationships, so the default "different relationships" mode would stop every chain after one hop.
3. **Loops.** The same hop pattern returns to its start node: `(s) (hop){2,4} (s)`. That finds two or more medicines that each may worsen what another one treats.

## Writes and safety

- **Transactions.** Every write runs in a Relate explicit transaction (`autocommit = False`, then `commit`/`rollback`). The transaction checks `expected_revision`, so a stale write gets HTTP 409 and changes nothing.
- **What-if.** "Before you prescribe" inserts the proposed prescription, recomputes all three traversals, then calls `rollback()`. The response reports `rolled_back: true` after re-reading the store.
- **Threads.** Relate connections are thread-affine (DB-API threadsafety 1). The server therefore gives the connection one dedicated thread and marshals every store call onto it, which also serialises writers.
- **Store lock.** A store held open by one process is locked against other processes. That is why "Prove it's on disk" closes the connection, runs the inspector in a child process, and then reopens.
- **Baseline.** The committed baseline is never opened for writing by the app. Reset copies it over the working copy.
