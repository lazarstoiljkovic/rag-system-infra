"""
Lokalna replika pretrage nad indeksom `rag-chunks`: izvrsava ISTO telo upita
koje salje QueryHandler (`retrieval.build_search_body`) i ISTU definiciju
search pipeline-a koju pravi IndexInit (`pipelines.pipeline_definition`), ali
nad delovima iz `embedded.json`, bez OpenSearch-a.

Sluzi objasnjavanju ("zasto je ovaj deo ispao iz top-5"), ne merenju: brojevi
u radu dolaze iz `query-log`-a pravog sistema. Replika je proverena prema
glavnom merenju (`replica_run.py validate`) i razlikuje se samo u vektoru
pitanja (lokalni bge-m3 na CPU-u naspram servisa na GPU-u).

Sta se oponasa, po grani:

  BM25     Lucene BM25Similarity (k1 1.2, b 0.75); standardni analizator
           (granice reci po UAX#29 + mala slova, bez stop reci); duzina dela
           cuva se kao Lucene norma (SmallFloat.intToByte4), pa su duze
           duzine priblizne (78 reci -> 76).
  kNN      tacan, ocena (1 + cos) / 2 kao `cosinesimil` u lucene HNSW-u. Na
           109 delova HNSW vraca isto sto i tacna pretraga.
  retka    `neural_sparse` sa `query_tokens`: zbir q_t * w_t, gde se w_t cuva
           kao Lucene FeatureField (9 bita mantise).
  hibrid   svaka grana vraca `pagination_depth` pogodaka (bez njega `size`);
           min-max po grani (najslabiji 0.001, max == min -> 1); deo koga
           grana nema dobija 0 uz punu tezinu; tezinska aritmeticka sredina.
           RRF: zbir 1 / (rank_constant + rang).

Racun ide u double; Lucene i neural-search racunaju u float, pa se ocene
razlikuju ispod 1e-6. Izjednacene ocene se razresavaju redom delova u
indeksu (redosled kojim su predati `Index`-u).

Samo stdlib, plus `regex` za granice reci po UAX#29 (uvozi se tek u
`analyze`), da bi se ostatak testirao i bez njega. Sintaksa za Python 3.9.
"""

import collections
import math
import struct
from typing import Any, Dict, List, Optional, Sequence, Tuple

K1 = 1.2
B = 0.75
MIN_SCORE = 0.001     # neural-search: najslabiji pogodak grane posle min-max
SINGLE_SCORE = 1.0    # neural-search: grana u kojoj su svi pogoci jednaki


# --- analizator --------------------------------------------------------------

def analyze(text: str) -> List[str]:
    """Standardni analizator: reci po UAX#29, mala slova; interpunkcija ispada."""
    import regex  # noqa: WPS433 — uvoz tek ovde, vidi zaglavlje
    parts = regex.split(r"\b", text or "", flags=regex.WORD | regex.V1)
    return [p.lower() for p in parts if any(ch.isalnum() for ch in p)]


# --- Lucene SmallFloat (norma duzine) ----------------------------------------

def _long_to_int4(i: int) -> int:
    bits = i.bit_length()
    if bits < 4:
        return i
    shift = bits - 4
    return ((i >> shift) & 0x07) | ((shift + 1) << 3)


def _int4_to_long(i: int) -> int:
    bits = i & 0x07
    shift = (i >> 3) - 1
    return bits if shift == -1 else (bits | 0x08) << shift


_NUM_FREE_VALUES = 255 - _long_to_int4(2 ** 31 - 1)   # 24: do 23 reci tacno


def norm_length(n: int) -> int:
    """Duzina dela onako kako je Lucene pamti u normi (jedan bajt)."""
    if n < _NUM_FREE_VALUES:
        return n
    code = _NUM_FREE_VALUES + _long_to_int4(n - _NUM_FREE_VALUES)
    return code if code < _NUM_FREE_VALUES else _NUM_FREE_VALUES + _int4_to_long(code - _NUM_FREE_VALUES)


# --- float pomocne -----------------------------------------------------------

def f32(x: float) -> float:
    """Zaokruzivanje na float (32 bita)."""
    return struct.unpack(">f", struct.pack(">f", x))[0]


def feature_value(v: float) -> float:
    """Vrednost `rank_features` posle cuvanja: FeatureField drzi gornjih 17 bita floata."""
    bits = struct.unpack(">I", struct.pack(">f", v))[0] >> 15
    return struct.unpack(">f", struct.pack(">I", bits << 15))[0]


# --- indeks ------------------------------------------------------------------

class Index:
    """Delovi iz `embedded.json`, pripremljeni za tri grane pretrage."""

    def __init__(self, chunks: Sequence[Dict[str, Any]]):
        if not chunks:
            raise ValueError("indeks bez delova")
        self.chunks = list(chunks)
        self.ids = [c["chunk_id"] for c in self.chunks]
        self.n = len(self.chunks)
        tokens = [analyze(c.get("text") or "") for c in self.chunks]
        self.lengths = [len(t) for t in tokens]
        self.avgdl = sum(self.lengths) / self.n
        self.norm_lengths = [norm_length(n) for n in self.lengths]
        self.tf = [collections.Counter(t) for t in tokens]
        self.df = collections.Counter(w for t in tokens for w in set(t))
        self.dense = [[float(x) for x in c.get("dense_vector") or []] for c in self.chunks]
        self.sparse = [{str(k): feature_value(float(v)) for k, v in (c.get("sparse_weights") or {}).items()}
                       for c in self.chunks]

    # grane: ocena za svaki deo (0 = deo ne odgovara upitu)

    def idf(self, term: str) -> float:
        n = self.df.get(term, 0)
        return math.log(1 + (self.n - n + 0.5) / (n + 0.5))

    def bm25_term(self, i: int, term: str) -> float:
        tf = self.tf[i].get(term, 0)
        if not tf:
            return 0.0
        dl = self.norm_lengths[i]
        return self.idf(term) * tf / (tf + K1 * (1 - B + B * dl / self.avgdl))

    def bm25(self, question: str) -> List[float]:
        # Ponovljena rec pitanja je dva SHOULD uslova u Lucene-u, pa se broji dvaput.
        terms = analyze(question)
        return [sum(self.bm25_term(i, t) for t in terms) for i in range(self.n)]

    def knn(self, vector: Sequence[float]) -> List[float]:
        q = [float(x) for x in vector]
        return [(1.0 + sum(a * b for a, b in zip(d, q))) / 2.0 for d in self.dense]

    def neural_sparse(self, query_tokens: Dict[str, float]) -> List[float]:
        terms = [(str(k), f32(float(w))) for k, w in query_tokens.items()]
        out = []
        for doc in self.sparse:
            total = 0.0
            for token, w in terms:
                if token in doc:
                    total += f32(w * doc[token])
            out.append(f32(total))
        return out


