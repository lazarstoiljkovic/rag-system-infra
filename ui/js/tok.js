// Pogled "Tok dokumenta": kako dokument postaje delovi u indeksu.
//
// Snimljeno: istorija Step Functions izvrsavanja od 2. 10. 2026.
// (evaluation/export_ui_tok.py), kad je ceo korpus od 22 dokumenta ubacen
// odjednom. Uzivo (upload sopstvenog dokumenta) trazi deploy (faza 2).

import { h, s, fmt, plural, chunkLabel, chunkNo, mdTable, reducedMotion, dateSr } from "./util.js";
import { base, snap, json } from "./data.js";
import { docPane, openDocument, openImage } from "./dokument.js";

const STEP = {
  Ekstrakcija: ["Ekstrakcija", "ExtractAndPrepare · PyMuPDF / python-docx, deljenje na delove"],
  ObradiChunkove: ["Obrada delova", "DistributedMap, najviše 4 istovremeno"],
  Vektorizacija: ["Vektorizacija", "EmbedChunks · bge-m3, jedan poziv za sve delove"],
  Indeksiranje: ["Indeksiranje", "IndexChunks · OpenSearch _bulk, _id = chunk_id"],
  Zavrsetak: ["Završetak", "FinalizeIngestion · zapis u ingestion-log"],
};
const ORDER = ["Ekstrakcija", "ObradiChunkove", "Vektorizacija", "Indeksiranje", "Zavrsetak"];

let B = null, T = null, D = null;
const st = { doc: null, sel: null, t: 0, playing: false, speed: 5, raf: 0, last: 0 };
const imgSrc = (name) => "snimljeno/img/" + encodeURIComponent(name);

export async function create(root) {
  [B, T, D] = await Promise.all([base(), snap("tokovi.json"), snap("dokumenti.json")]);
  if (!B) {
    root.append(h("h1", null, "Snimak korpusa nije postavljen"));
    return { root, route() {} };
  }
  const ui = {
    select: h("select", { "aria-label": "Dokument", onchange: (e) => go(e.target.value) }),
    facts: h("div", { class: "note" }),
    player: h("div", { class: "player" }),
    map: h("div", { class: "mapwrap" }),
    lane: h("div"),
    pages: h("div", { class: "pagescol" }),
    insp: h("div", { class: "inspector" }),
    corpus: h("div"),
  };
  for (const d of B.K.docs) ui.select.append(h("option", { value: d.id }, d.title + " (" + d.file + ")"));

  root.append(
    h("div", { class: "eyebrow" }, "Tok dokumenta"),
    h("h1", null, "Kako dokument postaje delovi u indeksu"),
    h("p", { class: "lede" }, "Upload u raw/ pokreće Step Functions: ekstrakcija i deljenje, opis svake slike (VLM), vektori (bge-m3), upis u OpenSearch. " +
      "Ispod je stvarno izvršavanje svakog dokumenta iz istorije Step Functions-a, pušteno ponovo u izabranoj brzini."),
    h("div", { class: "toktop sec" },
      h("div", { class: "grow" }, h("label", { class: "eyebrow" }, "Dokument"), h("div", { class: "docsel" }, ui.select), ui.facts),
      h("div", { class: "upload", "aria-disabled": "true" },
        h("b", null, "Pošalji svoj dokument"),
        h("p", null, "Uživo, uz deploy (faza 2): stranica dobija privremeni link za raw/ i prati izvršavanje. Do tada su prikazana snimljena izvršavanja od 2. 10. 2026."),
        h("button", { class: "btn sm", type: "button", disabled: true }, "Izaberi PDF ili DOCX"))),
    h("section", { class: "card pad sec" },
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn i" }), "Linija unosa"), h("div", { class: "tools" }, ui.player)),
      ui.map, ui.lane),
    h("section", { class: "sec" },
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn i" }), "Delovi"),
        h("span", { class: "note" }, "Klik na označeno mesto u dokumentu ili na kružić na liniji bira deo.")),
      h("div", { class: "insp" }, ui.pages, ui.insp)),
    ui.corpus);

  const go = (id) => { location.hash = "#tok/" + id; };
  ui.go = go;
  drawCorpus(ui);
  return {
    root,
    route(params) {
      const id = params[0] && B.DOC[params[0]] ? params[0] : (st.doc || "finansijski-izvestaj-h1-2026");
      const doc = B.DOC[id];
      let sel = null;
      if (params[1]) {
        const n = Number(params[1]);
        sel = doc.chunks[n - 1] || null;
      }
      if (id !== st.doc) loadDoc(ui, id, sel);
      else if (sel) pick(ui, sel);
    },
  };
}

