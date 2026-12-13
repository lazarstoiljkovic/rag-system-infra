// Pogled "Pitaj": pitanje -> pretraga -> prompt -> odgovor A i/ili B.
//
// Izvori podataka, uvek oznaceni na stranici:
//   uzivo     POST /query (i, za hibride, po jedan upit "samo pretraga" za
//             svaku granu, pa stranica sama sklapa zbir i poredi ga sa sistemom);
//   snimljeno query-log merenja od 2. 10. 2026: dense+BM25 k=5 (A i B) i
//             dense+BM25+retka k=5 (samo A);
//   replika   lokalna replika pretrage (evaluation/replica.py) za sve ostale
//             kombinacije oblika i k — pretraga, bez odgovora.

import {
  h, put, $, fmt, ms, plural, dateSr, normQ, hasEvidence, hasAllEvidence, store, imageName,
  chunkLabel, chunkNo, TIP_LABEL, splitCitations, citedRanks, mdTable, seg, reducedMotion,
} from "./util.js";
import { base, snap, ctxText, verdict } from "./data.js";
import { compose, MODE_BRANCHES, BRANCH_MODE, isHybrid, firstRelevant, minMax } from "./retrieval.js";
import { buildPrompt, imagesToAttach } from "./prompt.js";
import { query, connection, saveConnection, systemDown } from "./api.js";
import { routeMap } from "./routemap.js";
import { openDocument, openImage } from "./dokument.js";

const MAIN = "eval-2026-10-02";
const SPARSE = "eval-2026-10-02-sparse";
// Snimljene kombinacije (samo k = 5): oblik -> varijanta -> prolaz merenja.
const RECORDED = { dense_bm25: { A: MAIN, B: MAIN }, dense_bm25_sparse: { A: SPARSE } };

const MODES = [
  ["dense_bm25", "dense + BM25", "osnovna pretraga, jednake težine"],
  ["dense_bm25_sparse", "dense + BM25 + retka", "eksperiment: treća grana"],
  ["dense_bm25_rrf", "dense + BM25, RRF", "spajanje po rangu, c = 60"],
  ["dense_bm25_lex", "dense + BM25, lex", "težine 2/3 BM25 : 1/3 kNN"],
  ["dense_bm25_deep", "dense + BM25, deep", "po 50 pogodaka iz grane"],
  ["bm25", "BM25", "samo reči"],
  ["dense", "dense", "samo kNN (gusti vektor)"],
  ["sparse", "retka", "samo retke težine bge-m3"],
];
const MODE_NAME = Object.fromEntries(MODES.map(([id, n]) => [id, n]));
const BRANCH_TITLE = { bm25: "BM25", knn: "kNN", sparse: "retka" };
const EXAMPLES = ["N3", "K3", "KB4", "MR2", "P1", "X2"];
const VARIANT_TITLE = { A: "Generator vidi samo opis slike", B: "Generator vidi opis i originalnu sliku" };

let B = null;   // base(): pitanja, prolazi, korpus
let GR = null;  // grane.json (replika)

const st = {
  variant: store.get("ui.variant", "AB"),
  mode: store.get("ui.mode", "dense_bm25"),
  k: Number(store.get("ui.k", "5")) || 5,
  only: false,
  source: store.get("ui.source", "auto"),
  split: store.get("ui.split", "1") === "1",
  text: "",
  qid: null,
  vm: null,
  sel: null,
  promptVar: null,
  busy: false,
};

const imgSrc = (name) => "snimljeno/img/" + encodeURIComponent(name);
const variants = () => (st.variant === "AB" ? ["A", "B"] : [st.variant]);

export async function create(root) {
  [B, GR] = await Promise.all([base(), snap("grane.json")]);
  if (!B) {
    root.append(h("h1", null, "Snimak merenja nije postavljen"),
      h("p", { class: "lede" }, "Stranica čita ui/snimljeno/ (pravi ga evaluation/export_ui.py). Bez njega radi samo pitanje uživo."));
  }
  const ui = layout(root);
  wireHover(root);
  return {
    root,
    async route(params) {
      const id = params[0];
      if (id && B && B.QBY[id] && st.qid !== id) {
        ui.input.value = B.QBY[id].q;
        await ask(ui);
      } else if (!st.vm && !id) {
        renderIdle(ui);
      }
    },
  };
}

// ---------------------------------------------------------------- izgled

function layout(root) {
  const ui = {};
  ui.out = h("div", { class: "out", "aria-live": "polite" });
  ui.meta = h("div", { class: "qmeta" });
  ui.input = h("textarea", {
    rows: 2, maxlength: 2000, "aria-label": "Pitanje",
    placeholder: "npr. U kom mesecu prve polovine 2026. je prihod bio najveći?",
  });
  ui.suggest = h("ul", { class: "suggest", hidden: true });
  ui.askBtn = h("button", { class: "btn go", type: "button", onclick: () => ask(ui) }, "Pitaj");
  ui.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(ui); }
    if (e.key === "Escape") ui.suggest.hidden = true;
  });
  ui.input.addEventListener("input", () => suggest(ui, false));

  const examples = h("div", { class: "picker" }, h("span", { class: "note" }, "Iz skupa pitanja:"),
    B ? EXAMPLES.filter((id) => B.QBY[id]).map((id) => h("button", {
      class: "ex", type: "button", title: B.QBY[id].q,
      onclick: () => { ui.input.value = B.QBY[id].q; ask(ui); },
    }, h("b", null, id), TIP_LABEL[B.QBY[id].tip])) : null,
    B ? h("button", { class: "ex", type: "button", onclick: () => suggest(ui, true) }, "svih " + B.questions.length + " →") : null);

  root.append(h("div", { class: "pitaj" },
    settingsPanel(ui),
    h("div", { class: "main" },
      h("div", { class: "ask" },
        h("label", { class: "eyebrow", for: "q-in" }, "Pitanje o dokumentaciji Nexa Tech"),
        h("div", { class: "ask-row" }, Object.assign(ui.input, { id: "q-in" }), ui.askBtn),
        ui.suggest, examples, ui.meta),
      ui.out)));
  return ui;
}

function suggest(ui, all) {
  if (!B) return;
  const words = normQ(ui.input.value).split(" ").filter((w) => w.length >= 3);
  let hits;
  if (all) hits = B.questions;
  else {
    if (!words.length || B.BYTEXT[normQ(ui.input.value)]) { ui.suggest.hidden = true; return; }
    hits = B.questions.filter((q) => {
      const t = normQ(q.id + " " + q.q);
      return words.every((w) => t.includes(w));
    }).slice(0, 8);
  }
  if (!hits.length) { ui.suggest.hidden = true; return; }
  ui.suggest.replaceChildren(...hits.map((q) => h("li", null, h("button", {
    type: "button", onclick: () => { ui.input.value = q.q; ui.suggest.hidden = true; ask(ui); },
  }, h("span", { class: "sid" }, q.id), h("span", null, q.q, " ", h("span", { class: "tag" }, TIP_LABEL[q.tip]))))));
  ui.suggest.hidden = false;
}

