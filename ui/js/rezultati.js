// Pogled "Rezultati merenja": prolazi iz query-log-a, ocene sudije, pretraga
// (sistem i lokalna replika) i pitanje po pitanje.
//
// Brojevi se racunaju iz snimka (merenja.json) istim pravilima kao
// evaluation/report.py; tabela za glavno merenje se poklapa sa report.md.

import { h, put, fmt, pval, mcnemarExact, plural, dateSr, TIP_LABEL, chunkLabel, splitCitations, citedRanks, hasAllEvidence } from "./util.js";
import { base, snap, GROUPS, TIPS, verdict } from "./data.js";
import { compose, firstRelevant } from "./retrieval.js";
import { lineChart, legend, LINE_COLORS } from "./charts.js";
import { openDocument } from "./dokument.js";

const MAIN = "eval-2026-10-02";
const MODES = [
  ["dense_bm25", "dense + BM25"], ["dense_bm25_sparse", "+ retka"], ["dense_bm25_rrf", "RRF"], ["dense_bm25_lex", "lex"],
  ["dense_bm25_deep", "deep"], ["bm25", "BM25"], ["dense", "dense"], ["sparse", "retka sama"],
];
const MODE_NAME = Object.fromEntries(MODES);

// Pogresni navodi izvora: rucna analiza od 2. 10. 2026. (CLAUDE.md, "Drugo merenje").
// "Bez navoda" se racuna iz odgovora, ovo ne moze bez provere svakog navoda.
const WRONG_CITES = { "eval-2026-10-01": 44, "eval-2026-10-02": 21, "eval-2026-10-02b": 15 };

let B = null, GR = null;
const st = { run: MAIN, group: "sva", tip: null, cell: null, sel: "N3", metric: "hit", pick: "bm25" };
const repCache = new Map();

export async function create(root) {
  [B, GR] = await Promise.all([base(), snap("grane.json")]);
  if (!B) {
    root.append(h("h1", null, "Rezultati merenja nisu postavljeni"),
      h("p", { class: "lede" }, "Snimak merenja pravi evaluation/export_ui.py, a postavlja ga deploy stack-a RagQueryStack."));
    return { root, route() {} };
  }
  const ui = {
    runs: h("div", { class: "runs", role: "group", "aria-label": "Prolaz merenja" }),
    filters: h("div", { class: "chips" }),
    summary: h("div"),
    retrieval: h("div"),
    cites: h("div"),
    grid: h("div"),
    detail: h("aside", { class: "detail" }),
    concl: h("div"),
  };
  root.append(
    h("div", { class: "eyebrow" }, "Rezultati merenja"),
    h("h1", null, "Da li generatoru vredi dati originalnu sliku?"),
    h("p", { class: "lede" }, "Isti model, ista pretraga i isti tekst prompta; varijanta B uz opis slike dobija i originalnu sliku. " +
      "Svaki prolaz je zapis iz query-log-a, a tačnost je ocenio sudija (Claude) gde je pušten. Izaberi prolaz, grupu pitanja ili ćeliju tabele: sve ispod se filtrira."),
    ui.runs,
    h("div", { class: "sec" }, h("div", { class: "sec-head" }, h("span", { class: "eyebrow" }, "Grupa pitanja")), ui.filters),
    ui.summary,
    h("section", { class: "sec" },
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), "Pitanje po pitanje"),
        h("span", { class: "note" }, "Svaka ćelija je jedno pitanje. Klik otvara odgovore desno.")),
      h("div", { class: "two" }, ui.grid, ui.detail)),
    ui.retrieval,
    ui.cites,
    ui.concl);
  const draw = () => {
    drawRuns(ui); drawFilters(ui); drawSummary(ui); drawGrid(ui); drawDetail(ui);
  };
  ui.draw = draw;
  draw();
  drawRetrieval(ui);
  drawCites(ui);
  drawConclusions(ui);
  return {
    root,
    route(params) {
      const id = params[0];
      if (id && B.QBY[id]) {
        if (!B.RUN[st.run].rows[id]) st.run = MAIN;
        st.sel = id;
        draw();
        requestAnimationFrame(() => ui.detail.scrollIntoView({ block: "start", behavior: "smooth" }));
      }
    },
  };
}

