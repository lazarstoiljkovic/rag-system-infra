"""Testovi za prompt generatora, varijante A i B."""

import ast
import os
import sys
import unittest

sys.path.insert(
    0, os.path.join(os.path.dirname(__file__), "..", "..", "lambda", "query_handler")
)

from prompting import (  # noqa: E402
    MAX_IMAGES,
    SYSTEM_PROMPT,
    VARIANT_A,
    VARIANT_B,
    build_messages,
    context_header,
    images_to_attach,
    prompt_fingerprint,
    text_only,
)


def _ctx(rank, ctype="text", text="tekst", image_ref=None, doc="d", page=1):
    return {"rank": rank, "chunk_type": ctype, "text": text, "image_ref": image_ref,
            "document_id": doc, "page": page}


CONTEXTS = [
    _ctx(1, "table", "| Parametar | Podrazumevano |"),
    _ctx(2, "image", "Veze: Klijent SDK -> Kestrel Gateway", "images/d/000.png", page=2),
    _ctx(3, "text", "Kestrel je distribuirani red poruka."),
]
URLS = {"images/d/000.png": "data:image/png;base64,AAAA"}


class AblacijaTest(unittest.TestCase):
    def test_tekst_je_identican_u_a_i_b(self):
        # Srz ablacije: B SAMO dodaje slike, nijedna rec se ne menja.
        a, _ = build_messages("Kom cvoru ruter salje upis?", CONTEXTS, VARIANT_A, {})
        b, _ = build_messages("Kom cvoru ruter salje upis?", CONTEXTS, VARIANT_B, URLS)
        self.assertEqual(text_only(a), text_only(b))

    def test_a_nikad_ne_salje_sliku(self):
        # Cak i kad bi handler greskom prosledio URL, A ga ne sme ugraditi.
        messages, attached = build_messages("q", CONTEXTS, VARIANT_A, URLS)
        parts = messages[1]["content"]
        self.assertFalse(any(p["type"] == "image_url" for p in parts))
        self.assertEqual(attached, [])

    def test_b_salje_sliku_izmedju_zaglavlja_i_opisa(self):
        # Od 2026-10-02 (PROMPT_FORMAT 2) slika ide IZMEDJU zaglavlja svog
        # izvora i opisa, a ne posle opisa: tako ne stoji odmah ispred
        # zaglavlja sledeceg izvora.
        messages, attached = build_messages("q", CONTEXTS, VARIANT_B, URLS)
        parts = messages[1]["content"]
        idx = next(i for i, p in enumerate(parts) if p["type"] == "image_url")
        self.assertTrue(parts[idx - 1]["text"].startswith("[2] (slika, opis"))
        self.assertTrue(parts[idx + 1]["text"].startswith("Veze: Klijent SDK"))
        self.assertEqual(attached, ["images/d/000.png"])

    def test_sistemski_prompt_ne_pominje_slike(self):
        # Recenica o slikama bi postojala samo u B, ili bi u A lagala.
        self.assertNotIn("slik", SYSTEM_PROMPT.lower())


class ImagesToAttachTest(unittest.TestCase):
    def test_a_nema_slika(self):
        self.assertEqual(images_to_attach(CONTEXTS, VARIANT_A), [])

    def test_b_najvise_max_images_po_rangu(self):
        many = [_ctx(i, "image", "c", "images/d/{:03d}.png".format(i))
                for i in range(1, MAX_IMAGES + 3)]
        refs = images_to_attach(many, VARIANT_B)
        self.assertEqual(len(refs), MAX_IMAGES)
        self.assertEqual(refs[0], "images/d/001.png")

    def test_ista_slika_se_ne_salje_dvaput(self):
        dup = [_ctx(1, "image", "c", "images/d/000.png"),
               _ctx(2, "image", "c", "images/d/000.png")]
        self.assertEqual(images_to_attach(dup, VARIANT_B), ["images/d/000.png"])

    def test_nepoznata_varijanta(self):
        with self.assertRaises(ValueError):
            images_to_attach(CONTEXTS, "C")


