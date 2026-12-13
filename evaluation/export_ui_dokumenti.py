"""
Dokumenti korpusa za korisnicku stranicu: `ui/snimljeno/dokumenti/`.

    python3 -m venv /tmp/dok-venv
    /tmp/dok-venv/bin/pip install -r lambda/extract_and_prepare/requirements.txt pillow
    /tmp/dok-venv/bin/python evaluation/export_ui_dokumenti.py

Trazi PyMuPDF i python-docx, iste verzije kao Lambda
(`lambda/extract_and_prepare/requirements.txt`), i Pillow (stranice u PNG sa
paletom). Provereno sa Pillow 11.3.0 i Python 3.9. Ne trazi AWS.

Za svaki dokument iz `corpus/demo/dokumenti/`:

  - pusta ISTI `extractor.py` i ista pravila secenja kao `ExtractAndPrepare`, i
    proverava da su delovi doslovno jednaki onima u indeksu
    (`evaluation/results/replica/chunks.json`, iz `replica_run.py fetch`).
    Ako se ne poklope, izvoz pada: stranica bi inace oznacavala pogresna mesta;
  - za PDF crta stranice u PNG i racuna gde je svaki deo na stranici
    (reci teksta, okvir tabele, okvir slike);
  - za DOCX, koji nema fiksne stranice, pravi niz blokova (pasus, tabela,
    slika) i za svaki deo pamti koje blokove i koje znakove pokriva;
  - kopira original (za preuzimanje) i sve slike u `ui/snimljeno/img/`.

Izlaz: `ui/snimljeno/dokumenti.json` i `ui/snimljeno/dokumenti/<dokument>/`.
"""

import argparse
import io
import json
import os
import shutil
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "lambda", "extract_and_prepare"))

from chunking import DEFAULT_CHUNK_SIZE, DEFAULT_OVERLAP  # noqa: E402
from elements import IMAGE, TABLE, TEXT, build_chunks  # noqa: E402
from extractor import extract  # noqa: E402
from naming import document_id_from_key, image_key  # noqa: E402

DOCS_DIR = os.path.join(ROOT, "corpus", "demo", "dokumenti")
CHUNKS_PATH = os.path.join(HERE, "results", "replica", "chunks.json")
UI_DIR = os.path.join(ROOT, "ui", "snimljeno")
OUT_DIR = os.path.join(UI_DIR, "dokumenti")
IMG_DIR = os.path.join(UI_DIR, "img")

# 2x je dovoljno ostro za ekran sa gustim pikselima, a stranica A4 ostaje
# ispod ~150 KB posle smanjenja palete.
ZOOM = 2.0
PALETTE = 96
STEP = DEFAULT_CHUNK_SIZE - DEFAULT_OVERLAP


def image_name(image_ref: Optional[str]) -> Optional[str]:
    """`images/doc/000.png` -> `doc__000.png`, isto kao `export_ui.image_name`."""
    if not image_ref:
        return None
    key = image_ref[len("images/"):] if image_ref.startswith("images/") else image_ref
    return key.replace("/", "__")


def chunk_offsets(text: str) -> List[Tuple[int, int]]:
    """
    Gde u `text` pocinje i zavrsava svaki deo koji `chunk_text` pravi, u
    znakovima NEOBRADJENOG teksta (pre `strip`). Isto pravilo kao `chunk_text`.
    """
    lead = len(text) - len(text.lstrip())
    stripped = text.strip()
    out = []
    start = 0
    while start < len(stripped):
        out.append((lead + start, lead + min(start + DEFAULT_CHUNK_SIZE, len(stripped))))
        if start + DEFAULT_CHUNK_SIZE >= len(stripped):
            break
        start += STEP
    return out


def save_png(pix_bytes: bytes, path: str) -> None:
    from PIL import Image
    image = Image.open(io.BytesIO(pix_bytes)).convert("RGB")
    image = image.quantize(colors=PALETTE, method=Image.MEDIANCUT, dither=Image.NONE)
    image.save(path, optimize=True)


# --- PDF ---------------------------------------------------------------------