// ---------------------------------------------------------------- racun

const run = () => B.RUN[st.run];

function inGroup(q) {
  const g = GROUPS.find((x) => x.id === st.group);
  return g.test(q) && (!st.tip || q.tip === st.tip);
}

function outcome(r, row) {
  const a = row.A ? verdict(r, row.A, B.ok).ok : null;
  const b = row.B ? verdict(r, row.B, B.ok).ok : null;
  let cell = null;
  if (r.variants.length === 2) cell = a && b ? "both" : b ? "onlyb" : a ? "onlya" : "none";
  return { a, b, cell };
}

function stats(r, ids) {
  const out = { n: ids.length, a: 0, b: 0, onlyA: 0, onlyB: 0, both: 0, none: 0, hit: 0, rr: 0 };
  for (const id of ids) {
    const row = r.rows[id];
    const o = outcome(r, row);
    if (o.a) out.a++;
    if (o.b) out.b++;
    if (o.cell === "onlya") out.onlyA++;
    if (o.cell === "onlyb") out.onlyB++;
    if (o.cell === "both") out.both++;
    if (o.cell === "none") out.none++;
    if (row.rank && row.rank <= r.k) { out.hit++; out.rr += 1 / row.rank; }
  }
  out.p = mcnemarExact(out.onlyA, out.onlyB);
  return out;
}

function idsOf(r, test) {
  return Object.keys(r.rows).filter((id) => B.QBY[id] && test(B.QBY[id]));
}

const by = (r) => (r.judged ? "sudija, AnswerAccuracy ≥ " + fmt(B.ok, 2) : "pravilo „sadrži dokaz“ (sudija nije ocenio ovaj prolaz)");

// ---------------------------------------------------------------- prolazi i filteri

function drawRuns(ui) {
  ui.runs.replaceChildren(...B.runs.map((r) => h("button", {
    type: "button", class: "run", "aria-pressed": String(r.id === st.run),
    onclick: () => { st.run = r.id; st.cell = null; if (st.sel && !r.rows[st.sel]) st.sel = null; ui.draw(); },
  },
  h("b", null, r.label),
  h("small", null, dateSr(r.date) + " · " + Object.keys(r.rows).length + " pitanja · " + (r.variants.length === 2 ? "A i B" : "samo " + r.variants[0])),
  h("small", null, MODE_NAME[r.retrieval] + ", k = " + r.k + " · " + (r.judged ? "sudija" : "bez sudije") + " · prompt " + r.fingerprint))));
}

function drawFilters(ui) {
  const r = run();
  const chip = (label, active, n, onclick) => h("button", { type: "button", class: "chip", "aria-pressed": String(active), onclick }, label, h("span", { class: "n" }, n));
  const nG = (g) => idsOf(r, g.test).length;
  put(ui.filters,
    ...GROUPS.map((g) => chip(g.label, st.group === g.id && !st.tip, nG(g), () => { st.group = g.id; st.tip = null; st.cell = null; ui.draw(); drawRetrieval(ui); })),
    h("span", { class: "note", style: { padding: "0 6px" } }, "tip:"),
    ...TIPS.map((t) => chip(TIP_LABEL[t], st.tip === t, idsOf(r, (q) => q.tip === t).length, () => { st.group = "sva"; st.tip = t; st.cell = null; ui.draw(); drawRetrieval(ui); })));
}

// ---------------------------------------------------------------- zbir