// ---------------------------------------------------------------- dokument

function loadDoc(ui, id, sel) {
  stop();
  st.doc = id;
  st.sel = sel || B.DOC[id].chunks[0];
  ui.select.value = id;
  const doc = B.DOC[id], run = T && T.docs[id];
  const errors = run ? countErrors(run) : 0;
  ui.facts.replaceChildren(
    doc.file + " · " + doc.chunks.length + " " + plural(doc.chunks.length, "deo", "dela", "delova") + ": " +
    [["text", "tekst"], ["table", "tabela"], ["image", "slika"]].filter(([k]) => doc.counts[k]).map(([k, l]) => doc.counts[k] + " " + l).join(", ") +
    (run ? " · izvršavanje " + fmt(run.total, 1) + " s" + (errors ? ", " + errors + " odbijenih poziva (429)" : "") : ""));
  drawPlayer(ui);
  st.t = run ? run.total : 0;
  drawMap(ui);
  drawLane(ui);
  const dd = D && D.docs[id];
  if (dd) {
    ui.pane = docPane(id, dd, B, st.sel, (cid) => pick(ui, cid, false));
    ui.pages.replaceChildren(ui.pane.el);
  } else ui.pages.replaceChildren(h("p", { class: "empty" }, "Strane dokumenta nisu u snimku."));
  drawInspector(ui);
  for (const r of ui.corpus.querySelectorAll("[data-doc]")) r.classList.toggle("on", r.dataset.doc === id);
  if (sel) ui.pane && ui.pane.select(sel);
}

function pick(ui, id, scrollPane = true) {
  st.sel = id;
  history.replaceState(null, "", "#tok/" + st.doc + "/" + chunkNo(id));
  if (ui.pane && scrollPane) ui.pane.select(id);
  else if (ui.pane) ui.pane.select(id, false);
  paintTime(ui);
  drawInspector(ui);
}

function countErrors(run) {
  let n = 0;
  for (const s2 of run.steps) for (const c of s2.calls) if (c.error) n++;
  for (const it of run.items) for (const s2 of it.steps) for (const c of s2.calls) if (c.error) n++;
  return n;
}

// ---------------------------------------------------------------- reprodukcija

function drawPlayer(ui) {
  const run = T && T.docs[st.doc];
  if (!run) { ui.player.replaceChildren(h("span", { class: "note" }, "Izvršavanje nije u snimku.")); return; }
  ui.playBtn = h("button", { type: "button", class: "btn sm ink", onclick: () => (st.playing ? stop() : play(ui)) }, "Pusti");
  ui.clock = h("span", { class: "clock" });
  ui.scrub = h("input", { type: "range", min: 0, max: Math.round(run.total * 10), value: Math.round(run.total * 10), "aria-label": "Vreme izvršavanja",
    oninput: (e) => { stop(); st.t = Number(e.target.value) / 10; paintTime(ui); } });
  const speeds = h("div", { class: "seg sm" }, ...[1, 5, 20].map((v) => h("button", {
    type: "button", "aria-pressed": String(st.speed === v),
    onclick: (e) => { st.speed = v; for (const b of e.target.parentNode.children) b.setAttribute("aria-pressed", String(b === e.target)); },
  }, v + "×")));
  ui.player.replaceChildren(ui.playBtn, speeds, ui.scrub, ui.clock);
}

function play(ui) {
  const run = T.docs[st.doc];
  if (st.t >= run.total) st.t = 0;
  st.playing = true;
  ui.playBtn.textContent = "Pauza";
  st.last = performance.now();
  const tick = (now) => {
    if (!st.playing) return;
    st.t = Math.min(run.total, st.t + ((now - st.last) / 1000) * st.speed);
    st.last = now;
    paintTime(ui);
    if (st.t >= run.total) { stop(); ui.playBtn.textContent = "Pusti ponovo"; return; }
    st.raf = requestAnimationFrame(tick);
  };
  if (reducedMotion()) { st.t = run.total; paintTime(ui); stop(); return; }
  st.raf = requestAnimationFrame(tick);
}

