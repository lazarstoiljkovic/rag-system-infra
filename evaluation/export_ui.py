"""
Snimak merenja i korpusa za korisnicku stranicu: `ui/snimljeno/`.

    evaluation/.venv/bin/python evaluation/export_ui.py [--tokenizer <tokenizer.json>]

Radi nad lokalnim fajlovima, bez AWS-a:

  merenja.json            svi prolazi iz `evaluation/results/eval-*`: odgovori,
                          ocene sudije (gde postoje), delovi koje je pretraga
                          vratila, latencije
  korpus.json             dokumenti i delovi indeksa (`results/replica/chunks.json`),
                          najjace retke tezine sa imenima tokena, oblik prompta i
                          konstante pretrage, preuzeti iz koda sistema
  grane.json              ocene tri grane pretrage (BM25, kNN, retka) za svako
                          pitanje iz skupa — LOKALNA REPLIKA (`replica.py`), ne
                          sistem; stranica iz njih sklapa svih 8 oblika i svako k
  vektori/<dokument>.json gusti vektori delova, za pogled "Tok dokumenta"

Uz ovaj izvoz idu jos dva, svaki sa svojim zavisnostima:
`export_ui_dokumenti.py` (stranice, polozaj delova i slike; PyMuPDF) i
`export_ui_tok.py` (vremena unosa iz istorije Step Functions-a; boto3).

`ui/snimljeno/` je u .gitignore-u, kao i rezultati iz kojih nastaje. Stranica
je javna, pa su javni i snimljeni odgovori i slike; to je prihvatljivo jer je
korpus sinteticki.

Imena tokena: `tokenizer.json` bge-m3 iste revizije kao na sistemu. Bez njega
retke tezine idu sa brojem tokena umesto imena.
"""

import argparse
import json
import os
import re
import shutil
import sys
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, HERE)
for sub in ("query_handler", "index_init"):
    sys.path.insert(0, os.path.join(ROOT, "lambda", sub))

from dataset import latest_by_key, load_questions, read_jsonl, run_dir  # noqa: E402
from retrieval_metrics import first_relevant_rank  # noqa: E402

UI_DIR = os.path.join(ROOT, "ui", "snimljeno")
REPLICA_DIR = os.path.join(HERE, "results", "replica")
IMAGE_PREFIX = "images/"
BGE_M3_REVISION = "5617a9f61b028005a4858fdac845db406aefb181"

# Prolazi koje stranica prikazuje. Opis je ono sto se tim prolazom merilo;
# brojevi se racunaju na stranici iz zapisa, ne pisu se ovde.
RUNS = [
    ("eval-2026-10-02", "Glavno merenje",
     "Prosireni korpus, osnovna pretraga, ispravljen prompt. Sudija je ocenio oba odgovora."),
    ("eval-2026-10-02-sparse", "Glavno + retka grana",
     "Isto kao glavno, sa trecom granom pretrage (retke tezine bge-m3). Samo varijanta A."),
    ("eval-2026-10-02b", "Provera prompta",
     "Isti korpus i pretraga, prompt bez primera \"npr. [2]\". Bez ocene sudije."),
    ("eval-2026-10-02b-sparse", "Provera prompta + retka grana",
     "Prompt bez primera, tri grane pretrage. Samo varijanta A, bez ocene sudije."),
    ("eval-2026-10-01", "Prvi korpus",
     "11 dokumenata i 47 pitanja, stari oblik prompta (izvori bez razmaka). Sudija je ocenio oba odgovora."),
    ("eval-2026-10-01-sparse", "Prvi korpus + retka grana",
     "11 dokumenata, tri grane pretrage, stari prompt. Samo varijanta A, bez ocene sudije."),
]

SCORE_KEYS = (("answer_accuracy", "acc"), ("faithfulness", "faith"),
              ("mm_faithfulness", "mmf"), ("context_recall", "rec"))


def image_name(image_ref: Optional[str]) -> Optional[str]:
    """`images/doc/000.png` -> `doc__000.png` (ime fajla u `ui/snimljeno/img/`)."""
    if not image_ref:
        return None
    key = image_ref[len(IMAGE_PREFIX):] if image_ref.startswith(IMAGE_PREFIX) else image_ref
    return key.replace("/", "__")


