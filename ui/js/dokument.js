// Pregled dokumenta sa oznacenim delom: gde je u originalu deo koji je
// pretraga vratila. Polozaji su iz evaluation/export_ui_dokumenti.py, koji
// pusta isti extractor.py kao ingestion i proverava da su delovi isti kao u
// indeksu. PDF: strane kao slike i pravougaonici; DOCX: blokovi i opsezi znakova.

import { h, $, chunkLabel, chunkNo } from "./util.js";
import { snap, base } from "./data.js";

const lb = () => $("#lightbox");

export function openImage(src, caption) {
  $("#lb-img").src = src;
  $("#lb-img").alt = caption || "";
  $("#lb-cap").textContent = caption || "";
  lb().showModal();
}

let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  $("#lb-close").addEventListener("click", () => lb().close());
  lb().addEventListener("click", (e) => { if (e.target === lb()) lb().close(); });
  const dv = $("#docview");
  dv.addEventListener("click", (e) => { if (e.target === dv) dv.close(); });
}

export const pageSrc = (doc, img) => "snimljeno/dokumenti/" + encodeURIComponent(doc) + "/" + encodeURIComponent(img);
const imgSrc = (name) => "snimljeno/img/" + encodeURIComponent(name);

// Strane (PDF) ili list (DOCX) jednog dokumenta sa oznakama delova.
// Vraca { el, select(id, scroll), setAll(bool) }; onPick(id) na klik oznake.
export function docPane(docId, doc, B, sel, onPick) {
  const st = { sel, all: false };
  const el = h("div", { class: "dv-pages" });
  const pick = (id) => { st.sel = id; paint(); if (onPick) onPick(id); };

  if (doc.format === "pdf") {
    el.append(...doc.pages.map((p, i) => {
      const box = h("div", { class: "pagebox" },
        h("img", { src: pageSrc(docId, p.img), width: p.w, height: p.h, alt: "Strana " + (i + 1), loading: i > 1 ? "lazy" : null }));
      for (const [id, places] of Object.entries(doc.marks)) {
        const type = B.CH[id] ? B.CH[id].type : "text";
        for (const pl of places) {
          if (pl.p !== i) continue;
          for (const r of pl.r) {
            box.append(h("div", {
              class: "mk " + type, dataset: { chunk: id }, title: "Deo " + chunkNo(id) + " · " + chunkLabel(B.CH[id]),
              style: { left: r[0] * 100 + "%", top: r[1] * 100 + "%", width: (r[2] - r[0]) * 100 + "%", height: (r[3] - r[1]) * 100 + "%" },
              onclick: () => pick(id),
            }));
          }
        }
      }
      return h("div", { class: "pagewrap" }, box, h("div", { class: "pno" }, "strana " + (i + 1) + " od " + doc.pages.length));
    }));
  } else {
    // Tekst bloka se deli na odseke po granicama delova (delovi se preklapaju
    // za 50 znakova, pa jedan odsek moze pripadati dvama delovima).
    const textMarks = {}, blockMarks = {};
    for (const [id, places] of Object.entries(doc.marks)) {
      for (const pl of places) {
        if (pl.s !== undefined) (textMarks[pl.b] = textMarks[pl.b] || []).push({ s: pl.s, e: pl.e, id });
        else (blockMarks[pl.b] = blockMarks[pl.b] || []).push(id);
      }
    }
    const sheet = h("article", { class: "sheet" });
    doc.blocks.forEach((b, i) => {
      const ids = blockMarks[i] || [];
      if (b.t === "table") {
        sheet.append(h("table", { class: "bl", dataset: { chunks: ids.join(" ") }, onclick: () => ids[0] && pick(ids[0]) },
          h("tbody", null, b.rows.map((r) => h("tr", null, r.map((c) => h("td", null, c)))))));
        return;
      }
      const p = h("div", { class: "bl " + (b.s || "") });
      const ms = textMarks[i] || [];
      const cuts = new Set([0, b.text.length]);
      ms.forEach((m) => { cuts.add(m.s); cuts.add(m.e); });
      const xs = [...cuts].sort((a, c) => a - c);
      for (let j = 0; j < xs.length - 1; j++) {
        const a = xs[j], e = xs[j + 1];
        const piece = b.text.slice(a, e);
        const cover = ms.filter((m) => m.s <= a && m.e >= e).map((m) => m.id);
        if (!cover.length) p.append(piece);
        else p.append(h("mark", {
          class: cover.length > 1 ? "ov" : null,
          title: cover.length > 1 ? "preklapanje delova " + cover.map((c) => chunkNo(c)).join(" i ") : null,
          dataset: { chunks: cover.join(" ") },
          onclick: () => pick(cover.includes(st.sel) ? st.sel : cover[0]),
        }, piece));
      }
      for (const id of b.img || []) {
        const c = B.CH[id];
        if (c && c.img) p.append(h("img", { src: imgSrc(c.img), alt: "Slika iz dokumenta (deo " + chunkNo(id) + ")", dataset: { chunks: id }, onclick: () => pick(id) }));
      }
      sheet.append(p);
    });
    el.append(sheet);
  }

  function paint() {
    if (doc.format === "pdf") {
      for (const m of el.querySelectorAll(".mk")) {
        const on = m.dataset.chunk === st.sel;
        m.classList.toggle("sel", on);
        m.classList.toggle("quiet", !on && !st.all);
      }
    } else {
      el.querySelector(".sheet").classList.toggle("all", st.all);
      for (const m of el.querySelectorAll("[data-chunks]")) {
        const on = m.dataset.chunks.split(" ").includes(st.sel);
        if (m.tagName === "MARK") { m.classList.toggle("sel", on); m.classList.toggle("other", !on); }
        else m.classList.toggle("blk-sel", on);
      }
    }
  }

  function select(id, scroll = true) {
    st.sel = id;
    paint();
    if (scroll) requestAnimationFrame(() => {
      const t = el.querySelector(".mk.sel, mark.sel, .blk-sel");
      if (!t) return;
      // pomeri samo unutrasnji okvir, ne celu stranicu
      const box = el.getBoundingClientRect(), r = t.getBoundingClientRect();
      el.scrollBy({ top: r.top - box.top - box.height / 2 + r.height / 2, behavior: "smooth" });
    });
  }
  paint();
  return { el, select, setAll(v) { st.all = v; paint(); } };
}