function settingsPanel(ui) {
  const save = (k, v) => store.set("ui." + k, v);
  const changed = () => onSettings(ui);

  const variantSeg = seg([["A", "A"], ["B", "B"], ["AB", "A i B"]], st.variant, (v) => { st.variant = v; save("variant", v); changed(); });

  const modes = h("div", { class: "modes", role: "radiogroup", "aria-label": "Oblik pretrage" });
  ui.modeInputs = {};
  for (const [id, name, desc] of MODES) {
    const input = h("input", { type: "radio", name: "mode", value: id, checked: st.mode === id,
      onchange: () => { st.mode = id; save("mode", id); changed(); } });
    ui.modeInputs[id] = input;
    const rec = RECORDED[id] ? Object.keys(RECORDED[id]).join(" i ") : null;
    modes.append(h("label", null, input,
      h("span", { class: "mname" }, name, h("small", null, desc)),
      rec ? h("span", { class: "tag rec", title: "Odgovor " + rec + " snimljen za k = 5" }, "snimljeno " + rec) : h("span", { class: "tag rep", title: "Pretraga iz lokalne replike; odgovor samo uživo" }, "replika")));
  }

  const kOut = h("output", null, String(st.k));
  const kIn = h("input", { type: "range", min: 1, max: 20, value: st.k, "aria-label": "k, broj izvora" });
  let raf = 0;
  kIn.addEventListener("input", () => {
    st.k = Number(kIn.value);
    kOut.textContent = String(st.k);
    save("k", String(st.k));
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(changed);
  });
  ui.kIn = kIn; ui.kOut = kOut;

  const only = h("input", { type: "checkbox", checked: st.only, onchange: (e) => { st.only = e.target.checked; changed(); } });
  const sourceSeg = seg([["auto", "Automatski"], ["live", "Uživo"], ["snap", "Snimljeno"]], st.source,
    (v) => { st.source = v; save("source", v); sourceHint(); });
  const hint = h("p", { class: "hint" });
  const sourceHint = () => {
    hint.textContent = {
      auto: "Uživo kad je veza podešena; ako sistem ne odgovara, pitanje iz skupa dobija snimljen odgovor (uvek označen).",
      live: "Samo uživo. Greška sistema se prikazuje, bez zamene snimkom.",
      snap: "Ništa se ne šalje sistemu: snimljeni odgovori i lokalna replika pretrage.",
    }[st.source];
  };
  sourceHint();
  const split = h("input", { type: "checkbox", checked: st.split, onchange: (e) => { st.split = e.target.checked; save("split", e.target.checked ? "1" : "0"); } });

  const url = h("input", { type: "url", autocomplete: "off", placeholder: "https://…/query" });
  const key = h("input", { type: "password", autocomplete: "off", placeholder: "x-api-key" });
  connection().then((c) => { url.value = c.url; key.value = c.key; });
  const persist = () => saveConnection(url.value, key.value);
  url.addEventListener("change", persist);
  key.addEventListener("change", persist);
  ui.conn = h("details", { class: "conn" }, h("summary", null, "Veza sa sistemom"),
    h("label", null, "Adresa API-ja", url),
    h("label", null, "API ključ", key),
    h("p", { class: "hint", style: { marginTop: "8px" } }, "Ključ se čuva samo u ovom pregledaču. Vrednost daje komanda iz izlaza ApiKeyCommand stack-a RagQueryStack."));

  const cfg = B ? B.K.prompt : null;
  return h("aside", { class: "settings", "aria-label": "Podešavanja" },
    h("div", { class: "grp" }, h("div", { class: "lbl" }, "Varijanta"), variantSeg,
      h("p", { class: "hint" }, "A: generator dobija samo opis slike. B: i originalnu sliku, uz isti tekst prompta.")),
    h("div", { class: "grp" }, h("div", { class: "lbl" }, "Oblik pretrage"), modes),
    h("div", { class: "grp" }, h("div", { class: "lbl" }, "Broj izvora k", h("span", { class: "note" }, "meren sa 5")),
      h("div", { class: "krow" }, kIn, kOut)),
    h("label", { class: "grp", style: { flexDirection: "row", alignItems: "center", gap: "8px" } }, only,
      h("span", null, h("b", null, "Samo pretraga"), h("span", { class: "hint", style: { display: "block" } }, "bez slika i generisanja"))),
    h("div", { class: "grp" }, h("div", { class: "lbl" }, "Izvor odgovora"), sourceSeg, hint),
    h("label", { class: "grp", style: { flexDirection: "row", alignItems: "flex-start", gap: "8px" } }, split,
      h("span", null, h("b", null, "Rastavi grane uživo"), h("span", { class: "hint", style: { display: "block" } },
        "Za hibridni oblik šalje i po jedan upit „samo pretraga“ za svaku granu, pa stranica sama sklapa zbir i poredi ga sa sistemom."))),
    ui.conn,
    cfg ? h("div", { class: "locked" }, h("div", { class: "eyebrow" }, "Zaključano, isto u A i B"),
      h("dl", null,
        h("dt", null, "model"), h("dd", null, "Qwen2.5-VL-7B-Instruct-AWQ"),
        h("dt", null, "temperatura"), h("dd", null, "0"),
        h("dt", null, "odgovor"), h("dd", null, "najviše 512 tokena"),
        h("dt", null, "slike u B"), h("dd", null, "najviše " + cfg.maxImages + ", prve po rangu"),
        h("dt", null, "otisak prompta"), h("dd", { class: "mono" }, cfg.fingerprint),
        h("dt", null, "embedding"), h("dd", null, "bge-m3, 1024 dim."))) : null);
}

function onSettings(ui) {
  if (!st.vm || st.busy) return;
  if (st.vm.kind === "snap") {
    st.vm = snapVM(st.text, st.qid);
    render(ui, false);
  } else if (st.vm.kind === "live") {
    st.vm.stale = true;
    render(ui, false);
  }
}

function renderIdle(ui) {
  ui.out.replaceChildren(h("div", { class: "card pad sec" },
    h("h2", null, "Postavi pitanje ili izaberi jedno iz skupa"),
    h("p", { class: "lede" }, "Svaki korak sistema je stanica na liniji: vektor pitanja, grane pretrage, spajanje, prompt i generisanje. " +
      "Pitanja iz skupa za evaluaciju imaju snimljen odgovor i očekivan odgovor, pa se vidi i da li je odgovor tačan. " +
      "Pomeri k ili promeni oblik pretrage posle pitanja: mapa i tabela se odmah preračunaju."),
    h("p", { class: "note", style: { marginTop: "10px" } }, "Uživo traži adresu API-ja i ključ (Veza sa sistemom) i upaljen GPU sloj.")));
}

// ---------------------------------------------------------------- pitanje

async function ask(ui) {
  if (st.busy) return;
  ui.suggest.hidden = true;
  const text = ui.input.value.trim();
  if (!text) { ui.input.focus(); return; }
  st.text = text;
  st.qid = B ? B.BYTEXT[normQ(text)] || null : null;
  st.sel = null;
  st.promptVar = null;
  history.replaceState(null, "", st.qid ? "#pitaj/" + st.qid : "#pitaj");
  renderMeta(ui);

  const conn = await connection();
  const ready = Boolean(conn.url && conn.key);
  const src = st.source === "auto" ? (ready ? "live" : "snap") : st.source;

  if (src === "snap") {
    if (!st.qid) {
      st.vm = null;
      ui.out.replaceChildren(banner("err", "Nema snimka", "Ovo pitanje nije iz skupa za evaluaciju, pa nema snimljenog odgovora ni replike. " +
        (ready ? "Izaberi izvor „Uživo“ ili „Automatski“." : "Za odgovor uživo unesi adresu API-ja i ključ (Veza sa sistemom).")));
      if (!ready) ui.conn.open = true;
      return;
    }
    st.vm = snapVM(text, st.qid);
    if (st.source === "auto") st.vm.banners.unshift(["rec", "Snimljeno", "Veza sa sistemom nije podešena, pa se pitanje ne šalje. Prikazan je snimak merenja."]);
    render(ui, true);
    return;
  }

  st.busy = true;
  ui.askBtn.disabled = true;
  st.vm = loadingVM(text);
  render(ui, false);
  let vm;
  try {
    vm = await liveVM(text, st.qid);
  } finally {
    st.busy = false;
    ui.askBtn.disabled = false;
  }
  if (vm.failed) {
    if (st.source === "auto" && systemDown(vm.status) && st.qid) {
      st.vm = snapVM(text, st.qid);
      st.vm.banners.unshift(["rec", "Snimljeno", "Sistem ne odgovara (" + vm.error + ") Prikazan je snimljen odgovor iz merenja."]);
    } else {
      st.vm = null;
      ui.out.replaceChildren(banner("err", vm.status > 0 ? "Greška " + vm.status : "Greška", vm.error));
      if (vm.status === -1 || vm.status === 403) ui.conn.open = true;
      return;
    }
  } else {
    st.vm = vm;
  }
  render(ui, true);
}

