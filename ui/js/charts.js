// Linijski grafikon u SVG-u, bez biblioteka: jedna osa, tanke linije,
// recesivna mreza, legenda + direktni natpisi na isticanim linijama,
// vertikalni krstic i opis na prelazak misem.
//
// Paleta (proverena validatorom dataviz, svetla podloga, sve parove):
//   #D6127E magenta, #007C99 plavozelena, #7048C0 ljubicasta; ostalo sivo.

import { s, h, fmt } from "./util.js";

export const LINE_COLORS = ["#D6127E", "#007C99", "#7048C0"];
const MUTED = "#B4BDC1";

// opts: { xs: [1..n], series: [{id, label, values, color|null, width}], yMin, yMax,
//         xLabel, yLabel, marker: x, onPick(id), fmtY }
export function lineChart(opts) {
  const W = 760, H = 340, L = 52, R = 150, T = 16, Bm = 44;
  const pw = W - L - R, ph = H - T - Bm;
  const { xs } = opts;
  const yMin = opts.yMin ?? 0, yMax = opts.yMax ?? 1;
  const X = (x) => L + ((x - xs[0]) / (xs[xs.length - 1] - xs[0])) * pw;
  const Y = (y) => T + ph - ((y - yMin) / (yMax - yMin)) * ph;
  const fy = opts.fmtY || ((v) => fmt(v, 2));

  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.aria || "" });
  const ticks = Math.round((yMax - yMin) / 0.1) <= 6 ? Math.round((yMax - yMin) / 0.1) : 4;
  for (let i = 0; i <= ticks; i++) {
    const v = yMin + (i / ticks) * (yMax - yMin);
    svg.append(s("line", { x1: L, x2: L + pw, y1: Y(v), y2: Y(v), class: "grid" }));
    svg.append(s("text", { x: L - 8, y: Y(v) + 4, "text-anchor": "end" }, fy(v)));
  }
  for (const x of xs) {
    if (x === xs[0] || x % 5 === 0 || x === xs[xs.length - 1]) {
      svg.append(s("text", { x: X(x), y: T + ph + 18, "text-anchor": "middle" }, String(x)));
    }
  }
  svg.append(s("line", { x1: L, x2: L + pw, y1: T + ph, y2: T + ph, class: "ax" }));
  if (opts.xLabel) svg.append(s("text", { x: L + pw / 2, y: H - 6, "text-anchor": "middle" }, opts.xLabel));
  if (opts.marker != null) {
    svg.append(s("line", { x1: X(opts.marker), x2: X(opts.marker), y1: T, y2: T + ph, stroke: "#13242E", "stroke-dasharray": "2 4", "stroke-width": 1 }));
    svg.append(s("text", { x: X(opts.marker) + 4, y: T + 10, class: "mk" }, opts.markerLabel || ""));
  }

  // sive prvo, isticane preko njih
  const ordered = [...opts.series].sort((a, b) => (a.color ? 1 : 0) - (b.color ? 1 : 0));
  const paths = {};
  for (const se of ordered) {
    const d = se.values.map((v, i) => (i ? "L" : "M") + X(xs[i]).toFixed(1) + " " + Y(v).toFixed(1)).join(" ");
    const p = s("path", {
      d, fill: "none", stroke: se.color || MUTED, "stroke-width": se.color ? 2.5 : 1.5,
      "stroke-linejoin": "round", "stroke-linecap": "round", class: "ln", dataset: { id: se.id },
    });
    paths[se.id] = p;
    svg.append(p);
    if (se.color) {
      const last = se.values[se.values.length - 1];
      se._labelY = Y(last);
    }
  }
  // direktni natpisi za isticane, razmaknuti da se ne preklapaju
  const lab = opts.series.filter((x) => x.color).sort((a, b) => a._labelY - b._labelY);
  let prev = -99;
  for (const se of lab) {
    const y = Math.max(se._labelY, prev + 15);
    prev = y;
    svg.append(s("circle", { cx: X(xs[xs.length - 1]), cy: se._labelY, r: 4, fill: se.color, stroke: "#fff", "stroke-width": 2 }));
    svg.append(s("text", { x: X(xs[xs.length - 1]) + 10, y: y + 4, class: "dl" }, se.label));
  }

  // tacke sistema (npr. pravo merenje na k = 5), uz replikine linije
  for (const pt of opts.points || []) {
    const x = X(pt.x), y = Y(pt.y);
    svg.append(s("path", { d: `M${x} ${y - 7} L${x + 7} ${y} L${x} ${y + 7} L${x - 7} ${y} Z`, fill: "#fff", stroke: pt.color, "stroke-width": 2.5 },
      s("title", null, pt.label)));
  }

  // krstic i opis
  const cross = s("line", { y1: T, y2: T + ph, stroke: "#13242E", "stroke-width": 1, visibility: "hidden" });
  const dots = s("g", { visibility: "hidden" });
  svg.append(cross, dots);
  const tip = h("div", { class: "ctip", hidden: true });
  const hit = s("rect", { x: L, y: T, width: pw, height: ph, fill: "transparent" });
  svg.append(hit);
  const wrap = h("div", { class: "chart", style: { position: "relative" } }, svg, tip);

  const show = (evt) => {
    const box = svg.getBoundingClientRect();
    const sx = ((evt.clientX - box.left) / box.width) * W;
    let i = Math.round(((sx - L) / pw) * (xs.length - 1));
    i = Math.max(0, Math.min(xs.length - 1, i));
    const x = X(xs[i]);
    cross.setAttribute("x1", x); cross.setAttribute("x2", x);
    cross.setAttribute("visibility", "visible");
    dots.replaceChildren(...opts.series.filter((se) => se.color).map((se) =>
      s("circle", { cx: x, cy: Y(se.values[i]), r: 4.5, fill: se.color, stroke: "#fff", "stroke-width": 2 })));
    dots.setAttribute("visibility", "visible");
    const rows = [...opts.series].sort((a, b) => b.values[i] - a.values[i]);
    tip.replaceChildren(h("b", null, (opts.xName || "x") + " = " + xs[i]),
      h("table", null, rows.map((se) => h("tr", { class: se.color ? "em" : "" },
        h("td", null, h("i", { style: { background: se.color || MUTED } })), h("td", null, se.label), h("td", { class: "v" }, fy(se.values[i]))))));
    tip.hidden = false;
    const px = (x / W) * box.width;
    tip.style.left = (px > box.width * 0.55 ? px - tip.offsetWidth - 14 : px + 14) + "px";
    tip.style.top = "8px";
  };
  hit.addEventListener("pointermove", show);
  hit.addEventListener("pointerleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); dots.setAttribute("visibility", "hidden"); });
  hit.addEventListener("click", (e) => {
    if (!opts.onPickX) return;
    const box = svg.getBoundingClientRect();
    const sx = ((e.clientX - box.left) / box.width) * W;
    const i = Math.max(0, Math.min(xs.length - 1, Math.round(((sx - L) / pw) * (xs.length - 1))));
    opts.onPickX(xs[i]);
  });
  return wrap;
}

// Legenda (uvek, za >= 2 serije); klik bira seriju za isticanje.
export function legend(series, onPick, picked) {
  return h("div", { class: "legend clegend" }, series.map((se) => h("button", {
    type: "button", class: "lg" + (se.id === picked ? " on" : ""), onclick: () => onPick && onPick(se.id),
  }, h("i", { style: { background: se.color || MUTED, height: "3px", width: "18px" } }), se.label)));
}
