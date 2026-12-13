// Mapa puta pitanja (SVG): pitanje -> vektor -> grane pretrage -> spajanje ->
// najboljih k -> prompt -> varijante A/B. Kruzic na grani je jedan pogodak,
// po rangu; narandzast je deo poreklom od slike.

import { s, ms } from "./util.js";

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const MAX_DOTS = 20;

const BRANCH_LABEL = {
  bm25: "BM25 · reči",
  knn: "kNN · značenje",
  sparse: "retka · težine tokena",
};

// R: {
//   mode, k, retrievalOnly, variants: ["A","B"], loading, animate,
//   branches: [{name, ghost, hits: [{id, img, inFinal}], total}],
//   final: [{id, img, rel}], combine: "tekst", single: bool,
//   times: {embed, search, images: {A,B}, generate: {A,B}},
//   images: {A: [rank], B: [rank]}, terminals: {A: {text, cls}, B: {...}}
// }
export function routeMap(R) {
  const H = 330, YM = 165;
  const single = R.single;
  const yOf = single ? { [R.branches[0].name]: YM } : { bm25: 75, knn: YM, sparse: 255 };

  const xQ = 36, xV = 160, xF = 245, CW = 50;
  const nMax = Math.max(1, ...R.branches.map((b) => Math.min(MAX_DOTS, b.hits.length)));
  const step = clamp(520 / nMax, 24, 34);
  const xd0 = xF + CW + 32;
  const xE = xd0 + (nMax - 1) * step + 34;
  let x = xE;
  let xM = null, xf0 = null, step2 = 0;
  if (!single) {
    xM = xE + CW;
    step2 = clamp(380 / R.k, 24, 30);
    xf0 = xM + 70;
    x = xf0 + (R.k - 1) * step2 + 36;
  }
  const xP = R.retrievalOnly ? null : x + 46;
  const both = !R.retrievalOnly && R.variants.length === 2;
  const xS = xP ? xP + 40 : null;
  const xI = xS ? xS + 95 : null;
  const xT = xS ? xS + 225 : x + 50;
  const W = xT + 80;
  const yV = { A: both ? 85 : YM, B: both ? 245 : YM };

  const svg = s("svg", {
    viewBox: `0 0 ${W} ${H}`, class: "route" + (R.animate ? " anim" : "") + (R.loading ? " loading" : ""),
    role: "img", "aria-label": ariaText(R),
  });
  svg.style.minWidth = Math.round(W * 0.78) + "px";

  const track = (d, color, extra = {}) => svg.append(s("path", Object.assign({ d, class: "trk", stroke: color, "stroke-width": 8, pathLength: 1 }, extra)));

  // --- linije ---
  const mainEnd = xP ? xS : xT;
  const mainOn = single || R.branches.some((b) => b.name === "knn");
  track(`M${xQ} ${YM} L${xF} ${YM}`, "var(--q)");
  if (mainOn || single) track(`M${xF} ${YM} L${single ? mainEnd : xM} ${YM}`, "var(--q)");
  else track(`M${xF} ${YM} L${xM} ${YM}`, "var(--rule-2)", { "stroke-width": 3, "stroke-dasharray": "1 8", pathLength: null });
  if (!single) track(`M${xM} ${YM} L${mainEnd} ${YM}`, "var(--q)");
  for (const b of R.branches) {
    const y = yOf[b.name];
    if (y === YM) continue;
    const d = `M${xF} ${YM} C${xF + CW / 2} ${YM} ${xF + CW / 2} ${y} ${xF + CW} ${y} L${xE} ${y} C${xE + CW / 2} ${y} ${xE + CW / 2} ${YM} ${xE + CW} ${YM}`;
    if (b.ghost) track(d, "var(--grey)", { "stroke-width": 4, "stroke-dasharray": "1 9", "stroke-linecap": "round", pathLength: null, class: "trk ghost" });
    else track(d, "var(--q)");
  }
  if (xP) {
    for (const v of R.variants) {
      const y = yV[v];
      const color = v === "A" ? "var(--a)" : "var(--b)";
      if (y === YM) track(`M${xS} ${YM} L${xT} ${YM}`, color);
      else track(`M${xS} ${YM} C${xS + 45} ${YM} ${xS + 45} ${y} ${xS + 90} ${y} L${xT} ${y}`, color);
    }
  }

  // --- stanice ---
  const station = (cx, cy, label, sub, opts = {}) => {
    const g = s("g", { class: "stn-g" + (opts.cls ? " " + opts.cls : "") });
    g.append(s("circle", { cx, cy, r: opts.r || 11, class: "stn-c" }));
    if (label) g.append(s("text", { x: cx, y: cy - 24, "text-anchor": "middle", class: "lbl" }, label));
    if (sub) g.append(s("text", { x: cx, y: cy + 33, "text-anchor": "middle", class: "sub" }, sub));
    svg.append(g);
    return g;
  };
  station(xQ, YM, "Pitanje");
  station(xV, YM, "Vektor pitanja", R.times.embed != null ? "bge-m3 · " + ms(R.times.embed) : "bge-m3",
    { cls: R.vectorUnused ? "unused" : "" });

  // grane i kruzici
  R.branches.forEach((b) => {
    const y = yOf[b.name];
    const ly = y === YM && !single ? y + 40 : y - 21;
    const label = (b.ghost ? BRANCH_LABEL[b.name].split(" · ")[0] + " · nije u ovom obliku" : BRANCH_LABEL[b.name]) +
      (b.note ? " · " + b.note : "");
    svg.append(s("text", { x: xd0 - 12, y: y === YM && !single ? y - 21 : ly, class: "sub b" + (b.ghost ? " ghost" : "") }, label));
    const shown = b.hits.slice(0, MAX_DOTS);
    shown.forEach((hit, i) => {
      svg.append(dot(xd0 + i * step, y, i + 1, hit, b.ghost ? "ghost" : "", i));
    });
    if (b.total > shown.length) {
      svg.append(s("text", { x: xd0 + (shown.length - 1) * step + 20, y: y + 4, class: "sub" }, "+" + (b.total - shown.length)));
    }
    if (!b.hits.length && !R.loading) {
      svg.append(s("text", { x: xd0, y: y + 30, class: "sub" }, b.empty || "nema pogodaka"));
    }
  });

  if (!single) {
    const g = s("g", { class: "stn-g" });
    g.append(s("rect", { x: xM - 12, y: YM - 16, width: 24, height: 32, rx: 12, class: "stn-c" }));
    g.append(s("text", { x: xM, y: YM - 27, "text-anchor": "middle", class: "lbl" }, "Spajanje"));
    g.append(s("text", { x: xM + 16, y: YM + 36, class: "sub" }, R.combine));
    if (R.times.search != null) g.append(s("text", { x: xM + 16, y: YM + 52, class: "sub" }, "pretraga " + ms(R.times.search)));
    svg.append(g);
    svg.append(s("text", { x: xf0 - 12, y: YM - 21, class: "sub b" }, "najboljih " + R.k));
    R.final.forEach((hit, i) => svg.append(dot(xf0 + i * step2, YM, i + 1, Object.assign({ inFinal: true }, hit), "fin", i + nMax)));
  } else if (R.times.search != null) {
    svg.append(s("text", { x: xE - 20, y: YM + 52, "text-anchor": "end", class: "sub" }, "pretraga " + ms(R.times.search)));
  }

  if (xP) {
    station(xP, YM, "Prompt", R.final.length + " " + (R.final.length === 1 ? "izvor" : R.final.length < 5 ? "izvora" : "izvora"));
    for (const v of R.variants) {
      const y = yV[v];
      const imgs = (R.images && R.images[v]) || [];
      const sub = v === "A" ? "samo opisi slika" :
        imgs.length ? "opis + " + imgs.length + (imgs.length === 1 ? " slika" : " slike") + " [" + imgs.join(", ") + "]" + (R.times.images && R.times.images.B ? " · " + ms(R.times.images.B) : "") :
          "nijedna slika među izvorima";
      const g = s("g", { class: "stn-g" });
      g.append(s("circle", { cx: xI, cy: y, r: 9, class: "stn-c" + (v === "B" && imgs.length ? " imgon" : "") }));
      g.append(s("text", { x: xI, y: y + (y < YM ? -20 : 30), "text-anchor": "middle", class: "sub" }, sub));
      svg.append(g);
      const t = (R.terminals && R.terminals[v]) || {};
      const tg = s("g", { class: "term " + v.toLowerCase() });
      tg.append(s("circle", { cx: xT, cy: y, r: 16, class: "stn-c term-c" }));
      tg.append(s("text", { x: xT, y: y + 5, "text-anchor": "middle", class: "lbl" }, v));
      const gen = R.times.generate && R.times.generate[v];
      if (gen != null) tg.append(s("text", { x: xT, y: y - 26, "text-anchor": "middle", class: "lbl" }, ms(gen)));
      if (t.text) tg.append(s("text", { x: xT, y: y + 38, "text-anchor": "middle", class: "sub b " + (t.cls || "") }, t.text));
      svg.append(tg);
    }
  } else {
    const g = s("g", { class: "term" });
    g.append(s("circle", { cx: xT, cy: YM, r: 16, class: "stn-c term-c" }));
    g.append(s("text", { x: xT, y: YM - 26, "text-anchor": "middle", class: "lbl" }, "Izvori"));
    g.append(s("text", { x: xT, y: YM + 38, "text-anchor": "middle", class: "sub" }, "samo pretraga"));
    svg.append(g);
  }

  if (R.loading) {
    const train = s("circle", { r: 7, class: "train" });
    train.append(s("animateMotion", { dur: "1.8s", repeatCount: "indefinite", path: `M${xQ} ${YM} L${xP || xT} ${YM}` }));
    svg.append(train);
  }
  return svg;
}

