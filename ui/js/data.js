// Ucitavanje snimljenih podataka (ui/snimljeno/, prave ih evaluation/export_ui*.py).
//
//   merenja.json     pitanja i svi prolazi merenja (odgovori, ocene, konteksti)
//   korpus.json      delovi indeksa, redosled u indeksu, konstante prompta i pretrage
//   grane.json       lokalna replika: najboljih 50 po grani za svako pitanje
//   dokumenti.json   strane/blokovi dokumenata i polozaj svakog dela
//   tokovi.json      istorija Step Functions izvrsavanja (ingestion)
//   vektori/<d>.json gusti vektori delova jednog dokumenta
//
// Sve se ucitava tek kad zatreba i pamti se.

import { normQ } from "./util.js";

const cache = new Map();

export function json(path) {
  if (!cache.has(path)) {
    cache.set(path, fetch(path, { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null));
  }
  return cache.get(path);
}

export const snap = (name) => json("snimljeno/" + name);
export const config = async () => (await json("config.json")) || {};

// Grupe pitanja iz izvestaja (evaluation/report.py), plus tip pitanja.
export const GROUPS = [
  { id: "sva", label: "sva", test: () => true },
  { id: "slika", label: "samo na slici", test: (q) => q.slika },
  { id: "tesko", label: "teško za opis", test: (q) => q.tesko, sub: true },
  { id: "tekst", label: "tekst, tabela, više dok.", test: (q) => !q.slika },
];
export const TIPS = ["tekst", "tabela", "dijagram", "grafikon", "vise-dokumenata"];

let BASE = null;

// Pitanja, prolazi i korpus, sa indeksima za brzo trazenje.
export function base() {
  if (!BASE) {
    BASE = Promise.all([snap("merenja.json"), snap("korpus.json")]).then(([m, k]) => {
      if (!m || !k) return null;
      const QBY = Object.fromEntries(m.questions.map((q) => [q.id, q]));
      const BYTEXT = Object.fromEntries(m.questions.map((q) => [normQ(q.q), q.id]));
      const RUN = Object.fromEntries(m.runs.map((r) => [r.id, r]));
      const IDX = Object.fromEntries(k.order.map((id, i) => [id, i]));
      const DOC = Object.fromEntries(k.docs.map((d) => [d.id, d]));
      return { ok: m.ok, questions: m.questions, QBY, BYTEXT, runs: m.runs, RUN, K: k, CH: k.chunks, ORDER: k.order, IDX, DOC };
    });
  }
  return BASE;
}

// Tekst dela koji je generator video u datom prolazu (ako se razlikuje od indeksa).
export function ctxText(run, chunkId, B) {
  return (run && run.texts && run.texts[chunkId]) || (B.CH[chunkId] ? B.CH[chunkId].text : "");
}

// Da li je odgovor "tacan" u datom prolazu: sudija (>= ok) ili, bez sudije,
// pravilo "sadrzi dokaz". Vraca {ok: bool|null, by: "sudija"|"dokaz"}.
export function verdict(run, ans, okThreshold) {
  if (!ans) return { ok: null, by: null };
  if (run.judged && typeof ans.acc === "number") return { ok: ans.acc >= okThreshold, by: "sudija", score: ans.acc };
  return { ok: Boolean(ans.dokaz), by: "dokaz" };
}
