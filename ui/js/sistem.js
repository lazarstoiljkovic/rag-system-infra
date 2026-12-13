// Pogled "Sistem": mapa sa dve linije (unos i pitanje) i zajednickim
// "depoima" (S3, GPU instanca, OpenSearch, DynamoDB). Cinjenice su iz
// CLAUDE.md i koda; merenja nose datum. Stanje naloga stranica ne zna.

import { h, s, put } from "./util.js";

const STATIONS = {
  raw: {
    line: "i", title: "raw/ u S3", what: "Upload PDF ili DOCX dokumenta u prefiks raw/ pokreće unos.",
    facts: [["bucket", "jedan, sa prefiksima raw/, images/, manifests/"], ["stack", "RagStorageStack (trajno)"]],
    why: ["Originalni dokumenti se ne mogu regenerisati, pa žive odvojeno od indeksa."],
  },
  eb: {
    line: "i", title: "EventBridge", what: "Pravilo hvata upis u raw/ i pokreće Step Functions.",
    facts: [["kašnjenje", "~1 s od uploada do starta (24. 9. 2026)"], ["filter", "samo prefiks raw/"]],
    why: ["Bez filtera bi svaki manifest i svaka slika koje tok sam upisuje pokrenuli novo izvršavanje."],
  },
  ex: {
    line: "i", title: "Ekstrakcija i deljenje", what: "ExtractAndPrepare: PyMuPDF ili python-docx, grananje na tekst, tabelu i sliku.",
    facts: [["tekst", "fiksno 512 znakova, preklapanje 50, unutar strane"], ["tabela", "Markdown, deterministički, bez VLM-a"], ["slika", "original u images/, uz deo ide image_ref"], ["Lambda", "Python, arm64 (Graviton)"]],
    why: ["Lista delova ide u manifests/, a kroz stanje toka idu samo pokazivači."],
  },
  cap: {
    line: "i", title: "Opis slike (VLM)", what: "CaptionChunk šalje sliku Qwen2.5-VL-u i dobija tekstualni opis.",
    facts: [["prompt", "dva: dijagram (komponente, veze, smer strelica) i grafikon (tip, ose, tačne vrednosti)"], ["tok", "DistributedMap, najviše 4 istovremeno"], ["tačnost", "28/28 klasifikacija; 67 od 82 strelice tačnog smera; 51/55 ispisanih vrednosti"]],
    why: ["DistributedMap čita listu iz S3; obični Map bi je nosio kroz stanje i probio limit od 256 KB.", "Isti model kasnije i odgovara: ablacija A/B tako menja samo to da li generator vidi sliku."],
  },
  emb: {
    line: "i", title: "Vektorizacija", what: "EmbedChunks: jedan poziv za sve delove dokumenta ka bge-m3 (/embed).",
    facts: [["izlaz", "gusti vektor 1024 dim. + retke težine po tokenu"], ["model", "BAAI/bge-m3, ista revizija za sve tipove delova"]],
    why: ["Opis slike ide kroz isti tekstualni model: sistem pretražuje jedan tekstualni prostor, nije multimodalna vektorizacija."],
  },
  idx: {
    line: "i", title: "Indeksiranje", what: "IndexChunks: _bulk upis u OpenSearch.",
    facts: [["_id", "chunk_id, pa ponovni unos prepisuje umesto da duplira"], ["endpoint", "iz SSM parametra, čita se pri izvršavanju"]],
    why: ["_bulk vraća HTTP 200 i kad pojedine stavke ne prođu; greške se izdvajaju i dižu glasno.", "Bez reference na search stack: domen se ruši tokom pauza i svako podizanje daje novi endpoint."],
  },
  fin: {
    line: "i", title: "Završetak", what: "FinalizeIngestion upisuje ishod u ingestion-log.",
    facts: [["zapis", "pripremljeno i indeksirano delova, status, početak i kraj"], ["korpus 2. 10.", "22 dokumenta, 109/109 delova za 79 s"]],
    why: [],
  },
  ui: {
    line: "q", title: "Stranica", what: "Ova stranica: statičan S3 website, bez biblioteka i bez build koraka.",
    facts: [["bucket", "zaseban, javan; bucket sa podacima ostaje privatan"], ["API ključ", "samo u ovom pregledaču (localStorage)"], ["fontovi", "lokalni; stranica ništa ne učitava sa tuđih servera"]],
    why: [],
  },
  apigw: {
    line: "q", title: "API Gateway", what: "POST /query sa API ključem.",
    facts: [["ograničenje", "5 zahteva u sekundi, 2000 dnevno"], ["vreme", "tvrd limit integracije 29 s"]],
    why: ["Endpoint je javan, a iza njega je jedna GPU instanca."],
  },
  qh: {
    line: "q", title: "QueryHandler", what: "Jedna Lambda, sinhrono: vektor pitanja, pretraga, prompt, generisanje, upis u query-log.",
    facts: [["timeout", "60 s (evaluacija je zove direktno, mimo 29 s)"], ["GPU", "IP instance iz ec2:DescribeInstances po tagu Name=vllm-server"]],
    why: ["Lambda nema GPU, pa je svaka funkcija koja dotiče model tanak HTTP klijent ka EC2 instanci."],
  },
  qv: {
    line: "q", title: "Vektor pitanja", what: "bge-m3 na portu 8001: gusti vektor i retke težine pitanja.",
    facts: [["medijana", "38 ms (glavno merenje)"]],
    why: [],
  },
  srch: {
    line: "q", title: "Hibridna pretraga", what: "OpenSearch: BM25 nad tekstom i kNN nad gustim vektorom, spojeni search pipeline-om.",
    facts: [["osnovna", "dense + BM25, min-max, jednake težine, k = 5"], ["eksperiment", "+ retka grana (neural_sparse)"], ["re-ranker", "nema (GPU budžet)"], ["medijana", "45 ms"]],
    why: ["Glavno merenje: Hit@5 0,92, MRR 0,72; sa retkom granom 0,94 i 0,77."],
  },
  img: {
    line: "q", title: "Slike (samo B)", what: "Za delove poreklom od slike B preko image_ref uzima original iz images/.",
    facts: [["najviše", "4 slike, prve po rangu"], ["položaj", "između zaglavlja izvora i njegovog opisa"]],
    why: ["Tekst prompta je isti u A i B; B samo dodaje sliku."],
  },
  gen: {
    line: "q", title: "Generisanje", what: "vLLM na portu 8000, Qwen2.5-VL-7B-Instruct-AWQ.",
    facts: [["parametri", "temperatura 0, najviše 512 tokena"], ["otisak prompta", "986c82675573"], ["medijana", "A 483 ms, B 658 ms (glavno merenje)"]],
    why: ["Isti model piše opise slika i odgovara: eksperimentalna čistoća i jedan model manje na 24 GB."],
  },
  qlog: {
    line: "q", title: "query-log", what: "Svaki upit, uspešan ili ne, sa uslovima merenja.",
    facts: [["čuva", "pitanje, tačno one izvore koje je generator video, odgovor, varijantu, oblik pretrage, k, model, otisak prompta"], ["neuspesi", "upisuju se sa greškom, da procenat uspeha ne izgleda bolji"]],
    why: ["Direktan izvor podataka za RAGAS evaluaciju, ne debug log."],
  },
  // depoi
  s3: {
    depot: true, title: "S3 bucket", what: "raw/ (originali), images/ (slike iz dokumenata), manifests/ (delovi i vektori).",
    facts: [["stack", "RagStorageStack, retainData"], ["cena", "po korišćenju"]],
    why: ["Drži ono što se ne može regenerisati; indeks se pravi ponovo iz njega."],
  },
  gpu: {
    depot: true, title: "GPU instanca", what: "EC2 g5.xlarge, 1× NVIDIA A10G 24 GB; vLLM (:8000) i bge-m3 (:8001) na istoj kartici.",
    facts: [["VRAM", "12549 / 23028 MiB, oba modela (18. 9. 2026)"], ["start", "10,5–13,7 min od nule do spremnog"], ["pristup", "portovi samo za Lambda SG; ljudi kroz SSM"], ["pali se", "ručno (ASG 0 ↔ 1)"], ["verzije", "paketi i revizije modela pinovani"]],
    why: ["bge-m3 nije na vLLM-u: retke težine daje samo referentni FlagEmbedding.", "Rezervni tip g5.2xlarge, jer kapacitet GPU-a u zoni nije zagarantovan."],
  },
  os: {
    depot: true, title: "OpenSearch domen", what: "Hibridna šema: text (BM25), knn_vector 1024 (lucene HNSW, kosinus), sparse_weights, image_ref, metapodaci.",
    facts: [["stack", "RagSearchStack, ruši se tokom pauza"], ["podizanje", "~18–20 min"], ["HNSW", "ef_construction 128, m 16"]],
    why: ["Indeks je izveden podatak: svaki deo se može ponovo napraviti iz raw/. Zato je u svom stack-u, odvojen od S3 i DynamoDB."],
  },
  ddb: {
    depot: true, title: "DynamoDB", what: "Dve tabele: ingestion-log i query-log.",
    facts: [["stack", "RagStorageStack (trajno)"]],
    why: ["query-log nosi celu evaluaciju, pa se ne briše zajedno sa indeksom."],
  },
};

