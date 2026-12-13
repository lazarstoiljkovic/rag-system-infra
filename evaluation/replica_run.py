"""
Lokalna replika pretrage (`replica.py`): provera prema pravom sistemu,
poredjenje oblika pretrage i objasnjenje jednog pitanja. Bez OpenSearch-a i
bez GPU-a.

    AWS_PROFILE=lazar-private evaluation/.venv/bin/python evaluation/replica_run.py fetch
    evaluation/.venv-replica/bin/python evaluation/replica_embed.py --check-chunks
    evaluation/.venv/bin/python evaluation/replica_run.py validate
    evaluation/.venv/bin/python evaluation/replica_run.py table
    evaluation/.venv/bin/python evaluation/replica_run.py explain KB4 A1

`fetch`     delovi iz `manifests/<dokument>/embedded.json` (isti izvor kao
            `reindex_from_s3.py`) u `results/replica/chunks.json`
`validate`  izvrsava pitanja zapisanih prolaza i poredi top-k sa `query-log`-om
            (posle `fetch_log.py`); uz to proverava BM25 granu izdvojeno
`table`     Hit@k i MRR za svih osam oblika pretrage, po grupama pitanja
`explain`   grane (sirove i normalizovane ocene), BM25 po recima, svi oblici

Ovo NIJE merenje sistema. Vektori pitanja su lokalni (CPU, fp32), a sistem
radi na GPU-u u fp16, pa se poneki rang razlikuje (koliko, kaze `validate`).
Brojevi za rad dolaze iz `query-log`-a; formalno poredjenje oblika pretrage je
`compare_retrieval.py` nad prolazima pravog sistema.
"""

import argparse
import json
import os
import sys
from typing import Any, Dict, List

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "lambda", "query_handler"))
sys.path.insert(0, os.path.join(ROOT, "lambda", "index_init"))

import pipelines  # noqa: E402
import replica  # noqa: E402
import retrieval  # noqa: E402
from dataset import ALL, IMAGE_ONLY, TEXT, groups_of, load_questions, read_jsonl, run_dir  # noqa: E402
from retrieval_metrics import first_relevant_rank  # noqa: E402

REPLICA_DIR = os.path.join(HERE, "results", "replica")
CHUNKS_PATH = os.path.join(REPLICA_DIR, "chunks.json")
QUESTIONS_PATH = os.path.join(REPLICA_DIR, "questions.json")

# Redosled kolona u tabeli: pojedinacne grane, osnova, pa varijante osnove.
TABLE_MODES = (retrieval.BM25, retrieval.DENSE, retrieval.SPARSE, retrieval.DENSE_BM25,
               retrieval.DENSE_BM25_SPARSE, retrieval.DENSE_BM25_RRF, retrieval.DENSE_BM25_LEX,
               retrieval.DENSE_BM25_DEEP)
TABLE_GROUPS = (ALL, TEXT, IMAGE_ONLY)
DEFAULT_RUNS = ("eval-2026-10-02", "eval-2026-10-02-sparse")
# Tolerancija za proveru BM25 grane: ocene u logu su zaokruzene na 4 decimale.
SCORE_TOLERANCE = 0.0015


# --- ulazi -------------------------------------------------------------------

def load_json(path: str, hint: str) -> Any:
    if not os.path.exists(path):
        sys.exit("nema {} ({})".format(path, hint))
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def load_index() -> replica.Index:
    return replica.Index(load_json(CHUNKS_PATH, "prvo `replica_run.py fetch`"))


def load_vectors() -> Dict[str, Dict[str, Any]]:
    return load_json(QUESTIONS_PATH, "prvo `replica_embed.py`")["questions"]


def run_search(index: replica.Index, mode: str, question: Dict[str, Any], k: int):
    """Isto telo upita i isti pipeline kao QueryHandler i IndexInit."""
    body = retrieval.build_search_body(question["text"], question["dense"], k, mode,
                                       question["sparse"])
    key = retrieval.pipeline_key(mode)
    pipeline = pipelines.pipeline_definition(key) if key else None
    return replica.search(index, body, pipeline)


def first_rank(index: replica.Index, hits, question: Dict[str, Any]):
    """Rang prvog relevantnog dela, po istom pravilu kao `retrieval_metrics`."""
    record = {
        "contexts": [{"rank": r, "documentId": index.chunks[i]["document_id"],
                      "chunkType": index.chunks[i]["chunk_type"]}
                     for r, (i, _) in enumerate(hits, start=1)],
        "documents": question["dokumenti"],
        "imageOnly": bool(question.get("samo_na_slici")),
    }
    return first_relevant_rank(record)


# --- fetch -------------------------------------------------------------------