def _norm_evidence(text: str) -> str:
    return re.sub(r"[\s.,]+", " ", text.lower()).strip()


def has_evidence(answer: str, evidence: List[str]) -> bool:
    """
    Gruba automatska provera: odgovor sadrzi bar jedan `dokaz` iz pitanja.json
    (mala slova, bez tacaka i zareza). Nije ocena tacnosti; sluzi prolazima
    koje sudija nije ocenio.
    """
    answer = _norm_evidence(answer or "")
    return any(_norm_evidence(e) in answer for e in evidence or [])


def _number(value: Any) -> Optional[float]:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def build_run(run_id: str, questions: List[Dict[str, Any]], manifest: List[Dict[str, Any]],
              log: List[Dict[str, Any]], scores: List[Dict[str, Any]],
              corpus_texts: Dict[str, str]) -> Dict[str, Any]:
    """
    Jedan prolaz: po pitanju delovi koje je pretraga vratila i odgovor svake
    varijante. Pretraga je u A i B ista (proverava se), pa se cuva jednom.
    Tekst dela se cuva samo kad se razlikuje od teksta u indeksu
    (`texts`), npr. opis slike iz ranijeg unosa.
    """
    by_query = {item["queryId"]: item for item in log}
    entries = latest_by_key(manifest, "id", "variant")
    judged = latest_by_key(scores, "id", "variant")
    rows: Dict[str, Any] = {}
    texts: Dict[str, str] = {}
    info: Dict[str, Any] = {}
    dates: List[str] = []
    for q in questions:
        row: Dict[str, Any] = {}
        order = {}
        for variant in ("A", "B"):
            entry = entries.get((q["id"], variant))
            item = by_query.get((entry or {}).get("queryId"))
            if item is None or item.get("error"):
                continue
            for key in ("model", "retrieval", "promptFingerprint", "k"):
                if item.get(key) is not None:
                    info.setdefault(key, item[key])
            if item.get("createdAt"):
                dates.append(item["createdAt"])
            contexts = sorted(item["contexts"], key=lambda c: c["rank"])
            order[variant] = [[c["chunkId"], round(float(c.get("score") or 0), 4)] for c in contexts]
            for c in contexts:
                text = c.get("text", "")
                if corpus_texts.get(c["chunkId"]) != text:
                    texts[c["chunkId"]] = text
            if item.get("question") and item["question"] != q["pitanje"]:
                row["q"] = item["question"]
            score = judged.get((q["id"], variant), {})
            answer = item.get("answer", "")
            rec = {
                "ans": answer,
                "att": [image_name(ref) for ref in item.get("attachedImages", [])],
                "ms": {k: round(float(v)) for k, v in (item.get("latencyMs") or {}).items()},
                "dokaz": has_evidence(answer, q.get("dokaz", [])),
            }
            for src, dst in SCORE_KEYS:
                value = _number(score.get(src))
                if value is not None:
                    rec[dst] = value
            if score.get("mm_faithfulness_reason"):
                rec["why"] = score["mm_faithfulness_reason"]
            row[variant] = rec
            if "rank" not in row:
                # Rang prvog relevantnog dela, po istom pravilu kao izvestaj.
                row["rank"] = first_relevant_rank({
                    "contexts": [{"rank": c["rank"], "documentId": c["documentId"],
                                  "chunkType": c["chunkType"]} for c in contexts],
                    "documents": q["dokumenti"], "imageOnly": bool(q.get("samo_na_slici"))})
        if not order:
            continue
        if "A" in order and "B" in order and [c for c, _ in order["A"]] != [c for c, _ in order["B"]]:
            raise ValueError("pretraga se razlikuje u A i B za pitanje {} ({})".format(q["id"], run_id))
        row["ctx"] = order.get("A") or order["B"]
        rows[q["id"]] = row
    variants = [v for v in ("A", "B") if any(v in r for r in rows.values())]
    return {
        "id": run_id, "date": min(dates)[:10] if dates else None, "variants": variants,
        "judged": bool(scores), "model": info.get("model"), "retrieval": info.get("retrieval"),
        "k": int(info["k"]) if info.get("k") is not None else None,
        "fingerprint": info.get("promptFingerprint"), "rows": rows, "texts": texts,
    }