function renderMeta(ui) {
  const Q = st.qid ? B.QBY[st.qid] : null;
  if (!Q) {
    ui.meta.replaceChildren(st.text ? h("span", { class: "note" }, "Pitanje nije iz skupa za evaluaciju: nema očekivanog odgovora ni snimka.") : "");
    return;
  }
  put(ui.meta, ...[
    h("span", { class: "tag rec" }, Q.id),
    h("span", { class: "tag" }, TIP_LABEL[Q.tip]),
    Q.slika ? h("span", { class: "tag img", title: "Činjenica postoji samo na slici, ne u tekstu korpusa" }, "samo na slici") : null,
    Q.tesko ? h("span", { class: "tag", title: "Teško opisati rečima: pripadnost grupi, strelica bez natpisa…" }, "teško za opis") : null,
    h("span", { class: "note" }, "odgovor u: " + Q.docs.map((d) => (B.DOC[d] ? B.DOC[d].title : d)).join(" + ")),
    h("a", { href: "#rezultati/" + Q.id, class: "note" }, "u rezultatima merenja →")].filter(Boolean));
}

// ---------------------------------------------------------------- modeli prikaza

function chunkInfo(id, extra) {
  const c = B && B.CH[id];
  if (c) return { id, doc: c.doc, type: c.type, kind: c.kind, page: c.page, text: c.text, img: c.img, known: true };
  return Object.assign({ id, known: false }, extra || {});
}

function branchHitsFor(qid) {
  const g = GR && GR.questions[qid];
  return g ? { bm25: g.bm25, knn: g.knn, sparse: g.sparse } : null;
}

function combineLabel(mode) {
  if (mode === "dense_bm25_rrf") return "RRF · c = 60";
  if (mode === "dense_bm25_sparse") return "min-max · 1 : 1 : 1";
  if (mode === "dense_bm25_lex") return "min-max · 2 : 1";
  if (mode === "dense_bm25_deep") return "min-max · 1 : 1 · po 50";
  return "min-max · 1 : 1";
}

// Grane za prikaz: aktivne iz `comp`, plus "duh" retke grane kod hibrida sa
// dve grane (sta bi retka grana donela, a nije u ovom obliku).
function branchesFrom(comp, branchHits, mode, k, idOf) {
  const out = [];
  for (const name of MODE_BRANCHES[mode]) {
    const b = comp.branches[name];
    const map = new Map();
    b.hits.forEach(([i, raw], r) => {
      const id = idOf(i);
      map.set(id, { rank: r + 1, raw, norm: b.norm.get(i) });
    });
    out.push({ name, ghost: false, hits: b.hits.map(([i]) => idOf(i)), map, total: b.hits.length });
  }
  if (MODE_BRANCHES[mode].length === 2 && branchHits.sparse) {
    const hits = branchHits.sparse.filter((x) => x[1] > 0).slice(0, k);
    const norm = minMax(hits);
    const map = new Map();
    hits.forEach(([i, raw], r) => map.set(idOf(i), { rank: r + 1, raw, norm: norm.get(i) }));
    out.push({ name: "sparse", ghost: true, hits: hits.map(([i]) => idOf(i)), map, total: hits.length });
  }
  return out;
}

function snapVM(text, qid) {
  const Q = B.QBY[qid];
  const cfg = B.K.retrieval;
  const bh = branchHitsFor(qid);
  const comp = compose(st.mode, st.k, bh, cfg);
  const idOf = (i) => B.ORDER[i];
  const rec = st.k === 5 ? RECORDED[st.mode] : null;
  const ctxRun = rec ? B.RUN[rec.A || rec.B] : null;
  const repIds = comp.hits.map(([i]) => idOf(i));
  let final, origin;
  if (ctxRun) {
    final = ctxRun.rows[qid].ctx.map(([id, score]) => ({ id, score }));
    origin = "system";
  } else {
    final = comp.hits.map(([i, score]) => ({ id: idOf(i), score }));
    origin = "replica";
  }
  const vm = {
    kind: "snap", Q, text, mode: st.mode, k: st.k, only: st.only, variants: st.only ? [] : variants(),
    final, origin, combine: comp.combine, single: !isHybrid(st.mode),
    branches: branchesFrom(comp, bh, st.mode, st.k, idOf),
    branchOrigin: "replica",
    replicaIds: repIds,
    differs: origin === "system" && repIds.join() !== final.map((f) => f.id).join(),
    answers: {}, times: {}, banners: [], chunks: {},
    ctxRun,
  };
  for (const f of final) vm.chunks[f.id] = chunkInfo(f.id);
  for (const b of vm.branches) for (const id of b.hits) if (!vm.chunks[id]) vm.chunks[id] = chunkInfo(id);

  if (origin === "replica") {
    vm.banners.push(["rep", "Lokalna replika", (st.k !== 5 && RECORDED[st.mode] ? "Sistem je meren sa k = 5. " : "") +
      "Pretraga za ovu kombinaciju je iz lokalne replike (isto telo upita i isti pipeline, bge-m3 na CPU-u), ne sa sistema. Odgovor nije snimljen: dobija se samo uživo."]);
  } else {
    vm.banners.push(["rec", "Snimljeno " + dateSr(ctxRun.date), "Pretraga i odgovori su iz merenja „" + ctxRun.label + "“ (" + MODE_NAME[st.mode] + ", k = 5). Rangovi i ocene pojedinačnih grana su iz lokalne replike."]);
  }

  for (const v of vm.variants) {
    const runId = rec && rec[v];
    if (!runId) { vm.answers[v] = { missing: true }; continue; }
    const run = B.RUN[runId];
    const a = run.rows[qid][v];
    vm.answers[v] = {
      origin: "snap", run, ans: a.ans, att: a.att || [], ms: a.ms, verdict: verdict(run, a, B.ok),
      judge: run.judged ? { acc: a.acc, faith: a.faith, mmf: a.mmf, rec: a.rec, why: a.why } : null,
      dokaz: a.dokaz,
    };
    vm.times[v] = a.ms;
  }
  return vm;
}

function loadingVM(text) {
  return {
    kind: "loading", text, mode: st.mode, k: st.k, only: st.only, variants: st.only ? [] : variants(),
    final: [], branches: MODE_BRANCHES[st.mode].map((name) => ({ name, hits: [], map: new Map(), total: 0 })),
    single: !isHybrid(st.mode), answers: {}, times: {}, banners: [], chunks: {},
  };
}