function drawSummary(ui) {
  const r = run();
  const ids = idsOf(r, inGroup);
  const S = stats(r, ids);
  const two = r.variants.length === 2;
  const groupName = st.tip ? "tip „" + TIP_LABEL[st.tip] + "“" : GROUPS.find((g) => g.id === st.group).label;

  const kpis = h("div", { class: "kpis" },
    h("div", { class: "kpi a" }, h("div", { class: "v" }, S.a, h("small", null, " / " + S.n)), h("div", { class: "l" }, "A tačno")),
    two ? h("div", { class: "kpi b" }, h("div", { class: "v" }, S.b, h("small", null, " / " + S.n)), h("div", { class: "l" }, "B tačno")) : null,
    two ? h("div", { class: "kpi" }, h("div", { class: "v" }, pval(S.p)), h("div", { class: "l" }, "p, tačan McNemar (" + S.onlyA + " samo A, " + S.onlyB + " samo B)")) : null,
    h("div", { class: "kpi" }, h("div", { class: "v" }, fmt(S.n ? S.hit / S.n : NaN, 2)), h("div", { class: "l" }, "Hit@" + r.k + ", pretraga")),
    h("div", { class: "kpi" }, h("div", { class: "v" }, fmt(S.n ? S.rr / S.n : NaN, 2)), h("div", { class: "l" }, "MRR")));

  // tabela po grupama (kao report.md)
  const rows = GROUPS.map((g) => {
    const s2 = stats(r, idsOf(r, g.test));
    return h("tr", { class: st.group === g.id && !st.tip ? "selrow" : "", onclick: () => { st.group = g.id; st.tip = null; st.cell = null; ui.draw(); drawRetrieval(ui); } },
      h("td", null, g.sub ? " " + g.label : g.label), h("td", { class: "num" }, s2.n),
      h("td", { class: "num" }, s2.a), two ? h("td", { class: "num" }, s2.b) : null,
      two ? h("td", { class: "num" }, s2.onlyA) : null, two ? h("td", { class: "num" }, s2.onlyB) : null,
      two ? h("td", { class: "num" }, pval(s2.p)) : null,
      h("td", { class: "num" }, fmt(s2.hit / s2.n, 2)), h("td", { class: "num" }, fmt(s2.rr / s2.n, 2)));
  });
  const table = h("table", { class: "t gtable" },
    h("thead", null, h("tr", null, h("th", null, "Grupa"), h("th", { class: "num" }, "n"), h("th", { class: "num" }, "A tačno"),
      two ? [h("th", { class: "num" }, "B tačno"), h("th", { class: "num" }, "samo A"), h("th", { class: "num" }, "samo B"), h("th", { class: "num" }, "p")] : null,
      h("th", { class: "num" }, "Hit@" + r.k), h("th", { class: "num" }, "MRR"))),
    h("tbody", null, rows));

  // A/B trake po grupi
  const bars = h("div", { class: "abbars" });
  for (const g of GROUPS) {
    const s2 = stats(r, idsOf(r, g.test));
    bars.append(h("div", { class: "abrow" + (st.group === g.id && !st.tip ? " on" : "") },
      h("span", { class: "gl" }, g.label, h("small", null, "n = " + s2.n)),
      h("span", { class: "tr" },
        h("span", { class: "bar a", style: { width: (100 * s2.a / s2.n) + "%" } }),
        h("span", { class: "bv" }, "A " + s2.a + " (" + Math.round(100 * s2.a / s2.n) + " %)"),
        two ? h("span", { class: "bar b", style: { width: (100 * s2.b / s2.n) + "%" } }) : null,
        two ? h("span", { class: "bv" }, "B " + s2.b + " (" + Math.round(100 * s2.b / s2.n) + " %)") : null)));
  }

  const mc = two ? mcMatrix(ui, S) : null;
  const parts = [
    h("section", { class: "sec" },
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), r.label + " · " + groupName),
        h("span", { class: "note" }, r.note + " Ocena: " + by(r) + ".")),
      kpis),
    h("section", { class: "sec two" },
      h("div", null, h("h3", { style: { marginBottom: "10px" } }, "Tačni odgovori po grupi"), bars,
        h("div", { class: "tw", style: { marginTop: "18px" } }, table),
        h("p", { class: "note", style: { marginTop: "8px" } }, "„Samo A“ i „samo B“ su pitanja na kojima je tačna samo jedna varijanta; p je tačan McNemar-ov test nad njima. Pretraga je ista u obe varijante. Klik na red bira grupu.")),
      h("div", null,
        two ? h("h3", { style: { marginBottom: "10px" } }, "Ishod po pitanju, A naspram B") : null, mc,
        r.judged ? ragasTable(r) : h("p", { class: "note", style: { marginTop: "14px" } }, "Ovaj prolaz sudija nije ocenio, pa nema RAGAS metrika. „Tačno“ ovde znači: odgovor sadrži bar jedan deo dokaza (mala slova, bez tačaka i zareza). Na glavnom merenju to pravilo daje A 64 i B 70, a sudija 72 i 78."))),
  ];
  put(ui.summary, parts);
}