def _word_spans(text: str, words: Sequence[tuple]) -> List[Optional[Tuple[int, int]]]:
    """Polozaj svake reci u tekstu stranice, redom; None ako rec nije nadjena."""
    spans: List[Optional[Tuple[int, int]]] = []
    cursor = 0
    for w in words:
        i = text.find(w[4], cursor)
        if i < 0:
            spans.append(None)
            continue
        spans.append((i, i + len(w[4])))
        cursor = i + len(w[4])
    return spans


def _line_rects(words: Sequence[tuple], picked: Sequence[int], page_rect) -> List[List[float]]:
    """Reci jednog dela spojene po redu teksta, kao udeo sirine i visine stranice."""
    lines: Dict[Tuple[int, int], List[float]] = {}
    order: List[Tuple[int, int]] = []
    for i in picked:
        x0, y0, x1, y1, _, block, line, _ = words[i]
        key = (block, line)
        if key not in lines:
            lines[key] = [x0, y0, x1, y1]
            order.append(key)
        else:
            r = lines[key]
            lines[key] = [min(r[0], x0), min(r[1], y0), max(r[2], x1), max(r[3], y1)]
    return [_frac(lines[k], page_rect) for k in order]


def _frac(r: Sequence[float], page_rect) -> List[float]:
    w, h = page_rect.width, page_rect.height
    return [round(r[0] / w, 4), round(r[1] / h, 4), round(r[2] / w, 4), round(r[3] / h, 4)]


def pdf_view(path: str, document_id: str, chunks: List[Dict[str, Any]], out_dir: str) -> Dict[str, Any]:
    """
    Stranice i polozaj svakog dela. Redosled delova na stranici je isti kao u
    `extract_pdf`: tabele, tekst, slike.
    """
    import fitz
    by_page: Dict[int, Dict[str, List[Dict[str, Any]]]] = {}
    for c in chunks:
        by_page.setdefault(c["page"], {TEXT: [], TABLE: [], IMAGE: []})[c["chunk_type"]].append(c)

    pages = []
    marks: Dict[str, List[Dict[str, Any]]] = {}
    document = fitz.open(path)
    try:
        for number, page in enumerate(document, start=1):
            name = "p{}.png".format(number)
            pix = page.get_pixmap(matrix=fitz.Matrix(ZOOM, ZOOM), alpha=False)
            save_png(pix.tobytes("png"), os.path.join(out_dir, name))
            pages.append({"img": name, "w": pix.width, "h": pix.height})
            mine = by_page.get(number, {TEXT: [], TABLE: [], IMAGE: []})
            rect = page.rect

            tables = [t for t in page.find_tables().tables if t.extract()]
            if len(tables) != len(mine[TABLE]):
                raise ValueError("{} str. {}: {} tabela, {} delova-tabela".format(
                    document_id, number, len(tables), len(mine[TABLE])))
            table_rects = [fitz.Rect(t.bbox) for t in tables]
            for t, c in zip(table_rects, mine[TABLE]):
                marks[c["chunk_id"]] = [{"p": number - 1, "r": [_frac(t, rect)]}]

            if mine[TEXT]:
                blocks = page.get_text("blocks")
                if table_rects:
                    kept = [b for b in blocks if not any(fitz.Rect(b[:4]).intersects(r) for r in table_rects)]
                    text = "\n".join(b[4] for b in kept)
                    kept_ids = {b[5] for b in kept}
                else:
                    text = page.get_text("text")
                    kept_ids = {b[5] for b in blocks}
                words = [w for w in page.get_text("words") if w[5] in kept_ids]
                spans = _word_spans(text, words)
                offsets = chunk_offsets(text)
                if len(offsets) != len(mine[TEXT]):
                    raise ValueError("{} str. {}: {} komada teksta, {} delova-teksta".format(
                        document_id, number, len(offsets), len(mine[TEXT])))
                for (s, e), c in zip(offsets, mine[TEXT]):
                    if text[s:e] != c["text"]:
                        raise ValueError("{}: tekst se ne poklapa sa indeksom".format(c["chunk_id"]))
                    picked = [i for i, sp in enumerate(spans) if sp and sp[0] < e and sp[1] > s]
                    marks[c["chunk_id"]] = [{"p": number - 1, "r": _line_rects(words, picked, rect)}]

            infos = page.get_images(full=True)
            if len(infos) != len(mine[IMAGE]):
                raise ValueError("{} str. {}: {} slika, {} delova-slika".format(
                    document_id, number, len(infos), len(mine[IMAGE])))
            for info, c in zip(infos, mine[IMAGE]):
                rects = page.get_image_rects(info[0])
                if rects:
                    marks[c["chunk_id"]] = [{"p": number - 1, "r": [_frac(rects[0], rect)]}]
    finally:
        document.close()
    return {"format": "pdf", "pages": pages, "marks": marks}