const LINKS = [
  ["raw", "s3"], ["ex", "s3"], ["cap", "gpu"], ["emb", "gpu"], ["idx", "os"], ["fin", "ddb"],
  ["qv", "gpu"], ["srch", "os"], ["img", "s3"], ["gen", "gpu"], ["qlog", "ddb"],
];

const DECISIONS = [
  ["Lambda nema GPU", "Svaka funkcija koja dotiče model je tanak HTTP klijent ka EC2 instanci. Odatle cela podela na kontrolnu, GPU i upitnu ravan."],
  ["Jedan model za opis i odgovor", "Qwen2.5-VL i opisuje slike i odgovara. Ablacija tako menja samo to da li generator vidi sliku, ne i model."],
  ["Jedan tekstualni prostor", "Tekst, tabele i opisi slika idu kroz isti bge-m3. To nije multimodalna vektorizacija teksta i slike."],
  ["Sintetički korpus", "Dokumentacija izmišljene firme: model ne može da pogodi odgovor bez pretrage, pa vernost ima smisla meriti."],
  ["Stack-ovi po životnom ciklusu", "Indeks (izveden) se ruši tokom pauza; S3 i DynamoDB (nezamenljivi) ostaju. Jedna destroy komanda ne briše oba."],
  // \u2060 (word joiner): bez preloma posle crtice u "CloudFront-a"
  ["Bez ALB-a, NAT-a i CloudFront-\u2060a", "Jedna GPU instanca: Lambda nalazi njen IP po tagu, EC2 je u javnom subnetu sa SG-to-SG pravilima."],
  ["Bez re-rankera", "Ceo GPU budžet je jedna A10G sa 24 GB; na njoj već rade generator i embedding."],
  ["Pinovane verzije", "Paketi su zakucani od prvog merenja, a modeli vezani za tačan commit (repoi modela nisu menjani posle merenja). Nepinovan pip install sutra ne daje isti rezultat."],
];