function mcMatrix(ui, S) {
  const cell = (key, n, label, cls) => h("button", {
    type: "button", class: cls, "aria-pressed": String(st.cell === key),
    onclick: () => { st.cell = st.cell === key ? null : key; ui.draw(); },
  }, h("b", null, n), label);
  return h("div", null,
    h("div", { class: "mc" },
      h("span", null), h("span", { class: "h" }, "B tačno"), h("span", { class: "h" }, "B netačno"),
      h("span", { class: "h" }, "A tačno"), cell("both", S.both, "oba tačna", "both"), cell("onlya", S.onlyA, "samo A", "onlya"),
      h("span", { class: "h" }, "A netačno"), cell("onlyb", S.onlyB, "samo B", "onlyb"), cell("none", S.none, "nijedan", "none")),
    h("p", { class: "note", style: { marginTop: "6px" } }, "Klik na ćeliju ističe ta pitanja u mreži ispod."));
}

function ragasTable(r) {
  const metrics = [["acc", "tačnost odgovora"], ["faith", "vernost (tekst)"], ["mmf", "vernost (sa slikama)"], ["rec", "odziv konteksta"]];
  const rows = [];
  for (const g of GROUPS) {
    const ids = idsOf(r, g.test);
    for (const v of r.variants) {
      const cells = metrics.map(([k]) => {
        const vals = ids.map((id) => r.rows[id][v] && r.rows[id][v][k]).filter((x) => typeof x === "number");
        return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : NaN;
      });
      rows.push(h("tr", { class: st.group === g.id && !st.tip ? "selrow" : "" },
        h("td", null, v === r.variants[0] ? g.label : ""), h("td", null, h("span", { class: "tag " + v.toLowerCase() }, v)),
        cells.map((c) => h("td", { class: "num" }, fmt(c, 2)))));
    }
  }
  return h("div", { style: { marginTop: "22px" } },
    h("h3", { style: { marginBottom: "6px" } }, "RAGAS metrike (prosek)"),
    h("div", { class: "tw" }, h("table", { class: "t" },
      h("thead", null, h("tr", null, h("th", null, "Grupa"), h("th", null, ""), metrics.map(([, l]) => h("th", { class: "num" }, l)))),
      h("tbody", null, rows))),
    h("p", { class: "note", style: { marginTop: "8px" } }, "Vernost sa slikama: sudija uz tekst vidi i slike koje je generator video; bez nje bi B bio kažnjen za tvrdnje sa slike."));
}

// ---------------------------------------------------------------- mreza pitanja