# --- pogoci i spajanje -------------------------------------------------------

Hit = Tuple[int, float]   # (redni broj dela u indeksu, ocena)


def top(scores: Sequence[float], n: int) -> List[Hit]:
    """Najboljih n delova sa ocenom > 0; izjednacene po redu u indeksu."""
    order = sorted(range(len(scores)), key=lambda i: (-scores[i], i))
    return [(i, scores[i]) for i in order[:n] if scores[i] > 0]


def min_max(hits: Sequence[Hit]) -> Dict[int, float]:
    """Min-max kao neural-search 2.19, nad pogocima jedne grane."""
    if not hits:
        return {}
    values = [s for _, s in hits]
    hi, lo = max(values), min(values)
    out = {}
    for i, s in hits:
        if hi == lo:
            out[i] = SINGLE_SCORE
        else:
            v = (s - lo) / (hi - lo)
            out[i] = v if v != 0 else MIN_SCORE
    return out


def arithmetic_mean(norms: Sequence[Dict[int, float]], weights: Sequence[float]) -> Dict[int, float]:
    if len(norms) != len(weights):
        raise ValueError("broj tezina ({}) nije broj grana ({})".format(len(weights), len(norms)))
    candidates = set().union(*[n.keys() for n in norms])
    total = sum(weights)
    return {i: sum(w * n.get(i, 0.0) for w, n in zip(weights, norms)) / total for i in candidates}


def rrf(branches: Sequence[Sequence[Hit]], rank_constant: int) -> Dict[int, float]:
    out: Dict[int, float] = collections.defaultdict(float)
    for hits in branches:
        for rank, (i, _) in enumerate(hits, start=1):
            out[i] += 1.0 / (rank_constant + rank)
    return dict(out)


def ranked(scores: Dict[int, float], size: int) -> List[Hit]:
    order = sorted(scores, key=lambda i: (-scores[i], i))[:size]
    return [(i, scores[i]) for i in order]


# --- izvrsavanje tela upita --------------------------------------------------

class Branch:
    """Jedna grana: koji podupit, sirove ocene svih delova, i njeni pogoci."""

    def __init__(self, kind: str, scores: List[float], hits: List[Hit]):
        self.kind = kind
        self.scores = scores
        self.hits = hits
        self.norm = min_max(hits)


def _subquery(index: Index, query: Dict[str, Any], depth: int) -> Branch:
    if "match" in query:
        scores = index.bm25(query["match"]["text"]["query"])
        return Branch("bm25", scores, top(scores, depth))
    if "knn" in query:
        knn = query["knn"]["dense_vector"]
        scores = index.knn(knn["vector"])
        return Branch("knn", scores, top(scores, min(int(knn["k"]), depth)))
    if "neural_sparse" in query:
        scores = index.neural_sparse(query["neural_sparse"]["sparse_weights"]["query_tokens"])
        return Branch("sparse", scores, top(scores, depth))
    if "match_none" in query:
        return Branch("none", [0.0] * index.n, [])
    raise ValueError("replika ne zna podupit: {}".format(sorted(query)))


def search(index: Index, body: Dict[str, Any], pipeline: Optional[Dict[str, Any]] = None
           ) -> Tuple[List[Hit], List[Branch]]:
    """
    Izvrsava telo `POST /<indeks>/_search` (i pipeline, za hibrid).
    Vraca pogotke (redni broj dela, ocena) i grane, radi objasnjenja.
    """
    size = int(body["size"])
    query = body["query"]
    if "hybrid" not in query:
        branch = _subquery(index, query, size)
        return branch.hits[:size], [branch]

    if pipeline is None:
        raise ValueError("hibridni upit bez pipeline-a")
    depth = int(query["hybrid"].get("pagination_depth", size))
    branches = [_subquery(index, q, depth) for q in query["hybrid"]["queries"]]
    processor = pipeline["phase_results_processors"][0]
    if "score-ranker-processor" in processor:
        combination = processor["score-ranker-processor"]["combination"]
        if combination["technique"] != "rrf":
            raise ValueError("replika zna samo rrf: {}".format(combination["technique"]))
        scores = rrf([b.hits for b in branches], int(combination["rank_constant"]))
    else:
        spec = processor["normalization-processor"]
        if spec["normalization"]["technique"] != "min_max" or spec["combination"]["technique"] != "arithmetic_mean":
            raise ValueError("replika zna samo min_max + arithmetic_mean")
        scores = arithmetic_mean([b.norm for b in branches], spec["combination"]["parameters"]["weights"])
    return ranked(scores, size), branches