function stop() {
  st.playing = false;
  cancelAnimationFrame(st.raf);
  const b = document.querySelector(".player .btn");
  if (b && b.textContent === "Pauza") b.textContent = "Pusti";
}

// ---------------------------------------------------------------- mapa linije

function drawMap(ui) {
  const doc = B.DOC[st.doc];
  const run = T && T.docs[st.doc];
  const items = run ? run.items : doc.chunks.map((c) => ({ chunk: c, start: 0, end: 0, steps: [] }));
  const n = items.length;
  const RS = 30;
  const H = Math.max(250, n * RS + 120), YM = H / 2;
  const W = 1240;
  const x = { s3: 40, eb: 150, ex: 290, fork: 360, rowA: 440, vlm: 600, rowB: 760, join: 840, emb: 920, idx: 1040, fin: 1160 };
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "line", role: "img", "aria-label": "Linija unosa dokumenta " + doc.title + " sa " + n + " delova" });
  svg.style.minWidth = "900px";
  const trk = (d, cls = "") => svg.append(s("path", { d, class: "trk " + cls, "stroke-width": 8 }));
  trk(`M${x.s3} ${YM} L${x.fork} ${YM}`);
  trk(`M${x.join} ${YM} L${x.fin} ${YM}`);
  const rowY = (i) => YM + (i - (n - 1) / 2) * RS;
  ui.rows = [];
  items.forEach((it, i) => {
    const y = rowY(i);
    const c = B.CH[it.chunk];
    svg.append(s("path", {
      d: `M${x.fork} ${YM} C${x.fork + 40} ${YM} ${x.fork + 40} ${y} ${x.rowA} ${y} L${x.rowB} ${y} C${x.join - 40} ${y} ${x.join - 40} ${YM} ${x.join} ${YM}`,
      class: "trk thin" + (c && c.type === "image" ? " img" : ""), "stroke-width": 3,
    }));
  });
  const station = (cx, label, sub, key) => {
    const g = s("g", { class: "stn-g", dataset: { step: key || "" } });
    g.append(s("circle", { cx, cy: YM, r: 12, class: "stn-c" }));
    const top = Math.min(YM - 26, rowY(0) - 22);
    g.append(s("text", { x: cx, y: key && key !== "Ekstrakcija" ? YM - 26 : top, "text-anchor": "middle", class: "lbl" }, label));
    if (sub) g.append(s("text", { x: cx, y: YM + 36, "text-anchor": "middle", class: "sub" }, sub));
    svg.append(g);
    return g;
  };
  const dur = (name) => { const s2 = run && run.steps.find((z) => z.name === name); return s2 ? fmt(s2.end - s2.start, 1) + " s" : ""; };
  station(x.s3, "raw/", "S3");
  station(x.eb, "EventBridge", "~1 s do starta");
  ui.st = {};
  const exStep = run && run.steps.find((z) => z.name === "Ekstrakcija");
  const exWait = exStep && waitOf(exStep);
  ui.st.Ekstrakcija = station(x.ex, "Ekstrakcija", exWait ? fmt(exWait.work, 1) + " s rada" : dur("Ekstrakcija"), "Ekstrakcija");
  ui.st.Vektorizacija = station(x.emb, "Vektori", dur("Vektorizacija"), "Vektorizacija");
  ui.st.Indeksiranje = station(x.idx, "Indeks", dur("Indeksiranje"), "Indeksiranje");
  ui.st.Zavrsetak = station(x.fin, "Završetak", dur("Zavrsetak"), "Zavrsetak");
  svg.append(s("text", { x: (x.rowA + x.rowB) / 2, y: rowY(0) - 18, "text-anchor": "middle", class: "lbl" }, "Obrada delova · " + dur("ObradiChunkove")));
  if (run) {
    const errs = run.steps.find((z) => z.name === "Ekstrakcija").calls.filter((c) => c.error);
    if (errs.length) svg.append(s("text", { x: x.ex, y: YM + 52, "text-anchor": "middle", class: "sub err" },
      errs.length + "× odbijeno (429)" + (exWait ? ", čekala " + fmt(exWait.wait, 1) + " s" : "")));
  }
  items.forEach((it, i) => {
    const y = rowY(i);
    const c = B.CH[it.chunk];
    const isImg = c && c.type === "image";
    const g = s("g", { class: "cd" + (it.chunk === st.sel ? " sel" : ""), dataset: { chunk: it.chunk }, tabindex: 0, role: "button", "aria-label": "Deo " + chunkNo(it.chunk) });
    g.addEventListener("click", () => pick(ui, it.chunk));
    g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(ui, it.chunk); } });
    g.append(s("title", null, "Deo " + chunkNo(it.chunk) + " · " + chunkLabel(c)));
    g.append(s("circle", { cx: x.rowA, cy: y, r: 9 }));
    g.append(s("text", { x: x.rowA, y: y + 4, "text-anchor": "middle", class: "dn" }, chunkNo(it.chunk)));
    g.append(s("text", { x: x.rowA + 16, y: y - 6, class: "sub" }, chunkLabel(c)));
    if (isImg) {
      const calls = (it.steps[0] && it.steps[0].calls) || [];
      const call = calls.filter((c) => !c.error).pop();
      const rej = calls.filter((c) => c.error).length;
      g.append(s("rect", { x: x.vlm - 9, y: y - 9, width: 18, height: 18, rx: 3, class: "vlm" }));
      const t = s("text", { x: x.vlm + 14, y: y - 6, class: "sub" }, "VLM opis" + (call ? " · " + fmt(call.end - call.start, 1) + " s" : ""));
      if (rej) t.append(s("tspan", { class: "err" }, " · " + rej + "× 429"));
      g.append(t);
    }
    const mover = s("circle", { cx: x.rowA, cy: y, r: 5, class: "mover" });
    g.append(mover);
    ui.rows.push({ it, mover, y });
    svg.append(g);
  });
  ui.geom = x;
  ui.map.replaceChildren(svg);
  paintTime(ui);
}