async function liveVM(text, qid) {
  const Q = qid ? B.QBY[qid] : null;
  const vs = st.only ? [] : variants();
  const mainReqs = st.only ? [["A", true]] : vs.map((v) => [v, false]);
  const main = Promise.all(mainReqs.map(([v, only]) => query({ question: text, variant: v, retrieval: st.mode, k: st.k, retrievalOnly: only })));
  let branchNames = [];
  let branchK = st.k;
  if (st.split && isHybrid(st.mode)) {
    branchNames = [...MODE_BRANCHES[st.mode]];
    if (branchNames.length === 2) branchNames.push("sparse");
    if (st.mode === "dense_bm25_deep") branchK = 20;
  }
  const branches = Promise.all(branchNames.map((n) => query({ question: text, variant: "A", retrieval: BRANCH_MODE[n], k: branchK, retrievalOnly: true })));
  const [mres, bres] = await Promise.all([main, branches]);

  const ok = mres.filter((r) => r.status === 200);
  if (!ok.length) {
    const r = mres[0];
    return { failed: true, status: r.status, error: r.error };
  }
  const first = ok[0].data;
  const vm = {
    kind: "live", Q, text, mode: st.mode, k: st.k, only: st.only, variants: vs,
    origin: "live", single: !isHybrid(st.mode), answers: {}, times: {}, banners: [], chunks: {},
    model: first.model,
  };
  vm.final = first.sources.map((src) => ({ id: src.chunkId, score: src.score }));
  const srcById = {};
  for (const r of ok) for (const src of r.data.sources) srcById[src.chunkId] = src;
  for (const r of ok.slice(1)) {
    if (r.data.sources.map((x) => x.chunkId).join() !== first.sources.map((x) => x.chunkId).join()) {
      vm.banners.push(["err", "Pažnja", "Pretraga u A i B nije vratila iste delove (u merenju se to nije desilo nijednom)."]);
    }
  }

  // Indeksi delova: iz snimka korpusa, a nepoznati dobijaju broj posle njih.
  const extra = new Map();
  const idx = (id) => (B.IDX[id] !== undefined ? B.IDX[id] : (extra.has(id) ? extra.get(id) : (extra.set(id, 100000 + extra.size), extra.get(id))));
  const rev = (i) => (i >= 100000 ? [...extra.entries()].find((e) => e[1] === i)[0] : B.ORDER[i]);

  const bh = {};
  const bErr = [];
  branchNames.forEach((n, j) => {
    const r = bres[j];
    if (r.status !== 200) { bErr.push(BRANCH_TITLE[n] + ": " + r.error); return; }
    bh[n] = r.data.sources.map((x) => [idx(x.chunkId), x.score]);
    for (const x of r.data.sources) srcById[x.chunkId] = srcById[x.chunkId] || x;
  });
  const haveBranches = branchNames.length && MODE_BRANCHES[st.mode].every((n) => bh[n]);
  if (haveBranches) {
    const comp = compose(st.mode, st.k, bh, B.K.retrieval);
    vm.branches = branchesFrom(comp, bh, st.mode, st.k, rev);
    vm.combine = comp.combine;
    vm.branchOrigin = "live";
    vm.browserIds = comp.hits.map(([i]) => rev(i));
    vm.agree = vm.browserIds.join() === vm.final.map((f) => f.id).join();
    if (st.mode === "dense_bm25_deep") vm.banners.push(["info", "deep", "Sistem uzima po 50 pogodaka iz grane, a API vraća najviše 20, pa je zbir u pregledaču za ovaj oblik približan."]);
  } else {
    vm.branches = MODE_BRANCHES[st.mode].map((name) => ({ name, hits: [], map: new Map(), total: 0, empty: isHybrid(st.mode) ? "grane nisu rastavljene" : null }));
    if (!isHybrid(st.mode)) {
      const name = MODE_BRANCHES[st.mode][0];
      vm.branches[0].hits = vm.final.map((f) => f.id);
      vm.final.forEach((f, i) => vm.branches[0].map.set(f.id, { rank: i + 1, raw: f.score }));
      vm.branches[0].total = vm.final.length;
      vm.combine = "single";
      void name;
    }
    if (bErr.length) vm.banners.push(["err", "Grane", "Upiti po granama nisu uspeli: " + bErr.join("; ")]);
  }
  for (const f of vm.final) vm.chunks[f.id] = liveChunk(f.id, srcById[f.id]);
  for (const b of vm.branches) for (const id of b.hits) if (!vm.chunks[id]) vm.chunks[id] = liveChunk(id, srcById[id]);

  mainReqs.forEach(([v, only], j) => {
    if (only) return;
    const r = mres[j];
    if (r.status !== 200) { vm.answers[v] = { error: r.error, status: r.status }; return; }
    const d = r.data;
    const att = (d.attachedImages || []).map(imageName);
    vm.answers[v] = {
      origin: "live", ans: d.answer, att, ms: d.latencyMs,
      verdict: Q ? { ok: hasEvidence(d.answer, Q.dokaz), by: "dokaz" } : { ok: null, by: null },
      sources: d.sources,
    };
    vm.times[v] = d.latencyMs;
  });
  if (st.only) vm.times.A = first.latencyMs;
  vm.banners.unshift(["info", "Uživo", "Odgovor je upravo stigao sa sistema (" + (first.model || "model") + ")." +
    (vm.branchOrigin === "live" ? " Grane su iz posebnih upita „samo pretraga“." : "")]);
  return vm;
}

function liveChunk(id, src) {
  const known = chunkInfo(id);
  if (known.known) {
    // Isti korpus kao snimak? Tekst sa sistema je skracen na 600 znakova.
    const t = src && src.text ? src.text.replace(/\.\.\.$/, "") : null;
    if (!t || known.text.startsWith(t)) return Object.assign(known, src ? { url: src.imageUrl } : {});
  }
  if (!src) return { id, known: false, type: "text", doc: id.split("#")[0], text: "" };
  return {
    id, known: false, doc: src.documentId, type: src.chunkType, page: src.page,
    text: src.text, truncated: /\.\.\.$/.test(src.text || ""), img: imageName(src.imageRef), url: src.imageUrl,
  };
}

// ---------------------------------------------------------------- crtanje

function render(ui, animate) {
  const vm = st.vm;
  if (!vm) return;
  const parts = [];
  for (const [kind, title, text] of vm.banners) parts.push(banner(kind, title, text));
  if (vm.stale) parts.push(banner("info", "Podešavanja promenjena", "Rezultat ispod je za: " + MODE_NAME[vm.mode] + ", k = " + vm.k + ". Pitaj ponovo za nova podešavanja."));
  if (vm.kind === "loading") parts.push(banner("info", "Šaljem", "Pitanje je poslato sistemu; prvi upit posle paljenja traje duže (hladan start)."));

  parts.push(mapSection(vm, animate));
  if (vm.kind !== "loading") {
    if (vm.variants.length) parts.push(answersSection(vm));
    if (vm.Q) parts.push(expectSection(vm));
    parts.push(timetableSection(vm));
    if (vm.variants.length) parts.push(promptSection(vm));
  }
  put(ui.out, parts);
}

function banner(kind, title, text) {
  return h("div", { class: "banner " + kind }, h("b", null, title), h("span", null, text));
}

function isRel(vm, id) {
  const Q = vm.Q, c = vm.chunks[id];
  if (!Q || !c) return false;
  return Q.docs.includes(c.doc) && (!Q.slika || c.type === "image");
}

