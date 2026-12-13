"""
Vektori pitanja za lokalnu repliku pretrage (`replica.py`), lokalnim bge-m3.

    python3 -m venv evaluation/.venv-replica
    evaluation/.venv-replica/bin/pip install -r evaluation/requirements-replica.txt
    evaluation/.venv-replica/bin/python evaluation/replica_embed.py --check-chunks

Model je ista revizija koju skida `vllm-bootstrap.sh` (bez `--model-dir` se
skida u Hugging Face kes, ~2.3GB). Gusti vektor i retke tezine racunaju se
kao u FlagEmbedding-u (`BGEM3FlagModel.encode`): gusti = normalizovan [CLS],
retke = ReLU(sparse_linear(h)) po tokenu, najveca tezina po tokenu, bez
specijalnih tokena.

Razlika prema sistemu: servis na GPU-u radi u fp16, a ovde je CPU u fp32. Za
delove korpusa kosinus lokalnih i GPU vektora je >= 0.9994 (`--check-chunks`),
ali i tolika razlika u vektoru pitanja ponekad zameni dva susedna dela u
rangu. Zato je replika alat za objasnjavanje, a ne zamena za merenje.

Pise `results/replica/questions.json`: {oznaka: {text, dense, sparse}}.
`--check-chunks` trazi `results/replica/chunks.json` (`replica_run.py fetch`).
"""

import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from dataset import load_questions  # noqa: E402

MODEL = "BAAI/bge-m3"
REVISION = "5617a9f61b028005a4858fdac845db406aefb181"   # isto kao BGE_REVISION u vllm-bootstrap.sh
MODEL_FILES = ["config.json", "pytorch_model.bin", "sparse_linear.pt", "tokenizer.json",
               "tokenizer_config.json", "special_tokens_map.json", "sentencepiece.bpe.model"]
REPLICA_DIR = os.path.join(HERE, "results", "replica")


class Encoder:
    def __init__(self, model_dir: str):
        import torch
        from transformers import AutoModel, AutoTokenizer
        self.torch = torch
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir)
        self.model = AutoModel.from_pretrained(model_dir).eval()
        self.sparse_linear = torch.nn.Linear(self.model.config.hidden_size, 1)
        self.sparse_linear.load_state_dict(
            torch.load(os.path.join(model_dir, "sparse_linear.pt"), map_location="cpu"))
        t = self.tokenizer
        self.special = {t.cls_token_id, t.eos_token_id, t.pad_token_id, t.unk_token_id}

    def encode(self, texts, batch_size=8):
        torch = self.torch
        out = []
        for start in range(0, len(texts), batch_size):
            batch = texts[start:start + batch_size]
            enc = self.tokenizer(batch, padding=True, truncation=True, max_length=8192,
                                 return_tensors="pt")
            with torch.no_grad():
                hidden = self.model(**enc).last_hidden_state
                dense = torch.nn.functional.normalize(hidden[:, 0], dim=-1)
                token_weights = torch.relu(self.sparse_linear(hidden)).squeeze(-1)
            for j in range(len(batch)):
                sparse = {}
                for token_id, weight in zip(enc["input_ids"][j].tolist(), token_weights[j].tolist()):
                    if token_id in self.special or weight <= 0:
                        continue
                    key = str(token_id)
                    if weight > sparse.get(key, 0.0):
                        sparse[key] = weight
                out.append({"dense": dense[j].tolist(), "sparse": sparse})
        return out


def model_path(model_dir):
    if model_dir:
        return model_dir
    from huggingface_hub import snapshot_download
    return snapshot_download(MODEL, revision=REVISION, allow_patterns=MODEL_FILES)


def check_chunks(encoder):
    path = os.path.join(REPLICA_DIR, "chunks.json")
    if not os.path.exists(path):
        sys.exit("nema {} (prvo `replica_run.py fetch`)".format(path))
    with open(path, encoding="utf-8") as f:
        chunks = json.load(f)
    local = encoder.encode([c["text"] for c in chunks])
    cosines = sorted(sum(a * b for a, b in zip(c["dense_vector"], e["dense"]))
                     for c, e in zip(chunks, local))
    other_tokens = 0
    max_diff = 0.0
    for c, e in zip(chunks, local):
        gpu, cpu = c["sparse_weights"], e["sparse"]
        other_tokens += bool(set(gpu) ^ set(cpu))
        max_diff = max([max_diff] + [abs(gpu.get(k, 0.0) - cpu.get(k, 0.0)) for k in set(gpu) | set(cpu)])
    print("delovi: kosinus lokalno/GPU min {:.5f}, medijana {:.5f}".format(
        cosines[0], cosines[len(cosines) // 2]))
    print("retke tezine: delova sa drugacijim skupom tokena {}, najveca razlika tezine {:.4f}".format(
        other_tokens, max_diff))


def main():
    parser = argparse.ArgumentParser(description="vektori pitanja za repliku pretrage")
    parser.add_argument("--model-dir", help="lokalna kopija bge-m3 (ista revizija); inace se skida")
    parser.add_argument("--check-chunks", action="store_true",
                        help="uporedi i vektore delova sa onima iz embedded.json")
    args = parser.parse_args()

    encoder = Encoder(model_path(args.model_dir))
    questions = load_questions()
    started = time.time()
    vectors = encoder.encode([q["pitanje"] for q in questions])
    os.makedirs(REPLICA_DIR, exist_ok=True)
    out = {q["id"]: dict(text=q["pitanje"], **v) for q, v in zip(questions, vectors)}
    with open(os.path.join(REPLICA_DIR, "questions.json"), "w", encoding="utf-8") as f:
        json.dump({"model": MODEL, "revision": REVISION, "questions": out}, f, ensure_ascii=False)
    print("{} pitanja za {:.1f} s -> {}".format(len(out), time.time() - started,
                                                 os.path.join(REPLICA_DIR, "questions.json")))
    if args.check_chunks:
        check_chunks(encoder)


if __name__ == "__main__":
    main()