class OblikPorukaTest(unittest.TestCase):
    def test_zaglavlje_konteksta(self):
        self.assertEqual(context_header(CONTEXTS[1]), "[2] (slika, opis, d, str. 2)")

    def test_pitanje_je_poslednje(self):
        messages, _ = build_messages("  Koji je port?  ", CONTEXTS, VARIANT_A, {})
        self.assertEqual(messages[1]["content"][-1]["text"], "Pitanje: Koji je port?")
        self.assertEqual(messages[0], {"role": "system", "content": SYSTEM_PROMPT})

    def test_otisak_prompta_je_stabilan(self):
        self.assertEqual(prompt_fingerprint(), prompt_fingerprint())
        self.assertEqual(len(prompt_fingerprint()), 12)



class PartSeparationTest(unittest.TestCase):
    """
    Sablon za razgovor modela Qwen spaja tekstualne delove BEZ razmaka. Kad
    se tekst izvora zavrsavao bez praznog reda, zalepio se za zaglavlje
    sledeceg (`...300 sekundi.[3] (tabela, ...)`), i model je u merenju
    2026-10-01 navodio izvor za jedan veci od pravog.
    """

    def _joined(self, messages):
        return "".join(p["text"] for p in messages[1]["content"] if p["type"] == "text")

    def test_tekst_izvora_se_ne_lepi_za_sledece_zaglavlje(self):
        contexts = [_ctx(1, text="prvi"), _ctx(2, text="drugi"), _ctx(3, text="treci")]
        joined = self._joined(build_messages("p?", contexts, VARIANT_A, {})[0])
        for marker in ("[2]", "[3]", "Pitanje:"):
            self.assertIn("\n\n" + marker, joined)

    def test_slika_je_unutar_bloka_svog_izvora(self):
        ref = "images/d/000.png"
        contexts = [_ctx(1, "image", "opis", image_ref=ref), _ctx(2, text="drugi")]
        content = build_messages("p?", contexts, VARIANT_B, {ref: "data:x"})[0][1]["content"]
        kinds = [p["type"] for p in content]
        i = kinds.index("image_url")
        self.assertTrue(content[i - 1]["text"].startswith("[1] "))
        self.assertTrue(content[i + 1]["text"].startswith("opis"))

    def test_otisak_zavisi_od_formata_poruke(self):
        import prompting
        before = prompting.prompt_fingerprint()
        prompting.PROMPT_FORMAT += 1
        try:
            self.assertNotEqual(before, prompting.prompt_fingerprint())
        finally:
            prompting.PROMPT_FORMAT -= 1


# Otisak glavnog merenja (eval-2026-10-02) i proveri (eval-2026-10-02b ima
# drugi sistemski prompt, pa i drugi otisak).
GLAVNI_OTISAK = "986c82675573"

_ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
_ZLATNI_KONTEKSTI = [
    {"rank": 1, "chunk_type": "text", "text": "  Port je 8102.\n", "image_ref": None,
     "document_id": "d1", "page": 1},
    {"rank": 2, "chunk_type": "image", "text": "Komponente: a, b", "image_ref": "images/d2/000.png",
     "document_id": "d2", "page": None},
    {"rank": 3, "chunk_type": "table", "text": "| a | b |", "image_ref": None,
     "document_id": "d3", "page": 2},
]


def _txt(text):
    return {"type": "text", "text": text}


_ZLATNA_PORUKA_A = [
    _txt("Izvori:\n\n"),
    _txt("[1] (tekst, d1, str. 1)\n"),
    _txt("Port je 8102.\n\n"),
    _txt("[2] (slika, opis, d2)\n"),
    _txt("Komponente: a, b\n\n"),
    _txt("[3] (tabela, d3, str. 2)\n"),
    _txt("| a | b |\n\n"),
    _txt("Pitanje: Koji je port?"),
]
_ZLATNA_PORUKA_B = (_ZLATNA_PORUKA_A[:4]
                    + [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}]
                    + _ZLATNA_PORUKA_A[4:])