export async function openDocument(docId, chunkId) {
  wire();
  const [D, B] = await Promise.all([snap("dokumenti.json"), base()]);
  const dlg = $("#docview");
  const doc = D && D.docs[docId];
  const meta = B && B.DOC[docId];
  if (!doc || !meta) {
    dlg.replaceChildren(h("div", { class: "dv" },
      h("div", { class: "dv-head" }, h("h2", null, docId),
        h("div", { class: "tools" }, h("button", { class: "btn sm", type: "button", onclick: () => dlg.close() }, "Zatvori"))),
      h("p", { class: "empty" }, "Ovaj dokument nije u snimku korpusa (evaluation/export_ui_dokumenti.py).")));
    dlg.showModal();
    return;
  }

  let sel = doc.chunks.includes(chunkId) ? chunkId : doc.chunks[0];
  const list = h("div", { class: "dv-list", role: "list", "aria-label": "Delovi dokumenta" });
  const pane = docPane(docId, doc, B, sel, (id) => { sel = id; markList(); });
  const markList = () => { for (const b of list.children) b.setAttribute("aria-current", String(b.dataset.chunk === sel)); };
  list.append(...doc.chunks.map((id) => {
    const c = B.CH[id];
    return h("button", {
      type: "button", role: "listitem", dataset: { chunk: id },
      onclick: () => { sel = id; markList(); pane.select(id); },
    },
    h("span", { class: "n" }, chunkNo(id)),
    h("span", null, h("span", { class: "tag" + (c.type === "image" ? " img" : "") }, chunkLabel(c)),
      c.page ? " str. " + c.page : "",
      h("span", { class: "s" }, c.type === "table" ? c.text.split("\n")[0] : c.text.slice(0, 120))));
  }));
  markList();

  const allToggle = h("input", { type: "checkbox", onchange: (e) => pane.setAll(e.target.checked) });
  dlg.replaceChildren(h("div", { class: "dv" },
    h("div", { class: "dv-head" },
      h("div", null, h("h2", null, meta.title), h("div", { class: "note" }, meta.file + " · " + doc.chunks.length + " delova · " +
        (doc.format === "pdf" ? doc.pages.length + (doc.pages.length === 1 ? " strana" : " strane") : "DOCX, prikazan kao tekst (Word nema strane u fajlu)"))),
      h("div", { class: "tools" },
        h("label", null, allToggle, "prikaži sve delove"),
        h("a", { class: "btn sm", href: pageSrc(docId, doc.file), download: doc.file }, "Preuzmi original"),
        h("button", { class: "btn sm", type: "button", onclick: () => dlg.close() }, "Zatvori"))),
    h("div", { class: "dv-body" }, list, pane.el)));
  dlg.showModal();
  // fokus na izabrani deo (ne na prvu kontrolu u zaglavlju)
  const cur = list.querySelector('[aria-current="true"]');
  if (cur) cur.focus();
  pane.select(sel);
}