let selKey = "qh";

export async function create(root) {
  const info = h("aside", { class: "card pad info" });
  const mapBox = h("div", { class: "sysmap" });
  root.append(
    h("div", { class: "eyebrow" }, "Sistem"),
    h("h1", null, "Privatno hostovan RAG nad tehničkom dokumentacijom"),
    h("p", { class: "lede" }, "Dve linije dele ista skladišta i isti GPU: gornja pretvara dokumente u delove u indeksu, donja pitanje u odgovor. " +
      "Put od pitanja do odgovora ostaje na sopstvenom AWS nalogu (eu-central-1); nijedan spoljni model ga ne vidi. Klik na stanicu otvara opis."),
    h("section", { class: "sec two sysgrid" }, h("div", { class: "card pad" }, mapBox), info),
    h("section", { class: "sec" },
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn ink" }), "Odluke koje oblikuju sistem")),
      h("div", { class: "decisions" }, DECISIONS.map(([t, d]) => h("div", { class: "card pad" }, h("h3", null, t), h("p", null, d))))),
    h("section", { class: "sec" },
      h("div", { class: "sec-head" }, h("h2", null, h("span", { class: "stn ink" }), "Šest stack-ova"),
        h("span", { class: "note" }, "Granice prate životni ciklus podataka, ne taksonomiju AWS servisa. Stranica ne zna šta je trenutno podignuto.")),
      h("div", { class: "tw" }, h("table", { class: "t" },
        h("thead", null, h("tr", null, h("th", null, "Stack"), h("th", null, "Sadrži"), h("th", null, "Životni ciklus"))),
        h("tbody", null, [
          ["RagNetworkStack", "VPC, javni subneti u tri zone, dve SG, gateway endpointi za S3 i DynamoDB", "trajno, besplatno"],
          ["RagStorageStack", "S3 bucket (raw/, images/, manifests/), DynamoDB ingestion-log i query-log", "trajno; podaci se zadržavaju i pri brisanju stack-a"],
          ["RagModelServingStack", "launch template, ASG 0/1 za g5.xlarge (rezerva g5.2xlarge), pinovan bootstrap", "trajno; instanca se pali ručno"],
          ["RagSearchStack", "OpenSearch domen, inicijalizacija šeme i pipeline-a, interface endpointi za EC2 i SSM", "podiže se za rad, ruši tokom pauza"],
          ["RagIngestionStack", "Step Functions i pet Lambdi unosa, EventBridge pravilo", "stoji; ne košta dok miruje"],
          ["RagQueryStack", "API Gateway, QueryHandler, ova stranica", "stoji; ne košta dok miruje"],
        ].map(([a, b, c]) => h("tr", null, h("td", { class: "mono" }, a), h("td", null, b), h("td", null, c))))))));

  const draw = () => {
    mapBox.replaceChildren(sysMap((k) => { selKey = k; draw(); }));
    drawInfo(info);
  };
  draw();
  return { root, route(params) { if (params[0] && STATIONS[params[0]]) { selKey = params[0]; draw(); } } };
}