// Korak koji je Lambda odbijala (429): od pocetka koraka do poslednjeg,
// uspesnog poziva je cekanje izmedju pokusaja, a ne rad.
function waitOf(s2) {
  const last = s2.calls[s2.calls.length - 1];
  if (!last || last.error || !s2.calls.some((c) => c.error)) return null;
  return { wait: last.start - s2.start, work: last.end - last.start, okStart: last.start };
}

function drawLane(ui) {
  const run = T && T.docs[st.doc];
  if (!run) { ui.lane.replaceChildren(); return; }
  const total = run.total;
  const pct = (v) => (100 * v / total) + "%";
  const g = h("div", { class: "gantt" });
  for (const name of ORDER) {
    const s2 = run.steps.find((z) => z.name === name);
    if (!s2) continue;
    const w = waitOf(s2);
    const lane = h("span", { class: "lane" });
    if (w) lane.append(
      h("i", { class: "wait", style: { left: pct(s2.start), width: pct(w.wait) }, title: "čekanje na ponovni pokušaj: " + fmt(w.wait, 1) + " s" }),
      h("i", { style: { left: pct(w.okStart), width: "max(2px, " + pct(s2.end - w.okStart) + ")" }, title: "uspešan poziv: " + fmt(w.work, 2) + " s" }));
    else lane.append(h("i", { style: { left: pct(s2.start), width: "max(2px, " + pct(s2.end - s2.start) + ")" } }));
    for (const c of s2.calls) if (c.error) lane.append(h("b", { class: "rej", style: { left: pct(c.start) }, title: "odbijeno: " + c.error + " u " + fmt(c.start, 2) + " s" }));
    g.append(h("span", { class: "nm", title: STEP[name][1] }, STEP[name][0]), lane,
      h("span", { class: "v", title: w ? "rad " + fmt(w.work, 2) + " s, čekanje " + fmt(w.wait, 1) + " s" : null }, fmt(s2.end - s2.start, 1) + " s"));
    if (name === "ObradiChunkove") {
      for (const it of run.items) {
        const c = B.CH[it.chunk];
        const cls = c && c.type === "image" ? "img" : "";
        const w = it.steps.length === 1 ? waitOf(it.steps[0]) : null;
        const l2 = h("span", { class: "lane sub" });
        if (w) l2.append(
          h("i", { class: "wait", style: { left: pct(it.start + it.steps[0].start), width: pct(w.wait) }, title: "čekanje na ponovni pokušaj: " + fmt(w.wait, 1) + " s" }),
          h("i", { class: cls, style: { left: pct(it.start + w.okStart), width: "max(2px, " + pct(it.end - it.start - w.okStart) + ")" }, title: "opis slike: " + fmt(w.work, 2) + " s" }));
        else l2.append(h("i", { class: cls, style: { left: pct(it.start), width: "max(2px, " + pct(it.end - it.start) + ")" } }));
        for (const s3 of it.steps) for (const call of s3.calls) if (call.error) l2.append(h("b", { class: "rej", style: { left: pct(it.start + call.start) } }));
        g.append(h("button", { type: "button", class: "nm sub", dataset: { chunk: it.chunk }, "aria-current": String(it.chunk === st.sel), onclick: () => pick(ui, it.chunk) },
          "deo " + chunkNo(it.chunk) + " · " + chunkLabel(c)), l2, h("span", { class: "v" }, fmt(it.end - it.start, 2) + " s"));
      }
    }
  }
  ui.now = h("span", { class: "nowline" });
  const axis = h("div", { class: "tl-ax" });
  const stepS = total > 40 ? 10 : 5;
  for (let v = 0; v <= total; v += stepS) axis.append(h("span", { style: { left: pct(v) } }, v + " s"));
  ui.lane.replaceChildren(h("div", { class: "lanewrap" }, g, h("div", { class: "axrow" }, h("span"), axis, h("span")), ui.now),
    h("p", { class: "note", style: { marginTop: "8px" } },
      "Vremenska osa u razmeri; crvene crte su pozivi koje je Lambda odbila (429, konkurentnost naloga je 10), pa ih je Step Functions ponovio sa rastućim razmakom. " +
      "Šrafirani deo trake je čekanje između pokušaja, puni deo je rad. " +
      "Početak: " + new Date(run.started).toLocaleTimeString("sr-Latn", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) + ", " + dateSr(run.started) + "."));
  paintTime(ui);
}