function drawGrid(ui) {
  const r = run();
  const two = r.variants.length === 2;
  const box = h("div", { class: "qgrid" });
  for (const t of TIPS) {
    const ids = Object.keys(r.rows).filter((id) => B.QBY[id] && B.QBY[id].tip === t);
    if (!ids.length) continue;
    const cells = ids.map((id) => {
      const q = B.QBY[id];
      const o = outcome(r, r.rows[id]);
      const cls = two ? o.cell : (o.a ? "one-ok" : "one-bad");
      const dim = !inGroup(q) || (st.cell && o.cell !== st.cell);
      const label = two ? { both: "oba tačna", onlyb: "samo B tačan", onlya: "samo A tačan", none: "nijedan tačan" }[o.cell] : (o.a ? "tačno" : "netačno");
      return h("button", {
        type: "button", class: ["cell", cls, q.slika && "img", dim && "dim"].filter(Boolean).join(" "),
        "aria-current": String(st.sel === id), title: id + ": " + q.q + " — " + label,
        onclick: () => { st.sel = id; drawGrid(ui); drawDetail(ui); },
      }, id);
    });
    box.append(h("div", { class: "qrow" }, h("div", { class: "lab" }, TIP_LABEL[t], h("small", null, ids.length + " " + plural(ids.length, "pitanje", "pitanja", "pitanja"))), h("div", { class: "cells" }, cells)));
  }
  const lg = two ? h("div", { class: "legend", style: { marginTop: "12px" } },
    h("span", null, h("i", { style: { background: "var(--ok)" } }), "oba tačna"),
    h("span", null, h("i", { style: { background: "var(--b)" } }), "samo B"),
    h("span", null, h("i", { style: { background: "var(--a)" } }), "samo A"),
    h("span", null, h("i", { style: { background: "#E9E7DA" } }), "nijedan"),
    h("span", null, h("i", { style: { background: "#fff", border: "1px solid var(--ink)", borderRadius: "50%", width: "8px", height: "8px" } }), "samo na slici")) :
    h("div", { class: "legend", style: { marginTop: "12px" } },
      h("span", null, h("i", { style: { background: "var(--ok)" } }), "tačno"),
      h("span", null, h("i", { style: { background: "#E9E7DA" } }), "netačno"),
      h("span", null, h("i", { style: { background: "#fff", border: "1px solid var(--ink)", borderRadius: "50%", width: "8px", height: "8px" } }), "samo na slici"));
  ui.grid.replaceChildren(box, lg);
}

function drawDetail(ui) {
  const r = run();
  const id = st.sel;
  if (!id || !r.rows[id]) {
    ui.detail.replaceChildren(h("div", { class: "card pad" }, h("p", { class: "note" }, "Izaberi pitanje u mreži levo.")));
    return;
  }
  const q = B.QBY[id], row = r.rows[id];
  const text = row.q || q.q;
  const parts = [
    h("div", { class: "chips" }, h("span", { class: "tag rec" }, id), h("span", { class: "tag" }, TIP_LABEL[q.tip]),
      q.slika ? h("span", { class: "tag img" }, "samo na slici") : null, q.tesko ? h("span", { class: "tag" }, "teško za opis") : null),
    h("h3", { style: { margin: "10px 0 6px", fontSize: "18px" } }, text),
    row.q ? h("p", { class: "note" }, "U ovom prolazu pitanje je glasilo drugačije; kasnije je preciznije formulisano.") : null,
    h("div", { class: "expect", style: { marginTop: "8px" } }, h("b", null, "Očekivano:"), h("span", null, q.exp)),
  ];
  for (const v of r.variants) {
    const a = row[v];
    if (!a) continue;
    const vd = verdict(r, a, B.ok);
    const p = h("p", { class: "atext" });
    for (const piece of splitCitations(a.ans || "")) p.append(piece.text != null ? piece.text : h("span", { class: "cite" }, "[" + piece.cite + "]"));
    parts.push(h("div", { class: "dans " + v.toLowerCase() },
      h("div", { class: "chips" }, h("span", { class: "vt " + v.toLowerCase() }, v),
        h("span", { class: "tag " + (vd.ok ? "ok" : "bad") }, (vd.ok ? "tačno" : "netačno") + (vd.by === "sudija" ? " · sudija " + fmt(vd.score, 2) : " · pravilo „dokaz“")),
        v === "B" && a.att && a.att.length ? h("span", { class: "note" }, "slike: " + a.att.length) : null),
      p,
      r.judged ? h("details", null, h("summary", null, "ocene i obrazloženje sudije"),
        h("p", { class: "note" }, "vernost " + fmt(a.faith, 2) + " · vernost sa slikama " + fmt(a.mmf, 2) + " · odziv konteksta " + fmt(a.rec, 2)),
        a.why ? h("p", { class: "why-en" }, a.why) : null) : null));
  }
  const ctx = h("ol", { class: "ctxlist" });
  row.ctx.forEach(([cid, score], i) => {
    const c = B.CH[cid];
    const rel = c && q.docs.includes(c.doc) && (!q.slika || c.type === "image");
    ctx.append(h("li", null,
      h("span", { class: "rb fin" + (c && c.type === "image" ? " img" : "") }, i + 1),
      h("span", null, h("b", null, c ? chunkLabel(c) : "?"), " · ", c ? c.doc : cid, rel ? h("span", { class: "tag ok", style: { marginLeft: "6px" } }, "relevantan") : null),
      h("span", { class: "note mono" }, fmt(score, 3)),
      c ? h("button", { type: "button", class: "btn link", onclick: () => openDocument(c.doc, cid) }, "otvori") : null));
  });
  parts.push(h("div", { class: "eyebrow", style: { marginTop: "14px" } }, "Izvori koje je generator dobio (" + MODE_NAME[r.retrieval] + ", k = " + r.k + ")"), ctx,
    h("div", { class: "chips", style: { marginTop: "12px" } },
      st.run === MAIN || B.RUN[st.run].fingerprint === B.K.prompt.fingerprint ?
        h("a", { class: "btn sm", href: "#pitaj/" + id }, "Prođi put ovog pitanja →") : null));
  ui.detail.replaceChildren(h("div", { class: "card pad" }, ...parts));
}