def question_record(q: Dict[str, Any]) -> Dict[str, Any]:
    return {"id": q["id"], "q": q["pitanje"], "exp": q["odgovor"], "tip": q["tip"],
            "slika": bool(q.get("samo_na_slici")), "tesko": bool(q.get("tesko_za_opis")),
            "docs": list(q["dokumenti"]), "dokaz": list(q.get("dokaz", [])),
            **({"napomena": q["napomena"]} if q.get("napomena") else {})}


# --- korpus i grane ----------------------------------------------------------

def load_vocab(path: Optional[str]) -> Optional[List[str]]:
    candidates = [path] if path else [os.path.expanduser(
        "~/.cache/huggingface/hub/models--BAAI--bge-m3/snapshots/{}/tokenizer.json".format(BGE_M3_REVISION))]
    for p in candidates:
        if p and os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                return [piece for piece, _ in json.load(f)["model"]["vocab"]]
    return None


def first_line(text: str) -> str:
    for line in text.splitlines():
        if line.strip():
            return line.strip()
    return ""


def build_corpus(chunks: List[Dict[str, Any]], vocab: Optional[List[str]]) -> Dict[str, Any]:
    """Dokumenti i delovi indeksa; redosled `order` je redosled u replici (za grane)."""
    import pipelines
    import prompting
    import retrieval

    docs: Dict[str, Dict[str, Any]] = {}
    out_chunks: Dict[str, Dict[str, Any]] = {}
    for c in sorted(chunks, key=lambda c: c["chunk_id"]):
        doc = docs.setdefault(c["document_id"], {
            "id": c["document_id"], "file": os.path.basename(c.get("source_uri") or ""),
            "chunks": [], "counts": {"text": 0, "table": 0, "image": 0}, "pages": 0})
        doc["chunks"].append(c["chunk_id"])
        doc["counts"][c["chunk_type"]] += 1
        doc["pages"] = max(doc["pages"], c.get("page") or 0)
        weights = sorted(c.get("sparse_weights", {}).items(), key=lambda kv: -kv[1])
        out_chunks[c["chunk_id"]] = {
            "doc": c["document_id"], "type": c["chunk_type"], "kind": c.get("image_kind"),
            "page": c.get("page"), "text": c["text"], "img": image_name(c.get("image_ref")),
            "sp": [[vocab[int(t)] if vocab else t, round(w, 4)] for t, w in weights[:16]],
            "spn": len(weights),
        }
    for doc in docs.values():
        first_text = next((out_chunks[i]["text"] for i in doc["chunks"] if out_chunks[i]["type"] == "text"), "")
        doc["title"] = first_line(first_text)
        doc["pages"] = doc["pages"] or None
    modes = list(retrieval.MODES)
    return {
        "docs": sorted(docs.values(), key=lambda d: d["id"]),
        "chunks": out_chunks,
        "order": [c["chunk_id"] for c in chunks],
        "prompt": {
            "system": prompting.SYSTEM_PROMPT, "format": prompting.PROMPT_FORMAT,
            "fingerprint": prompting.prompt_fingerprint(), "maxImages": prompting.MAX_IMAGES,
            "labels": dict(prompting._TYPE_LABELS), "partEnd": prompting._PART_END,
        },
        "retrieval": {
            "modes": modes, "base": retrieval.DENSE_BM25, "maxK": 20, "deep": retrieval.DEEP_CANDIDATES,
            "rrf": pipelines.RRF_RANK_CONSTANT,
            "weights": {m: pipelines.weights_for(retrieval.pipeline_key(m))
                        for m in modes if retrieval.pipeline_key(m) and m != retrieval.DENSE_BM25_RRF},
        },
    }