function paintTime(ui) {
  const run = T && T.docs[st.doc];
  if (!run || !ui.st) return;
  const t = st.t;
  if (ui.clock) ui.clock.textContent = fmt(t, 1) + " / " + fmt(run.total, 1) + " s";
  if (ui.scrub) ui.scrub.value = Math.round(t * 10);
  for (const name of ["Ekstrakcija", "Vektorizacija", "Indeksiranje", "Zavrsetak"]) {
    const s2 = run.steps.find((z) => z.name === name);
    const c = ui.st[name] && ui.st[name].querySelector(".stn-c");
    if (!c || !s2) continue;
    c.classList.toggle("on", t >= s2.start && t < s2.end);
    c.classList.toggle("done", t >= s2.end);
  }
  const x = ui.geom;
  for (const r of ui.rows || []) {
    const { it } = r;
    const p = t <= it.start ? 0 : t >= it.end ? 1 : (t - it.start) / (it.end - it.start);
    const xx = t < it.start ? x.rowA : x.rowA + (x.rowB - x.rowA) * p;
    r.mover.setAttribute("cx", xx);
    r.mover.classList.toggle("hide", t < it.start);
    r.mover.parentNode.classList.toggle("done", t >= it.end);
    r.mover.parentNode.classList.toggle("sel", it.chunk === st.sel);
  }
  if (ui.now) ui.now.style.left = "calc(170px + 10px + (100% - 170px - 70px - 20px) * " + (t / run.total) + ")";
  for (const b of ui.lane.querySelectorAll("button[data-chunk]")) b.setAttribute("aria-current", String(b.dataset.chunk === st.sel));
}

// ---------------------------------------------------------------- inspektor dela