def cmd_fetch(_args) -> None:
    import aws_io
    from reindex_from_s3 import corpus_document_ids  # dodaje extract_and_prepare u sys.path
    from naming import MANIFEST_PREFIX

    bucket = aws_io.stack_outputs("RagStorageStack")["DataBucketName"]
    s3 = aws_io.s3_client()
    chunks: List[Dict[str, Any]] = []
    days = set()
    # Abecedno po dokumentu: redosled odredjuje razresavanje izjednacenih ocena.
    for document_id in sorted(corpus_document_ids()):
        obj = s3.get_object(Bucket=bucket, Key="{}{}/embedded.json".format(MANIFEST_PREFIX, document_id))
        days.add(obj["LastModified"].date().isoformat())
        chunks.extend(json.loads(obj["Body"].read()))
    os.makedirs(REPLICA_DIR, exist_ok=True)
    with open(CHUNKS_PATH, "w", encoding="utf-8") as f:
        json.dump(chunks, f, ensure_ascii=False)
    print("{} delova iz {} dokumenata, embedded.json od {} -> {}".format(
        len(chunks), len({c["document_id"] for c in chunks}), sorted(days), CHUNKS_PATH))


# --- validate ----------------------------------------------------------------

def validate_run(index: replica.Index, vectors, run_id: str) -> None:
    folder = run_dir(run_id)
    manifest = {row["queryId"]: row["id"] for row in read_jsonl(os.path.join(folder, "manifest.jsonl"))}
    records = [r for r in read_jsonl(os.path.join(folder, "log.jsonl"))
               if r.get("variant") == "A" and r.get("contexts")]
    if not records:
        print("{}: nema zapisa (fetch_log.py?)".format(run_id))
        return
    modes = {r.get("retrieval") or retrieval.DENSE_BM25 for r in records}
    if len(modes) != 1:
        sys.exit("{}: prolaz mesa oblike pretrage {}".format(run_id, sorted(modes)))
    mode = modes.pop()
    key = retrieval.pipeline_key(mode)
    weights = pipelines.weights_for(key) if key and key != retrieval.DENSE_BM25_RRF else None

    same_order = same_set = 0
    max_diff = 0.0
    differ: List[str] = []
    bm25_only = bm25_ok = 0
    for record in records:
        qid = manifest[record["queryId"]]
        question = vectors[qid]
        if question["text"] != record["question"]:
            sys.exit("{} {}: tekst pitanja se razlikuje od zapisanog".format(run_id, qid))
        real = sorted(record["contexts"], key=lambda c: c["rank"])
        hits, branches = run_search(index, mode, question, int(record.get("k") or len(real)))
        mine = [(index.ids[i], s) for i, s in hits]
        if [c["chunkId"] for c in real] == [cid for cid, _ in mine]:
            same_order += 1
        else:
            differ.append(qid)
        same_set += {c["chunkId"] for c in real} == {cid for cid, _ in mine}
        scores = dict(mine)
        for c in real:
            if c["chunkId"] in scores:
                max_diff = max(max_diff, abs(scores[c["chunkId"]] - c["score"]))
        # BM25 izdvojeno: deo koji je u replici nasla SAMO BM25 grana ima
        # ocenu w_bm25 * norm / suma tezina, bez uticaja vektora pitanja.
        if weights and branches[0].kind == "bm25":
            for c in real:
                i = index.ids.index(c["chunkId"])
                if i in branches[0].norm and all(i not in b.norm for b in branches[1:]):
                    bm25_only += 1
                    expected = weights[0] * branches[0].norm[i] / sum(weights)
                    bm25_ok += abs(expected - c["score"]) < SCORE_TOLERANCE

    print("{} ({}), {} pitanja: isti redosled {}, isti skup {}, najveca razlika ocene {:.4f}".format(
        run_id, mode, len(records), same_order, same_set, max_diff))
    if weights:
        print("  delovi samo iz BM25 grane: {}, ocena se poklapa: {}".format(bm25_only, bm25_ok))
    print("  drugaciji redosled: {}".format(" ".join(differ) or "-"))


def cmd_validate(args) -> None:
    index, vectors = load_index(), load_vectors()
    for run_id in args.runs:
        validate_run(index, vectors, run_id)


# --- table -------------------------------------------------------------------