function mapSection(vm, animate) {
  const finalSet = new Set(vm.final.map((f) => f.id));
  const R = {
    mode: vm.mode, k: vm.k, retrievalOnly: vm.only, variants: vm.variants, loading: vm.kind === "loading",
    animate: animate && !reducedMotion(), single: vm.single, combine: combineLabel(vm.mode),
    branches: vm.branches.map((b) => ({
      name: b.name, ghost: b.ghost, total: b.total, empty: b.empty,
      note: b.ghost ? null : null,
      hits: b.hits.map((id) => ({ id, img: vm.chunks[id] && vm.chunks[id].type === "image", inFinal: !b.ghost && finalSet.has(id), title: titleOf(vm, id) })),
    })),
    final: vm.final.map((f) => ({ id: f.id, img: vm.chunks[f.id] && vm.chunks[f.id].type === "image", rel: isRel(vm, f.id), title: titleOf(vm, f.id) })),
    times: {
      embed: firstTime(vm, "embed"), search: firstTime(vm, "search"),
      images: { A: vm.times.A && vm.times.A.images, B: vm.times.B && vm.times.B.images },
      generate: { A: vm.times.A && vm.times.A.generate, B: vm.times.B && vm.times.B.generate },
    },
    images: {}, terminals: {},
  };
  if (vm.single) {
    R.branches.forEach((b) => b.hits.forEach((x) => { x.inFinal = true; x.rel = isRel(vm, x.id); }));
  }
  for (const v of vm.variants) {
    const a = vm.answers[v] || {};
    R.images[v] = attachedRanks(vm, v);
    R.terminals[v] = terminalText(a);
  }
  const svgWrap = h("div", { class: "mapwrap" }, routeMap(R));
  const legend = h("div", { class: "legend" },
    h("span", null, h("i", { style: { background: "var(--q)", borderRadius: "50%", width: "12px", height: "12px" } }), "pogodak, po rangu"),
    h("span", null, h("i", { style: { background: "var(--b)", borderRadius: "50%", width: "12px", height: "12px" } }), "deo poreklom od slike (opis)"),
    h("span", null, h("i", { style: { border: "2px dashed var(--grey)", background: "transparent", borderRadius: "50%", width: "12px", height: "12px" } }), "nije ušao među k"),
    vm.Q ? h("span", null, h("i", { style: { background: "var(--ink)", width: "10px", height: "8px", clipPath: "polygon(50% 0, 100% 100%, 0 100%)" } }), "relevantan deo") : null,
    h("span", null, "pređi mišem preko kružića: isti deo se ističe svuda"));

  const sec = h("section", { class: "card mapcard sec" },
    h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), "Put pitanja"),
      h("span", { class: "note" }, vm.kind === "loading" ? "čekam odgovor sistema…" : originNote(vm))),
    svgWrap, legend);
  if (vm.Q && GR && GR.questions[vm.Q.id]) sec.append(modeStrip(vm));
  return sec;
}

function originNote(vm) {
  if (vm.kind === "live") return vm.branchOrigin === "live" ? "uživo; grane iz posebnih upita po grani" : "uživo";
  if (vm.origin === "system") return "konačan redosled sa sistema (snimak), grane iz lokalne replike";
  return "lokalna replika pretrage";
}

function firstTime(vm, key) {
  for (const v of ["A", "B"]) if (vm.times[v] && vm.times[v][key] != null) return vm.times[v][key];
  return null;
}

function titleOf(vm, id) {
  const c = vm.chunks[id];
  if (!c) return id;
  return (B.DOC[c.doc] ? B.DOC[c.doc].title : c.doc) + " · " + chunkLabel(c) + " · deo " + chunkNo(id);
}

// Slike koje B salje generatoru: snimljene/vracene ako postoje, inace po
// pravilu iz prompting.py (prve MAX_IMAGES slike po rangu).
function attachedFor(vm, v) {
  if (v !== "B") return [];
  const a = vm.answers.B;
  if (a && a.att) return a.att;
  const ctx = vm.final.map((f, i) => Object.assign({ rank: i + 1 }, vm.chunks[f.id] || {}));
  return imagesToAttach(ctx, "B", B.K.prompt);
}

function attachedRanks(vm, v) {
  const att = attachedFor(vm, v);
  const out = [];
  vm.final.forEach((f, i) => {
    const c = vm.chunks[f.id];
    if (c && c.img && att.includes(c.img) && !out.includes(i + 1)) out.push(i + 1);
  });
  return out;
}

function terminalText(a) {
  if (!a || a.missing) return { text: "nije snimljeno", cls: "" };
  if (a.error) return { text: "greška " + (a.status || ""), cls: "bad" };
  const v = a.verdict || {};
  if (v.ok === null || v.ok === undefined) return { text: "bez ocene", cls: "" };
  if (v.by === "sudija") return { text: v.ok ? "tačno (sudija)" : "netačno (sudija)", cls: v.ok ? "ok" : "bad" };
  return { text: v.ok ? "sadrži dokaz" : "ne sadrži dokaz", cls: v.ok ? "ok" : "bad" };
}

// Kako bi isto pitanje proslo u svakom obliku pretrage (replika, trenutni k).
function modeStrip(vm) {
  const bh = branchHitsFor(vm.Q.id);
  const box = h("div", { class: "modestrip" },
    h("span", { class: "note" }, "Prvi relevantan deo po obliku pretrage, k = " + vm.k + " (lokalna replika):"));
  for (const [id, name] of MODES) {
    const comp = compose(id, vm.k, bh, B.K.retrieval);
    const r = firstRelevant(comp.hits.map(([i]) => B.ORDER[i]), B.CH, vm.Q);
    box.append(h("button", {
      type: "button", class: "chip" + (r ? "" : " miss"), "aria-pressed": String(id === vm.mode),
      title: r ? "rang " + r : "nema relevantnog među " + vm.k,
      onclick: () => {
        st.mode = id; store.set("ui.mode", id);
        const inp = document.querySelector('input[name="mode"][value="' + id + '"]');
        if (inp) inp.checked = true;
        if (st.vm && st.vm.kind === "snap") { st.vm = snapVM(st.text, st.qid); render(currentUi(box), false); }
        else if (st.vm) { st.vm.stale = true; render(currentUi(box), false); }
      },
    }, name, h("span", { class: "n" }, r ? "#" + r : "—")));
  }
  return box;
}

function currentUi(node) {
  return { out: node.closest(".out") };
}

// ---------------------------------------------------------------- odgovori

function answersSection(vm) {
  const grid = h("div", { class: "answers" });
  for (const v of vm.variants) grid.append(answerCard(vm, v, vm.answers[v] || {}));
  return h("section", { class: "sec" }, grid);
}

function answerCard(vm, v, a) {
  const card = h("article", { class: "ans " + v.toLowerCase() });
  const originTag = a.missing ? h("span", { class: "tag" }, "nije snimljeno") :
    a.error ? h("span", { class: "tag bad" }, "greška") :
      a.origin === "live" ? h("span", { class: "tag ok" }, "uživo") :
        h("span", { class: "tag rec", title: a.run.label }, "snimljeno " + dateSr(a.run.date));
  card.append(h("header", null, h("span", { class: "vt " + v.toLowerCase() }, v), h("h3", null, VARIANT_TITLE[v]), originTag));

  if (a.missing) {
    const hint = vm.k !== 5 ? "Snimljeni odgovori postoje samo za k = 5." :
      RECORDED[vm.mode] ? "Za ovaj oblik snimljena je samo varijanta A." : "Za ovaj oblik pretrage odgovor nije snimljen.";
    card.append(h("p", { class: "txt wait" }, hint + " Odgovor se dobija uživo."),
      h("div", null, h("button", { class: "btn sm", type: "button", onclick: () => jumpToRecorded(card) }, "Prebaci na snimljenu kombinaciju")));
    return card;
  }
  if (a.error) {
    card.append(h("p", { class: "txt wait" }, a.error));
    return card;
  }
  const txt = h("p", { class: "txt" });
  for (const p of splitCitations(a.ans || "")) {
    if (p.text) txt.append(p.text);
    else txt.append(h("button", {
      type: "button", class: "cite", title: "Izvor " + p.cite, dataset: vm.final[p.cite - 1] ? { chunk: vm.final[p.cite - 1].id } : {},
      onclick: () => selectSource(card, vm, p.cite),
    }, "[" + p.cite + "]"));
  }
  card.append(txt);

  const v8 = a.verdict || {};
  const verdictRow = h("div", { class: "chips" });
  if (v8.by === "sudija") {
    verdictRow.append(h("span", { class: "tag " + (v8.ok ? "ok" : "bad") }, (v8.ok ? "tačno" : "netačno") + " · sudija " + fmt(v8.score, 2)));
  } else if (v8.by === "dokaz") {
    verdictRow.append(h("span", { class: "tag " + (v8.ok ? "ok" : "bad"), title: "Automatsko pravilo: odgovor sadrži bar jedan deo dokaza (mala slova, bez tačaka i zareza)" },
      v8.ok ? "sadrži dokaz" : "ne sadrži dokaz"));
    if (a.origin === "snap") verdictRow.append(h("span", { class: "note" }, "ovaj prolaz sudija nije ocenio"));
  }
  const cited = citedRanks(a.ans);
  if (!cited.length) verdictRow.append(h("span", { class: "tag" }, "bez navoda izvora"));
  card.append(verdictRow);

  if (cited.length) {
    const list = h("div", { class: "citelist" }, h("span", { class: "note" }, "Navedeni izvori:"));
    for (const r of cited) {
      const f = vm.final[r - 1];
      if (!f) { list.append(h("span", { class: "tag bad", title: "Model je naveo izvor koji ne postoji" }, "[" + r + "] ne postoji")); continue; }
      const c = vm.chunks[f.id];
      list.append(h("button", {
        type: "button", class: "btn sm", dataset: { chunk: f.id },
        title: "Otvori dokument na mestu ovog dela",
        onclick: () => openDocument(c.doc, f.id),
      }, "[" + r + "] " + (B.DOC[c.doc] ? B.DOC[c.doc].title : c.doc) + (c.page ? ", str. " + c.page : "") + " ↗"));
    }
    card.append(list);
  }

  if (a.judge) {
    const j = a.judge;
    card.append(h("details", null, h("summary", null, "Ocene sudije i obrazloženje"),
      h("dl", { class: "scores" },
        h("dt", null, "tačnost odgovora"), h("dd", null, fmt(j.acc, 2)),
        h("dt", null, "vernost (tekst)"), h("dd", null, fmt(j.faith, 2)),
        h("dt", null, "vernost (sa slikama)"), h("dd", null, fmt(j.mmf, 2)),
        h("dt", null, "odziv konteksta"), h("dd", null, fmt(j.rec, 2))),
      j.why ? h("p", { class: "why-en" }, h("span", { class: "note" }, "Obrazloženje sudije za tačnost (Claude, na engleskom): "), j.why) : null));
  }
  const t = a.ms || {};
  const imgs = attachedRanks(vm, v);
  card.append(h("footer", null,
    h("span", null, "generisanje " + ms(t.generate)),
    h("span", null, "ukupno " + ms(t.total)),
    h("span", null, v === "A" ? "slike: nijedna (samo opis)" : "slike: " + (imgs.length ? imgs.map((r) => "[" + r + "]").join(" ") : "nijedna među izvorima"))));
  return card;
}