// ---------------------------------------------------------------- pretraga

function replicaCurves(groupKey, test) {
  if (repCache.has(groupKey)) return repCache.get(groupKey);
  const qs = B.questions.filter(test).filter((q) => GR.questions[q.id]);
  const out = {};
  for (const [mode] of MODES) {
    const hit = [], mrr = [];
    for (let k = 1; k <= 20; k++) {
      let H = 0, RR = 0;
      for (const q of qs) {
        const g = GR.questions[q.id];
        const comp = compose(mode, k, { bm25: g.bm25, knn: g.knn, sparse: g.sparse }, B.K.retrieval);
        const r = firstRelevant(comp.hits.map(([i]) => B.ORDER[i]), B.CH, q);
        if (r) { H++; RR += 1 / r; }
      }
      hit.push(H / qs.length);
      mrr.push(RR / qs.length);
    }
    out[mode] = { hit, mrr, n: qs.length };
  }
  repCache.set(groupKey, out);
  return out;
}

function drawRetrieval(ui) {
  if (!GR) { ui.retrieval.replaceChildren(); return; }
  const key = st.group + "|" + (st.tip || "");
  const curves = replicaCurves(key, inGroup);
  const n = curves.dense_bm25.n;
  const colorOf = (id) => (id === "dense_bm25" ? LINE_COLORS[0] : id === "dense_bm25_sparse" ? LINE_COLORS[1] : id === st.pick ? LINE_COLORS[2] : null);
  const series = MODES.map(([id, label]) => ({ id, label, values: curves[id][st.metric], color: colorOf(id) }));
  // pravi sistem na k = 5 (glavno merenje i +retka)
  const points = [];
  for (const [rid, mode] of [[MAIN, "dense_bm25"], ["eval-2026-10-02-sparse", "dense_bm25_sparse"]]) {
    const r = B.RUN[rid];
    const S = stats(r, idsOf(r, inGroup));
    if (S.n) points.push({ x: 5, y: st.metric === "hit" ? S.hit / S.n : S.rr / S.n, color: colorOf(mode), label: "sistem, " + r.label + ": " + fmt(st.metric === "hit" ? S.hit / S.n : S.rr / S.n, 2) });
  }
  const lo = Math.min(...series.flatMap((x) => x.values), ...points.map((p) => p.y));
  const chart = lineChart({
    yMin: Math.max(0, Math.floor(lo * 10) / 10), yMax: 1,
    xs: Array.from({ length: 20 }, (_, i) => i + 1), series, points, xName: "k", xLabel: "k, broj vraćenih delova",
    marker: 5, markerLabel: "k = 5 (mereno)", fmtY: (v) => fmt(v, 2),
    aria: (st.metric === "hit" ? "Hit@k" : "MRR") + " po obliku pretrage za k od 1 do 20, lokalna replika",
  });
  const pickRow = legend(series, (id) => { if (id !== "dense_bm25" && id !== "dense_bm25_sparse") { st.pick = id; drawRetrieval(ui); } }, st.pick);
  const metricSeg = h("div", { class: "seg sm" },
    ...[["hit", "Hit@k"], ["mrr", "MRR"]].map(([m, l]) => h("button", { type: "button", "aria-pressed": String(st.metric === m), onclick: () => { st.metric = m; drawRetrieval(ui); } }, l)));

  // tabela kao alternativa grafikonu (k = 5)
  const k5 = h("table", { class: "t" }, h("thead", null, h("tr", null, h("th", null, "Oblik"), h("th", { class: "num" }, "Hit@5"), h("th", { class: "num" }, "MRR"))),
    h("tbody", null, MODES.map(([id, label]) => h("tr", null, h("td", null, label), h("td", { class: "num" }, fmt(curves[id].hit[4], 2)), h("td", { class: "num" }, fmt(curves[id].mrr[4], 2))))));

  ui.retrieval.replaceChildren(h("section", { class: "sec" },
    h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), "Pretraga: osam oblika, k od 1 do 20"),
      h("span", { class: "tag rep" }, "lokalna replika"),
      h("div", { class: "tools" }, metricSeg)),
    h("p", { class: "note", style: { marginBottom: "10px", maxWidth: "90ch" } },
      "Linije su iz lokalne replike (isto telo upita i isti pipeline kao sistem, bge-m3 na CPU-u), nad " + n + " pitanja izabrane grupe. " +
      "Rombovi na k = 5 su pravo merenje sistema. Osa ne počinje od nule. Replika nije merenje sistema: formalno poređenje oblika ostaje compare_retrieval.py na pravom sistemu. " +
      "Klik na legendu ističe još jedan oblik."),
    h("div", { class: "two" }, h("div", { class: "card pad" }, chart, pickRow),
      h("div", null, h("h3", { style: { marginBottom: "8px" } }, "Na k = 5, ista grupa"), h("div", { class: "tw" }, k5)))));
}