async function drawInspector(ui) {
  const id = st.sel;
  const c = B.CH[id];
  if (!c) { ui.insp.replaceChildren(); return; }
  const doc = B.DOC[c.doc];
  const idx = doc.chunks.indexOf(id);
  const parts = [
    h("div", { class: "hd" }, h("span", { class: "rb fin" + (c.type === "image" ? " img" : "") }, chunkNo(id)),
      h("b", null, chunkLabel(c)), c.page ? h("span", { class: "note" }, "str. " + c.page) : h("span", { class: "note" }, "bez broja strane (DOCX)"),
      h("span", { class: "note mono" }, id),
      h("span", { class: "tools" },
        idx > 0 ? h("button", { class: "btn sm", type: "button", onclick: () => pick(ui, doc.chunks[idx - 1]) }, "← prethodni") : null,
        idx < doc.chunks.length - 1 ? h("button", { class: "btn sm", type: "button", onclick: () => pick(ui, doc.chunks[idx + 1]) }, "sledeći →") : null)),
  ];

  if (c.type === "text") {
    const prev = doc.chunks.slice(0, idx).reverse().map((x) => B.CH[x]).find((x) => x.type === "text");
    let ov = 0;
    if (prev) for (let k = Math.min(80, c.text.length); k >= 10; k--) if (prev.text.endsWith(c.text.slice(0, k))) { ov = k; break; }
    const p = h("p", { class: "fulltext" });
    if (ov) p.append(h("span", { class: "ovl", title: "isto kao kraj prethodnog dela" }, c.text.slice(0, ov)));
    p.append(c.text.slice(ov));
    parts.push(h("div", { class: "eyebrow", style: { marginTop: "14px" } }, "Tekst dela · " + c.text.length + " znakova"), p,
      h("p", { class: "note" }, ov ? "Označeno: " + ov + " znakova preklapanja sa prethodnim delom. " : "Bez preklapanja sa prethodnim delom (nova strana ili prvi deo). ",
        "Deljenje: fiksno 512 znakova, preklapanje 50, unutar jedne strane."));
  } else if (c.type === "table") {
    parts.push(h("div", { class: "eyebrow", style: { marginTop: "14px" } }, "Tabela · serijalizovana u Markdown, bez VLM-a"),
      h("div", { class: "tw" }, mdTable(c.text)),
      h("details", null, h("summary", { class: "note" }, "tekst koji ide u embedding i BM25"), h("pre", { class: "md" }, c.text)));
  } else {
    parts.push(h("div", { class: "eyebrow", style: { marginTop: "14px" } }, "Slika · " + (c.kind === "chart" ? "grafikon" : "dijagram") + " (VLM je sam klasifikovao)"),
      h("button", { class: "thumb", type: "button", onclick: () => openImage(imgSrc(c.img), doc.title) }, h("img", { src: imgSrc(c.img), alt: "Originalna slika, deo " + chunkNo(id) })),
      h("div", { class: "eyebrow", style: { marginTop: "10px" } }, "Opis (Qwen2.5-VL, prompt za " + (c.kind === "chart" ? "grafikon: tip, ose, tačne vrednosti" : "dijagram: komponente, veze, smer strelica") + ")"),
      h("pre", { class: "md caption" }, c.text),
      h("p", { class: "note" }, "U indeks ide OPIS (isti tekstualni model za vektor), a uz njega image_ref na original: varijanta B preko njega dobija sliku."));
  }

  // retke tezine
  const maxW = c.sp && c.sp.length ? c.sp[0][1] : 1;
  parts.push(h("div", { class: "eyebrow", style: { marginTop: "16px" } }, "Retke težine bge-m3 · najjačih " + (c.sp ? c.sp.length : 0) + " od " + c.spn + " tokena"),
    h("div", { class: "spbars" }, (c.sp || []).map(([tok, w]) => [
      h("span", { class: "tk" + (tok.startsWith("▁") ? " ws" : ""), title: tok.startsWith("▁") ? "token na početku reči" : "nastavak reči" }, tok.replace(/^▁/, "")),
      h("span", null, h("span", { class: "bar", style: { width: (100 * w / maxW) + "%" } })),
      h("span", { class: "v" }, fmt(w, 3))])));

  const vecBox = h("div", null, h("p", { class: "note" }, "Učitavam vektor…"));
  parts.push(h("div", { class: "eyebrow", style: { marginTop: "16px" } }, "Gusti vektor · 1024 dimenzije"), vecBox);

  parts.push(h("details", { class: "idxdoc" }, h("summary", null, "Dokument u indeksu (OpenSearch)"), h("pre", { class: "md" }, indexDoc(c, id))));
  parts.push(h("div", { class: "chips", style: { marginTop: "12px" } },
    h("button", { class: "btn sm", type: "button", onclick: () => openDocument(c.doc, id) }, "Otvori u dokumentu ↗")));
  ui.insp.replaceChildren(h("div", { class: "card pad" }, ...parts));

  const vecs = await json("snimljeno/vektori/" + encodeURIComponent(c.doc) + ".json");
  if (st.sel !== id) return;
  const v = vecs && vecs[id];
  if (!v) { vecBox.replaceChildren(h("p", { class: "note" }, "Vektor nije u snimku.")); return; }
  vecBox.replaceChildren(heat(v), nearest(ui, id, v));
}