function jumpToRecorded(node) {
  st.k = 5;
  store.set("ui.k", "5");
  const k = document.querySelector('.settings input[type="range"]');
  if (k) { k.value = 5; k.nextElementSibling.textContent = "5"; }
  if (!RECORDED[st.mode] || (st.variant !== "A" && !RECORDED[st.mode].B)) {
    st.mode = "dense_bm25";
    store.set("ui.mode", st.mode);
    const inp = document.querySelector('input[name="mode"][value="dense_bm25"]');
    if (inp) inp.checked = true;
  }
  if (st.vm && st.vm.kind === "snap") { st.vm = snapVM(st.text, st.qid); render(currentUi(node), false); }
}

function expectSection(vm) {
  const Q = vm.Q;
  const box = h("section", { class: "sec" },
    h("div", { class: "expect" }, h("b", null, "Očekivano:"), h("span", null, Q.exp),
      h("span", { class: "note" }, "dokaz: " + Q.dokaz.map((d) => "„" + d + "“").join(", ")),
      Q.napomena ? h("span", { class: "note" }, Q.napomena) : null));
  const d = diagnosis(vm);
  if (d) box.append(d);
  return box;
}

// Automatska dijagnoza: gde je put pukao. Pravila su ista kao u analizama
// (rang prvog relevantnog dela; opis slike sadrzi sve delove dokaza).
function diagnosis(vm) {
  const Q = vm.Q;
  const ids = vm.final.map((f) => f.id);
  const rank = ids.findIndex((id) => isRel(vm, id)) + 1;
  const facts = [];
  facts.push(rank ? "Relevantan deo je na rangu " + rank + " od " + vm.k + "." :
    "Među " + vm.k + " vraćenih delova nema relevantnog" + (Q.slika ? " (za ovo pitanje relevantna je samo slika iz dokumenta sa odgovorom)." : "."));
  let capHas = null, capInTop = false, sentB = false;
  if (Q.slika && B) {
    const imgs = Object.entries(B.CH).filter(([, c]) => Q.docs.includes(c.doc) && c.type === "image");
    const withEv = imgs.filter(([, c]) => hasAllEvidence(c.text, Q.dokaz));
    capHas = withEv.length > 0;
    capInTop = withEv.some(([id]) => ids.includes(id));
    facts.push(capHas ? "Opis slike sadrži dokaz" + (capInTop ? " i taj deo je među izvorima." : ", ali taj deo nije među izvorima.") :
      "Opis slike NE sadrži dokaz: podatak postoji samo na slici.");
    const b = vm.answers.B;
    if (b && b.att) {
      const relImgs = imgs.map(([, c]) => c.img);
      sentB = b.att.some((x) => relImgs.includes(x));
      if (vm.variants.includes("B")) facts.push(sentB ? "B je dobio originalnu sliku iz tog dokumenta." : "B nije dobio sliku iz tog dokumenta.");
    }
  }
  const okA = vm.answers.A && vm.answers.A.verdict ? vm.answers.A.verdict.ok : null;
  const okB = vm.answers.B && vm.answers.B.verdict ? vm.answers.B.verdict.ok : null;
  let concl = null;
  if (!rank) concl = "Pretraga nije donela relevantan deo, pa generator nije imao odakle da uzme odgovor.";
  else if (Q.slika && capHas && capInTop && okA === false && okB === true)
    concl = "A je imao podatak u opisu slike, a ipak nije tačan; B je uz sliku tačan. Slika je pomogla zaključivanju, ne podatku koji fali.";
  else if (Q.slika && capHas === false && okA === false && okB === true)
    concl = "Opis slike ne nosi podatak, pa A nije imao odakle da ga zna; B ga je pročitao sa slike.";
  else if (Q.slika && capHas === false && okA === false && okB === false)
    concl = "Opis slike ne nosi podatak, a ni B ga nije pročitao sa slike.";
  else if (okA === true && okB === false) concl = "A je tačan, a B nije: prisustvo slike je ovde odvelo odgovor na pogrešnu stranu.";
  else if (okA === true && okB === true) concl = "Obe varijante su tačne.";
  else if (okA === false && okB === false && rank) concl = "Relevantan deo je stigao do generatora, a nijedna varijanta nije tačna.";

  return h("div", { class: "why sec-sm" },
    h("div", { class: "eyebrow" }, "Automatska dijagnoza"),
    h("ul", { class: "facts" }, facts.map((f) => h("li", null, f))),
    concl ? h("p", null, h("b", null, concl)) : null,
    h("p", { class: "note" }, "Pravila: relevantan je deo iz dokumenta sa odgovorom (za pitanja „samo na slici“: slika). Opis „sadrži dokaz“ kad sadrži sve delove dokaza. Ocena je sudijina gde postoji, inače pravilo „sadrži dokaz“."));
}

// ---------------------------------------------------------------- red voznje