def cmd_table(args) -> None:
    index, vectors = load_index(), load_vectors()
    questions = [dict(q, **vectors[q["id"]]) for q in load_questions()]
    ranks = {m: {q["id"]: first_rank(index, run_search(index, m, q, args.k)[0], q) for q in questions}
             for m in TABLE_MODES}

    header = ["oblik"] + ["{} (n={}) Hit@{} / MRR".format(
        g, sum(1 for q in questions if g in groups_of(q)), args.k) for g in TABLE_GROUPS]
    print("| " + " | ".join(header) + " |")
    print("|" + "---|" * len(header))
    for m in TABLE_MODES:
        cells = [m]
        for g in TABLE_GROUPS:
            ids = [q["id"] for q in questions if g in groups_of(q)]
            hit = sum(1 for i in ids if ranks[m][i]) / len(ids)
            mrr = sum(1.0 / ranks[m][i] for i in ids if ranks[m][i]) / len(ids)
            cells.append("{:.2f} / {:.2f}".format(hit, mrr))
        print("| " + " | ".join(cells) + " |")

    base = retrieval.DENSE_BM25
    print("\nPogodak (Hit@{}) prema osnovi {}:".format(args.k, base))
    for m in TABLE_MODES:
        if m == base:
            continue
        gain = [q for q in ranks[m] if ranks[m][q] and not ranks[base][q]]
        loss = [q for q in ranks[m] if ranks[base][q] and not ranks[m][q]]
        print("  {:18} samo ovaj {:2} {:30} samo osnova {:2} {}".format(
            m, len(gain), " ".join(gain[:8]), len(loss), " ".join(loss[:8])))


# --- explain -----------------------------------------------------------------

def logged_hits(run_id: str, qid: str):
    folder = run_dir(run_id)
    manifest = {row["queryId"]: row["id"] for row in read_jsonl(os.path.join(folder, "manifest.jsonl"))}
    for record in read_jsonl(os.path.join(folder, "log.jsonl")):
        if record.get("variant") == "A" and manifest.get(record["queryId"]) == qid:
            return [(c["chunkId"], round(c["score"], 4)) for c in sorted(record["contexts"], key=lambda c: c["rank"])]
    return None


def cmd_explain(args) -> None:
    index, vectors = load_index(), load_vectors()
    by_id = {q["id"]: q for q in load_questions()}
    for qid in args.ids:
        question = dict(by_id[qid], **vectors[qid])
        print("=== {}: {}".format(qid, question["text"]))
        print("odgovor: {} | dokumenti: {}{}".format(
            question.get("odgovor"), ", ".join(question["dokumenti"]),
            " | samo na slici" if question.get("samo_na_slici") else ""))
        terms = replica.analyze(question["text"])
        print("BM25: N={} avgdl={:.1f}; reci (df, idf): {}".format(index.n, index.avgdl, ", ".join(
            "{} ({}, {:.3f})".format(t, index.df.get(t, 0), index.idf(t)) for t in terms)))
        print("retki tokeni pitanja: {}".format(len(question["sparse"])))

        hits, branches = run_search(index, retrieval.DENSE_BM25_SPARSE, question, args.k)
        for branch in branches:
            print("grana {} (sirovo -> min-max):".format(branch.kind))
            for i, raw in branch.hits:
                print("  {:42} {:5} {:8.4f} -> {:.3f}".format(
                    index.ids[i], index.chunks[i]["chunk_type"], raw, branch.norm[i]))
        print("BM25 po recima, prva tri dela (rec, tf, doprinos):")
        for i, _ in branches[0].hits[:3]:
            parts = [(t, index.tf[i][t], round(index.bm25_term(i, t), 3)) for t in terms if index.tf[i].get(t)]
            print("  {} ({} reci, u normi {}): {}".format(index.ids[i], index.lengths[i], index.norm_lengths[i], parts))
        for mode in TABLE_MODES:
            hits, _ = run_search(index, mode, question, args.k)
            print("{:18} rang tacnog {} | {}".format(
                mode, first_rank(index, hits, question),
                ", ".join("{} {:.4f}".format(index.ids[i], s) for i, s in hits)))
        for run_id in args.runs:
            real = logged_hits(run_id, qid)
            if real:
                print("{:18} {}".format(run_id, ", ".join("{} {}".format(c, s) for c, s in real)))
        print()


def main() -> None:
    parser = argparse.ArgumentParser(description="lokalna replika pretrage")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("fetch", help="delovi iz S3 u results/replica/chunks.json")
    p = sub.add_parser("validate", help="poredjenje sa zapisanim prolazima")
    p.add_argument("--runs", nargs="+", default=list(DEFAULT_RUNS))
    p = sub.add_parser("table", help="svih osam oblika pretrage")
    p.add_argument("--k", type=int, default=5)
    p = sub.add_parser("explain", help="objasnjenje pretrage za pitanja")
    p.add_argument("ids", nargs="+")
    p.add_argument("--k", type=int, default=5)
    p.add_argument("--runs", nargs="+", default=list(DEFAULT_RUNS))
    args = parser.parse_args()
    {"fetch": cmd_fetch, "validate": cmd_validate, "table": cmd_table, "explain": cmd_explain}[args.cmd](args)


if __name__ == "__main__":
    main()