function heat(v) {
  const max = Math.max(...v.map(Math.abs));
  const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
  const grid = h("div", { class: "heat", role: "img", "aria-label": "Toplotna mapa 1024 vrednosti vektora" });
  for (let i = 0; i < v.length; i++) {
    const a = v[i] / max;
    const col = a >= 0 ? mix([237, 237, 228], [168, 85, 27], a) : mix([237, 237, 228], [31, 111, 178], -a);
    grid.append(h("i", { style: { background: col }, title: "dim. " + i + ": " + fmt(v[i], 4) }));
  }
  return h("div", null, grid,
    h("div", { class: "legend", style: { marginTop: "6px" } },
      h("span", null, h("i", { style: { background: "#1F6FB2" } }), "negativno"),
      h("span", null, h("i", { style: { background: "#EDEDE4", border: "1px solid var(--rule-2)" } }), "blizu nule"),
      h("span", null, h("i", { style: { background: "#A8551B" } }), "pozitivno"),
      h("span", null, "najveća apsolutna vrednost " + fmt(max, 3) + " · dužina vektora " + fmt(norm, 3) + " (zaokruženo na 4 decimale)")));
}

function mix(a, b, t) {
  const c = a.map((x, i) => Math.round(x + (b[i] - x) * Math.min(1, t)));
  return "rgb(" + c.join(",") + ")";
}

// Najblizi delovi po kosinusu: isto sto kNN grana radi sa vektorom pitanja.
function nearest(ui, id, v) {
  const box = h("div", { class: "nearest" });
  const btn = h("button", { class: "btn sm", type: "button", onclick: async () => {
    btn.disabled = true;
    btn.textContent = "Računam…";
    const all = await Promise.all(B.K.docs.map((d) => json("snimljeno/vektori/" + encodeURIComponent(d.id) + ".json")));
    const dot = (a, b) => { let x = 0; for (let i = 0; i < a.length; i++) x += a[i] * b[i]; return x; };
    const nv = Math.sqrt(dot(v, v));
    const scores = [];
    for (const vs of all) for (const [cid, w] of Object.entries(vs || {})) if (cid !== id) scores.push([cid, dot(v, w) / (nv * Math.sqrt(dot(w, w)))]);
    scores.sort((a, b) => b[1] - a[1]);
    box.replaceChildren(h("ol", { class: "ctxlist" }, scores.slice(0, 5).map(([cid, sc], i) => {
      const c = B.CH[cid];
      return h("li", null, h("span", { class: "rb" + (c.type === "image" ? " img" : "") }, i + 1),
        h("span", null, h("b", null, chunkLabel(c)), " · ", c.doc, " · deo " + chunkNo(cid)),
        h("span", { class: "note mono" }, "cos " + fmt(sc, 3)),
        h("button", { class: "btn link", type: "button", onclick: () => { if (c.doc === st.doc) pick(ui, cid); else location.hash = "#tok/" + c.doc + "/" + chunkNo(cid); } }, "otvori"));
    })), h("p", { class: "note" }, "Kosinus između vektora delova; kNN grana pretrage isto meri vektor pitanja prema delovima (ocena (1 + cos) / 2)."));
  } }, "Najbliži delovi u korpusu");
  box.append(btn);
  return box;
}