function timetableSection(vm) {
  const names = vm.branches.map((b) => b.name);
  const finalIds = vm.final.map((f) => f.id);
  const head = h("tr", null, h("th", { class: "c-rank" }, "Izvor"), h("th", null, "Deo"),
    vm.branches.map((b) => h("th", { class: "c-br", title: b.ghost ? "nije u ovom obliku pretrage" : "" }, BRANCH_TITLE[b.name] + (b.ghost ? " (van)" : ""))),
    h("th", { class: "num c-sum" }, vm.single ? "Ocena" : "Zbir"));
  const body = h("tbody");
  vm.final.forEach((f, i) => body.append(ttRow(vm, f.id, i + 1, f.score, false)));

  const dropped = [];
  for (const b of vm.branches) for (const id of b.hits) if (!finalIds.includes(id) && !dropped.includes(id)) dropped.push(id);
  const bestRank = (id) => Math.min(...vm.branches.filter((b) => !b.ghost).map((b) => (b.map.get(id) ? b.map.get(id).rank : 999)));
  dropped.sort((x, y) => bestRank(x) - bestRank(y));
  const dropBody = h("tbody", { class: "dropped" });
  dropped.slice(0, 30).forEach((id) => dropBody.append(ttRow(vm, id, null, null, true)));

  const table = h("table", { class: "t ttable" }, h("thead", null, head), body);
  if (dropped.length) {
    table.append(h("tbody", null, h("tr", { class: "formula" }, h("td", { colspan: 3 + names.length },
      dropped.length + " " + plural(dropped.length, "deo su grane našle", "dela su grane našle", "delova su grane našle") + ", a nisu ušli među k" +
      (dropped.length > 30 ? " (prikazano prvih 30)" : "") + ":"))));
    table.append(dropBody);
  }
  table.append(h("tfoot", null, h("tr", { class: "formula" }, h("td", { colspan: 3 + names.length }, formula(vm)))));

  const notes = [];
  if (vm.differs) notes.push("Replika za ovo pitanje daje drugačiji redosled od sistema (vektor pitanja na CPU-u naspram GPU-a), pa rangovi grana ne moraju da objasne zbir do kraja. Replika: " +
    vm.replicaIds.map((id) => chunkNo(id) + "/" + vm.chunks[id]?.doc).slice(0, 5).join(", ") + ".");
  if (vm.kind === "live" && vm.browserIds) notes.push(vm.agree ? "Zbir sklopljen u pregledaču iz upita po granama daje ISTI redosled kao sistem." :
    "Zbir sklopljen u pregledaču daje drugačiji redosled od sistema: " + vm.browserIds.map(chunkNo).join(", ") + ".");

  const detail = h("aside", { class: "detail srcdetail" });
  const sec = h("section", { class: "sec two" },
    h("div", null,
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), "Red vožnje pretrage"),
        h("span", { class: "note" }, "Rang dela u svakoj grani, sirova i normalizovana ocena, i zbir. Klik na red otvara izvor desno.")),
      h("div", { class: "tw" }, table),
      notes.map((n) => h("p", { class: "note", style: { marginTop: "8px" } }, n))),
    detail);
  const first = defaultSel(vm);
  st.sel = st.sel && vm.chunks[st.sel] ? st.sel : first;
  paintDetail(detail, vm);
  sec.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-chunk]");
    if (!tr) return;
    st.sel = tr.dataset.chunk;
    paintDetail(detail, vm);
    for (const r of sec.querySelectorAll("tr[data-chunk]")) r.classList.toggle("selrow", r.dataset.chunk === st.sel);
  });
  for (const r of sec.querySelectorAll("tr[data-chunk]")) r.classList.toggle("selrow", r.dataset.chunk === st.sel);
  return sec;
}

function defaultSel(vm) {
  for (const v of ["B", "A"]) {
    const a = vm.answers[v];
    if (a && a.ans) {
      const r = citedRanks(a.ans).find((n) => vm.final[n - 1]);
      if (r) return vm.final[r - 1].id;
    }
  }
  const rel = vm.final.find((f) => isRel(vm, f.id));
  return rel ? rel.id : vm.final[0] && vm.final[0].id;
}

function ttRow(vm, id, rank, score, dropped) {
  const c = vm.chunks[id] || { doc: "", type: "text", text: "" };
  const cells = vm.branches.map((b) => {
    const x = b.map.get(id);
    if (!x) return h("td", null, h("span", { class: "dash" }, "—"));
    const cls = "rb" + (b.ghost ? " ghost" : "") + (c.type === "image" ? " img" : "");
    let sc, title;
    if (vm.single || b.ghost) { sc = fmt(x.raw, 3); title = "sirova ocena grane"; }
    else if (vm.mode === "dense_bm25_rrf") { sc = "+" + fmt(1 / (60 + x.rank), 4); title = "1 / (60 + " + x.rank + ")"; }
    else { sc = fmt(x.raw, 3) + " → " + fmt(x.norm, 3); title = "sirova ocena → posle min-max normalizacije"; }
    return h("td", { title }, h("span", { class: cls }, x.rank), h("span", { class: "sc" }, sc));
  });
  const rel = isRel(vm, id);
  return h("tr", { dataset: { chunk: id }, class: dropped ? "out" : "" },
    h("td", null, rank ? h("span", { class: "rb fin" + (c.type === "image" ? " img" : "") }, rank) : h("span", { class: "dash" }, "—")),
    h("td", { class: "dk" },
      h("b", null, chunkLabel(c)), " · deo " + chunkNo(id),
      rel ? h("span", { class: "tag ok", style: { marginLeft: "6px" } }, "relevantan") : null,
      h("span", { class: "cdoc" }, c.doc),
      h("span", { class: "ctxt" }, excerpt(c))),
    cells,
    h("td", { class: "num" }, score == null ? "" : fmt(score, vm.mode === "dense_bm25_rrf" ? 4 : 3)));
}

function excerpt(c) {
  if (!c.text) return "";
  if (c.type === "table") return c.text.split("\n")[0];
  return c.text.replace(/\s+/g, " ").slice(0, 140);
}

function formula(vm) {
  if (vm.single) return "Jedna grana, bez pipeline-a: ocena je sirova ocena grane (" +
    { bm25: "BM25, Lucene", dense: "kNN, (1 + kosinus) / 2", sparse: "zbir proizvoda retkih težina" }[vm.mode] + ").";
  if (vm.mode === "dense_bm25_rrf") return "zbir = Σ 1 / (60 + rang u grani). Deo koga grana nije našla od nje ne dobija ništa.";
  const w = B.K.retrieval.weights[vm.mode];
  const names = MODE_BRANCHES[vm.mode].map((n) => BRANCH_TITLE[n]);
  const sum = w.reduce((a, b) => a + b, 0);
  const caps = names.map((n, i) => n + " " + fmt(w[i] / sum, 2)).join(", ");
  return "zbir = (" + names.map((n, i) => fmt(w[i], 2) + "·" + n).join(" + ") + ") / " + fmt(sum, 2) +
    ". Svaka grana je min-max normalizovana nad svojim pogocima: (s − min) / (max − min), najslabiji dobija 0,001. Deo koga grana nije našla dobija 0 uz punu težinu — zato deo koji nađe samo jedna grana dobija najviše njenu težinu (" + caps + ")." +
    (vm.mode === "dense_bm25_deep" ? " Svaka grana daje po 50 pogodaka pre spajanja." : "");
}