function drawInfo(box) {
  const x = STATIONS[selKey];
  put(box,
    h("div", { class: "eyebrow" }, x.depot ? "skladište i GPU" : x.line === "i" ? "linija unosa" : "linija pitanja"),
    h("h3", null, x.title),
    h("p", { style: { marginTop: "6px" } }, x.what),
    x.facts.length ? h("dl", null, x.facts.map(([k, v]) => [h("dt", null, k), h("dd", null, v)])) : null,
    x.why.length ? h("ul", null, x.why.map((w) => h("li", null, w))) : null,
    selKey === "ex" || selKey === "cap" || selKey === "emb" || selKey === "idx" ? h("p", { style: { marginTop: "12px" } }, h("a", { href: "#tok" }, "Pogledaj tok jednog dokumenta →")) : null,
    selKey === "srch" || selKey === "gen" || selKey === "img" || selKey === "qh" ? h("p", { style: { marginTop: "12px" } }, h("a", { href: "#pitaj/N3" }, "Prođi put jednog pitanja →")) : null);
}

function sysMap(onPick) {
  const W = 1200, H = 560, YI = 100, YQ = 460;
  const XI = { raw: 60, eb: 185, ex: 325, cap: 480, emb: 630, idx: 780, fin: 930 };
  const XQ = { ui: 60, apigw: 185, qh: 325, qv: 480, srch: 630, img: 780, gen: 930, qlog: 1070 };
  const DEPOT = { s3: [30, 300], gpu: [430, 700], os: [725, 890], ddb: [915, 1170] };
  const DY = [235, 325];
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Mapa sistema: linija unosa gore, linija pitanja dole, skladišta i GPU u sredini" });
  svg.append(s("rect", { x: 0, y: 200, width: W, height: 160, class: "band" }));
  svg.append(s("text", { x: 12, y: 24, class: "bandl" }, "kontrolna ravan · Step Functions i Lambda"));
  svg.append(s("text", { x: 12, y: 218, class: "bandl" }, "skladište i GPU"));
  svg.append(s("text", { x: 12, y: 548, class: "bandl" }, "upitna ravan · API Gateway i Lambda"));

  // spojevi stanica sa depoima
  for (const [st, dp] of LINKS) {
    const isI = XI[st] != null;
    const sx = isI ? XI[st] : XQ[st];
    const sy = isI ? YI : YQ;
    const [d0, d1] = DEPOT[dp];
    const dx = Math.max(d0 + 24, Math.min(d1 - 24, sx));
    const dy = isI ? DY[0] : DY[1];
    const mid = isI ? sy + 70 : sy - 70;
    const on = selKey === st || selKey === dp;
    svg.append(s("path", { d: `M${sx} ${sy} V${mid} H${dx} V${dy}`, class: "conn" + (on ? " on" : "") }));
  }
  // linije
  svg.append(s("path", { d: `M${XI.raw} ${YI} H${XI.fin + 80}`, stroke: "var(--i)", "stroke-width": 9, "stroke-linecap": "round", fill: "none" }));
  svg.append(s("path", { d: `M${XQ.ui} ${YQ} H${XQ.qlog + 50}`, stroke: "var(--q)", "stroke-width": 9, "stroke-linecap": "round", fill: "none" }));
  svg.append(s("text", { x: XI.fin + 92, y: YI + 5, class: "sub" }, "u indeksu"));
  svg.append(s("text", { x: XQ.qlog + 62, y: YQ + 5, class: "sub" }, "odgovor"));

  // depoi
  for (const [k, [x0, x1]] of Object.entries(DEPOT)) {
    const x = STATIONS[k];
    const g = s("g", { class: "depot st" + (selKey === k ? " sel" : ""), tabindex: 0, role: "button", "aria-label": x.title });
    g.append(s("rect", { x: x0, y: DY[0], width: x1 - x0, height: DY[1] - DY[0], rx: 4 }));
    g.append(s("text", { x: x0 + 14, y: DY[0] + 30, class: "lbl" }, k === "os" ? "OpenSearch" : x.title));
    g.append(s("text", { x: x0 + 14, y: DY[0] + 52, class: "sub" }, {
      s3: "raw/ · images/ · manifests/", gpu: "g5.xlarge · A10G 24 GB", os: "BM25 · kNN · retke", ddb: "ingestion-log · query-log",
    }[k]));
    g.append(s("text", { x: x0 + 14, y: DY[0] + 72, class: "sub" }, {
      s3: "nezamenljivo", gpu: "vLLM :8000 · bge-m3 :8001", os: "izveden podatak", ddb: "izvor za RAGAS",
    }[k]));
    wire(g, k, onPick);
    svg.append(g);
  }
  // stanice
  const station = (k, x, y, below) => {
    const v = STATIONS[k];
    const g = s("g", { class: "st" + (selKey === k ? " sel" : ""), tabindex: 0, role: "button", "aria-label": v.title });
    g.append(s("circle", { cx: x, cy: y, r: 13 }));
    const lines = v.title.length > 14 && v.title.includes(" ") ? splitTitle(v.title) : [v.title];
    lines.forEach((ln, i) => g.append(s("text", { x, y: below ? y + 36 + i * 17 : y - 24 - (lines.length - 1 - i) * 17, "text-anchor": "middle", class: "lbl" }, ln)));
    wire(g, k, onPick);
    svg.append(g);
  };
  for (const [k, x] of Object.entries(XI)) station(k, x, YI, false);
  for (const [k, x] of Object.entries(XQ)) station(k, x, YQ, true);
  return svg;
}

function splitTitle(t) {
  const w = t.split(" ");
  const half = Math.ceil(w.length / 2);
  return [w.slice(0, half).join(" "), w.slice(half).join(" ")];
}

function wire(g, k, onPick) {
  g.addEventListener("click", () => onPick(k));
  g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(k); } });
}
