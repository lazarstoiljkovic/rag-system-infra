// Sklapanje oblika pretrage iz ocena pojedinacnih grana.
//
// Ista pravila kao evaluation/replica.py, koja ponavlja neural-search 2.19:
//   - svaka grana vraca najboljih `size` delova sa ocenom > 0 (izjednaceni
//     po redu u indeksu), a kod `deep` po 50;
//   - min-max po grani, nad njenim pogocima: najslabiji dobija 0.001, a kad su
//     svi jednaki, svi dobijaju 1;
//   - deo koga nema u grani dobija 0 uz punu tezinu te grane;
//   - ponderisana aritmeticka sredina, ili RRF (zbir 1 / (60 + rang)).
//
// Ulaz su ocene iz grane.json (lokalna replika), ili ocene koje je sistem
// vratio za svaku granu posebno (uzivo, `retrievalOnly`).

export const MODE_BRANCHES = {
  dense_bm25: ["bm25", "knn"],
  dense_bm25_sparse: ["bm25", "knn", "sparse"],
  dense_bm25_rrf: ["bm25", "knn"],
  dense_bm25_lex: ["bm25", "knn"],
  dense_bm25_deep: ["bm25", "knn"],
  bm25: ["bm25"],
  dense: ["knn"],
  sparse: ["sparse"],
};

export const BRANCH_MODE = { bm25: "bm25", knn: "dense", sparse: "sparse" };

export const MIN_SCORE = 0.001;
export const SINGLE_SCORE = 1.0;

export function isHybrid(mode) {
  return MODE_BRANCHES[mode].length > 1;
}

// hits: [[idx, score], ...] vec sortirano kao `top` u replici.
export function minMax(hits) {
  const out = new Map();
  if (!hits.length) return out;
  let hi = -Infinity, lo = Infinity;
  for (const [, s] of hits) { if (s > hi) hi = s; if (s < lo) lo = s; }
  for (const [i, s] of hits) {
    if (hi === lo) out.set(i, SINGLE_SCORE);
    else {
      const v = (s - lo) / (hi - lo);
      out.set(i, v !== 0 ? v : MIN_SCORE);
    }
  }
  return out;
}

function ranked(scores, size) {
  return [...scores.entries()]
    .sort((x, y) => (y[1] - x[1]) || (x[0] - y[0]))
    .slice(0, size);
}

// branchHits: { bm25: [[idx, score], ...], knn: [...], sparse: [...] } (do 50 po grani)
// cfg: { weights: {mode: [...]}, rrf: 60, deep: 50 } iz korpus.json
// Vraca { hits: [[idx, score]], branches: { name: { hits, norm: Map } }, combine }
export function compose(mode, k, branchHits, cfg) {
  const names = MODE_BRANCHES[mode];
  if (!names) throw new Error("nepoznat oblik pretrage: " + mode);
  const take = (name, n) => (branchHits[name] || []).filter((h) => h[1] > 0).slice(0, n);

  if (names.length === 1) {
    const hits = take(names[0], k);
    return { hits, branches: { [names[0]]: { hits, norm: minMax(hits) } }, combine: "single" };
  }

  const deep = mode === "dense_bm25_deep";
  const depth = deep ? cfg.deep : k;
  const knnK = deep ? cfg.deep : k;
  const branches = {};
  for (const name of names) {
    const hits = take(name, name === "knn" ? Math.min(knnK, depth) : depth);
    branches[name] = { hits, norm: minMax(hits) };
  }

  let scores;
  let combine;
  if (mode === "dense_bm25_rrf") {
    scores = new Map();
    for (const name of names) {
      branches[name].hits.forEach(([i], r) => scores.set(i, (scores.get(i) || 0) + 1 / (cfg.rrf + r + 1)));
    }
    combine = { kind: "rrf", c: cfg.rrf };
  } else {
    const weights = cfg.weights[mode];
    const total = weights.reduce((a, b) => a + b, 0);
    const cand = new Set();
    names.forEach((n) => branches[n].norm.forEach((_, i) => cand.add(i)));
    scores = new Map();
    for (const i of cand) {
      let s = 0;
      names.forEach((n, j) => { s += weights[j] * (branches[n].norm.get(i) || 0); });
      scores.set(i, s / total);
    }
    combine = { kind: "mean", weights };
  }
  return { hits: ranked(scores, k), branches, combine };
}

// Rang prvog relevantnog dela, po pravilu iz evaluation/retrieval_metrics.py.
export function firstRelevant(chunkIds, chunks, question) {
  for (let r = 0; r < chunkIds.length; r++) {
    const c = chunks[chunkIds[r]];
    if (!c || !question.docs.includes(c.doc)) continue;
    if (question.slika && c.type !== "image") continue;
    return r + 1;
  }
  return null;
}