# --- DOCX --------------------------------------------------------------------

_HEADINGS = {"Title": "h1", "Heading 1": "h1", "Heading 2": "h2", "Heading 3": "h3", "Subtitle": "sub"}


def docx_view(path: str, document_id: str, chunks: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    DOCX nema stranice dok se ne renderuje, pa se prikazuje kao niz blokova.
    Tekstualni element je niz uzastopnih pasusa spojenih sa "\\n" (kao u
    `extract_docx`), pa se znakovi dela preslikavaju nazad na pasuse.
    """
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = docx.Document(path)
    image_rids = [rid for rid, rel in document.part.rels.items() if "image" in rel.reltype]
    blocks: List[Dict[str, Any]] = []
    elements: List[Tuple[str, Any]] = []   # ("text", [indeksi pasusa]) ili ("table", indeks bloka)
    run: List[int] = []

    def flush():
        if run:
            elements.append(("text", list(run)))
            run.clear()

    for child in document.element.body.iterchildren():
        tag = child.tag.split("}")[-1]
        if tag == "p":
            p = Paragraph(child, document)
            block = {"t": "p", "text": p.text}
            style = _HEADINGS.get(p.style.name if p.style is not None else "")
            if style:
                block["s"] = style
            rids = [b.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed")
                    for b in child.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}blip")]
            imgs = [image_rids.index(r) for r in rids if r in image_rids]
            if imgs:
                block["img"] = imgs
            blocks.append(block)
            run.append(len(blocks) - 1)
        elif tag == "tbl":
            flush()
            table = Table(child, document)
            rows = [[cell.text for cell in row.cells] for row in table.rows]
            if rows:
                blocks.append({"t": "table", "rows": rows})
                elements.append(("table", len(blocks) - 1))
    flush()

    texts = [c for c in chunks if c["chunk_type"] == TEXT]
    tables = [c for c in chunks if c["chunk_type"] == TABLE]
    images = [c for c in chunks if c["chunk_type"] == IMAGE]
    marks: Dict[str, List[Dict[str, Any]]] = {}

    ti = 0
    tables_seen = 0
    for kind, value in elements:
        if kind == "table":
            marks[tables[tables_seen]["chunk_id"]] = [{"b": value}]
            tables_seen += 1
            continue
        joined = "\n".join(blocks[i]["text"] for i in value)
        if not joined.strip():
            continue
        starts = []
        pos = 0
        for i in value:
            starts.append(pos)
            pos += len(blocks[i]["text"]) + 1
        for s, e in chunk_offsets(joined):
            c = texts[ti]
            ti += 1
            if joined[s:e] != c["text"]:
                raise ValueError("{}: tekst se ne poklapa sa indeksom".format(c["chunk_id"]))
            segs = []
            for i, b0 in zip(value, starts):
                b1 = b0 + len(blocks[i]["text"])
                lo, hi = max(s, b0), min(e, b1)
                if lo < hi:
                    segs.append({"b": i, "s": lo - b0, "e": hi - b0})
            marks[c["chunk_id"]] = segs
    if ti != len(texts) or tables_seen != len(tables):
        raise ValueError("{}: delovi teksta/tabela se ne poklapaju sa blokovima".format(document_id))

    for n, c in enumerate(images):
        where = [i for i, b in enumerate(blocks) if n in b.get("img", [])]
        marks[c["chunk_id"]] = [{"b": i, "img": n} for i in where]
    for b in blocks:
        if "img" in b:
            b["img"] = [images[n]["chunk_id"] for n in b["img"] if n < len(images)]
    return {"format": "docx", "blocks": blocks, "marks": marks}


# --- glavno ------------------------------------------------------------------

def indexed_chunks() -> Dict[str, List[Dict[str, Any]]]:
    if not os.path.exists(CHUNKS_PATH):
        sys.exit("nema {} — prvo `replica_run.py fetch`".format(CHUNKS_PATH))
    with open(CHUNKS_PATH, encoding="utf-8") as f:
        rows = json.load(f)
    out: Dict[str, List[Dict[str, Any]]] = {}
    for c in rows:
        out.setdefault(c["document_id"], []).append(c)
    for doc in out.values():
        doc.sort(key=lambda c: c["chunk_id"])
    return out


def compare(local: List[Dict[str, Any]], indexed: List[Dict[str, Any]], document_id: str) -> None:
    """Delovi iz lokalnog fajla moraju biti isti kao u indeksu (tekst; slike po image_ref)."""
    if len(local) != len(indexed):
        raise ValueError("{}: lokalno {} delova, u indeksu {}".format(document_id, len(local), len(indexed)))
    for a, b in zip(local, indexed):
        if (a["chunk_id"], a["chunk_type"], a["page"]) != (b["chunk_id"], b["chunk_type"], b["page"]):
            raise ValueError("{}: razlika u {}".format(document_id, a["chunk_id"]))
        if a["chunk_type"] == IMAGE:
            if a["image_ref"] != b["image_ref"]:
                raise ValueError("{}: slika {} != {}".format(a["chunk_id"], a["image_ref"], b["image_ref"]))
        elif a["text"] != b["text"]:
            raise ValueError("{}: tekst se razlikuje od indeksa".format(a["chunk_id"]))


def export_document(path: str, indexed: Dict[str, List[Dict[str, Any]]]) -> Dict[str, Any]:
    filename = os.path.basename(path)
    document_id = document_id_from_key("raw/" + filename)
    if document_id not in indexed:
        raise ValueError("{} nije u indeksu".format(document_id))
    out_dir = os.path.join(OUT_DIR, document_id)
    os.makedirs(out_dir)
    shutil.copyfile(path, os.path.join(out_dir, filename))

    counter = {"n": 0}

    def sink(data: bytes, suffix: str) -> str:
        ref = image_key(document_id, counter["n"], suffix)
        counter["n"] += 1
        with open(os.path.join(IMG_DIR, image_name(ref)), "wb") as f:
            f.write(data)
        return ref

    elements = extract(path, sink)
    local = build_chunks(elements, document_id, "raw/" + filename)
    compare(local, indexed[document_id], document_id)

    if filename.lower().endswith(".pdf"):
        view = pdf_view(path, document_id, local, out_dir)
    else:
        view = docx_view(path, document_id, local)
    missing = [c["chunk_id"] for c in local if not view["marks"].get(c["chunk_id"])]
    view.update({"file": filename, "chunks": [c["chunk_id"] for c in local]})
    if missing:
        view["unplaced"] = missing
    return view


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    parser.parse_args()
    indexed = indexed_chunks()
    if os.path.isdir(OUT_DIR):
        shutil.rmtree(OUT_DIR)
    os.makedirs(OUT_DIR)
    os.makedirs(IMG_DIR, exist_ok=True)

    docs = {}
    for filename in sorted(os.listdir(DOCS_DIR)):
        if not filename.lower().endswith((".pdf", ".docx")):
            continue
        view = export_document(os.path.join(DOCS_DIR, filename), indexed)
        docs[document_id_from_key("raw/" + filename)] = view
        note = " (bez polozaja: {})".format(", ".join(view["unplaced"])) if view.get("unplaced") else ""
        print("{:32s} {:4s} {:2d} delova{}".format(filename, view["format"], len(view["chunks"]), note))

    unknown = sorted(set(indexed) - set(docs))
    if unknown:
        print("PAZNJA: u indeksu, a nema fajla: {}".format(", ".join(unknown)))
    path = os.path.join(UI_DIR, "dokumenti.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"docs": docs}, f, ensure_ascii=False, separators=(",", ":"))
    size = sum(os.path.getsize(os.path.join(dp, n)) for dp, _, ns in os.walk(OUT_DIR) for n in ns)
    print("{} dokumenata -> {} ({:.1f} MB sa stranicama)".format(len(docs), os.path.relpath(path), size / 1e6))


if __name__ == "__main__":
    main()