// ---------------------------------------------------------------- navodi izvora

function drawCites(ui) {
  const rows = [];
  for (const id of ["eval-2026-10-01", MAIN, "eval-2026-10-02b"]) {
    const r = B.RUN[id];
    let n = 0, none = 0;
    for (const row of Object.values(r.rows)) for (const v of r.variants) {
      if (!row[v]) continue;
      n++;
      if (!citedRanks(row[v].ans).length) none++;
    }
    rows.push(h("tr", null, h("td", null, h("b", null, r.label), h("span", { class: "note", style: { display: "block" } }, dateSr(r.date) + " · " + r.id)),
      h("td", { class: "mono" }, r.fingerprint),
      h("td", null, { "eval-2026-10-01": "izvori zalepljeni (bez razmaka među delovima)", [MAIN]: "razdvojeni izvori + „npr. [2]“", "eval-2026-10-02b": "bez primera" }[id]),
      h("td", { class: "num" }, WRONG_CITES[id] + " %"),
      h("td", { class: "num" }, none + " / " + n)));
  }
  ui.cites.replaceChildren(h("section", { class: "sec" },
    h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), "Navođenje izvora"),
      h("span", { class: "note" }, "Chat šablon Qwen2.5-VL spaja tekstualne delove poruke bez razmaka, pa je kraj izvora n bio zalepljen za zaglavlje izvora n+1. Posle ispravke greške su pale; ostatak je model koji prepisuje primer „npr. [2]“.")),
    h("div", { class: "tw" }, h("table", { class: "t" },
      h("thead", null, h("tr", null, h("th", null, "Prolaz"), h("th", null, "otisak prompta"), h("th", null, "oblik prompta"), h("th", { class: "num" }, "pogrešni navodi"), h("th", { class: "num" }, "bez navoda"))),
      h("tbody", null, rows))),
    h("p", { class: "note", style: { marginTop: "8px" } }, "„Bez navoda“ je izračunato iz odgovora na ovoj stranici. „Pogrešni navodi“ su iz analize od 2. 10. 2026. (pregled svakog navoda). Glavno merenje ostaje prolaz sa primerom; prompt se dalje ne podešava na istom skupu pitanja.")));
}

