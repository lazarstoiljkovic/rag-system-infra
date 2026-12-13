"""
Testovi lokalne replike pretrage (`evaluation/replica.py`).

Najvazniji je `SviObliciTest`: replika izvrsava tela upita iz QueryHandler-a
i pipeline-e iz IndexInit-a. Ako se doda oblik pretrage, podupit ili pipeline
koji replika ne zna, test pada umesto da replika tiho racuna nesto drugo.

Delovi koji traze analizator (`Index`) preskacu se bez paketa `regex`.
"""

import math
import os
import sys
import unittest

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
sys.path.insert(0, os.path.join(ROOT, "evaluation"))
sys.path.insert(0, os.path.join(ROOT, "lambda", "query_handler"))
sys.path.insert(0, os.path.join(ROOT, "lambda", "index_init"))

import pipelines  # noqa: E402
import replica  # noqa: E402
import retrieval  # noqa: E402

try:
    import regex  # noqa: F401
    HAS_REGEX = True
except ImportError:
    HAS_REGEX = False


def unit(values):
    norm = math.sqrt(sum(v * v for v in values))
    return [v / norm for v in values]


CHUNKS = [
    {"chunk_id": "a#0", "document_id": "a", "chunk_type": "text",
     "text": "Port booking-service je 8080.", "dense_vector": unit([1, 0, 0]),
     "sparse_weights": {"10": 0.3, "11": 0.2}},
    {"chunk_id": "a#1", "document_id": "a", "chunk_type": "table",
     "text": "| servis | port |\n| booking-service | 8080 |", "dense_vector": unit([1, 1, 0]),
     "sparse_weights": {"10": 0.1}},
    {"chunk_id": "b#0", "document_id": "b", "chunk_type": "image",
     "text": "Dijagram: api-gateway salje zahteve ka booking-service.", "dense_vector": unit([0, 1, 0]),
     "sparse_weights": {"12": 0.4}},
    {"chunk_id": "c#0", "document_id": "c", "chunk_type": "text",
     "text": "Pravilnik o radu: radno vreme je od 9 do 17.", "dense_vector": unit([0, 0, 1]),
     "sparse_weights": {"13": 0.5}},
]


class NormaDuzineTest(unittest.TestCase):
    def test_kratke_duzine_tacno(self):
        for n in range(0, 24):
            self.assertEqual(replica.norm_length(n), n)

    def test_duze_duzine_priblizno(self):
        # Primeri iz teorije pretrage u artefaktu.
        self.assertEqual(replica.norm_length(78), 76)
        self.assertEqual(replica.norm_length(100), 96)
        self.assertEqual(replica.norm_length(130), 128)

    def test_norma_ne_raste_preko_duzine(self):
        for n in range(1, 2000):
            self.assertLessEqual(replica.norm_length(n), n)


class FeatureFieldTest(unittest.TestCase):
    def test_devet_znacajnih_bita(self):
        self.assertEqual(replica.feature_value(1.0), 1.0)
        self.assertEqual(replica.feature_value(1 + 2 ** -8), 1 + 2 ** -8)
        self.assertEqual(replica.feature_value(1 + 2 ** -9), 1.0)

    def test_odseca_nadole(self):
        for v in (0.0123, 0.3, 0.7777, 2.5):
            self.assertLessEqual(replica.feature_value(v), v)
            self.assertGreater(replica.feature_value(v), v * (1 - 2 ** -8))


class SpajanjeTest(unittest.TestCase):
    def test_min_max_krajevi(self):
        norm = replica.min_max([(0, 4.0), (1, 3.0), (2, 2.0)])
        self.assertEqual(norm, {0: 1.0, 1: 0.5, 2: replica.MIN_SCORE})

    def test_min_max_jednake_ocene(self):
        self.assertEqual(replica.min_max([(0, 0.7), (1, 0.7)]), {0: 1.0, 1: 1.0})
        self.assertEqual(replica.min_max([]), {})

    def test_deo_iz_jedne_grane_najvise_pola(self):
        # Mehanizam iz KB4: deo koji nadje samo kNN dobija 0 iz BM25 uz punu tezinu.
        comb = replica.arithmetic_mean([{0: 1.0}, {0: 1.0, 1: 1.0}], [0.5, 0.5])
        self.assertEqual(comb, {0: 1.0, 1: 0.5})

    def test_broj_tezina_mora_odgovarati(self):
        with self.assertRaises(ValueError):
            replica.arithmetic_mean([{0: 1.0}, {0: 1.0}], [1.0])

    def test_rrf(self):
        comb = replica.rrf([[(0, 9.0), (1, 5.0)], [(1, 0.9)]], 60)
        self.assertAlmostEqual(comb[0], 1 / 61)
        self.assertAlmostEqual(comb[1], 1 / 62 + 1 / 61)

    def test_izjednacene_po_redu_u_indeksu(self):
        self.assertEqual(replica.top([0.5, 0.9, 0.5, 0.0], 4), [(1, 0.9), (0, 0.5), (2, 0.5)])