_PORUKA = (
    "Oblik onoga sto model dobija je promenjen, a otisak prompta to ne bi "
    "zabelezio. Ako je izmena namerna: povecaj PROMPT_FORMAT u prompting.py, "
    "upisi novi oblik i novi otisak u ovaj test, i racunaj da zapisi u "
    "query-log-u sa starim otiskom vise nisu uporedivi sa novim."
)


class ZlatniOblikTest(unittest.TestCase):
    """
    Zakljucava TACNO ono sto je model dobijao u glavnom merenju.

    Otisak prompta racuna se samo iz sistemskog prompta i PROMPT_FORMAT.
    Izmena svega ostalog ("Izvori:", zaglavlja, razmaci, "Pitanje:", broj
    slika, parametri generisanja) ne bi promenila otisak, pa bi se novi prolaz
    u query-log-u predstavio kao uporediv sa starim. Ovi testovi tada padaju.
    """

    def test_otisak_glavnog_merenja(self):
        self.assertEqual(prompt_fingerprint(), GLAVNI_OTISAK, _PORUKA)

    def test_tacan_oblik_poruke_a(self):
        messages, attached = build_messages(" Koji je port? ", _ZLATNI_KONTEKSTI, VARIANT_A, {})
        self.assertEqual(messages, [{"role": "system", "content": SYSTEM_PROMPT},
                                    {"role": "user", "content": _ZLATNA_PORUKA_A}], _PORUKA)
        self.assertEqual(attached, [])

    def test_tacan_oblik_poruke_b(self):
        urls = {"images/d2/000.png": "data:image/png;base64,AAAA"}
        messages, attached = build_messages(" Koji je port? ", _ZLATNI_KONTEKSTI, VARIANT_B, urls)
        self.assertEqual(messages, [{"role": "system", "content": SYSTEM_PROMPT},
                                    {"role": "user", "content": _ZLATNA_PORUKA_B}], _PORUKA)
        self.assertEqual(attached, ["images/d2/000.png"])

    def test_najvise_cetiri_slike(self):
        self.assertEqual(MAX_IMAGES, 4, _PORUKA)

    def test_parametri_generisanja(self):
        # Citaju se iz izvornog koda (ast), jer inference.py i handler.py
        # uvoze boto3, koga lokalni testovi nemaju.
        def tree(*parts):
            with open(os.path.join(_ROOT, *parts), encoding="utf-8") as f:
                return ast.parse(f.read())

        chat = next(n for n in ast.walk(tree("lambda", "common", "inference.py"))
                    if isinstance(n, ast.FunctionDef) and n.name == "chat_completion")
        names = [a.arg for a in chat.args.args][-len(chat.args.defaults):]
        defaults = dict(zip(names, [ast.literal_eval(d) for d in chat.args.defaults]))
        self.assertEqual(defaults["temperature"], 0.0, _PORUKA)
        payload = next(n.value for n in ast.walk(chat) if isinstance(n, ast.Assign)
                       and getattr(n.targets[0], "id", None) == "payload")
        self.assertEqual(sorted(ast.literal_eval(k) for k in payload.keys),
                         ["max_tokens", "messages", "model", "temperature"], _PORUKA)

        handler = tree("lambda", "query_handler", "handler.py")
        limit = next(n.value for n in ast.walk(handler) if isinstance(n, ast.Assign)
                     and getattr(n.targets[0], "id", None) == "MAX_ANSWER_TOKENS")
        self.assertEqual(ast.literal_eval(limit.args[0].args[1]), "512", _PORUKA)
        call = next(n for n in ast.walk(handler) if isinstance(n, ast.Call)
                    and getattr(n.func, "id", None) == "chat_completion")
        self.assertEqual(sorted(k.arg for k in call.keywords), ["max_tokens", "timeout"], _PORUKA)


if __name__ == "__main__":
    unittest.main()