// ---------------------------------------------------------------- zakljucci

function drawConclusions(ui) {
  const r = B.RUN[MAIN];
  const all = stats(r, idsOf(r, () => true));
  const img = stats(r, idsOf(r, (q) => q.slika));
  const hard = stats(r, idsOf(r, (q) => q.tesko));
  const txt = stats(r, idsOf(r, (q) => !q.slika));
  const sp = B.RUN["eval-2026-10-02-sparse"];
  const spAll = stats(sp, idsOf(sp, () => true));
  const spImg = stats(sp, idsOf(sp, (q) => q.slika));
  // opis slike nosi dokaz (svi delovi dokaza u opisu neke slike iz dokumenta sa odgovorom)
  let capHas = 0, capTop = 0;
  for (const id of idsOf(r, (q) => q.slika)) {
    const q = B.QBY[id];
    const imgs = Object.entries(B.CH).filter(([, c]) => q.docs.includes(c.doc) && c.type === "image" && hasAllEvidence(c.text, q.dokaz)).map(([cid]) => cid);
    if (imgs.length) capHas++;
    if (r.rows[id].ctx.some(([cid]) => imgs.includes(cid))) capTop++;
  }
  const items = [
    "Na pitanjima „samo na slici“ B je tačan na " + img.b + " od " + img.n + ", A na " + img.a + " (samo B " + img.onlyB + ", samo A " + img.onlyA + "; p = " + pval(img.p) + "). Razlika ide u korist B, ali sa " + (img.onlyA + img.onlyB) + " neslaganja nije ispod 0,05.",
    "Na tekstu, tabelama i pitanjima kroz dva dokumenta razlike nema: A " + txt.a + ", B " + txt.b + " od " + txt.n + ". Slika ne smeta tamo gde nije potrebna.",
    "Najveća razlika je na pitanjima koja je teško opisati rečima: A " + hard.a + ", B " + hard.b + " od " + hard.n + " (p = " + pval(hard.p) + ").",
    "Opis slike najčešće nosi podatak: od " + img.n + " pitanja „samo na slici“ opis sadrži ceo dokaz kod " + capHas + ", a kod " + capTop + " je taj deo i vraćen među 5 izvora. Kad opis ima podatak, a A ipak greši, slika pomaže zaključivanju, ne podatku koji fali.",
    "Pretraga vraća relevantan deo za " + all.hit + " od " + all.n + " pitanja (Hit@5 " + fmt(all.hit / all.n, 2) + ", MRR " + fmt(all.rr / all.n, 2) + "); na pitanjima „samo na slici“ slika je češće niže rangirana (MRR " + fmt(img.rr / img.n, 2) + "). Sa retkom granom: Hit@5 " + fmt(spAll.hit / spAll.n, 2) + ", MRR " + fmt(spAll.rr / spAll.n, 2) + " (slika: " + fmt(spImg.rr / spImg.n, 2) + ").",
  ];
  ui.concl.replaceChildren(h("section", { class: "sec" },
    h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), "Šta merenje kaže"), h("span", { class: "note" }, "Glavno merenje (" + dateSr(r.date) + "), brojevi izračunati iz snimka na ovoj stranici.")),
    h("ol", { class: "findings" }, items.map((t) => h("li", null, t)))));
}
