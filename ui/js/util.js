// Pomocne funkcije bez zavisnosti.
//
// Sav tekst koji dolazi od modela ili iz dokumenata ide kroz textContent
// (h() pretvara stringove u tekstualne cvorove), nikad kroz innerHTML:
// odgovor generatora je nepoverljiv ulaz.

const SVG_NS = "http://www.w3.org/2000/svg";

function build(node, attrs, children) {
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.setAttribute("class", Array.isArray(v) ? v.filter(Boolean).join(" ") : v);
      else if (k === "text") node.textContent = v;
      else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
      else if (k === "dataset") Object.assign(node.dataset, v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (k === "value" && "value" in node) node.value = v;
      else if (k === "checked" || k === "disabled" || k === "hidden" || k === "open") node[k] = Boolean(v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(node, c);
    else if (c instanceof Node) node.appendChild(c);
    else node.appendChild(document.createTextNode(String(c)));
  }
}

// h("div", {class: "x", onclick: fn}, "tekst", h("b", null, "jos"))
export function h(tag, attrs, ...children) {
  return build(document.createElement(tag), attrs, children);
}

export function s(tag, attrs, ...children) {
  return build(document.createElementNS(SVG_NS, tag), attrs, children);
}

// Kao replaceChildren, ali preskace null/false i ravna nizove (kao h()).
export function put(node, ...children) {
  node.replaceChildren();
  append(node, children);
  return node;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Brojevi kao u radu: decimalni zarez, razmak za hiljade.
export function fmt(x, d = 2) {
  if (x === null || x === undefined || Number.isNaN(x)) return "—";
  const [i, f] = Math.abs(x).toFixed(d).split(".");
  const int = i.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return (x < 0 && Number(x.toFixed(d)) !== 0 ? "−" : "") + int + (f ? "," + f : "");
}

export function ms(v) {
  if (v === null || v === undefined) return "—";
  return v >= 1000 ? fmt(v / 1000, 1) + " s" : Math.round(v) + " ms";
}

// p-vrednost zaokruzena kao u izvestaju (Python round: polovina ka parnoj).
export function pval(p) {
  const y = p * 1000, f = Math.floor(y);
  const r = Math.abs(y - f - 0.5) < 1e-9 ? (f % 2 === 0 ? f : f + 1) : Math.round(y);
  return fmt(r / 1000, 3);
}

// Tacan McNemar-ov test (dvostrani binomni), isto kao evaluation/report.py.
export function mcnemarExact(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const m = Math.min(b, c);
  let sum = 0, coef = 1;
  for (let i = 0; i <= m; i++) {
    if (i > 0) coef = coef * (n - i + 1) / i;
    sum += coef;
  }
  return Math.min(1, 2 * sum / Math.pow(2, n));
}

// Srpska mnozina: 1 deo, 2 dela, 5 delova.
export function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (b === 1 && a !== 11) return one;
  if (b >= 2 && b <= 4 && (a < 12 || a > 14)) return few;
  return many;
}

export function dateSr(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  return m ? Number(m[3]) + ". " + Number(m[2]) + ". " + m[1] + "." : "";
}

// Poredjenje pitanja: mala slova, bez interpunkcije i visestrukih razmaka.
export const normQ = (t) => t.toLowerCase().replace(/[?.!,;:„“"'()\s]+/g, " ").trim();

// Isto pravilo kao evaluation/export_ui.py:has_evidence.
const normEv = (t) => t.toLowerCase().replace(/[\s.,]+/g, " ").trim();
export function hasEvidence(answer, evidence) {
  const a = normEv(answer || "");
  return (evidence || []).some((e) => a.includes(normEv(e)));
}

// Opis slike "nosi" cinjenicu ako sadrzi SVE delove dokaza (isto pravilo kao
// analiza tacnosti captiona od 13. 12. 2026: 43 / 5 / 8 pitanja "samo na slici").
export function hasAllEvidence(text, evidence) {
  const a = normEv(text || "");
  return (evidence || []).length > 0 && evidence.every((e) => a.includes(normEv(e)));
}

export const store = {
  get(k, d = "") { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* privatni prozor */ } },
};

// `images/doc/000.png` -> `doc__000.png` (kao evaluation/export_ui.py:image_name)
export function imageName(ref) {
  if (!ref) return null;
  const key = ref.startsWith("images/") ? ref.slice("images/".length) : ref;
  return key.replace(/\//g, "__");
}

export const TYPE_LABEL = { text: "tekst", table: "tabela", image: "slika" };
export const KIND_LABEL = { diagram: "dijagram", chart: "grafikon" };
export const TIP_LABEL = {
  tekst: "tekst", tabela: "tabela", dijagram: "dijagram", grafikon: "grafikon", "vise-dokumenata": "dva dokumenta",
};

export function chunkLabel(c) {
  if (!c) return "";
  if (c.type === "image") return c.kind ? "slika, " + KIND_LABEL[c.kind] : "slika";
  return TYPE_LABEL[c.type] || c.type;
}

export const chunkNo = (id) => {
  const m = /#(\d+)$/.exec(id || "");
  return m ? String(Number(m[1]) + 1) : "?";
};

// Delovi odgovora: obican tekst i navodi [n] (za linkove ka izvorima).
export function splitCitations(text) {
  const out = [];
  const re = /\[(\d{1,2})\]/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ cite: Number(m[1]) });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export function citedRanks(text) {
  return [...new Set(splitCitations(text || "").filter((p) => p.cite).map((p) => p.cite))];
}

// Markdown tabela (serijalizacija iz extractor.py) -> redovi celija.
export function parseMdTable(md) {
  const rows = md.split("\n").filter((l) => l.trim().startsWith("|"));
  return rows
    .filter((l) => !/^\|\s*-{3}/.test(l.trim()))
    .map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}

export function mdTable(md) {
  const rows = parseMdTable(md);
  if (!rows.length) return h("pre", { class: "md", text: md });
  const [head, ...body] = rows;
  return h("table", { class: "mdtable" },
    h("thead", null, h("tr", null, head.map((c) => h("th", null, c)))),
    h("tbody", null, body.map((r) => h("tr", null, r.map((c) => h("td", null, c))))));
}

export function debounce(fn, wait) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), wait); };
}

export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function seg(options, value, onChange, cls = "") {
  const box = h("div", { class: "seg " + cls, role: "group" });
  const set = (v) => {
    for (const b of box.children) b.setAttribute("aria-pressed", String(b.dataset.v === v));
  };
  for (const [v, label, title] of options) {
    box.append(h("button", { type: "button", dataset: { v }, title, onclick: () => { set(v); onChange(v); } }, label));
  }
  set(value);
  box.setValue = set;
  return box;
}