function indexDoc(c, id) {
  const sp = (c.sp || []).slice(0, 4).map(([t, w]) => '    "' + t + '": ' + w.toFixed(4)).join(",\n");
  const ref = c.img ? '"images/' + c.img.replace("__", "/") + '"' : "null";
  const text = c.text.length > 160 ? c.text.slice(0, 160).replace(/\n/g, "\\n") + "…" : c.text.replace(/\n/g, "\\n");
  return [
    "{",
    '  "_id": "' + id + '",',
    '  "text": "' + text.replace(/"/g, '\\"') + '",',
    '  "dense_vector": [ …1024 broja… ],',
    '  "sparse_weights": {\n' + sp + (c.spn > 4 ? ',\n    … još ' + (c.spn - 4) + ' tokena' : '') + "\n  },",
    '  "image_ref": ' + ref + ",",
    '  "chunk_type": "' + c.type + '",',
    '  "image_kind": ' + (c.kind ? '"' + c.kind + '"' : "null") + ",",
    '  "document_id": "' + c.doc + '",',
    '  "chunk_id": "' + id + '",',
    '  "source_uri": "s3://<bucket>/raw/' + B.DOC[c.doc].file + '",',
    '  "page": ' + (c.page == null ? "null" : c.page) + ",",
    '  "ingested_at": "<vreme upisa>"',
    "}",
  ].join("\n");
}

// ---------------------------------------------------------------- ceo korpus

function drawCorpus(ui) {
  if (!T) return;
  const span = T.span;
  const pct = (v) => (100 * v / span) + "%";
  const t0 = Math.min(...Object.values(T.docs).map((d) => Date.parse(d.started)));
  const rows = [];
  const docs = [...B.K.docs].sort((a, b) => (T.docs[a.id] ? T.docs[a.id].total : 0) - (T.docs[b.id] ? T.docs[b.id].total : 0));
  for (const d of docs) {
    const run = T.docs[d.id];
    if (!run) continue;
    const off = (Date.parse(run.started) - t0) / 1000;
    const lane = h("span", { class: "lane" });
    for (const name of ORDER) {
      const s2 = run.steps.find((z) => z.name === name);
      if (!s2) continue;
      const w = waitOf(s2);
      if (w) lane.append(
        h("i", { class: "wait", style: { left: pct(off + s2.start), width: pct(w.wait) }, title: STEP[name][0] + ", čekanje na ponovni pokušaj: " + fmt(w.wait, 1) + " s" }),
        h("i", { class: "st-" + name, style: { left: pct(off + w.okStart), width: "max(2px, " + pct(s2.end - w.okStart) + ")" }, title: STEP[name][0] + ": " + fmt(w.work, 2) + " s rada" }));
      else lane.append(h("i", { class: "st-" + name, style: { left: pct(off + s2.start), width: "max(2px, " + pct(s2.end - s2.start) + ")" }, title: STEP[name][0] + ": " + fmt(s2.end - s2.start, 1) + " s" }));
      for (const c of s2.calls) if (c.error) lane.append(h("b", { class: "rej", style: { left: pct(off + c.start) } }));
    }
    rows.push(h("button", { type: "button", class: "nm", dataset: { doc: d.id }, onclick: () => ui.go(d.id) }, d.id), lane,
      h("span", { class: "v" }, fmt(run.total, 1) + " s"));
  }
  const total = Object.values(T.docs).reduce((a, d) => a + countErrors(d), 0);
  const axis = h("div", { class: "tl-ax" });
  for (let v = 0; v <= span; v += 10) axis.append(h("span", { style: { left: pct(v) } }, v + " s"));
  ui.corpus.replaceChildren(h("section", { class: "sec" },
    h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn i" }), "Ceo korpus odjednom · " + dateSr(T.date)),
      h("span", { class: "note" }, Object.keys(T.docs).length + " izvršavanja je počelo u istih " + fmt((Math.max(...Object.values(T.docs).map((d) => Date.parse(d.started))) - t0) / 1000, 2) + " s; poslednje je završilo posle " + fmt(span, 1) + " s. " +
        "Lambda konkurentnost naloga je 10, pa je " + total + " poziva odbijeno (429) i ponovljeno; dokumenti koji su dugo čekali na ekstrakciju su na dnu.")),
    h("div", { class: "card pad" },
      h("div", { class: "gantt corpus" }, rows, h("span"), axis, h("span")),
      h("div", { class: "legend", style: { marginTop: "10px" } },
        ORDER.map((n) => h("span", null, h("i", { class: "st-" + n }), STEP[n][0])),
        h("span", null, h("i", { class: "wait" }), "čekanje na ponovni pokušaj"),
        h("span", null, h("i", { style: { background: "var(--bad)", width: "3px" } }), "odbijen poziv (429)")))));
}