def build_branches(chunks: List[Dict[str, Any]], vectors: Dict[str, Any]) -> Dict[str, Any]:
    """
    Najboljih 50 delova svake grane (indeks u `korpus.order`, sirova ocena),
    po pitanju. 50 je najveca dubina koju sistem koristi (`deep`), pa stranica
    iz ovoga sklapa svaki oblik pretrage za svako k do 20, istim pravilima kao
    `replica.search` (min-max po grani, ponderisana sredina, RRF).
    """
    import replica
    import retrieval

    index = replica.Index(chunks)
    depth = retrieval.DEEP_CANDIDATES
    out = {}
    for qid, q in sorted(vectors.items()):
        branches = {}
        for mode, name in ((retrieval.BM25, "bm25"), (retrieval.DENSE, "knn"), (retrieval.SPARSE, "sparse")):
            body = retrieval.build_search_body(q["text"], q["dense"], depth, mode, q["sparse"])
            hits, _ = replica.search(index, body)
            branches[name] = [[i, s] for i, s in hits]
        out[qid] = branches
    return {"source": "lokalna replika (evaluation/replica.py), bge-m3 na CPU", "questions": out}


def write_json(path: str, data: Any) -> None:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    parser.add_argument("--tokenizer", help="tokenizer.json bge-m3 (imena retkih tokena)")
    args = parser.parse_args()

    with open(os.path.join(REPLICA_DIR, "chunks.json"), encoding="utf-8") as f:
        chunks = json.load(f)
    with open(os.path.join(REPLICA_DIR, "questions.json"), encoding="utf-8") as f:
        vectors = json.load(f)["questions"]
    vocab = load_vocab(args.tokenizer)
    if vocab is None:
        print("PAZNJA: nema tokenizer.json, retke tezine idu sa brojevima tokena")

    os.makedirs(UI_DIR, exist_ok=True)
    corpus = build_corpus(chunks, vocab)
    corpus_texts = {cid: c["text"] for cid, c in corpus["chunks"].items()}

    current = load_questions()
    by_id = {q["id"]: q for q in current}
    runs = []
    for run_id, label, note in RUNS:
        folder = run_dir(run_id)
        if not os.path.isdir(folder):
            print("preskacem {} (nema {})".format(run_id, folder))
            continue
        manifest = read_jsonl(os.path.join(folder, "manifest.jsonl"))
        asked = {row["id"] for row in manifest}
        questions = [by_id[i] for i in sorted(asked, key=lambda i: [q["id"] for q in current].index(i))]
        scores_path = os.path.join(folder, "scores.jsonl")
        run = build_run(run_id, questions, manifest, read_jsonl(os.path.join(folder, "log.jsonl")),
                        read_jsonl(scores_path) if os.path.exists(scores_path) else [], corpus_texts)
        run.update({"label": label, "note": note})
        runs.append(run)
        print("{:26s} {:3d} pitanja, varijante {}, sudija: {}, delova sa drugim tekstom: {}".format(
            run_id, len(run["rows"]), "/".join(run["variants"]), "da" if run["judged"] else "ne",
            len(run["texts"])))

    write_json(os.path.join(UI_DIR, "merenja.json"), {
        "ok": 0.75, "questions": [question_record(q) for q in current], "runs": runs})
    write_json(os.path.join(UI_DIR, "korpus.json"), corpus)
    write_json(os.path.join(UI_DIR, "grane.json"), build_branches(chunks, vectors))

    vec_dir = os.path.join(UI_DIR, "vektori")
    if os.path.isdir(vec_dir):
        shutil.rmtree(vec_dir)
    os.makedirs(vec_dir)
    for doc in corpus["docs"]:
        dense = {c["chunk_id"]: [round(x, 4) for x in c["dense_vector"]]
                 for c in chunks if c["document_id"] == doc["id"]}
        write_json(os.path.join(vec_dir, doc["id"] + ".json"), dense)
    old = os.path.join(UI_DIR, "snimljeno.json")
    if os.path.exists(old):
        os.remove(old)
    print("{} dokumenata, {} delova, {} prolaza -> {}".format(
        len(corpus["docs"]), len(corpus["chunks"]), len(runs), os.path.relpath(UI_DIR)))
    if not os.path.isdir(os.path.join(UI_DIR, "img")):
        print("PAZNJA: nema slika; pusti export_ui_dokumenti.py")


if __name__ == "__main__":
    main()