function paintDetail(box, vm) {
  const id = st.sel;
  const c = id && vm.chunks[id];
  if (!c) { box.replaceChildren(h("p", { class: "empty" }, "Izaberi izvor u tabeli.")); return; }
  const rank = vm.final.findIndex((f) => f.id === id) + 1;
  const docTitle = B.DOC[c.doc] ? B.DOC[c.doc].title : c.doc;
  const parts = [
    h("div", { class: "hd" },
      rank ? h("span", { class: "rb fin" + (c.type === "image" ? " img" : "") }, rank) : h("span", { class: "tag" }, "nije među k"),
      h("b", null, docTitle),
      h("span", { class: "tag" + (c.type === "image" ? " img" : "") }, chunkLabel(c)),
      c.page ? h("span", { class: "note" }, "str. " + c.page) : null,
      h("span", { class: "note mono" }, "deo " + chunkNo(id))),
  ];
  if (c.type === "image") {
    const src = c.url || (c.img ? imgSrc(c.img) : null);
    const inB = c.img && attachedFor(vm, "B").includes(c.img);
    parts.push(h("div", { class: "sees" },
      h("span", { class: "tag a" }, "A: samo opis"),
      vm.variants.includes("B") ? h("span", { class: "tag b" }, inB ? "B: opis + slika" : "B: samo opis (slika nije poslata)") : null));
    if (src) parts.push(h("button", { class: "thumb", type: "button", onclick: () => openImage(src, docTitle + " · deo " + chunkNo(id)) },
      h("img", { src, alt: "Originalna slika iz dokumenta " + docTitle })));
    parts.push(h("div", { class: "eyebrow", style: { marginTop: "10px" } }, "Opis slike (VLM, pri ingestion-u)"));
    parts.push(h("pre", { class: "md caption" }, c.text));
  } else if (c.type === "table") {
    parts.push(h("div", { class: "tw", style: { marginTop: "10px" } }, mdTable(c.text)));
  } else {
    parts.push(h("p", { class: "fulltext" }, c.text));
  }
  if (c.truncated) parts.push(h("p", { class: "note" }, "Tekst je skraćen na 600 znakova (tako ga vraća API), a deo nije u snimku korpusa."));
  parts.push(h("div", { class: "chips", style: { marginTop: "12px" } },
    h("button", { class: "btn sm", type: "button", onclick: () => openDocument(c.doc, id) }, "Otvori u dokumentu ↗"),
    c.known ? h("a", { class: "btn sm", href: "#tok/" + c.doc + "/" + chunkNo(id) }, "Tok ovog dela →") : null));
  box.replaceChildren(h("div", { class: "card pad" }, ...parts));
}

function selectSource(node, vm, n) {
  const f = vm.final[n - 1];
  if (!f) return;
  st.sel = f.id;
  const root = node.closest(".out");
  const box = root.querySelector(".srcdetail");
  if (box) {
    paintDetail(box, vm);
    for (const r of root.querySelectorAll(".ttable tr[data-chunk]")) r.classList.toggle("selrow", r.dataset.chunk === st.sel);
    box.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  }
}

// ---------------------------------------------------------------- prompt i vreme

function promptSection(vm) {
  const vs = vm.variants.filter((v) => vm.answers[v] && !vm.answers[v].missing && !vm.answers[v].error);
  const usable = vs.length ? vs : vm.variants;
  if (!st.promptVar || !usable.includes(st.promptVar)) st.promptVar = usable.includes("B") ? "B" : usable[0];
  const box = h("div");
  const draw = () => box.replaceChildren(promptView(vm, st.promptVar));
  draw();
  const tabs = usable.length > 1 ? seg(usable.map((v) => [v, "Varijanta " + v]), st.promptVar, (v) => { st.promptVar = v; draw(); }, "sm") : null;
  return h("section", { class: "sec two" },
    h("div", null,
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn" }), "Šta je model dobio"),
        h("div", { class: "tools" }, tabs)),
      box),
    h("div", null,
      h("div", { class: "sec-head" }, h("h2", null, "Vreme po stanici")),
      timings(vm)));
}

function promptView(vm, v) {
  const cfg = B.K.prompt;
  const contexts = vm.final.map((f, i) => {
    const c = vm.chunks[f.id] || {};
    const text = vm.ctxRun ? ctxText(vm.ctxRun, f.id, B) : c.text;
    return { rank: i + 1, type: c.type, doc: c.doc, page: c.page, text: text || "", img: c.img };
  });
  const p = buildPrompt(vm.text, contexts, v, cfg);
  const a = vm.answers[v];
  const notes = [];
  if (!p.known) notes.push("Kod sistema ima oblik prompta " + cfg.format + ", a stranica zna oblik 2: prikaz može biti netačan.");
  if (vm.kind === "live") notes.push("Rekonstruisano u pregledaču istim pravilima kao prompting.py, iz teksta delova u snimku korpusa; sistem sam prompt ne vraća.");
  else notes.push("Isti oblik kao prompting.py (proveren nad svih 212 promptova glavnog merenja).");
  if (vm.final.some((f) => vm.chunks[f.id] && vm.chunks[f.id].truncated)) notes.push("Neki delovi nisu u snimku korpusa: njihov tekst je skraćen na 600 znakova.");
  if (a && a.att && a.att.join() !== p.attached.join()) notes.push("Pažnja: snimljene poslate slike (" + a.att.join(", ") + ") razlikuju se od rekonstrukcije.");

  const pre = h("pre", { class: "prompt" });
  pre.append(h("span", { class: "role" }, "[system] "), cfg.system, "\n\n", h("span", { class: "role" }, "[user] "));
  for (const part of p.user) {
    if (part.image) {
      pre.append(h("span", { class: "imgph" }, h("img", { src: imgSrc(part.image), alt: "" }), "originalna slika izvora [" + part.rank + "] · samo u B"), "\n");
    } else if (/^\[\d+\] \(/.test(part.text)) {
      pre.append(h("span", { class: "hdr" }, part.text));
    } else {
      pre.append(part.text);
    }
  }
  return h("div", null, pre, h("p", { class: "note", style: { marginTop: "8px" } },
    "otisak " + cfg.fingerprint + " · oblik " + cfg.format + " · slike u B: " + (p.attached.length || "nijedna") + ". " + notes.join(" ")));
}

function timings(vm) {
  const vs = ["A", "B"].filter((v) => vm.times[v]);
  if (!vs.length) return h("p", { class: "note" }, "Vremena nema.");
  const max = Math.max(...vs.map((v) => vm.times[v].total || 0), 1);
  const rows = [["embed", "vektor pitanja"], ["search", "pretraga"], ["images", "slike (S3)"], ["generate", "generisanje"], ["total", "ukupno"]];
  const grid = h("div", { class: "bars" });
  for (const [key, label] of rows) {
    grid.append(h("span", { style: key === "total" ? { fontWeight: 700 } : null }, label),
      h("span", { class: "track" }, vs.map((v) => h("span", { class: "bar " + v.toLowerCase(), style: { width: Math.max(0.4, 100 * (vm.times[v][key] || 0) / max) + "%" }, title: v + ": " + ms(vm.times[v][key]) }))),
      h("span", { class: "v" }, vs.map((v) => (vm.times[v][key] == null ? "—" : Math.round(vm.times[v][key]))).join(" / ")));
  }
  return h("div", null, grid, h("p", { class: "note", style: { marginTop: "10px" } },
    (vs.length > 1 ? "plavo A, narandžasto B; " : "") + "u ms, merenje Lambde (bez puta pregledač–API). " +
    (vm.kind === "snap" ? "Prvi upit posle paljenja je hladan (pretraga do ~3 s)." : "")));
}

// ---------------------------------------------------------------- isticanje

function wireHover(root) {
  let cur = null;
  const set = (id) => {
    if (id === cur) return;
    if (cur) for (const n of root.querySelectorAll('[data-chunk="' + CSS.escape(cur) + '"]')) n.classList.remove("hl");
    cur = id;
    if (cur) for (const n of root.querySelectorAll('[data-chunk="' + CSS.escape(cur) + '"]')) n.classList.add("hl");
  };
  root.addEventListener("pointerover", (e) => {
    const t = e.target.closest("[data-chunk]");
    set(t ? t.dataset.chunk : null);
  });
  root.addEventListener("pointerleave", () => set(null));
  root.addEventListener("click", (e) => {
    const d = e.target.closest(".route .dot");
    if (!d || !st.vm) return;
    st.sel = d.dataset.chunk;
    const out = root.querySelector(".out");
    const box = out.querySelector(".srcdetail");
    if (box) {
      paintDetail(box, st.vm);
      for (const r of out.querySelectorAll(".ttable tr[data-chunk]")) r.classList.toggle("selrow", r.dataset.chunk === st.sel);
      box.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
    }
  });
}