function dot(cx, cy, n, hit, cls, order) {
  const g = s("g", {
    class: ["dot", cls, hit.img && "img", !hit.inFinal && "out", hit.rel && "rel"].filter(Boolean).join(" "),
    dataset: { chunk: hit.id }, tabindex: "-1", style: { "--i": order },
  });
  g.append(s("title", null, hit.title || hit.id));
  g.append(s("circle", { cx, cy, r: 10 }));
  g.append(s("text", { x: cx, y: cy + 4 }, String(n)));
  if (hit.rel) g.append(s("path", { d: `M${cx - 5} ${cy + 22} L${cx + 5} ${cy + 22} L${cx} ${cy + 15} Z`, class: "relmark" }));
  return g;
}

function ariaText(R) {
  const parts = ["Put pitanja kroz sistem."];
  for (const b of R.branches) {
    if (b.ghost) continue;
    const imgAt = b.hits.findIndex((x) => x.img);
    parts.push(BRANCH_LABEL[b.name] + ": " + b.hits.length + " pogodaka" + (imgAt >= 0 ? ", prva slika na rangu " + (imgAt + 1) : ", bez slika") + ".");
  }
  const rel = R.final.findIndex((x) => x.rel);
  parts.push("Najboljih " + R.k + ": " + (rel >= 0 ? "prvi relevantan deo na rangu " + (rel + 1) : "nijedan relevantan deo") + ".");
  for (const v of R.variants) {
    const t = R.terminals && R.terminals[v];
    if (t && t.text) parts.push("Varijanta " + v + ": " + t.text + ".");
  }
  return parts.join(" ");
}
