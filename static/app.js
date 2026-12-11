/* Cascade Check UI. Vanilla JS, no dependencies, no network beyond this server.
 * The browser never sends Cypher: it calls the narrow JSON API in cascadecheck/server.py.
 */
'use strict';

(function () {
  // ------------------------------------------------------------------ state
  const state = {
    meta: null,
    patients: [],
    pid: null,
    data: null,          // GET /api/patients/{id}
    revision: null,
    loadSeq: 0,
    whatif: null,        // {request, response}
  };

  const $ = (sel) => document.querySelector(sel);
  const SVGNS = 'http://www.w3.org/2000/svg';
  const SPINNER_DELAY = 250; // ms: avoid flashing a loading state for fast responses

  // ------------------------------------------------------------------ API
  class ApiError extends Error {
    constructor(message, status, body, network) {
      super(message);
      this.status = status;
      this.body = body;
      this.network = !!network;
    }
  }

  async function api(method, path, body) {
    const init = { method, cache: 'no-store', headers: {} };
    // Every write is JSON (the server rejects other content types with 415 as a cross-site guard).
    if (method !== 'GET' && method !== 'HEAD') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body === undefined ? {} : body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (e) {
      throw new ApiError('Can’t reach the Cascade Check server. Check that it is still running, then try again.', 0, null, true);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!res.ok) {
      const msg = (data && data.error) || `The server answered ${res.status} ${res.statusText || ''}`.trim();
      throw new ApiError(msg, res.status, data, false);
    }
    return data;
  }

  // ------------------------------------------------------------------ DOM helpers
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, children);
    return el;
  }

  function append(el, children) {
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : String(c));
    }
    return el;
  }

  function icon(name, cls) {
    const s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('class', 'icon' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('focusable', 'false');
    const u = document.createElementNS(SVGNS, 'use');
    u.setAttribute('href', '#i-' + name);
    s.append(u);
    return s;
  }

  const sr = (text) => h('span', { class: 'sr-only' }, text);

  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
  function replace(el, ...children) { clear(el); return append(el, children); }

  let liveTimer = 0;
  function announce(text) {
    const live = $('#live');
    live.textContent = '';
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { live.textContent = text; }, 60);
  }

  // Busy state for a button that does not flash on fast responses and keeps focus.
  async function withBusy(btn, fn) {
    if (btn.getAttribute('aria-disabled') === 'true') return undefined;
    btn.setAttribute('aria-disabled', 'true');
    const t = setTimeout(() => btn.classList.add('is-busy'), SPINNER_DELAY);
    try {
      return await fn();
    } finally {
      clearTimeout(t);
      btn.classList.remove('is-busy');
      btn.removeAttribute('aria-disabled');
    }
  }

  function notice(kind, message, actions) {
    const iconName = kind === 'error' ? 'alert' : kind === 'warn' ? 'alert' : 'info';
    return h('div', { class: `notice notice--${kind}`, role: kind === 'error' ? 'alert' : 'status' },
      icon(iconName),
      h('div', { class: 'notice-body' },
        h('p', null, message),
        actions && actions.length ? h('div', { class: 'notice-actions' }, actions) : null));
  }

  function showGlobal(kind, message, actions) {
    replace($('#notice'), notice(kind, message, actions));
  }
  function clearGlobal() { clear($('#notice')); }

  // ------------------------------------------------------------------ formatting
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function parseISO(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
  }
  function fmtDate(iso) {
    const p = parseISO(iso);
    return p ? `${p.d} ${MONTHS[p.m - 1]} ${p.y}` : '';
  }
  function dateEl(iso) {
    if (!iso) return null;
    return h('time', { datetime: iso, title: iso, 'aria-label': fmtDate(iso) }, fmtDate(iso));
  }
  function todayISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function daysBetween(a, b) {
    const pa = parseISO(a), pb = parseISO(b);
    if (!pa || !pb) return null;
    return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
  }
  function plural(n, one, many) { return `${n} ${n === 1 ? one : (many || one + 's')}`; }
  function lcFirst(s) {
    s = String(s || '');
    return /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
  }
  function ucFirst(s) { s = String(s || ''); return s ? s[0].toUpperCase() + s.slice(1) : s; }
  function gapText(days) {
    if (days === null || days === undefined) return 'date needed';
    if (days === 0) return 'same day';
    if (days > 0) return `${plural(days, 'day')} later`;
    return `${plural(-days, 'day')} earlier`;
  }
  function firstName(name) {
    const clean = String(name || '').replace(/\([^)]*\)/g, '').trim();
    return clean.split(/\s+/)[0] || 'the patient';
  }
  /** Drop a class label that is contained in a longer one ("Cholinesterase inhibitor" vs "... or memantine"). */
  function dedupeLabels(labels) {
    const uniq = [...new Set((labels || []).filter(Boolean))];
    return uniq.filter((a) => !uniq.some((b) => b !== a && b.length > a.length && b.toLowerCase().includes(a.toLowerCase())));
  }
  function possessive(name) { return /s$/i.test(name) ? `${name}’` : `${name}’s`; }
  /** "Margaret’s" for demo patients; "this patient’s" for user lists, whose label is not a name. */
  function whose(patient) { return patient && patient.user_entered ? 'this patient’s' : possessive(firstName(patient && patient.name)); }
  function safeUrl(u) { return /^https?:\/\//i.test(u || '') ? u : null; }
  function joinList(items) {
    if (items.length <= 1) return items.join('');
    return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
  }

  // ------------------------------------------------------------------ data helpers
  const TC = 'TIME_CONSISTENT', DN = 'DATE_NEEDED', RO = 'RULED_OUT_BY_ORDER';
  const pairKey = (a, b) => a + '\u0000' + b;
  // DATE_NEEDED has two causes: a missing start date, or both started the same day.
  const isSameDay = (l) => l.reason === 'same_day' || (l.reason == null && l.gap_days === 0 && l.index_start && l.marker_start);
  const isPartial = (m) => !!(m.checked && m.partial);

  function buildRxMap(meds, links, proposed) {
    const m = new Map();
    for (const med of meds || []) {
      m.set(med.rx, {
        rx: med.rx, name: med.generic || med.entered_as, entered: med.entered_as,
        start: med.start, cls: dedupeLabels(med.classes).join(' · '), checked: med.checked,
      });
    }
    for (const l of links || []) {
      if (!m.has(l.index_rx)) m.set(l.index_rx, { rx: l.index_rx, name: l.index_drug, start: l.index_start, cls: l.index_class_label, checked: true });
      if (!m.has(l.marker_rx)) m.set(l.marker_rx, { rx: l.marker_rx, name: l.marker_drug, start: l.marker_start, cls: l.marker_class_label, checked: true });
    }
    if (proposed && m.has(proposed.rx)) {
      const p = m.get(proposed.rx);
      p.proposed = true;
      if (proposed.generic) p.name = proposed.generic;
      p.entered = proposed.entered_as;
      p.start = proposed.start;
    }
    return m;
  }

  function linksBetween(links, a, b, statuses) {
    return links.filter((l) => l.index_rx === a && l.marker_rx === b && (!statuses || statuses.includes(l.status)));
  }

  function chainPairs(chains) {
    const s = new Set();
    for (const c of chains) for (let i = 0; i + 1 < c.length; i++) s.add(pairKey(c[i], c[i + 1]));
    return s;
  }

  // ------------------------------------------------------------------ ribbons
  const SOURCE_NAMES = { THINKCASCADES_2022: 'ThinkCascades 2022', PIPC_2025: 'PIPC list 2025' };
  function sourceName(id) {
    if (!id) return 'Source';
    if (SOURCE_NAMES[id]) return SOURCE_NAMES[id];
    // Fallback for sources added later: SOME_NAME_2020 -> "Some Name 2020"
    return String(id).split('_').map((w) => (/^\d+$/.test(w) ? w : w[0] + w.slice(1).toLowerCase())).join(' ');
  }

  function citeChip(l) {
    const src = sourceName(l.source_id);
    const aria = `Source: ${src}${l.locator ? ', ' + l.locator : ''}${l.citation ? '. ' + l.citation : ''}`;
    const url = safeUrl(l.url);
    const inner = [icon('book'), h('span', { class: 'cite-text' },
      h('span', { class: 'cite-src' }, src),
      l.locator ? h('span', { class: 'cite-loc' }, l.locator) : null)];
    if (!url) return h('span', { class: 'cite', title: l.citation || '' }, inner, sr(l.citation ? `. ${l.citation}` : ''));
    return h('a', {
      class: 'cite', href: url, target: '_blank', rel: 'noopener noreferrer',
      title: (l.citation || src) + ' (opens in a new tab)', 'aria-label': aria + ' (opens in a new tab)',
    }, inner);
  }

  function drugPill(info, opts) {
    opts = opts || {};
    const cls = ['drug'];
    if (info.proposed) cls.push('drug--proposed');
    if (opts.ret) cls.push('drug--return');
    return h('div', { class: cls.join(' ') },
      opts.ret ? h('span', { class: 'drug-tag' }, icon('loop'), 'back to') : null,
      info.proposed ? h('span', { class: 'drug-tag' }, 'Proposed') : null,
      h('span', { class: 'drug-name' }, info.name || info.entered || info.rx),
      !opts.ret && info.cls ? h('span', { class: 'drug-class' }, info.cls) : null,
      opts.ret ? null : (info.start
        ? h('span', { class: 'drug-date' }, sr('started '), dateEl(info.start))
        : h('span', { class: 'drug-missing' }, icon('calendar'), 'Date needed')));
  }

  function hopEl(hopLinks, opts) {
    opts = opts || {};
    const effects = [];
    const seen = new Set();
    for (const l of hopLinks) {
      if (seen.has(l.effect)) continue;
      seen.add(l.effect);
      effects.push(h('span', { class: 'hop-effect' }, sr('may cause '), l.effect_label, sr(', often treated with')));
    }
    const first = hopLinks[0];
    let gap = null;
    if (!opts.hideGap && first) {
      const amber = first.status === DN;
      gap = h('span', { class: 'gap' + (amber ? ' gap--amber' : '') },
        amber ? icon('calendar') : null,
        first.status === RO ? `started ${plural(-first.gap_days, 'day')} before`
          : (first.status === DN && isSameDay(first) ? 'same day' : gapText(first.status === DN ? null : first.gap_days)));
    }
    const cites = [];
    const seenCite = new Set();
    for (const l of hopLinks) {
      const k = l.source_id + '|' + l.locator;
      if (seenCite.has(k)) continue;
      seenCite.add(k);
      cites.push(citeChip(l));
    }
    return h('div', { class: 'hop' + (opts.muted ? ' hop--muted' : '') },
      h('span', { class: 'hop-effects' }, effects),
      h('span', { class: 'hop-line', 'aria-hidden': 'true' }),
      h('span', { class: 'hop-meta' }, gap, cites));
  }

  function describeRibbon(seq, links, rxMap) {
    const parts = [];
    for (let i = 0; i < seq.length; i++) {
      const info = rxMap.get(seq[i]) || { name: seq[i] };
      parts.push(info.name);
      if (i + 1 < seq.length) {
        const ls = linksBetween(links, seq[i], seq[i + 1]);
        if (ls.length) parts.push(`may cause ${lcFirst(ls[0].effect_label)}, treated with`);
      }
    }
    return parts.join(' ');
  }

  /** A path ribbon: drug, hop, drug, hop, ... For loops the first drug is repeated at the end. */
  function ribbon(rxIds, links, rxMap, opts) {
    opts = opts || {};
    const seq = opts.loop ? rxIds.concat([rxIds[0]]) : rxIds.slice();
    const list = h('ol', { class: 'ribbon', 'aria-label': (opts.loop ? 'Loop: ' : 'Path: ') + describeRibbon(seq, links, rxMap) });
    for (let i = 0; i < seq.length; i++) {
      const base = rxMap.get(seq[i]) || { rx: seq[i], name: seq[i] };
      // Show the class that takes part in these links (a drug can be in several classes).
      const labels = [];
      for (const l of links) {
        if (i > 0 && l.index_rx === seq[i - 1] && l.marker_rx === seq[i]) labels.push(l.marker_class_label);
        if (i + 1 < seq.length && l.index_rx === seq[i] && l.marker_rx === seq[i + 1]) labels.push(l.index_class_label);
      }
      const uniq = dedupeLabels(labels);
      const info = uniq.length ? Object.assign({}, base, { cls: uniq.join(' · ') }) : base;
      // Each step is "hop + next drug", so a wrapped line always starts with an arrow, never ends with one.
      let hop = null;
      if (i > 0) {
        let hl = linksBetween(links, seq[i - 1], seq[i], opts.statuses || [TC]);
        if (!hl.length && opts.loop) hl = linksBetween(links, seq[i - 1], seq[i]);
        hop = hopEl(hl, { hideGap: opts.loop, muted: opts.muted });
      }
      list.append(h('li', { class: 'step' }, hop, drugPill(info, { ret: opts.loop && i === seq.length - 1 })));
    }
    return h('div', { class: 'ribbon-wrap' }, list);
  }

  function notesFor(links) {
    const seen = new Set();
    const items = [];
    for (const l of links) {
      const note = (l.note || '').trim();
      const key = l.cascade_id + '|' + note;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(h('li', null,
        h('strong', null, `${l.index_drug} → ${lcFirst(l.effect_label)} → ${l.marker_drug}: `),
        `${sourceName(l.source_id)}, ${l.locator || 'no locator'}.`, note ? ' ' + note : ''));
    }
    if (!items.length) return null;
    return h('details', { class: 'evidence' },
      h('summary', null, `Evidence (${items.length})`),
      h('ul', { class: 'finding-notes' }, items));
  }

  function chainFinding(chain, links, rxMap) {
    const hopLinks = [];
    for (let i = 0; i + 1 < chain.length; i++) hopLinks.push(...linksBetween(links, chain[i], chain[i + 1], [TC]));
    const first = rxMap.get(chain[0]), last = rxMap.get(chain[chain.length - 1]);
    const span = first && last ? daysBetween(first.start, last.start) : null;
    return h('li', { class: 'finding finding--chain' },
      h('div', { class: 'finding-head' },
        h('span', { class: 'finding-title' }, icon('chain'), `Possible chain of ${chain.length} medicines`),
        h('span', { class: 'finding-meta' }, `${plural(chain.length - 1, 'link')}` + (span !== null ? ` over ${plural(span, 'day')}` : ''))),
      ribbon(chain, links, rxMap),
      notesFor(hopLinks));
  }

  /** Links of one status between the same two list entries (a combination product can match twice). */
  function groupLinks(links) {
    const groups = new Map();
    for (const l of links) {
      const k = pairKey(l.index_rx, l.marker_rx) + '\u0000' + l.status + '\u0000' + (isSameDay(l) ? 's' : '');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(l);
    }
    return [...groups.values()];
  }

  function linkFinding(group, rxMap, kind) {
    const l = group[0];
    const statuses = [l.status];
    const nameOf = (rx, fallback) => (rxMap.get(rx) || {}).name || fallback;
    const idxName = nameOf(l.index_rx, l.index_drug), mkName = nameOf(l.marker_rx, l.marker_drug);
    const titles = {
      [TC]: ['chain', 'Possible cascade', 'finding'],
      [DN]: ['calendar', 'Order unknown', 'finding finding--amber'],
      [RO]: ['slash', 'Ruled out by timing', 'finding finding--muted'],
    };
    let [ic, title, cls] = titles[kind || l.status];
    if (l.status === DN && isSameDay(l)) title = 'Started the same day — order can’t be told from dates';
    let explain = null;
    if (l.status === DN && isSameDay(l)) {
      explain = h('p', { class: 'finding-explain' },
        `${ucFirst(idxName)} and ${mkName} were started the same day (${fmtDate(l.index_start)}), so the order can’t be told from dates. Check which came first.`);
    } else if (l.status === DN) {
      const missing = [];
      if (!l.index_start) missing.push(idxName);
      if (!l.marker_start) missing.push(mkName);
      explain = h('p', { class: 'finding-explain' },
        `This pair matches a published cascade, but the start date for ${joinList(missing)} is missing, so the order can’t be checked.`);
    } else if (l.status === RO) {
      explain = h('p', { class: 'finding-explain' },
        `${ucFirst(mkName)} was started ${plural(-l.gap_days, 'day')} before ${idxName}, so it wasn’t started to treat a side effect of ${idxName}.`);
    }
    const actions = [];
    if (l.status === DN) {
      const missingRx = [];
      if (!l.index_start) missingRx.push([l.index_rx, idxName]);
      if (!l.marker_start) missingRx.push([l.marker_rx, mkName]);
      for (const [rx, name] of missingRx) {
        actions.push(h('button', { type: 'button', class: 'btn btn-secondary btn-small', onclick: () => focusDateInput(rx) },
          icon('calendar'), `Add start date for ${name}`));
      }
    }
    return h('li', { class: cls },
      h('div', { class: 'finding-head' }, h('span', { class: 'finding-title' }, icon(ic), title)),
      explain,
      ribbon([l.index_rx, l.marker_rx], group, rxMap, { statuses, muted: l.status !== TC }),
      actions.length ? h('div', { class: 'notice-actions' }, actions) : null,
      l.status === TC ? notesFor(group) : null);
  }

  function loopFinding(loop, links, rxMap) {
    const names = loop.map((rx) => (rxMap.get(rx) || { name: rx }).name);
    return h('li', { class: 'finding finding--loop' },
      h('div', { class: 'finding-head' },
        h('span', { class: 'finding-title' }, icon('loop'),
          loop.length === 2 ? 'These two may work against each other' : `These ${loop.length} may work against each other`)),
      h('p', { class: 'finding-explain' },
        `${ucFirst(joinList(names))}: each may cause something ${loop.length === 2 ? 'the other' : 'the next'} is often used to treat. This is about the combination, so it applies whichever was started first.`),
      ribbon(loop, links, rxMap, { loop: true }));
  }

  // ------------------------------------------------------------------ render: picker
  function renderPatients() {
    const list = $('#patient-list');
    list.removeAttribute('aria-busy');
    if (!state.patients.length) {
      replace(list, h('li', { class: 'empty' }, 'No patients in this store yet.'));
      return;
    }
    replace(list, state.patients.map((p) => {
      const current = p.id === state.pid;
      return h('li', null,
        h('button', {
          type: 'button', class: 'patient-card', 'aria-current': current ? 'true' : null,
          onclick: () => selectPatient(p.id, true),
        },
        h('span', { class: 'patient-card-name' }, h('span', null, p.name),
          current ? h('span', { class: 'selected-tag' }, icon('check'), 'Showing') : null),
        p.user_entered ? h('span', { class: 'list-tag' }, 'Your list') : null,
        h('span', { class: 'patient-card-meta' }, [p.age ? `Age ${p.age}` : null, plural(p.med_count, 'medicine')].filter(Boolean).join(' · ')),
        p.blurb && !p.user_entered ? h('span', { class: 'patient-card-blurb' }, p.blurb) : null));
    }));
  }

  // ------------------------------------------------------------------ render: patient
  function renderPatientHead() {
    const p = state.data.patient;
    const conditions = (p.conditions || []).filter(Boolean);
    replace($('#patient-head'),
      h('h2', { id: 'patient-name' }, p.name),
      p.user_entered
        ? h('span', { class: 'synthetic-badge synthetic-badge--own' }, icon('info'), 'Your list')
        : h('span', { class: 'synthetic-badge' }, icon('info'), 'Synthetic patient'),
      p.age ? h('span', { class: 'patient-age' }, `Age ${p.age}`) : null,
      p.user_entered ? h('button', { type: 'button', class: 'btn btn-secondary btn-small head-delete', onclick: (e) => deleteList(p, e.currentTarget) },
        icon('trash'), 'Delete list') : null,
      p.blurb ? h('p', { class: 'patient-sub' }, p.blurb) : null,
      conditions.length ? h('ul', { class: 'conditions', 'aria-label': 'Recorded conditions' },
        h('li', { class: 'conditions-label' }, 'Conditions:'),
        conditions.map((c) => h('li', { class: 'chip' }, c))) : null);
  }

  function renderMeds() {
    const { meds, links } = state.data;
    const list = $('#med-list');
    if (!meds.length) {
      replace(list, h('li', { class: 'empty' }, 'No medicines recorded. Use “Before you prescribe” to check and add one.'));
      return;
    }
    replace(list, meds.map((m) => {
      const cls = ['med'];
      if (!m.checked) cls.push('med--unchecked');
      if (isPartial(m)) cls.push('med--partial');
      // A missing date only blocks a verdict when this medicine sits on a cascade link.
      const dateMatters = !m.start && links.some((l) => l.status === 'DATE_NEEDED' && (l.index_rx === m.rx || l.marker_rx === m.rx));
      if (dateMatters) cls.push('med--nodate');

      const roles = [];
      for (const l of links) {
        if (l.status !== TC) continue;
        if (l.marker_rx === m.rx) roles.push(h('li', { class: 'med-role' }, icon('chain'), `May be treating ${lcFirst(l.effect_label)} from ${l.index_drug}`));
        if (l.index_rx === m.rx) roles.push(h('li', { class: 'med-role' }, icon('alert'), `Can cause ${lcFirst(l.effect_label)}, later treated with ${l.marker_drug}`));
      }

      const nameId = `med-name-${m.rx}`;
      return h('li', { class: cls.join(' '), tabindex: '-1', dataset: { rx: m.rx }, 'aria-labelledby': nameId },
        h('span', { class: 'med-dot', 'aria-hidden': 'true' }),
        h('p', { class: 'med-date' }, m.start
          ? [icon('calendar'), sr('Started '), dateEl(m.start)]
          : dateMatters
            ? h('span', { class: 'status-pill status-pill--amber' }, icon('calendar'), 'Date needed')
            : h('span', { class: 'status-pill status-pill--muted' }, icon('calendar'), 'Start date not recorded')),
        h('p', { class: 'med-entered', id: nameId }, m.entered_as),
        !m.checked
          ? h('p', { class: 'med-resolved' }, h('span', { class: 'status-pill status-pill--muted' }, icon('help'), 'Not checked'),
            h('span', { class: 'med-class' }, 'name not recognised'))
          : [isPartial(m)
            ? h('p', { class: 'med-resolved' }, h('span', { class: 'status-pill status-pill--amber' }, icon('alert'), 'Partly checked'),
              h('span', { class: 'med-class' }, `“${m.unmatched}” not recognised`))
            : null,
          h('p', { class: 'med-resolved' }, icon('check'), sr(isPartial(m) ? 'Partly checked as ' : 'Checked as '), h('span', null, m.generic)),
          h('p', { class: 'med-classline' }, m.classes && m.classes.length
            ? dedupeLabels(m.classes).join(' · ')
            : 'Recognised · not in any listed cascade')],
        roles.length ? h('ul', { class: 'med-roles' }, roles) : null,
        !m.checked || isPartial(m) ? unrecognisedPanel(m) : null,
        dateMatters ? datePanel(m) : null,
        h('div', { class: 'med-actions' },
          h('button', { type: 'button', class: 'btn btn-link btn-quiet btn-small', onclick: (e) => removeMed(m, e.currentTarget) },
            icon('trash'), 'Remove', sr(` ${m.entered_as} from the list`))));
    }));
  }

  function suggestionButtons(m, suggestions) {
    // Partly checked: add the drug and keep what was already recognised (add_drug_id).
    // Not checked at all: set the drug (drug_id).
    const partial = isPartial(m);
    return h('div', { class: 'suggestions' }, suggestions.map((s) => {
      const via = s.matched && s.matched.toLowerCase() !== String(s.generic).toLowerCase() ? ` (${s.matched})` : '';
      const label = partial ? `Also check as ${s.generic}${via}` : (via ? `Did you mean ${s.matched} (${s.generic})?` : `Did you mean ${s.generic}?`);
      return h('button', { type: 'button', class: 'btn btn-secondary btn-small', onclick: (e) => fixDrug(m, s, e.currentTarget) },
        partial ? icon('plus') : null, label);
    }));
  }

  function unrecognisedPanel(m) {
    const errSlot = h('div');
    const results = h('div', { 'aria-live': 'polite' });
    const inputId = `respell-${m.rx}`;
    const input = h('input', { id: inputId, type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '120' });
    const form = h('form', { class: 'fix-row', novalidate: true, onsubmit: (e) => {
      e.preventDefault();
      const btn = form.querySelector('button');
      const q = input.value.trim();
      clear(errSlot);
      if (!q) { input.setAttribute('aria-invalid', 'true'); replace(errSlot, h('p', { class: 'field-error' }, icon('alert'), 'Type a name to search for.')); input.focus(); return; }
      input.removeAttribute('aria-invalid');
      withBusy(btn, async () => {
        try {
          const r = await api('GET', '/api/suggest/' + encodeURIComponent(q));
          const sug = r.suggestions || [];
          replace(results, sug.length ? suggestionButtons(m, sug)
            : h('p', null, `No match for “${q}” in the knowledge base. This medicine stays ${isPartial(m) ? 'partly checked' : 'unchecked'}.`));
        } catch (err) { replace(errSlot, errorNotice(err, () => form.requestSubmit())); }
      });
    } },
    h('div', { class: 'field' }, h('label', { for: inputId }, 'Try another spelling'), input),
    h('button', { type: 'submit', class: 'btn btn-secondary btn-small' }, 'Find'));

    const sug = m.suggestions || [];
    const partial = isPartial(m);
    return h('div', { class: 'fix-panel' + (partial ? ' fix-panel--amber' : '') },
      partial
        ? h('p', null, h('strong', null, 'Partly checked: '), `only ${m.generic} was checked. “${m.unmatched}” wasn’t recognised, so anything it refers to was left out of the analysis.`)
        : h('p', null, h('strong', null, 'Not checked: '), `“${m.entered_as}” isn’t in the knowledge base, so it was left out of the analysis.`),
      sug.length ? suggestionButtons(m, sug) : h('p', null, 'No close match found.'),
      form, results, errSlot);
  }

  function datePanel(m) {
    const inputId = `date-${m.rx}`;
    const errId = `date-err-${m.rx}`;
    const errSlot = h('div', { id: errId });
    const input = h('input', { id: inputId, type: 'date', max: todayISO(), 'aria-describedby': errId, 'data-date-for': m.rx });
    const form = h('form', { class: 'fix-row', novalidate: true, onsubmit: (e) => {
      e.preventDefault();
      clear(errSlot);
      if (!input.value) {
        input.setAttribute('aria-invalid', 'true');
        replace(errSlot, h('p', { class: 'field-error' }, icon('alert'), 'Choose a start date first.'));
        input.focus();
        return;
      }
      input.removeAttribute('aria-invalid');
      saveDate(m, input.value, form.querySelector('button'), errSlot);
    } },
    h('div', { class: 'field' }, h('label', { for: inputId }, `Start date for ${m.generic || m.entered_as}`), input),
    h('button', { type: 'submit', class: 'btn btn-primary btn-small' }, 'Save date'));
    return h('div', { class: 'fix-panel fix-panel--amber' },
      h('p', null, 'Without a start date, the order of events can’t be checked.'),
      form, errSlot);
  }

  function renderFindings() {
    const d = state.data;
    const links = d.links;
    const rxMap = buildRxMap(d.meds, links);
    const tc = links.filter((l) => l.status === TC);
    const dn = links.filter((l) => l.status === DN);
    const ro = links.filter((l) => l.status === RO);
    const inChain = chainPairs(d.chains);
    const single = tc.filter((l) => !inChain.has(pairKey(l.index_rx, l.marker_rx)));
    const treating = new Set(tc.map((l) => l.marker_rx)).size;
    const unchecked = d.unchecked || [];

    const out = [];
    // Summary
    const summaryText = treating
      ? (treating === 1 ? '1 medicine may be treating a side effect of another medicine' : `${treating} medicines may be treating side effects of other medicines`)
      : (links.length ? 'No time-consistent prescribing cascades found in this list' : 'No prescribing cascades found in this list');
    const chips = [];
    if (d.chains.length) chips.push(h('li', { class: 'summary-chip' }, icon('chain'), plural(d.chains.length, 'chain')));
    if (d.loops.length) chips.push(h('li', { class: 'summary-chip' }, icon('loop'), plural(d.loops.length, 'loop')));
    if (single.length) chips.push(h('li', { class: 'summary-chip' }, icon('chain'), plural(single.length, 'single link')));
    if (dn.length) chips.push(h('li', { class: 'summary-chip summary-chip--amber' }, icon('calendar'), `${plural(dn.length, 'pair')} to check dates`));
    if (unchecked.length) chips.push(h('li', { class: 'summary-chip' }, icon('help'), `${plural(unchecked.length, 'medicine')} not fully checked`));
    if (ro.length) chips.push(h('li', { class: 'summary-chip' }, icon('slash'), `${ro.length} ruled out by timing`));
    out.push(h('div', { class: 'summary-block' },
      h('p', { class: 'summary', id: 'summary' }, summaryText),
      tc.length && tc.length !== treating
        ? h('p', { class: 'summary-sub' }, `${plural(tc.length, 'time-ordered link')} across ${plural(treating, 'medicine')}`) : null,
      chips.length ? h('ul', { class: 'summary-chips', 'aria-label': 'Summary counts' }, chips) : null,
      h('p', { class: 'summary-note' }, treating
        ? 'Each link pairs a medicine that can cause a side effect with a later medicine often used to treat it. Every link cites its published source.'
        : 'Cascade Check only knows the published cascades in its knowledge base, so this is not a clean bill of health.')));

    if (!links.length) {
      const checked = d.meds.filter((m) => m.checked && !m.partial).length;
      out.push(h('div', { class: 'empty empty--calm' },
        h('p', { class: 'empty-title' }, icon('check'), `No published cascade pattern found · ${checked} of ${plural(d.meds.length, 'medicine')} ${checked === d.meds.length ? 'checked' : 'fully checked'}`),
        h('p', null, 'Thinking of starting something new? Check it against this list before it is prescribed.'),
        h('button', { type: 'button', class: 'btn btn-secondary btn-small', onclick: () => { const i = $('#whatif-name'); i.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }); i.focus({ preventScroll: true }); } },
          icon('flask'), 'Go to “Before you prescribe”')));
    }

    if (unchecked.length) {
      const why = (m) => (isPartial(m) ? `${m.entered_as} (“${m.unmatched}” not recognised)` : `${m.entered_as} (name not recognised)`);
      out.push(notice('warn', `${plural(unchecked.length, 'medicine')} ${unchecked.length === 1 ? 'is' : 'are'} not fully checked: ${unchecked.map(why).join('; ')}.`,
        [h('button', { type: 'button', class: 'btn btn-secondary btn-small', onclick: () => focusMed(unchecked[0].rx) }, 'Fix in the list')]));
    }

    if (d.chains.length) {
      out.push(h('section', { class: 'group', 'aria-labelledby': 'g-chains' },
        h('h4', { class: 'group-title', id: 'g-chains' }, icon('chain'), 'Chains', h('span', { class: 'count' }, `(${d.chains.length})`)),
        h('ol', { class: 'finding-list' }, d.chains.map((c) => chainFinding(c, links, rxMap)))));
    }
    if (single.length) {
      out.push(h('section', { class: 'group', 'aria-labelledby': 'g-single' },
        h('h4', { class: 'group-title', id: 'g-single' }, icon('chain'), d.chains.length ? 'Other single links' : 'Possible cascades', h('span', { class: 'count' }, `(${single.length})`)),
        h('ol', { class: 'finding-list' }, groupLinks(single).map((g) => linkFinding(g, rxMap)))));
    }
    if (d.loops.length) {
      out.push(h('section', { class: 'group', 'aria-labelledby': 'g-loops' },
        h('h4', { class: 'group-title', id: 'g-loops' }, icon('loop'), 'Loops', h('span', { class: 'count' }, `(${d.loops.length})`)),
        h('ol', { class: 'finding-list' }, d.loops.map((lp) => loopFinding(lp, links, rxMap)))));
    }
    if (dn.length) {
      out.push(h('section', { class: 'group group--amber', 'aria-labelledby': 'g-dates' },
        h('h4', { class: 'group-title', id: 'g-dates' }, icon('calendar'), 'Check the dates', h('span', { class: 'count' }, `(${dn.length})`)),
        h('ol', { class: 'finding-list' }, groupLinks(dn).map((g) => linkFinding(g, rxMap)))));
    }
    if (ro.length) {
      out.push(h('details', { class: 'disclosure' },
        h('summary', null, icon('slash'), 'Ruled out by timing', h('span', { class: 'count' }, `(${ro.length})`)),
        h('div', { class: 'disclosure-body' },
          h('p', { class: 'finding-explain' }, 'These pairs match a published cascade, but the suspected treatment was started first. Shown for transparency.'),
          h('ol', { class: 'finding-list' }, groupLinks(ro).map((g) => linkFinding(g, rxMap))))));
    }

    const sources = sourcesBlock(links);
    if (sources) out.push(sources);

    replace($('#findings'), out);
  }

  function sourcesBlock(links) {
    const by = new Map();
    for (const l of links) {
      if (!by.has(l.source_id)) by.set(l.source_id, { l, locators: new Set() });
      if (l.locator) by.get(l.source_id).locators.add(l.locator);
    }
    if (!by.size) return null;
    return h('div', { class: 'sources' },
      h('h4', null, 'Sources cited'),
      h('ul', null, [...by.values()].map(({ l, locators }) => {
        const url = safeUrl(l.url);
        return h('li', null, h('strong', null, sourceName(l.source_id)), ' · ',
          url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, l.citation || url, sr(' (opens in a new tab)')) : (l.citation || ''),
          locators.size ? h('span', { class: 'sources-locs' }, ` Cited: ${[...locators].join('; ')}`) : '');
      })));
  }

  // ------------------------------------------------------------------ questions
  function buildQuestions() {
    const d = state.data;
    const whoseP = whose(d.patient);
    const qs = [];
    const seen = new Set();
    const add = (q) => { if (!seen.has(q)) { seen.add(q); qs.push(q); } };
    for (const l of d.links.filter((x) => x.status === TC)) {
      add(`Could ${whoseP} ${lcFirst(l.effect_label)} be related to ${l.index_drug} (started ${fmtDate(l.index_start)}) rather than a new condition that needed ${l.marker_drug} (started ${fmtDate(l.marker_start)})?`);
    }
    for (const lp of d.loops) {
      const rxMap = buildRxMap(d.meds, d.links);
      const names = lp.map((rx) => (rxMap.get(rx) || { name: rx }).name);
      const effects = [];
      for (let i = 0; i < lp.length; i++) {
        const a = lp[i], b = lp[(i + 1) % lp.length];
        const l = linksBetween(d.links, a, b)[0];
        if (l) effects.push(`${l.index_drug} can cause ${lcFirst(l.effect_label)}, which ${l.marker_drug} is used to treat`);
      }
      add(`${ucFirst(joinList(names))} may work against each other (${effects.join('; ')}). Has the combination been reviewed as a whole?`);
    }
    for (const l of d.links.filter((x) => x.status === DN && isSameDay(x))) {
      add(`${ucFirst(l.index_drug)} and ${l.marker_drug} were both started on ${fmtDate(l.index_start)}. Which came first? If ${l.marker_drug} came after, could it be treating ${lcFirst(l.effect_label)} caused by ${l.index_drug}?`);
    }
    for (const l of d.links.filter((x) => x.status === DN && !isSameDay(x))) {
      const missing = [];
      if (!l.index_start) missing.push(l.index_drug);
      if (!l.marker_start) missing.push(l.marker_drug);
      add(`When was ${joinList(missing)} started? If ${l.marker_drug} came after ${l.index_drug}, could it be treating ${lcFirst(l.effect_label)} caused by ${l.index_drug}?`);
    }
    return qs;
  }

  function renderQuestions() {
    const qs = buildQuestions();
    const btn = $('#copy-questions');
    btn.hidden = !qs.length;
    replace($('#questions'), qs.length
      ? h('ol', { class: 'question-list' }, qs.map((q) => h('li', null, q)))
      : h('p', { class: 'empty' }, 'No questions yet: there are no time-consistent links, loops or missing dates to ask about.'));
  }

  function questionsText() {
    const d = state.data;
    const qs = buildQuestions();
    const srcs = new Map();
    for (const l of d.links) srcs.set(l.source_id, `${sourceName(l.source_id)}: ${l.citation}${safeUrl(l.url) && !String(l.citation).includes(l.url) ? ' ' + l.url : ''}`);
    return [
      `Questions for the prescriber: ${d.patient.name} (${d.patient.user_entered ? 'user-entered list, made-up data' : 'synthetic patient'})`,
      'Prepared with Cascade Check, a medication review aid. Not medical advice; not a recommendation to stop, start or change any medicine.',
      '',
      ...qs.map((q, i) => `${i + 1}. ${q}`),
      '',
      srcs.size ? 'Sources:' : '',
      ...[...srcs.values()].map((s) => `- ${s}`),
    ].join('\n').trim() + '\n';
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); return; } catch (e) { /* fall through: permission denied in some embedded browsers */ }
    }
    const ta = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;left:-9999px;top:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('copy failed');
  }

  // ------------------------------------------------------------------ compare + queries
  function renderCompare() {
    const c = state.data.controls;
    const tile = (num, name, text, extra, ours, tag) => h('li', { class: 'tile' + (ours ? ' tile--ours' : '') },
      h('span', { class: 'tile-tag' }, tag),
      h('span', { class: 'tile-num' }, String(num)),
      h('span', { class: 'tile-name' }, name),
      h('p', null, text),
      extra ? h('p', { class: 'tile-extra' }, extra) : null);
    replace($('#compare'),
      tile(c.side_effect_list_flags, 'side-effect flags', 'A flat side-effect list: every known side effect of every medicine. Long, and nothing connects one medicine to another.', null, false, 'Side-effect list'),
      tile(c.order_blind_pair_lookup, 'matching pairs', 'An order-blind pair lookup, like an interaction checker: pairs that match a published cascade, ignoring which came first.', null, false, 'Pair lookup'),
      tile(c.cascade_check_time_consistent, 'time-ordered links', 'Only pairs where the suspected cause was started first, joined into chains and loops by graph traversal.',
        [c.cascade_check_date_needed ? `${c.cascade_check_date_needed} to check dates` : null,
          c.ruled_out_by_order ? `${c.ruled_out_by_order} ruled out by timing` : null].filter(Boolean).join(' · ') || null, true, 'Cascade Check'));
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function highlightCypher(q) {
    // Input is escaped first; only our own spans are added afterwards.
    let s = escapeHtml(q);
    s = s.replace(/MATCH REPEATABLE ELEMENTS/g, '\u0003');
    s = s.replace(/\)\{(\d+),(\d+)\}/g, ')\u0001{$1,$2}\u0002');
    s = s.replace(/\b(OPTIONAL MATCH|MATCH|WHERE|RETURN|ORDER BY|AND|IS NOT NULL|IN|WITH|AS|collect|count|coalesce|nodes|DISTINCT)\b/g, '<span class="kw">$1</span>');
    s = s.replace(/\$[a-z_]+/g, '<span class="param">$&</span>');
    return s.replace(/\u0003/g, '<mark>MATCH REPEATABLE ELEMENTS</mark>')
      .replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>');
  }

  function renderQueries() {
    const q = state.data.queries || {};
    const blurbs = {
      chains: 'Chains: a quantified path pattern repeats the cascade hop 2 to 6 times, requiring each medicine to start before the next.',
      loops: 'Loops: the same hop repeated 2 to 4 times, returning to the starting medicine. No time ordering.',
      links: 'Links: every single hop for this patient, with the cascade and the source that cites it.',
    };
    const order = ['chains', 'loops', 'links'].filter((k) => q[k]).concat(Object.keys(q).filter((k) => !blurbs[k]));
    const body = $('#queries');
    clear(body);
    body.append(h('p', { class: 'card-sub' }, 'Read-only. These are the queries the server ran for this patient; the browser only calls the JSON API.'));
    for (const k of order) {
      const pre = h('pre', { class: 'code', tabindex: '0', 'aria-label': `Cypher query: ${k}` });
      const code = h('code');
      code.innerHTML = highlightCypher(q[k]);
      pre.append(code);
      body.append(h('div', { class: 'query-block' },
        h('h4', null, k[0].toUpperCase() + k.slice(1)),
        blurbs[k] ? h('p', null, blurbs[k]) : null,
        pre));
    }
  }

  // ------------------------------------------------------------------ footer
  function renderFooter() {
    const m = state.meta;
    if (!m) return;
    const sum = (arr) => (arr || []).reduce((a, x) => a + (x.n || 0), 0);
    const stats = m.stats || {};
    replace($('#footer'),
      h('ul', { class: 'footer-facts' },
        h('li', null, 'Relate ', h('strong', null, m.relate_version)),
        h('li', null, `Store: ${m.store_mode} `, h('code', null, m.working_copy)),
        h('li', null, 'Revision ', h('strong', null, String(stats.revision ?? state.revision ?? '?'))),
        h('li', null, `${sum(stats.nodes).toLocaleString()} nodes · ${sum(stats.relationships).toLocaleString()} relationships`),
        h('li', null, 'Baseline ', h('code', { title: m.baseline_sha256 }, m.baseline),
          ' ', h('span', { title: m.baseline_sha256 }, `sha256 ${String(m.baseline_sha256 || '').slice(0, 12)}…`))),
      h('p', { class: 'footer-note' }, 'Demo patients are synthetic; lists you add are stored only in this app’s working copy. Cascade Check is a review aid that suggests questions for the prescriber; it is not medical advice.'));
  }

  async function refreshMeta() {
    try {
      state.meta = await api('GET', '/api/meta');
      renderFooter();
    } catch (err) {
      replace($('#footer'), h('p', null, `Store details unavailable: ${err.message}`));
    }
  }

  async function refreshPatients() {
    try {
      const r = await api('GET', '/api/patients');
      state.patients = r.patients || [];
      renderPatients();
    } catch (err) { /* the picker keeps its last good state; the main view reports errors */ }
  }

  // ------------------------------------------------------------------ errors
  function errorNotice(err, retry) {
    if (err.network) {
      return notice('error', err.message, retry ? [h('button', { type: 'button', class: 'btn btn-secondary btn-small', onclick: retry }, icon('reset'), 'Retry')] : null);
    }
    return notice('error', err.message || 'Something went wrong.');
  }

  /** Common handling for writes. Returns true if handled as a conflict (caller should stop). */
  async function handleWriteError(err, slot, retry) {
    if (err.status === 409) {
      await loadPatient(state.pid, { quiet: true });
      showGlobal('info', 'Someone changed this list, so the latest version was reloaded. Please check it and try again.');
      announce('Someone changed this list. Reloaded the latest version.');
      return true;
    }
    if (slot) replace(slot, errorNotice(err, retry));
    announce('Error: ' + err.message);
    return false;
  }

  // ------------------------------------------------------------------ writes
  async function afterWrite(message, focusRx) {
    await loadPatient(state.pid, { quiet: true });
    refreshPatients();
    refreshMeta();
    announce(message + ' ' + ($('#summary') ? $('#summary').textContent + '.' : ''));
    if (focusRx) focusMed(focusRx);
  }

  async function saveDate(m, iso, btn, errSlot) {
    await withBusy(btn, async () => {
      try {
        await api('PATCH', '/api/rx/' + encodeURIComponent(m.rx), { expected_revision: state.revision, start: iso });
        clearGlobal();
        await afterWrite(`Saved start date ${fmtDate(iso)} for ${m.generic || m.entered_as}. Findings updated.`, m.rx);
      } catch (err) {
        await handleWriteError(err, errSlot, () => saveDate(m, iso, btn, errSlot));
      }
    });
  }

  async function fixDrug(m, s, btn) {
    const panel = btn.closest('.fix-panel');
    let slot = panel.querySelector('.write-err');
    if (!slot) { slot = h('div', { class: 'write-err' }); panel.append(slot); }
    await withBusy(btn, async () => {
      try {
        const partial = isPartial(m);
        const body = partial
          ? { expected_revision: state.revision, add_drug_id: s.drug_id }
          : { expected_revision: state.revision, drug_id: s.drug_id };
        await api('PATCH', '/api/rx/' + encodeURIComponent(m.rx), body);
        clearGlobal();
        await afterWrite(partial
          ? `“${m.entered_as}” is now also checked as ${s.generic}, alongside ${m.generic}. Findings updated.`
          : `“${m.entered_as}” is now checked as ${s.generic}. Findings updated.`, m.rx);
      } catch (err) {
        await handleWriteError(err, slot, () => fixDrug(m, s, btn));
      }
    });
  }

  async function removeMed(m, btn) {
    const ok = await confirmDialog({
      title: `Remove ${m.entered_as}?`,
      body: `This removes it from ${whose(state.data.patient)} medication list in the demo store. “Reset demo data” restores it.`,
      confirm: 'Remove',
    });
    if (!ok) { btn.focus(); return; }
    await withBusy(btn, async () => {
      try {
        await api('DELETE', '/api/rx/' + encodeURIComponent(m.rx), { expected_revision: state.revision });
        clearGlobal();
        await afterWrite(`Removed ${m.entered_as}.`);
        $('#meds-h').setAttribute('tabindex', '-1');
        $('#meds-h').focus();
      } catch (err) {
        if (!(await handleWriteError(err, null))) showGlobal('error', `Couldn’t remove ${m.entered_as}: ${err.message}`);
      }
    });
  }

  function focusMed(rx) {
    const el = document.querySelector(`.med[data-rx="${CSS.escape(rx)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    const target = el.querySelector('.fix-panel input') || el;
    target.focus({ preventScroll: true });
  }

  function focusDateInput(rx) {
    const input = document.querySelector(`input[data-date-for="${CSS.escape(rx)}"]`);
    if (input) {
      input.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      input.focus({ preventScroll: true });
    } else focusMed(rx);
  }

  const prefersReducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ------------------------------------------------------------------ what-if
  function setupWhatIf() {
    const form = $('#whatif-form');
    const name = $('#whatif-name');
    const date = $('#whatif-date');
    const err = $('#whatif-name-err');
    date.value = todayISO();
    name.addEventListener('input', () => { if (name.value.trim()) { name.removeAttribute('aria-invalid'); err.hidden = true; } });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const entered = name.value.trim();
      if (!entered) {
        name.setAttribute('aria-invalid', 'true');
        replace(err, icon('alert'), 'Enter a medicine name to check.');
        err.hidden = false;
        name.focus();
        return;
      }
      name.removeAttribute('aria-invalid');
      err.hidden = true;
      runWhatIf(entered, date.value || todayISO());
    });
  }

  async function runWhatIf(entered, start) {
    if (!state.data) return;
    const btn = $('#whatif-submit');
    const out = $('#whatif-result');
    const pid = state.pid;
    await withBusy(btn, async () => {
      try {
        const r = await api('POST', `/api/patients/${encodeURIComponent(pid)}/whatif`, { entered_as: entered, start });
        if (pid !== state.pid) return;
        state.whatif = { request: { entered_as: entered, start }, response: r };
        renderWhatIf();
      } catch (err) {
        replace(out, errorNotice(err, () => runWhatIf(entered, start)));
        announce('Check failed: ' + err.message);
      }
    });
  }

  function renderWhatIf() {
    const out = $('#whatif-result');
    const w = state.whatif;
    if (!w) { clear(out); return; }
    const r = w.response;
    const req = w.request;
    const allLinks = state.data.links.concat(r.new_links || []);
    const rxMap = buildRxMap(state.data.meds, allLinks, r.proposed);
    const tcNew = (r.new_links || []).filter((l) => l.status === TC);
    const covered = chainPairs(r.new_chains || []);
    const singles = tcNew.filter((l) => !covered.has(pairKey(l.index_rx, l.marker_rx)));
    const n = (r.new_chains || []).length + singles.length;
    const loops = r.new_loops || [];
    const other = (r.new_links || []).filter((l) => l.status !== TC);
    const shownName = r.proposed.generic || (rxMap.get(r.proposed.rx) || {}).name || req.entered_as;

    const parts = [];
    if (!r.recognised) {
      const sugSlot = h('div', { 'aria-live': 'polite' });
      parts.push(notice('warn', `“${req.entered_as}” isn’t in the knowledge base, so it couldn’t be checked. No cascades can be shown for it.`));
      parts.push(sugSlot);
      api('GET', '/api/suggest/' + encodeURIComponent(req.entered_as)).then((s) => {
        const sug = (s && s.suggestions) || [];
        if (!sug.length) return;
        replace(sugSlot, h('div', { class: 'suggestions' }, sug.map((x) => h('button', {
          type: 'button', class: 'btn btn-secondary btn-small',
          onclick: () => { $('#whatif-name').value = x.generic; runWhatIf(x.generic, req.start); },
        }, `Check ${x.generic} instead`))));
      }).catch(() => {});
    } else {
      let headline = n
        ? `Would start or extend ${plural(n, 'possible cascade')}`
        : 'No new time-ordered cascades with this list';
      if (loops.length) headline += ` and form ${plural(loops.length, 'loop')}`;
      parts.push(h('p', { class: 'whatif-headline' }, icon(n || loops.length ? 'alert' : 'check'),
        h('span', null, headline, h('span', { class: 'finding-meta' }, ` · ${shownName} from ${fmtDate(r.proposed.start)}`))));
      if (r.proposed.unmatched) {
        parts.push(h('p', { class: 'partial-note' }, h('span', { class: 'status-pill status-pill--amber' }, icon('alert'), 'Partly recognised'),
          ` “${r.proposed.unmatched}” not checked. Only ${shownName} was checked against this list.`));
      }
      const items = [];
      for (const c of r.new_chains || []) items.push(chainFinding(c, allLinks, rxMap));
      for (const g of groupLinks(singles)) items.push(linkFinding(g, rxMap));
      for (const lp of loops) items.push(loopFinding(lp, allLinks, rxMap));
      for (const g of groupLinks(other)) items.push(linkFinding(g, rxMap));
      if (items.length) parts.push(h('ol', { class: 'finding-list' }, items));
    }

    parts.push(h('p', { class: 'rollback-note' }, icon(r.rolled_back ? 'check' : 'alert'),
      r.rolled_back
        ? 'Checked inside a Relate transaction and rolled back — nothing saved.'
        : 'Warning: the store did not confirm the rollback. Reload before continuing.'));

    const addErr = h('div');
    const addBtn = h('button', { type: 'button', class: 'btn btn-secondary', onclick: (e) => addMed(req, e.currentTarget, addErr) },
      icon('plus'), `Add ${req.entered_as} to the list`);
    parts.push(h('div', { class: 'whatif-add' }, addBtn,
      h('p', null, `Saves it to the store with start date ${fmtDate(req.start)}. This is a separate, explicit step.`
        + (r.recognised ? (r.proposed.unmatched ? ' It will be listed as “Partly checked”.' : '') : ' It will be listed as “Not checked”.')), addErr));

    replace(out, parts);
    announce(r.recognised
      ? `${parts[0].textContent}. Checked in a transaction and rolled back, nothing saved.`
      : `${req.entered_as} isn’t in the knowledge base, so it couldn’t be checked.`);
  }

  async function addMed(req, btn, errSlot) {
    await withBusy(btn, async () => {
      try {
        const r = await api('POST', `/api/patients/${encodeURIComponent(state.pid)}/meds`,
          { entered_as: req.entered_as, start: req.start, expected_revision: state.revision });
        state.whatif = null;
        clear($('#whatif-result'));
        $('#whatif-name').value = '';
        clearGlobal();
        await afterWrite(`Added ${req.entered_as} to the list.`, r.rx);
      } catch (err) {
        await handleWriteError(err, errSlot, () => addMed(req, btn, errSlot));
      }
    });
  }

  // ------------------------------------------------------------------ own list
  const OWN_EXAMPLE = 'Norvasc 5 mg, 2025-03-04\nLasix 20 mg, 2025-05-12\nDitropan 5 mg, 2025-08-19';

  function validISODate(y, m, d) {
    if (m < 1 || m > 12 || d < 1) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  /** Parse "name, YYYY-MM-DD" lines. Returns {meds, errors:[{line, message}]}. */
  function parseOwnList(text) {
    const meds = [];
    const errors = [];
    const lines = String(text || '').split(/\r?\n/);
    lines.forEach((raw, i) => {
      const line = raw.trim();
      const n = i + 1;
      if (!line) return;
      let name = line;
      let start = null;
      const comma = line.lastIndexOf(',');
      if (comma !== -1) {
        const tail = line.slice(comma + 1).trim();
        // Only digits and separators after the last comma: treat it as a date attempt.
        if (tail === '' || /^[\d\s\-\/.]+$/.test(tail)) {
          name = line.slice(0, comma).trim();
          if (tail) {
            let m;
            if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(tail)) && validISODate(+m[1], +m[2], +m[3])) start = tail;
            // A month alone can't order two medicines started in the same month, so it isn't accepted.
            else if (/^\d{4}-\d{2}$/.test(tail)) errors.push({ line: n, message: `“${tail}” is only a month. Use the full date (YYYY-MM-DD), or leave the date off and it will be marked “date needed”.` });
            else errors.push({ line: n, message: `“${tail}” isn’t a valid date. Use YYYY-MM-DD, or leave the date off.` });
          }
        }
      }
      if (!name) errors.push({ line: n, message: 'Add a medicine name before the comma.' });
      else if (name.length > 120) errors.push({ line: n, message: 'Medicine name is too long (120 characters max).' });
      meds.push({ entered_as: name, start });
    });
    if (!meds.length && !errors.length) errors.push({ line: null, message: 'Add at least one medicine, one per line.' });
    if (meds.length > 40) errors.push({ line: null, message: `That’s ${meds.length} medicines; the limit is 40.` });
    return { meds, errors };
  }

  function setupOwnList() {
    const form = $('#own-form');
    const nameEl = $('#own-name'), ageEl = $('#own-age'), medsEl = $('#own-meds'), errEl = $('#own-errors');
    $('#own-example').addEventListener('click', () => { medsEl.value = OWN_EXAMPLE; medsEl.focus(); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      clear(errEl);
      for (const el of [nameEl, ageEl, medsEl]) el.removeAttribute('aria-invalid');
      const problems = [];
      const label = nameEl.value.trim();
      if (!label) { problems.push({ el: nameEl, line: null, message: 'Give the list a label (for example “My list”).' }); }
      let age = null;
      if (ageEl.value.trim()) {
        age = Number(ageEl.value.trim());
        if (!Number.isInteger(age) || age < 1 || age > 129) { problems.push({ el: ageEl, line: null, message: 'Age must be a whole number of years, or left blank.' }); age = null; }
      }
      const parsed = parseOwnList(medsEl.value);
      for (const p of parsed.errors) problems.push(Object.assign({ el: medsEl }, p));
      if (problems.length) {
        for (const p of problems) p.el.setAttribute('aria-invalid', 'true');
        replace(errEl, h('div', { class: 'notice notice--error', role: 'alert' }, icon('alert'),
          h('div', { class: 'notice-body' },
            h('p', null, problems.length === 1 ? 'Please fix this before checking:' : `Please fix these ${problems.length} things before checking:`),
            h('ul', { class: 'error-list' }, problems.map((p) => h('li', null, p.line ? h('strong', null, `Line ${p.line}: `) : null, p.message))))));
        problems[0].el.focus();
        return;
      }
      const btn = $('#own-submit');
      await withBusy(btn, async () => {
        try {
          const body = { name: label, meds: parsed.meds, expected_revision: state.revision };
          if (age !== null) body.age = age;
          const r = await api('POST', '/api/patients', body);
          $('#own-list').open = false;
          medsEl.value = '';
          await refreshPatients();
          refreshMeta();
          await selectPatient(r.patient, true);
          announce(`Created “${label}” with ${plural(parsed.meds.length, 'medicine')}. ${$('#summary') ? $('#summary').textContent + '.' : ''}`);
          $('#patient-name').setAttribute('tabindex', '-1');
          $('#patient-name').focus();
        } catch (err) {
          if (err.status === 409) {
            // The list itself is still in the form: refresh the revision and ask to resubmit.
            try { state.revision = (await api('GET', '/api/patients')).revision; } catch (e2) { /* shown below */ }
            replace(errEl, notice('info', 'Someone changed the store while you were typing. Your list is still here: press “Check this list” again.'));
          } else {
            replace(errEl, errorNotice(err, () => form.requestSubmit()));
          }
          announce('Couldn’t create the list: ' + err.message);
        }
      });
    });
  }

  async function deleteList(p, btn) {
    const ok = await confirmDialog({
      title: `Delete “${p.name}”?`,
      body: 'This deletes your list and its medicines from this app’s working copy. It can’t be undone.',
      confirm: 'Delete list',
    });
    if (!ok) { btn.focus(); return; }
    await withBusy(btn, async () => {
      try {
        await api('DELETE', '/api/patients/' + encodeURIComponent(p.id), { expected_revision: state.revision });
        await refreshPatients();
        refreshMeta();
        const next = state.patients.find((x) => x.id !== p.id);
        showGlobal('info', `Deleted “${p.name}”.`);
        announce(`Deleted ${p.name}.`);
        if (next) await selectPatient(next.id, false);
        history.replaceState(null, '', next ? '#patient=' + encodeURIComponent(next.id) : '#');
      } catch (err) {
        if (!(await handleWriteError(err, null))) showGlobal('error', `Couldn’t delete the list: ${err.message}`);
      }
    });
  }

  // ------------------------------------------------------------------ proof + reset
  async function runProof() {
    if (!state.pid) return;
    const btn = $('#proof-btn');
    const out = $('#proof-result');
    await withBusy(btn, async () => {
      try {
        const r = await api('POST', `/api/patients/${encodeURIComponent(state.pid)}/proof`);
        const ok = r.exit_code === 0;
        replace(out,
          h('p', { class: ok ? 'ok-text' : 'bad-text' }, icon(ok ? 'check' : 'alert'),
            ok ? 'A separate process read the store from disk.' : `The separate process exited with code ${r.exit_code}.`),
          h('dl', { class: 'facts' },
            h('dt', null, 'Command'), h('dd', null, h('code', null, r.command)),
            h('dt', null, 'Exit code'), h('dd', null, String(r.exit_code)),
            h('dt', null, 'File SHA-256'), h('dd', null, h('code', null, r.sha256)),
            h('dt', null, 'File size'), h('dd', null, `${Number(r.bytes).toLocaleString()} bytes`),
            h('dt', null, 'Took'), h('dd', null, `${r.seconds} s`),
            h('dt', null, 'Revision'), h('dd', null, String(r.revision))),
          h('h4', { class: 'label' }, 'Output of the separate process'),
          h('pre', { class: 'code output', tabindex: '0', 'aria-label': 'Output of the separate process' }, r.stdout || '(no output)'),
          r.stderr ? h('pre', { class: 'code output', tabindex: '0', 'aria-label': 'Error output' }, r.stderr) : null);
        announce(ok ? 'Disk check passed: a separate process read the store.' : `Disk check failed with exit code ${r.exit_code}.`);
        refreshMeta();
      } catch (err) {
        replace(out, errorNotice(err, runProof));
        announce('Disk check failed: ' + err.message);
      }
    });
  }

  async function runReset() {
    const btn = $('#reset-btn');
    const ok = await confirmDialog({
      title: 'Reset demo data?',
      body: 'This restores every synthetic patient from the committed baseline store. Any medicines, dates or name fixes you made will be undone, and your own lists will be deleted.',
      confirm: 'Reset demo data',
    });
    if (!ok) { btn.focus(); return; }
    await withBusy(btn, async () => {
      try {
        await api('POST', '/api/reset');
        state.whatif = null;
        clear($('#whatif-result'));
        clear($('#proof-result'));
        await Promise.all([refreshPatients(), refreshMeta()]);
        if (!state.patients.some((p) => p.id === state.pid) && state.patients.length) {
          // The patient on screen was a user list; reset removed it.
          await selectPatient(state.patients[0].id, false);
          history.replaceState(null, '', '#patient=' + encodeURIComponent(state.pid));
        } else {
          await loadPatient(state.pid, { quiet: true });
        }
        showGlobal('info', 'Demo data reset to the committed baseline.');
        announce('Demo data reset to the committed baseline.');
      } catch (err) {
        showGlobal('error', `Reset failed: ${err.message}`, err.network ? [h('button', { type: 'button', class: 'btn btn-secondary btn-small', onclick: runReset }, 'Retry')] : null);
      }
    });
  }

  function confirmDialog({ title, body, confirm }) {
    const dlg = $('#confirm-dialog');
    if (!dlg || typeof dlg.showModal !== 'function') return Promise.resolve(window.confirm(`${title}\n\n${body}`));
    $('#confirm-title').textContent = title;
    $('#confirm-body').textContent = body;
    $('#confirm-ok').textContent = confirm || 'Confirm';
    dlg.returnValue = '';
    const okBtn = $('#confirm-ok'), cancelBtn = $('#confirm-cancel');
    // Resolve from the buttons and Escape directly: some engines deliver the dialog 'close'
    // event only on the next animation frame, which never comes in a hidden tab.
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        dlg.removeEventListener('cancel', onCancel);
        dlg.removeEventListener('close', onClose);
        if (dlg.open) dlg.close(value ? 'ok' : 'cancel');
        resolve(value);
      };
      const onOk = (e) => { e.preventDefault(); finish(true); };
      const onCancel = (e) => { e.preventDefault(); finish(false); };
      const onClose = () => finish(dlg.returnValue === 'ok');
      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
      dlg.addEventListener('cancel', onCancel);
      dlg.addEventListener('close', onClose);
      dlg.showModal();
      cancelBtn.focus();
    });
  }

  // ------------------------------------------------------------------ loading
  function renderAll() {
    renderPatientHead();
    renderMeds();
    renderFindings();
    renderQuestions();
    renderCompare();
    renderQueries();
    renderPatients();
  }

  async function loadPatient(pid, opts) {
    opts = opts || {};
    const seq = ++state.loadSeq;
    const view = $('#patient-view');
    view.setAttribute('aria-busy', 'true');
    const t = setTimeout(() => view.classList.add('is-loading'), SPINNER_DELAY);
    try {
      const data = await api('GET', '/api/patients/' + encodeURIComponent(pid));
      if (seq !== state.loadSeq) return;
      state.data = data;
      state.revision = data.revision;
      renderAll();
      if (!opts.quiet) announce(`Showing ${data.patient.name}. ${$('#summary').textContent}.`);
    } catch (err) {
      if (seq !== state.loadSeq) return;
      if (err.status === 404) {
        showGlobal('error', `${err.message}. Showing the first patient instead.`);
        if (state.patients.length && state.patients[0].id !== pid) return selectPatient(state.patients[0].id, false);
      }
      if (state.data && state.data.patient.id !== pid) {
        // Never leave another patient's list on screen under this patient's name.
        state.data = null;
        const p = state.patients.find((x) => x.id === pid);
        replace($('#patient-head'), h('h2', { id: 'patient-name' }, p ? p.name : pid));
        for (const sel of ['#med-list', '#questions', '#compare', '#queries', '#whatif-result']) clear($(sel));
      }
      if (err.network) {
        showGlobal('error', err.message, [h('button', { type: 'button', class: 'btn btn-secondary btn-small', onclick: () => { clearGlobal(); init(); } }, icon('reset'), 'Retry')]);
        replace($('#findings'), h('p', { class: 'empty' }, 'Not loaded. Use Retry above once the server is back.'));
      } else {
        replace($('#findings'), errorNotice(err));
      }
      announce('Couldn’t load the patient: ' + err.message);
    } finally {
      clearTimeout(t);
      if (seq === state.loadSeq) {
        view.classList.remove('is-loading');
        view.setAttribute('aria-busy', 'false');
      }
    }
  }

  function selectPatient(pid, fromUser) {
    if (pid !== state.pid) {
      state.whatif = null;
      clear($('#whatif-result'));
      clear($('#proof-result'));
    }
    state.pid = pid;
    if (fromUser) {
      history.replaceState(null, '', '#patient=' + encodeURIComponent(pid));
      clearGlobal();
    }
    renderPatients();
    return loadPatient(pid);
  }

  function pidFromHash() {
    const m = /patient=([^&]+)/.exec(location.hash || '');
    return m ? decodeURIComponent(m[1]) : null;
  }

  async function init() {
    refreshMeta();
    try {
      const r = await api('GET', '/api/patients');
      state.patients = r.patients || [];
    } catch (err) {
      const list = $('#patient-list');
      list.removeAttribute('aria-busy');
      replace(list, h('li', null, errorNotice(err, init)));
      $('#patient-view').setAttribute('aria-busy', 'false');
      if (!err.network) replace($('#findings'), errorNotice(err));
      return;
    }
    renderPatients();
    if (!state.patients.length) {
      $('#patient-view').setAttribute('aria-busy', 'false');
      replace($('#findings'), h('p', { class: 'empty' }, 'There are no patients in this store.'));
      return;
    }
    const want = pidFromHash();
    const pid = state.patients.some((p) => p.id === want) ? want : (state.pid && state.patients.some((p) => p.id === state.pid) ? state.pid : state.patients[0].id);
    await selectPatient(pid, false);
  }

  document.addEventListener('DOMContentLoaded', () => {
    setupWhatIf();
    setupOwnList();
    $('#copy-questions').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const label = btn.querySelector('span');
      if (!state.data) return;
      try {
        await copyText(questionsText());
        label.textContent = 'Copied';
        announce(`Copied ${plural(buildQuestions().length, 'question')} to the clipboard.`);
      } catch (err) {
        // Last resort: select the questions so Ctrl+C / Cmd+C works.
        const list = $('#questions');
        const range = document.createRange();
        range.selectNodeContents(list);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        label.textContent = 'Selected: press Ctrl+C';
        announce('Copying is blocked here. The questions are selected; press Control C or Command C to copy.');
      }
      setTimeout(() => { label.textContent = 'Copy questions'; }, 2200);
    });
    $('#proof-btn').addEventListener('click', runProof);
    $('#reset-btn').addEventListener('click', runReset);
    window.addEventListener('hashchange', () => {
      const pid = pidFromHash();
      if (pid && pid !== state.pid && state.patients.some((p) => p.id === pid)) selectPatient(pid, false);
    });
    init();
  });
})();