@unittest.skipUnless(HAS_REGEX, "nema paketa regex")
class AnalizatorTest(unittest.TestCase):
    def test_reci_i_mala_slova(self):
        self.assertEqual(replica.analyze("Port booking-service je 8080."),
                         ["port", "booking", "service", "je", "8080"])

    def test_dijakritici_ostaju(self):
        self.assertEqual(replica.analyze("Najviše, u bazi!"), ["najviše", "u", "bazi"])


@unittest.skipUnless(HAS_REGEX, "nema paketa regex")
class GraneTest(unittest.TestCase):
    def setUp(self):
        self.index = replica.Index(CHUNKS)

    def test_bm25_po_formuli(self):
        # "port" je u dva od cetiri dela; u a#0 jednom, deo ima 5 reci.
        idf = math.log(1 + (4 - 2 + 0.5) / (2 + 0.5))
        avgdl = sum(self.index.lengths) / 4
        expected = idf * 1 / (1 + replica.K1 * (1 - replica.B + replica.B * 5 / avgdl))
        self.assertAlmostEqual(self.index.bm25("port")[0], expected)
        self.assertEqual(self.index.bm25("port")[3], 0.0)

    def test_ponovljena_rec_se_broji_dvaput(self):
        once = self.index.bm25("port")[0]
        self.assertAlmostEqual(self.index.bm25("port port")[0], 2 * once)

    def test_knn_ocena_kao_cosinesimil(self):
        scores = self.index.knn([1.0, 0.0, 0.0])
        self.assertAlmostEqual(scores[0], 1.0)
        self.assertAlmostEqual(scores[2], 0.5)

    def test_retka_grana(self):
        scores = self.index.neural_sparse({"10": 1.0, "12": 0.5})
        self.assertAlmostEqual(scores[0], 0.3, places=2)
        self.assertAlmostEqual(scores[2], 0.2, places=2)
        self.assertEqual(scores[3], 0.0)


@unittest.skipUnless(HAS_REGEX, "nema paketa regex")
class SviObliciTest(unittest.TestCase):
    """Replika izvrsava tacno ona tela upita i pipeline-e koje sistem pravi."""

    def setUp(self):
        self.index = replica.Index(CHUNKS)

    def run_mode(self, mode, k=2):
        body = retrieval.build_search_body("port booking-service", unit([1, 0.2, 0]), k, mode,
                                           {"10": 0.6, "12": 0.1})
        key = retrieval.pipeline_key(mode)
        return replica.search(self.index, body, pipelines.pipeline_definition(key) if key else None)

    def test_svaki_oblik_se_izvrsava(self):
        for mode in retrieval.MODES:
            hits, branches = self.run_mode(mode)
            self.assertTrue(hits, mode)
            self.assertLessEqual(len(hits), 2, mode)
            key = retrieval.pipeline_key(mode)
            expected = pipelines.SUBQUERY_COUNT[key] if key else 1
            self.assertEqual(len(branches), expected, mode)

    def test_grane_hibrida_redom_bm25_knn_retka(self):
        _, branches = self.run_mode(retrieval.DENSE_BM25_SPARSE)
        self.assertEqual([b.kind for b in branches], ["bm25", "knn", "sparse"])

    def test_deep_gleda_dublje(self):
        _, base = self.run_mode(retrieval.DENSE_BM25, k=1)
        _, deep = self.run_mode(retrieval.DENSE_BM25_DEEP, k=1)
        self.assertEqual(len(base[1].hits), 1)
        self.assertEqual(len(deep[1].hits), len(CHUNKS))

    def test_hibrid_bez_pipeline_a_je_greska(self):
        body = retrieval.build_search_body("port", unit([1, 0, 0]), 2, retrieval.DENSE_BM25)
        with self.assertRaises(ValueError):
            replica.search(self.index, body, None)

    def test_upit_bez_retkih_tokena(self):
        body = retrieval.build_search_body("port", unit([1, 0, 0]), 2, retrieval.SPARSE, {})
        hits, _ = replica.search(self.index, body)
        self.assertEqual(hits, [])


if __name__ == "__main__":
    unittest.main()
