# Kontekst projekta — privatno hostovani RAG sistem (diplomski rad)

**Naslov (usaglasen sa mentorom):** Projektovanje i implementacija privatno
hostovanog RAG sistema za pitanja i odgovore nad tehnickom dokumentacijom

**Fakultet:** Elektronski fakultet Nis, Katedra za racunarstvo

---

## Terminoloska ogranicenja (trazi mentor, ne menjati bez razloga)

- **"self-hosted" -> "privatno hostovan"** kroz ceo rad i kod (komentari, imena
  resursa gde ima smisla).
- **"multimodalni" se NE koristi u nazivu sistema/rada.** Sistem pretrazuje
  iskljucivo tekstualni vektorski prostor (tekst + tekstualni opisi slika,
  embedovani istim tekstualnim modelom). Ovo NIJE zajednicka multimodalna
  vektorizacija teksta i slike (kakvu rade CLIP-tip modeli). Ne implementirati
  nista sto bi to precutno promenilo — npr. ne uvoditi CLIP embedding bez
  eksplicitnog dogovora.
- **Korpus je sinteticki** (dokumentacija fiktivne kompanije) — namerno, radi
  izbegavanja kontaminacije pretreninga generativnog modela. Model ne sme moci
  da "pogodi" odgovor bez retrievala, inace merenje faithfulness metrike gubi
  smisao.

## Pet podsistema

1. **External Knowledge Base** — tekst, tabele (born-digital), slike/dijagrami.
2. **Data Preparation & Ingestion**
   - ekstrakcija sa grananjem: tekst / tabela / slika
   - chunking teksta: fiksno 512 znakova, 50 overlap
   - serijalizacija tabela u Markdown — **deterministicki, bez VLM poziva**
   - captioning slika: VLM, **dva razlicita prompta** (dijagram arhitekture:
     komponente, tip veze, pravac strelica / grafikon: tip, ose, tacne vrednosti).
     Uz caption se cuva `image_ref` na original.
   - embedding: bge-m3, **svi tipovi chunkova kroz isti tekstualni model**
3. **Vector Database — OpenSearch.** Hibridna sema: `text` (BM25) +
   `dense_vector` (kNN/HNSW) + `sparse_weights` + metapodaci + `image_ref`
   (kljucno polje — omogucava generatoru da dobije originalnu sliku, ne samo caption).
4. **Retriever** — query embed (bge-m3) -> hibridna pretraga (dense + BM25) ->
   top-k. **Bez re-rankera**, opravdano GPU budzetom (24GB VRAM).
5. **Generator — VLM (Qwen2.5-VL-7B-Instruct).** ISTI model radi i captioning i
   generisanje. Namerna odluka: (a) eksperimentalna cistoca — ablacija A/B mora
   izolovati samo "da li generator vidi sliku", ne i razliku u modelu;
   (b) jedan model manje na 24GB kartici.

### Ablacija — glavni empirijski doprinos

- **Varijanta A** (Opcija 2, MRAG taksonomija): generator vidi SAMO tekst
  (caption umesto slike), nikad sirovu sliku.
- **Varijanta B** (Opcija 3): kad je retrieved chunk poreklom od slike,
  generatoru se prosledjuje i caption I originalna slika (preko `image_ref`).

## Serving sloj

- Port **8000** — vLLM, OpenAI-compatible API, Qwen2.5-VL-7B-Instruct-AWQ
  (captioning + generisanje).
- Port **8001** — bge-m3 embedding. **Nije vLLM**, nego tanak FastAPI omotac
  oko FlagEmbedding referentne implementacije. Razlog je u sledecem pasusu.
- GPU: `g5.xlarge` (1x NVIDIA A10G, 24GB VRAM). Oba servisa dele istu karticu.

**Zasto embedding nije na vLLM-u.** vLLM embedding endpoint vraca samo guste
vektore, a sema indeksa ima i `sparse_weights`. Leksicke tezine bge-m3 daje
jedino referentna FlagEmbedding implementacija (`BGEM3FlagModel` sa
`return_sparse=True`). Servis izlaze oba oblika: `/v1/embeddings` je
OpenAI-kompatibilan i vraca guste vektore, a `/embed` vraca i guste i retke.

> **Odluka o `sparse_weights` (2026-09-26).** Ostaje u semi i ULAZI u pretragu,
> ali kao **sekundarni eksperiment**, ne kao podrazumevano. Osnovna pretraga
> ostaje "dense + BM25", kako je specificirano; poredi se sa
> "dense + BM25 + sparse" kao trecim podupitom hibridnog upita. Obrazlozenje
> za rad: podaci su vec u indeksu (eksperiment je skoro besplatan), a bez
> ovoga bi `sparse_weights` bio mrtav podatak i pao bi jedini razlog sto
> embedding servis nije na vLLM-u. Ovaj eksperiment je o RETRIEVAL-u i
> odvojen je od glavne ablacije A/B (koja je o generatoru).

**Ispravka na raniju dokumentaciju:** "AWQ 8-bit" ne postoji — AWQ je metoda
4-bitne kvantizacije tezina. A10G je Ampere (sm_86) i nema FP8 podrsku (trazi
Ada/Hopper). Realne opcije na 24GB: FP16 (~16GB, tesno sa KV cache-om) ili
AWQ 4-bit (~5-6GB, komotno).

## AWS arhitektura — LEAN verzija

Cetiri sloja. Kljucni princip: **Lambda nema GPU podrsku**, pa je svaka funkcija
koja dotice model tanak HTTP klijent ka EC2 instanci. To je razlog cele podele.

| Sloj | Servisi |
|---|---|
| Control plane (ingestion) | Step Functions + 5 Lambdi (Python) |
| Inference plane | EC2 g5.xlarge + vLLM |
| Storage plane | S3 (1 bucket: `raw/`, `images/`, `manifests/`), OpenSearch domen, DynamoDB (2 tabele) |
| Query plane | API Gateway + JEDNA Lambda (QueryHandler) |

### Odstupanja od dokumentacije: `search-stack` dodat, `observability-stack` uklonjen

Dokumentacija nabraja sest stack-ova i ne smesta OpenSearch ni u jedan.
Odluka: **OpenSearch dobija svoj `search-stack`**, ne ide u `storage-stack`.

`observability-stack` je uklonjen 2026-11-23: bio je prazan (TODO) i nikad
deploy-ovan. Pracenje vec postoji bez njega: CloudWatch Logs svih Lambdi,
istorija Step Functions-a uz X-Ray, `query-log` (latencija po fazama i
neuspesni upiti), `ingestion-log`, tag `vllm-status`, i osnovne metrike koje
CloudWatch sam belezi. Dashboard za sistem koji radi po sat vremena ne bi
doneo nista. Sistem sada ima sest stack-ova.

Razlog nije trosak nego priroda podataka. Indeks je **izveden podatak** — svaki
chunk, vektor i caption moze se ponovo napraviti pokretanjem ingestiona nad
`raw/` prefiksom. S3 i DynamoDB drze ono sto se ne moze regenerisati:
originalne dokumente i `query-log` na kome stoji cela RAGAS evaluacija. Da su u
istom stack-u, jedna `cdk destroy` komanda brisala bi i jedno i drugo.

Uz to je OpenSearch druga najskuplja stavka posle GPU-a (~0.036 USD/h, non-stop),
pa se tokom pauza isplati srusiti ga — sto se sme samo ako S3 ostaje netaknut.

Granularnost stack-ova time prati **zivotni ciklus podataka**, ne taksonomiju
AWS servisa. To je isti argument kojim je vec opravdano izdvajanje GPU sloja i
vredi ga navesti u poglavlju 3.2 rada.

### Eksplicitno ODBACENO za implementaciju (ide u "buduci rad", ne u kod)

- **Interni ALB** — za jednu GPU instancu nema koristi. Lambda cita IP instance
  preko `ec2:DescribeInstances`, filtrirano po tagu `Name=vllm-server`.
- **Pun custom VPC sa NAT Gateway-om** — EC2 ide u public subnet sa
  restriktivnom SG (SG-to-SG, ne 0.0.0.0/0).
- **EventBridge auto-stop** — GPU se pali/gasi RUCNO preko CLI-ja.
- **CloudWatch dashboard (`observability-stack`)** — uklonjen 2026-11-23, vidi gore.
- **CloudFront** — cist S3 static website hosting.
- **Tri odvojena S3 bucket-a** — jedan sa prefiksima je dovoljno.

## Tokovi

**Ingestion** (S3 `raw/` -> EventBridge -> Step Functions):

1. `ExtractAndPrepare` — ekstrakcija (PyMuPDF/python-docx), chunking,
   serijalizacija tabela; manifest "pending chunks" u S3
2. Map state, paralelno po chunk-u: `tip=="image"` -> `CaptionChunk` (HTTP ka VLM),
   `tip=="text"|"table"` -> prosledi bez izmene
3. `EmbedChunks` — **BATCH** poziv, ne po chunk-u
4. `IndexChunks` — bulk indeksiranje u OpenSearch
5. `FinalizeIngestion` — status u `ingestion-log`

Pet Lambdi, ne 10-15: granularnost prati prirodnu podelu posla (CPU-bound
ekstrakcija / GPU-pozivajuci koraci / I/O-bound indeksiranje).

**Query** (API Gateway POST /query -> jedna Lambda, sinhrono):
embedding -> hibridna pretraga -> prompt (Varijanta A ili B) -> VLM ->
upis u `query-log` -> odgovor.

`query-log` je **direktan izvor podataka za RAGAS evaluaciju**, ne debug log.

> **Pazi:** API Gateway integration timeout je **29s, tvrd limit**.

## Okruzenje

- CDK u TypeScript-u, Lambda kod u Python-u (`@aws-cdk/aws-lambda-python-alpha`,
  `PythonFunction` — **zahteva lokalno pokrenut Docker**).
- Region: **eu-central-1** (Frankfurt).
- AWS profil: **`lazar-private`** — NIJE default profil. Na ovoj masini postoji i
  drugi, default nalog; paziti da se ne deploy-uje na pogresan.
- Node: 22 (vidi `.nvmrc`). Globalni `nvm` default je stariji i namerno se ne dira.

```bash
export AWS_PROFILE=lazar-private
nvm use            # cita .nvmrc
aws sts get-caller-identity   # proveriti da je vracen nalog onaj privatni
```

## Repo

`github.com/lazarstoiljkovic/rag-system-infra` (public).

Zato u repou nema broja AWS naloga: `cdk.context.json` je u `.gitignore` jer mu
je broj naloga deo kljuca lookup-a.

Rucni pristup GPU instanci ide samo kroz SSM Session Manager (ljuska ili
tunel `AWS-StartPortForwardingSession`). Portovi 8000/8001 su otvoreni
iskljucivo za `lambdaSg`; pravilo za IP developera (`developerCidr`) je
uklonjeno 2026-11-18, jer tunel radi isto bez otvaranja porta ka internetu.

## Stanje

Bootstrap za `eu-central-1` je uradjen.

| Faza | Stack | Stanje |
|---|---|---|
| 0 | skelet, `bin/app.ts`, bootstrap | gotovo |
| 1 | `network-stack`, `storage-stack` | **deploy-ovano, stoji na nalogu** |
| 2 | `model-serving-stack` | **deploy-ovano i funkcionalno provereno** |
| 3 | `search-stack` — OpenSearch domen + hibridna sema | **provereno pa sruseno radi ustede** |
| 4 | `ingestion-stack` | **deploy-ovano i provereno end-to-end (2026-09-26)** |
| 5 | `query-stack` | **deploy-ovano i provereno end-to-end (2026-09-26)** |
| 6 | korpus, RAGAS, UI | **demo korpus Nexa Tech (11 dok., 47 pitanja) indeksiran i izmeren; UI deploy-ovan i isproban; RAGAS kod napisan (`evaluation/`), nije pusten** |

Trajno na nalogu stoje faze 1 i 2 — VPC, subnet-i, IGW, dva SG-a, dva gateway
endpointa, prazan S3 bucket, dve prazne DynamoDB tabele, i `RagModelServingStack`
sa ASG-om na **0/0** (launch template bez instance). Sve je besplatno ili se
placa po koriscenju kog nema, dakle ~0 USD/mesec.

### Faza 4 — pun integracioni prolaz (2026-09-26)

Ceo tok je prosao na prvi pokusaj: `SUCCEEDED`, `preparedChunks = indexedChunks
= 7`, zapis u `ingestion-log`. Redosled ovog puta: GPU prvi, search stack tek
kad se instanca pojavila — da se ne placa domen koji nema sta da radi.

| Korak | Vreme |
|---|---|
| ASG na 1 -> instanca (`g5.xlarge`, `1b`) | 8s, bez ijednog `InsufficientInstanceCapacity` |
| instanca -> `vllm-status=ready` | **13 min 39 s** (18:20:42Z -> 18:34:21Z) |
| `cdk deploy RagSearchStack` | 17.5 min, paralelno sa bootstrap-om |
| ceo ingestion tok | **15.7 s** |
| — Ekstrakcija / Map (2 slike, 4 VLM poziva) / Vektorizacija / Indeksiranje / Zavrsetak | 2.1 / 8.4 / 2.4 / 1.9 / 0.8 s |
| GPU ukupno upaljen | ~19 min |

**Pinovan bootstrap je prvi put proveren od nule** — do sada samo `--dry-run`.
Oba venv-a instalirana bez greske, straza `nvcc=13.0 torch.cuda=13.0`.

Embedding: 7 vektora, svi 1024 dim, nijedan chunk bez `sparse_weights`.

**Captioni — nalazi vazni za ablaciju:**

- Klasifikacija tacna u oba slucaja (`diagram`, `chart`).
- Grafikon: sve cetiri vrednosti TACNE (18.4, 21.8, 30.2, 27.9), ose i opseg
  tacni.
- Dijagram: svih 6 komponenti i tacan smer za 5 veza — ukljucujuci "metrike
  (push)" od cvorova KA Sovi, sto je bila namerna zamka. **Ali je izostavljena
  jedna veza: `Ruter particija -> Skladisni cvor A` ("upis").** Pitanje "kom
  cvoru ruter salje upis?" zato varijanta A ne moze da odgovori iz captiona, a
  varijanta B moze iz slike. To je upravo mehanizam koji ablacija meri — dobar
  konkretan primer za rad.
- **Captioni "odjekuju" prompt**: grafikon ponavlja naslove zahteva ("TACNE
  VREDNOSTI svake tacke...") i zavrsnu recenicu o necitljivim vrednostima.
  To je sum koji ulazi u embedding i BM25. Odluciti PRE finalnog korpusa: ili
  doterati prompt (trazi odgovor bez ponavljanja pitanja), ili prihvatiti i
  navesti. Promena prompta posle ingestion-a korpusa znaci ponovni ingestion.
- Sitna greska u prepisu ("Hljade" umesto "Hiljade").

### Faza 4 — delimicni integracioni prolaz (2026-09-24)

Deploy-ovani su `RagSearchStack` i `RagIngestionStack` (uz pinovan
`vllm-bootstrap.sh` na launch template-u). GPU instanca se NIJE podigla:
`g5.xlarge` je od 13:30Z do 14:10Z dobijao `InsufficientInstanceCapacity` u
sve tri zone. Tok je zato pusten bez GPU-a, i potvrdio je sve do captioning-a:

| Provera | Rezultat |
|---|---|
| EventBridge okidac | upload u `raw/` -> izvrsavanje za ~1s |
| `ExtractAndPrepare` (arm64, PyMuPDF) | 2s, 7 chunkova (4/1/2) — isto kao lokalno |
| DistributedMap | 5 ne-slika prosle, 2 slike pale — ocekivano |
| EC2 interface endpoint | `CaptionChunk` pao ODMAH sa `InferenceUnavailable`, ne na timeout-u |
| Format `Output` | `str` u `SUCCEEDED_0.json` — potvrdjuje potrebu za raspakivanjem |

Neprovereno ostaje ono sto trazi GPU: caption, embedding, bulk u indeks,
`ingestion-log`. Posle prolaza: ASG na 0, `RagSearchStack` srusen,
`RagIngestionStack` ostavljen (ne kosta nista dok miruje). U `raw/` i
`manifests/` su ostali artefakti prolaza; ponovni upload istog PDF-a ih
prepisuje (deterministicki `chunk_id`).

Faza 3 je 2026-09-18 deploy-ovana, proverena i srusena. Potvrdjeno je da
OpenSearch prihvata semu doslovno: `knn_vector` 1024 dim sa lucene HNSW
(`cosinesimil`, `ef_construction` 128, `m` 16) i `sparse_weights` kao
`rank_features`. Klaster je bio `green`. Ponovni `cdk deploy RagSearchStack`
vraca isto stanje za ~20 minuta.

### Faza 2 — rezultat validacionog prolaza (2026-09-18)

Oba modela rade na jednoj A10G kartici, sa komotnom rezervom:

| Mera | Vrednost |
|---|---|
| VRAM | **12549 MiB / 23028 MiB** |
| bge-m3 gusti vektor | 1024 dimenzije — poklapa se sa `knn_vector` u indeksu |
| bge-m3 retke tezine | rade (`/embed` vraca oba oblika) |
| Qwen2.5-VL caption nad dijagramom | tacno procitao komponente i smer strelice |
| Latencija generisanja | 2.5s za 120 tokena |

Latencija je vazna zbog tvrdog limita API Gateway-a od 29s: 2.5s ostavlja
dovoljno prostora za embedding i pretragu u istom zahtevu.

**Skripta je potvrdjena kao reproducibilna.** Drugi prolaz, sa ispravljenim
`vllm-bootstrap.sh` i bez ijedne rucne intervencije: instanca digla 13:58:24Z,
`vllm-status=ready` u 14:09:56Z — **11 minuta i 32 sekunde** od nule do oba
servisa. Straza za verzije je prijavila `nvcc=13.0 torch.cuda=13.0`.

To je razlika koja se lako previdi: prvi prolaz je dokazao da KONFIGURACIJA
radi, drugi da je AUTOMATIZACIJA reprodukuje. Za privatno hostovan sistem
vredi samo ovo drugo.

**Sest padova pre nego sto je proradilo.** Sveza `pip install vllm` na zvanicnom
Deep Learning AMI-ju ne radi bez intervencija u okruzenju. Redom:

1. `python3` je 3.12 bez `ensurepip` -> venv se ne pravi. Resenje: `python3.13`,
   kojim i DLAMI pravi `/opt/pytorch`.
2. `--limit-mm-per-prompt image=4` -> vLLM 0.29 provlaci vrednost kroz
   `json.loads`. Ispravno je `'{"image":4}'`.
3. flashinfer ne nalazi `nvcc` -> podrazumevano gleda `/usr/local/cuda`, kojeg nema.
4. `ninja` van `PATH`-a -> systemd daje minimalan `PATH` bez venv-a.
5. CCCL zaglavlja vs `nvcc` -> pip instalira nvcc **13.4** uz runtime zaglavlja
   **13.0**. CCCL trazi TACNO poklapanje. DLAMI-jev nvcc je 13.0 i slaze se sa
   `torch 2.13.0+cu130`.
6. `-lcudart` nenadjen -> build linkuje sa `-L$CUDA_HOME/lib64`, DLAMI drzi
   biblioteke u `lib/`. Resenje: simlink `lib64 -> lib`.

Zajednicki simptom bugova 3-6 je varljiv: vLLM se digne, **ucita model u VRAM**
(GPU pokaze ~10GB), pa padne na inicijalizaciji engine-a i GPU se vrati na nulu.
`systemctl is-active` pritom pokazuje `active`, jer `Restart=on-failure` odmah
dize novi pokusaj. Ne verovati tom izlazu — gledati `journalctl`.

**Pinovane verzije** (potvrdjene 2026-09-18, u `ec2-userdata/vllm-bootstrap.sh`):

| venv | paketi |
|---|---|
| `/opt/vllm-venv` | `vllm==0.29.0`, `torch==2.13.0`, `transformers==5.17.0`, `flashinfer-python==0.6.18` |
| `/opt/embed-venv` | `FlagEmbedding==1.4.2`, `torch==2.14.0`, `transformers==5.17.0`, `sentence-transformers==6.1.0` |

**Modeli vezani za tacan commit (2026-12-13)** — do tada su paketi bili
pinovani, a modeli ne (`vllm serve Qwen/...` i `BGEM3FlagModel("BAAI/bge-m3")`
bez revizije skidaju trenutni `main`). Sada bootstrap skida snapshot
`snapshot_download(..., revision=...)` i servisima daje lokalnu putanju
(vLLM uz `--served-model-name`, pa se ime prema Lambdama ne menja):

| model | revizija | poslednja izmena repoa |
|---|---|---|
| `Qwen/Qwen2.5-VL-7B-Instruct-AWQ` | `536a35794df8831aa814970ee8f89eff577e7718` | 2025-04-06 |
| `BAAI/bge-m3` | `5617a9f61b028005a4858fdac845db406aefb181` | 2024-07-03 |

Oba repoa su poslednji put menjana pre svih merenja, pa su to tacno modeli
nad kojima su merenja radjena. ONNX kopija bge-m3 (~2GB) se vise ne skida.
**Napisano, NIJE deploy-ovano ni provereno na GPU-u** (trazi deploy
`RagModelServingStack` + jedno paljenje; proveriti u logu red `modeli: ...`
i da Lambda dobija odgovor sa `model` = `Qwen/Qwen2.5-VL-7B-Instruct-AWQ`).
Usput: backtick-ovi u komentarima unutar nenavodnicenog heredoc-a systemd
jedinice su se IZVRSAVALI pri bootstrap-u (`ninja` -> "command not found",
bezopasno) — zamenjeni navodnicima.

Dva venv-a traze **razlicit torch** (2.13.0 naspram 2.14.0). To nije propust nego
razlog zbog kog su razdvojeni — u zajednickom okruzenju jedan bi prepisao drugog.
Razresavanje oba skupa provereno `pip install --dry-run` na samoj instanci, bez
sukoba.

> **Verzije su pinovane.** Ne zato sto je drift izmeren — oba prolaza su vLLM-u
> dala isti `torch 2.13.0` — nego zato sto nepinovan `pip install` po definiciji
> ne garantuje isti rezultat sutra, a merenja u radu moraju biti ponovljiva.
> `pip install vllm` je vec dao kombinaciju paketa
> koja je sama sa sobom neusklađena (nvcc 13.4 + runtime 13.0). Merenja u radu
> moraju biti ponovljiva, a `latest` to po definiciji nije. Alternativa je
> zvanicni `vllm/vllm-openai` Docker image, koji dolazi sa uskladjenim CUDA
> lancem i ne kompajlira nista u letu.

### Faza 4 — odluke ugradjene u kod

- **Nema cross-stack reference ka `search-stack`-u.** Endpoint domena ide kroz
  SSM (`/rag/opensearch/endpoint`), a `IndexChunks` ga cita u vreme izvrsavanja.
  Domen se rusi tokom pauza, a svako novo podizanje daje novi endpoint; sa
  referencom bi posle svakog podizanja morali ponovo da se deploy-uju ingestion
  i query, a `cdk deploy` bilo kog od njih bez `-e` povlacio bi i domen.
  Brisanje CloudFormation NE bi blokirao: `cdk.json` ima
  `defaultCrossStackReferences: weak`, pa nema Export/ImportValue nego
  `Fn::GetStackOutput` (ispravljeno 2026-11-18; ranije je ovde pisalo suprotno).
- **`DistributedMap`, ne obicni `Map`.** Lista chunkova se cita iz S3 preko
  `ItemReader`-a. Obicni Map bi je nosio kroz stanje i probio tvrd limit Step
  Functions-a od **256KB** na prvom ozbiljnijem dokumentu.
- **Lambde su `arm64` (Graviton).** Razvojna masina je Apple Silicon, pa se x86
  paketi grade kroz emulaciju. PyMuPDF ima `manylinux2014_aarch64` wheel, pa
  nema gradnje iz izvora — a Graviton je uz to oko petine jeftiniji.
- **`_id` u OpenSearch-u je `chunk_id`.** Ponovni ingestion prepisuje dokumente
  umesto da ih duplira.
- **EventBridge pravilo je filtrirano na `raw/`.** Bez filtera bi svaki
  manifest i slika koje sam tok upisuje pokrenuli novo izvrsavanje. Ono bi
  palo odmah na ekstrakciji (prima samo PDF/DOCX), ali bi trosilo limit
  konkurentnosti Lambdi i punilo istoriju neuspesima; prava beskonacna petlja
  nastala bi tek kad bi neki korak upisao fajl koji ekstrakcija prihvata
  (ispravljeno 2026-12-13; ranije je ovde pisalo "beskonacna petlja").
- **`startedAt` u `ingestion-log`-u** dolazi iz `$$.Execution.StartTime`
  (2026-12-13). Ranije ga tok nije prosledjivao, pa je FinalizeIngestion
  upisivao trenutak upisa (razlika do `finishedAt` ~20 mikrosekundi). **Napisano, NIJE
  deploy-ovano** (trazi deploy `RagIngestionStack`); stari zapisi ostaju takvi.
- **Ponovni ingestion samo prepisuje, ne brise.** Ako nova verzija dokumenta
  ima manje chunkova, visak stare ostaje u indeksu; brisanje iz `raw/` ne
  brise iz indeksa. Merenja to ne dotice (domen se pravi od nule) — ide u
  ogranicenja.
- **Bulk vraca HTTP 200 i kad stavke ne prodju.** Greske su u telu, po stavci;
  `IndexChunks` ih izdvaja i dize glasno.
- **Interface endpointi za `ec2` i `ssm` su u `search-stack`-u** (uhvaceno
  pregledom pred integracioni prolaz, 2026-09-24). Lambde u VPC-u bez NAT-a
  vide samo gateway endpointe (S3, DynamoDB), a `find_inference_ip` zove
  `ec2:DescribeInstances`, `IndexChunks` zove `ssm:GetParameter` — oba bi
  visila do timeout-a. Interface endpoint se placa po satu (~0.012 USD/h po
  zoni), pa ne ide u `network-stack` nego zivi i rusi se zajedno sa domenom:
  bez domena ionako nijedan tok ne radi. Jedna zona (`1a`) je dovoljna.
- **DistributedMap pise `Output` kao JSON string**, ne objekat, u
  `SUCCEEDED_*.json`. `EmbedChunks` ga raspakuje (`outputs_from_result_file`).
- Testovi: `python3 -m unittest discover -s test/python` — 84 testa (posle faze 5: 120), bez
  ijedne instalacije (stdlib `unittest`, jer je lokalni Python 3.9).
- Test dokument: `corpus/generate_test_document.py` pravi
  `corpus/test/kestrel-prirucnik-test.pdf` (fiktivni "Kestrel", Vranac Sistemi).
- **Demo korpus** (2026-09-26, drugi): `corpus/demo/generate.py` pravi 11
  dokumenata (8 PDF, 3 DOCX) fiktivne softverske firme **Nexa Tech Solutions
  d.o.o.** i njenog SaaS proizvoda **Nexa Booking** (online zakazivanje
  termina): 7 tehnickih + 4 opsta (pravilnik o radu, organizacija i pozicije,
  finansijski izvestaj, politika bezbednosti — realniji korpus i "ometaci"
  pretrage). `pitanja.json`: 47 pitanja; 20 "samo na slici", od toga 4
  `tesko_za_opis`; 4 kroz dva dokumenta. Provera je uhvatila curenje odmah:
  "Tech lead" iz tabele pozicija je bio odgovor tehnickog pitanja "samo na
  slici" — uloga na CI/CD dijagramu je zato "release manager". Nazivi su IT-ovski
  (`booking-service`, "Payments team", "Message queue") — Lazar je odbio
  prethodnu temu ("Vranac Sistemi": Kestrel, Sova, Budilnik...) i izmisljene
  srpske nazive komponenti. Generator proverava da odgovor "samo na slici" ne
  postoji ni u jednom tekstu korpusa, pusta dokumente kroz pravi
  `extractor.py`, i brise stare izlaze (ceo `dokumenti/` ide u `raw/`).
- Nalazi o dijagramima (vizuelna provera): natpis preko kratke strelice
  sakrije njen smer; natpis izmedju dve kutije u redu prelazi preko njihovih
  ivica (vodoravni natpisi sad idu IZNAD kutija); strelica kroz natpis grupe
  moze da sakrije bas odgovor (natpis grupe moze uz donju ivicu, "dole").
  Lokalno kroz pravi `extractor.py` daje 7 chunkova: 4 tekst, 1 tabela,
  2 slike (dijagram arhitekture + stubicasti grafikon, za oba prompta).

### Prolaz sa korpusom Nexa Tech (2026-09-26, 21:00–22:00Z)

**Dva nova kvara, oba ispravljena:**

- **`IndexInit` pao 35 s posle `CREATE_COMPLETE` domena** — `SSL:
  UNEXPECTED_EOF_WHILE_READING`: domen prijavljen gotov, a endpoint jos ne
  prima TLS. CloudFormation je vratio ceo stack (rollback 14 min). Prva tri
  deploy-a su prosla slucajno. Ispravka: `_signed_request` ponavlja pri
  `OSError` sa rastucim razmakom (do ~4 min). Drugi deploy prosao.
- **bge-m3 servis pao sa SIGSEGV** kad je 11 ingestion tokova istovremeno
  stiglo do embedding-a (`Connection reset by peer` u `EmbedChunks`). FastAPI
  `def` endpoint-i rade u vise niti, a model na GPU-u nije bezbedan za
  paralelne pozive. Ispravka u `vllm-bootstrap.sh`: `threading.Lock` oko
  `model.encode`. **Napisano, NIJE deploy-ovano** (trazi deploy
  `RagModelServingStack` + novu instancu). Do tada: dokumente ubacivati
  jedan po jedan (tako je ovaj prolaz zavrsen: 11/11 za <2 min, 60 chunkova).

**Rezultat, 47 pitanja x A/B** (`evalRunId=demo-nexa-2026-09-26`, rucno
ocenjeno — automatska ocena po kljucnim recima opet je potcenila):

| Skup | A | B |
|---|---|---|
| sva pitanja (47) | 33 | 35 |
| samo na slici (20) | 10 | **13** |
| od toga tesko za opis (4) | 1 | 1 |
| tekst/tabela/vise dokumenata (27) | 23 | 22 |

Retrieval: pravi dokument u top-5 za **47/47**; slika u top-5 za 19/20
pitanja "samo na slici" (vs. stari korpus sa test PDF-om: vise promasaja).

**Glavni nalaz za rad — prednost B nije tamo gde je ocekivana:**

- B je pobedio na A4, N3 (grafikoni: "najveca vrednost") i H4 (dijagram
  odobravanja). **U sva tri slucaja caption je bio TACAN** ("POST /payments:
  468", "jun: 529", "Team lead -> Department head"), a A je pogresio u
  ZAKLJUCIVANJU (izabrao pogresan maksimum, pogresnu granu). Slika je
  pomogla generatoru da rezonuje, ne da dobije podatak koji fali.
- Na "tesko za opis" pitanjima (pripadnost namespace-u K3/K4, strelica bez
  natpisa F3) caption jeste propustio cinjenicu — ali ni B sa slikom nije
  uspeo: 7B VLM ne cita pripadnost grupi ni neoznacenu strelicu. O3
  (kancelarija) su oba resila. Ogranicenje modela, ne arhitekture.
- Caption kvalitet varira po dijagramu: na arhitekturi i Kubernetes-u su
  izmisljeni natpisi i obrnuti smerovi (npr. "api-gateway -> PostgreSQL:
  event"); na jednostavnim tokovima (pravilnik, bezbednost) tacan.
- Ostali promasaji: C3 (slika nije u top-5), X1/X3/X4 (pitanja kroz dva
  dokumenta — model izmislja uzrok ili odustaje), H1 (racun: 30 umesto 24,
  uzeo "najvise 30"), O4 (obrnut odnos CEO/Head of People).

### Greska u promptu: pogresno navodjenje izvora (nadjeno 2026-10-02) — ISPRAVLJENO I DEPLOY-OVANO

Pregledom `mm_faithfulness` (0 uz tacan odgovor) iz `eval-2026-10-01`: od 86
navedenih izvora 38 pogresno (A i B podjednako), od toga 31 tacno +1. Uzrok:
chat template Qwen2.5-VL spaja tekstualne delove poruke BEZ razmaka, pa je kraj
teksta izvora n bio zalepljen za `[n+1] (zaglavlje)` — potvrdjeno renderovanjem
pravog `chat_template.json`. Ispravka u `prompting.py`: svaki deo zavrsava sa
`\n\n`; u B slika ide IZMEDJU zaglavlja i captiona (unutar bloka izvora);
`PROMPT_FORMAT = 2` ulazi u `prompt_fingerprint` (stari zapisi imaju drugi
otisak). U `ragas_eval.py` slike idu NA KRAJ konteksta (RAGAS sam numerise
"Context n", slika izmedju bi pomerila numeraciju). Testovi: 157. Rad: 5.6.2 i
nova 5.8.4. **Trazi deploy `RagQueryStack` pre sledeceg merenja.** Rezultati
`eval-2026-10-01` su sa starim promptom (A/B i dalje fer, isti prompt u obe);
`answer_accuracy` i `faithfulness` ne zavise od brojeva izvora, `mm_faithfulness`
zavisi.

### Drugo merenje (2026-10-02) — prosireni korpus, ispravljen prompt

GPU: rezervni `g5.2xlarge` (1b) dobijen za 32 s — PRVI put; pinovan bootstrap
prosao i na njemu, `ready` za 10.5 min. 22 dokumenta, 109/109 delova za ~80 s.
Tri prolaza (svi u query-log-u i lokalno u `evaluation/results/`):

| Prolaz | prompt (otisak) | pogresni navodi | bez navoda |
|---|---|---|---|
| eval-2026-10-01 (stari korpus) | stari format (d474d66c226b) | 44% | 1/94 |
| **eval-2026-10-02 (GLAVNO)** | razdvojeni izvori + "npr. [2]" (986c82675573) | 21% | 4/212 |
| eval-2026-10-02b (provera) | bez primera (a50a1008f6ed) | 15% | 88/212 |

Ostatak gresaka u 02: 27 od 38 pogresnih navoda je [2], pravi izvor [1] -> model
prepisuje primer. Bez primera manje gresaka, ali 42% odgovora bez navoda; TACNOST
ista (odgovor sadrzi dokaz: A 64/65, B 70/69). Odluka: glavno = 02, 02b =
provera robusnosti, prompt vracen na 02 (otisak proveren) i deploy-ovan; prompt
se dalje NE podesava na istom skupu pitanja (prilagodjavanje skupu za evaluaciju).
Uz oba: `-sparse` prolazi (106, samo A). GPU i RagSearchStack OSTAVLJENI UPALJENI
(Lazar hoce rucnu proveru) — gasiti samo uz njegovu potvrdu.

### Poredjenje oblika pretrage (kod 2026-11-23) — NIJE PUSTENO

Rupa u rezultatima: postoje samo hibridi (dense+BM25 0.92/0.72, +sparse
0.94/0.77), pa se ne moze pokazati da hibrid pomaze — samo se pretpostavlja.
QueryHandler sada ima i `bm25`, `dense`, `sparse` (tacno podupiti hibrida,
bez pipeline-a; zakljucano testom) i `retrievalOnly` (bez slika i
generisanja). Skripte: `reindex_from_s3.py` (indeks iz
`manifests/<doc>/embedded.json` — 22 dok., 109 delova, svi iz 2026-10-02;
provereno da je tekst svih 105 delova iz loga glavnog merenja identican, pa je
indeks ISTI, bez VLM-a), `compare_retrieval.py` (Hit@5/MRR po tipu pitanja +
McNemar prema osnovi). Tok u `evaluation/README.md`. U `manifests/` su i
`embedded.json` starog korpusa (Vranac/Kestrel) — skripta uzima samo dokumente
iz `corpus/demo/dokumenti/`. Osnovna pretraga ostaje dense+BM25 bez obzira na
ishod (merenje, ne biranje na skupu za evaluaciju). Trazi GPU (bge-m3 za
vektor pitanja) + sveze podignut RagSearchStack — UZ POTVRDU.

Dopuna (isti dan): jos tri oblika, svi sa ISTIM podupitima kao osnova —
`dense_bm25_rrf` (RRF, `score-ranker-processor`, uveden u 2.19),
`dense_bm25_lex` (tezine 2/3 BM25 : 1/3 kNN = leksicki udeo kao sa retkom
granom, bez nje) i `dense_bm25_deep` (`pagination_depth` 50 i kNN k 50).
Provereno u izvornom kodu neural-search 2.19: bez `pagination_depth` svaka
grana vraca `size` (5) pogodaka; min-max je po grani nad tim pogocima
(najslabiji dobija 0.001); deo koga nema u grani dobija 0 UZ punu tezinu, pa
deo koji nadje samo jedna grana dobija najvise 0.5. RRF i lex pipeline-i su
eksperimentalni: odbijanje ne obara deploy (`pipelines.EXPERIMENTAL`).
`schemaVersion` 3. Izvestaj ima Holm-ovu korekciju po grupi. Testova 179.

### Prosirenje korpusa (2026-10-01, posle prvog merenja) — indeksirano 2026-10-02

22 dokumenta (bilo 11), 109 delova (60 tekst / 21 tabela / 28 slika), 106
pitanja (bilo 47): 56 "samo na slici" (bilo 20), 15 teskih (bilo 4), 7 kroz
dva dokumenta. Novo u `corpus/demo/documents_dodatni.py` i
`questions_dodatna.py`; crtac (`render.py`) dobio dijagram sekvence,
multiline (bez ispisanih vrednosti), grupisane stubice, tortu i Gantt.
Ometaci: `booking-arhitektura-2-2`, `sla-i-podrska-2025` -> pitanja A1, A4,
S1, S2 dobila precizniji tekst (`izmene_postojecih`). Nova oznaka
`naziv_i_u_tekstu` (odgovor je naziv iz teksta, a cinjenica samo na slici;
preskace proveru curenja, trazi `napomena`). Provera curenja je uhvatila dva
slucaja (zaglavlje "Pravna sluzba" u novom dokumentu = odgovor B3; "2.4" =
broj verzije) — ispravljeno. Sve nove slike vizuelno proverene (dve
ispravljene: strelica kroz kutiju). Stari dokumenti su regenerisani (isti
sadrzaj, drugaciji bajtovi). Za merenje: svih 22 u `raw/`, pa novi `RUN`.

### Evaluacija — prvi pun prolaz (2026-10-01, `eval-2026-10-01`)

Sesija: deploy `RagStorageStack` (`retainData: true`; auto-delete handler
proverava tag `aws-cdk:auto-delete-objects`, pa nije praznio bucket —
provereno) i `RagModelServingStack` (bge-m3 lock). GPU: 5 min
`InsufficientInstanceCapacity` (1a, 1c; rezervni `g5.2xlarge` se u porukama
nije pojavio), pa `g5.xlarge` u 1b; `ready` za 12.5 min; ukupno upaljen 22 min.
`RagSearchStack` deploy 18 min, destroy 15.5 min. Svih 11 dokumenata
istovremeno za ~25 s, 60/60 delova — **lock radi** (ranije SIGSEGV).
94/94 odgovora (~0.9 s prosek); plus `eval-2026-10-01-sparse` (47, samo A).
Rezultati su LOKALNO u `evaluation/results/` (nije na git-u) i u query-log-u.

| Sudija Claude (AnswerAccuracy >= 0.75) | A | B | samo A | samo B | p tacan |
|---|---|---|---|---|---|
| sva (47) | 33 | 38 | 0 | 5 | 0.0625 |
| samo na slici (20) | 10 | 15 | 0 | 5 | 0.0625 |
| tekst/tabela/vise (27) | 23 | 23 | 0 | 0 | 1 |

B pobedjuje na A3, A4, H4, N3, S3 (A4/N3/H4 isto kao rucna ocena 26.9).
**Sa 5 neslaganja tacan test ne moze ispod 0.0625 ni kad su sva u korist B**
-> skup pitanja "samo na slici" je premali; dopuna je prioritet.
Pretraga: Hit@5 0.98, MRR 0.85 (samo na slici 0.68); sa sparse MRR 0.88/0.71.
Otvoreno: `mm_faithfulness` nize od `faithfulness` i na tekstu (0.78 vs 0.95;
binarna je strozija) — pregledati obrazlozenja sudije (npr. X4 A: 1 vs 0)
pre upotrebe u radu. `manual.csv` prazan — ko ga popunjava, nije odluceno.

### Faze 4+5 — integracioni prolaz sa demo korpusom (2026-09-26, uvece)

GPU `g5.xlarge` u `1b` odmah; `ready` za ~12 min; ukupno upaljen 26 min.

| Provera | Rezultat |
|---|---|
| search pipeline-i (oba) | prihvaceni na domenu (`IndexInit`, `schemaVersion` 2) |
| `neural_sparse` + `query_tokens` | **radi** na OpenSearch 2.19 |
| 16 smoke upita (4 pitanja x A/B x 2 oblika pretrage) | svi 200, 0.5–2.8 s |
| API Gateway | bez kljuca 403, sa kljucem 200 za 0.8 s |
| demo korpus (7 dok., 2 DOCX) + test PDF | 8/8 `SUCCEEDED`, `indexed == prepared` — **prvi put DOCX na AWS-u** |
| 28 pitanja x A/B (`evalRunId=demo-vranac-2026-09-26`) | rucno ocenjeno: **A 24/28, B 25/28** |

**Nadjeno i ispravljeno u toku prolaza:**

- **Caption je posle sablona prepisivao blok "Pravila:"** (odjek prompta,
  samo pomeren). Pravila su sad PRE sablona, a `clean_caption` odseca sve od
  reda "Pravila:". Potvrdjeno: captioni cisti, i svih 6 strelica dijagrama
  test dokumenta je tu (ukljucujuci ranije izostavljenu `Ruter -> Cvor A`).
- **Lambda konkurentnost naloga je 10** (`L-B99A9384`). Osam dokumenata
  odjednom x Map od 4 -> dva toka pala sa `Lambda.TooManyRequestsException`
  (429). Svi koraci toka sad imaju retry na tu gresku (eksponencijalno, sa
  jitter-om); potvrdjeno ponovnim pustanjem. Povecanje kvote je besplatno i
  vredi ga traziti pre evaluacije.

**Nalazi vazni za rad i evaluaciju:**

- **Na pitanjima "samo na slici" A i B su izjednaceni (8/10 oba).** Doterani
  captioni sada nose te cinjenice, pa B nema gde da pokaze prednost. Prednost
  B se ocekuje tek na detaljima koje caption ne zapise — M3 (u kojoj zoni je
  cvor-svedok): caption navodi zone, ali ne i pripadnost, i uz to je pogresio
  smerove strelica bez natpisa. Evaluacioni skup treba dopuniti takvim
  pitanjima (prostorni odnosi, pripadnost grupi, strelice bez natpisa).
  Ovo iskreno navesti u radu: dobar caption smanjuje razliku A/B.
- **Promasaji su vecinom RETRIEVAL, ne generator:** S3 (dijagram sa
  "Postar" nije u top-5), X1 (tabela Sove nije vracena; model je onda
  izmislio da Sova proziva cvorove — suprotno izvoru).
- **Test dokument zagadjuje demo korpus** (nalaz sa STARIM korpusom "Vranac
  Sistemi", zamenjenim istog dana). `kestrel-prirucnik-test` opisuje
  isti izmisljeni sistem drugim podacima ("zona eu-1" naspram "Nis-1"); u M3 i
  X1 je bas on bio visoko rangiran. Za demo i evaluaciju indeksirati SAMO
  `corpus/vranac/dokumenti/`; test PDF iz `raw/` ukloniti.
- **Prisustvo slike menja odgovor i na tekstualnom pitanju:** M2 — isti tekst
  u kontekstu, A kaze "nije pronadjeno", B odgovara tacno.
- **Pitanja moraju biti sa dijakriticima i jasne forme.** Bez dijakritika, i
  sa "Kom ...", model odgovara "Da/Ne" ili pogresno.
- **Automatska ocena po kljucnim recima je nepouzdana** (padezi, parafraze):
  od 10 automatskih "promasaja" 6 su bili tacni odgovori. Argument vise za
  LLM sudiju u RAGAS-u.

### Faza 6 — UI (2026-09-26, deploy-ovano uz `RagQueryStack`)

**Redizajn j. 10 (2026-12-13) — NAPISANO I LOKALNO PROVERENO, NIJE
deploy-ovano.** Lazar je izabrao predlog C („Mapa linija“) sa podesavanjima
iz A (canvas artefakt `33f2d0ef-1002-4c8e-9652-0cc66c4e9ad4`). Zamenjuje
verziju od 23.11. opisanu ispod. Staticki ES moduli bez build koraka
(`ui/js/*.js`; `ui/app.js` obrisan, u `.gitignore`-u `!ui/js/*.js`),
sopstveni SVG grafici, samohostovani fontovi Atkinson Hyperlegible Next i
Mono (`ui/fonts/`, OFL). Cetiri pogleda:

- **Sistem** — dve linije (unos, upit) nad skladistima i GPU-om, stanice
  sa opisom iz ovog fajla, odluke, sest stack-ova.
- **Pitaj** — varijanta A/B/oba, svih 8 oblika pretrage, k 1-20. Mapa puta
  pitanja (grane, spajanje, top-k, A/B), tabela izvora sa formulom
  spajanja, prompt A/B, automatska dijagnoza, preglednik dokumenta (PDF
  strana ili DOCX sa oznacenim delom, preuzimanje originala). SNIMLJENI
  odgovori postoje samo za `dense_bm25` (A i B, `eval-2026-10-02`) i
  `dense_bm25_sparse` (A), k = 5; svaki drugi oblik i k je pretraga iz
  LOKALNE REPLIKE (`grane.json`), oznacena kao replika, bez odgovora.
  Uzivo (veza podesena): za hibrid i po jedan `retrievalOnly` upit po grani,
  stranica sklapa zbir i poredi ga sa sistemom. Snimak umesto odgovora samo
  za status 0 ili >= 500, uvek oznacen.
- **Rezultati merenja** — prolazi, grupe, McNemar 2x2, RAGAS, mreza 106
  pitanja, krive Hit@k/MRR po k (replika) uz tacke sistema za k = 5,
  pogresni navodi. Brojevi provereni prema `report.md` i tabeli replike.
- **Tok dokumenta** — stvarna izvrsavanja od 2.10. (istorija Step
  Functions-a, `export_ui_tok.py`), gantogram sa odbijenim pozivima (429) i
  cekanjem odvojenim od rada, inspektor dela (tekst sa preklapanjem, tabela,
  slika i opis, retke tezine, gusti vektor, najblizi delovi, dokument u
  indeksu sa `s3://<bucket>/…`), ceo korpus odjednom.

Provereno lokalno (staticki server, lazni API: uspeh, 403 bez snimka, 503
sa snimkom; headless Chrome). **Za deploy (Lazar):** `cdk deploy
RagQueryStack`, uz LOKALNO napravljen `ui/snimljeno/` (u .gitignore-u; tri
izvoza u `evaluation/README.md`; `tokovi.json` samo do ~31.12.2026).
`BucketDeployment` vise ne salje `pitanja.json` (stranica ga ne cita).
Kartica „Posalji svoj dokument“ je za sada samo najava. **Faza 2 (trazi
deploy):** prompt, `usage` i `finish_reason` u odgovoru Lambde; upload u
`raw/` preko presigned linka i pracenje toka uzivo. **Faza 3 (GPU):**
snimiti jos kombinacija, pustiti `compare_retrieval.py`.

**Preradjeno 2026-11-23 (NIJE deploy-ovano)** po prototipu koji je Lazar
odobrio: dva pogleda. „Pitaj“ = pitanje -> odgovor B -> izvori (slika i opis
jedno pored drugog), A na zahtev, linija „privatno hostovano“ (model iz
odgovora Lambde, region iz `config.json`). Kad sistem ne odgovara (status 0
ili >= 500) a pitanje je iz skupa, prikazuje se SNIMLJEN odgovor, uvek
oznacen; 400/403 se ne maskiraju snimkom. „Rezultati merenja“ = zbirna
tabela (proverena prema `report.md`) i svih 106 pitanja sa ocenom sudije.
Snimak pravi `evaluation/export_ui.py` u `ui/snimljeno/` (u .gitignore-u,
kao i rezultati); slike tamo postaju javne — prihvaceno, korpus je
sinteticki. `ui/app.js` je ranije bio van git-a zbog pravila `*.js`
(ispravljeno: `!ui/app.js`). Opis ispod je za staru verziju.

`ui/` (index.html, style.css, app.js) — staticka stranica, bez biblioteka i
bez build koraka. Hostuje je `RagQueryStack` na S3 website hosting-u.

- **Zaseban JAVNI bucket** za stranicu; bucket sa podacima ostaje privatan.
  Pravilo "jedan bucket" vazi za podatke. Account-level Block Public Access
  nije postavljen (provereno), pa javna bucket politika prolazi.
- **API kljuc NIJE u stranici** — unosi se u "Podesavanja veze" i cuva u
  localStorage. `config.json` (adresa API-ja) i `pitanja.json` (primeri sa
  ocekivanim odgovorom) postavlja `BucketDeployment` pri deploy-u.
- **"Uporedi A i B"** salje oba zahteva paralelno i prikazuje ih jedan pored
  drugog — glavni prikaz ablacije na prezentaciji.
- Izvori: tip, dokument, strana, skor, pocetak teksta, i originalna slika
  preko **presigned linka** (15 min) koji vraca Lambda (`public_sources`).
  Slika se prikazuje odmah SAMO ako ju je generator stvarno video
  (`sentToGenerator`); u A je iza linka "generator je nije video".
- `[n]` u odgovoru je link ka izvoru n. Tekst modela ide iskljucivo kroz
  `textContent` (nepoverljiv ulaz).
- API Gateway greske (403 bez kljuca, 504 posle 29 s) dobile su CORS
  zaglavlja (`addGatewayResponse`), da UI prikaze pravu poruku.
- Provereno lokalno (lazni API), pa **na zivom API-ju 2026-09-26 u 20:30Z**:
  indeksiran SAMO demo korpus (7/7, 43 chunka, sva istovremeno — retry na
  429 radi), pa "Uporedi A i B" nad M3 (zona cvora-svedoka): **A netacno
  ("Nis-1"), B tacno ("Kragujevac-1")** — caption navodi zone ali ne i
  pripadnost, a B vidi sliku. Bez test dokumenta u indeksu razlika A/B se
  pokazala tacno gde je ocekivana. Najbolji primer za prezentaciju.
- Adresa stranice: izlaz `UiUrl` stack-a `RagQueryStack` (HTTP, S3 website).
  Adrese namerno nisu upisane ovde — repo je javan.
- **Brz pad kad je sve ugaseno.** Bez search stack-a nema ni EC2 interface
  endpoint-a, pa je `DescribeInstances` visio do timeout-a: API je vracao 504
  posle 29 s, sto izgleda kao spor model. `lambda/common/inference.py` sada
  ima kratke timeout-e i vraca 503 sa porukom "da li su podignuti GPU i
  RagSearchStack?" za ~10 s. Layer je izmenjen, a `RagIngestionStack` jos
  nije redeploy-ovan sa njim (nije hitno: tamo ionako pada Step Functions).

### Faza 5 — odluke ugradjene u kod (2026-09-26)

- **Dva search pipeline-a**, jer normalization processor trazi tacno onoliko
  tezina koliko upit ima podupita: `rag-hybrid-dense-bm25` (osnovna pretraga)
  i `rag-hybrid-dense-bm25-sparse` (sekundarni eksperiment). Min-max
  normalizacija, JEDNAKE tezine — namerno neutralno; podesavanje tezina bi
  bilo zaseban eksperiment. Pravi ih `IndexInit` (`schemaVersion` 2).
  Redosled podupita (BM25, kNN, sparse) i broj tezina zakljucani su testom
  koji poredi `index_init/pipelines.py` i `query_handler/retrieval.py`.
- **Retka grana je `neural_sparse` sa `query_tokens`**, ne zbir `rank_feature`
  upita sa `linear` funkcijom (`linear` je u ES dodat posle forka OpenSearch-a).
  **Neprovereno na domenu** — prva stvar za integracioni prolaz.
- **Tekst prompta je IDENTICAN u A i B**; B samo dodaje originalnu sliku,
  IZMEDJU zaglavlja svog izvora i captiona (od 2026-10-02; ranije odmah posle
  captiona). Sistemski prompt zato ne pominje slike. Zakljucano testom
  (`text_only(A) == text_only(B)`).
- **Najvise 4 slike u B** (`--limit-mm-per-prompt {"image":4}`), prve po
  rangu; koje su stvarno poslate pise u `attachedImages` u `query-log`-u.
- **`query-log` cuva sve sto bilo koji RAGAS sudija trazi** (pitanje, tacno
  one kontekste koje je generator video, odgovor) plus uslove merenja
  (varijanta, oblik pretrage, k, model, pipeline, `promptFingerprint` —
  sha256 sistemskog prompta, 12 znakova). **Neuspesni upiti se takodje
  upisuju**, sa `error` — bez njih bi procenat uspeha izgledao bolji.
  `evalRunId` se izostavlja kad ga nema, pa GSI `byEvalRun` sadrzi samo
  evaluaciona pitanja.
- **Lambda timeout 60s, API Gateway 29s.** Evaluaciona skripta zove Lambdu
  DIREKTNO (izlaz `QueryFunctionName`) i zaobilazi limit od 29s; preko API-ja
  klijent posle 29s dobija 504, ali se zapis svejedno upise.
- **API kljuc + usage plan** (5 req/s, 2000/dan): endpoint je javan, a iza
  njega je jedna GPU instanca. Vrednost kljuca nije u izlazu stack-a — vidi
  izlaz `ApiKeyCommand`.
- `QueryStack` ima sopstvenu kopiju `common` layer-a (isti izvorni
  direktorijum), da ne bi imao cross-stack zavisnost od `ingestion-stack`-a.
- Testovi: 120 (sa 36 novih za fazu 5). Synth bez Docker-a (samo za proveru
  template-a): `npx cdk synth RagNetworkStack -e --output <dir>` — CDK tada
  pise template-e svih stack-ova, a pakuje samo izabrani.

### Kvote (resen blokator)

GPU kvota je **odobrena 2026-09-18**: `L-DB2E81BA` (Running On-Demand G and VT
instances) je sada **8 vCPU**, potvrdjeno i preko API-ja, ne samo u mejlu.
`g5.xlarge` je 4 vCPU, a rezervni `g5.2xlarge` 8 vCPU — staje po jedna, sto
ASG sa `maxCapacity: 1` ionako trazi.

**Ispravka na raniju dokumentaciju:** kvota za standardne instance
(`L-1216C47A`) nije 5 vCPU nego **32**. Time otpada i potreba za zaobilaznicom
preko CPU embedding servera — na 24GB staju oba modela zajedno, kako dizajn i
predvidja.

```bash
aws service-quotas get-service-quota --service-code ec2 \
  --quota-code L-DB2E81BA --region eu-central-1 --profile lazar-private \
  --query "Quota.Value" --output text
```

### Natpis slike je odvojen od slike (nadjeno 2026-12-13) — NIJE MERENO

Deo slike nosi SAMO caption VLM-a. Natpis iz dokumenta ("Slika 2. ...")
ostaje u tekstu, a 7 od 28 natpisa je zaseban deo od 34-49 znakova (jedini tekst na
strani sa slikom). U glavnom merenju (`eval-2026-10-02`) takav deo je u
top-5 kod 15/106 pitanja, 3 puta na rangu 1. **KB4**: caption je TACAN
("bookings: 41%"), ali slika nije u top-5 (dense+BM25); rang 1 je tekst koji
NAJAVLJUJE sliku, rang 2 natpis; A i B "nije pronadjeno". Sa +sparse slika
ulazi na rang 4. Kandidat: natpis i naslov dokumenta u tekst dela slike pre
embedding-a. Uzrok NIJE izmeren; trazi novi ingestion i merenje (unapred
prijavljeno), osnova se ne menja. U istom prolasku: `page` je None za SVE
delove iz DOCX-a (29), ne samo slike; 13 od 23 tekstualna dela pune duzine
preseceno je usred reci; 37 od 60 tekstualnih delova krace od 512 (deli se
po stranici).

### Tacnost captiona, izmereno nad indeksom (2026-12-13)

Ad hoc skripte (nisu u repou): captioni iz `manifests/<dok>/embedded.json`
naspram specifikacija iz `corpus/demo/documents*.py`.

- Klasifikacija dijagram/grafikon: 28/28.
- Dijagrami (13 sa `edges`; sekvenca nije ocenjena): 82 strelice -> 67 tacan
  smer, 3 obrnuto, 12 izostavljeno; plus 7 izmisljenih strelica. Najlosije
  arhitektura (2 obrnute, 2 izostavljene) i Kubernetes (2 izmisljene).
- Grafikoni: ispisane vrednosti 51/55 (promasaj: 4 od 6 vrednosti grupisanih
  stubica, opis dao samo Q1 -> KB3); multiline BEZ ispisanih vrednosti 24/24
  tacno sa ose; Gantt sve `necitljivo` (pravilo radi, nista izmisljeno).
- Odjek: "Pravila:" nijednom; placeholder iz sablona u 2/28 ("Legenda:
  nazivi serija, ili nema", "Y osa: naziv, jedinica i opseg").
- 56 pitanja "samo na slici", da li je `dokaz` (podniz) u captionu: 43 caption
  ima i bio je u top-5 (A tacno 28), 5 ima ali nije vracen (A 1), 8 NEMA
  (A 1/8, B 5/8). MO3: caption ima svih 24 tacne vrednosti, A "nije
  pronadjeno", B pogresno — granica zakljucivanja 7B modela, ne captiona.

### Lokalna replika pretrage (2026-12-13) — NIJE merenje sistema

Za teoriju pretrage u artefaktu. Skripte su u repou (`evaluation/replica.py`,
`replica_embed.py`, `replica_run.py fetch|validate|table|explain`; tok u
`evaluation/README.md`, test `test_replica.py`). Replika izvrsava ISTO telo
upita (`retrieval.build_search_body`) i ISTI pipeline
(`pipelines.pipeline_definition`) kao sistem — test pada ako se doda oblik
koji ne zna. Lokalni bge-m3 ima svoj venv (`.venv-replica`,
`requirements-replica.txt`, Python 3.9). Posle prenosa ponovo pusteno: svi
brojevi ispod isti. bge-m3 iste revizije lokalno (CPU, fp32); 109 delova iz
`manifests/<dok>/embedded.json`; BM25 po Lucene 9 (k1 1.2, b 0.75,
standardni analizator = UAX#29 + mala slova, norma duzine kao SmallFloat:
78 reci -> 76); tacan kNN, ocena (1+cos)/2; retka kao FeatureField; min-max
(najslabiji 0.001, max==min -> 1) i RRF kao neural-search 2.19.

Provera prema `eval-2026-10-02`: dense_bm25 isti redosled 76/106, isti skup
86; +sparse 83/89; BM25 138 od 140 delova iste normalizovane ocene (ostala
dva su i u kNN grani). Razlika je vektor pitanja (CPU naspram GPU; kosinus
vektora delova >= 0.9994; fp16 na CPU i MPS ne priblizava). KB4, A1, MR2, C5
se poklapaju sa pravim sistemom do trece decimale.

| oblik | sva Hit@5/MRR | tekst/tabela/vise (50) | samo na slici (56) |
|---|---|---|---|
| bm25 | 0.84 / 0.68 | 0.98 / 0.93 | 0.71 / 0.46 |
| dense | 0.89 / 0.74 | 0.96 / 0.94 | 0.82 / 0.56 |
| sparse | 0.92 / 0.74 | 1.00 / 0.96 | 0.86 / 0.54 |
| dense_bm25 (pravo: 0.92/0.72, 0.98/0.94, 0.88/0.52) | 0.94 / 0.72 | 0.98 / 0.95 | 0.91 / 0.52 |
| dense_bm25_sparse (pravo: 0.94/0.77, 1.00/0.95, 0.89/0.61) | 0.95 / 0.77 | 1.00 / 0.96 | 0.91 / 0.60 |
| rrf / lex / deep | 0.92/0.71, 0.93/0.72, 0.93/0.73 | 0.98/0.95 sva tri | 0.86/0.49, 0.89/0.51, 0.89/0.54 |

Mehanizam koji primeri pokazuju: min-max nad 5 pogodaka po grani razvlaci
male razlike, pa deo koji nadje samo jedna grana ispada (KB4: slika 4. u kNN,
sirovo 0.753 vs 0.817 -> norm. 0.051 -> 0.026; A1: tacna tabela 4. u BM25,
0.062 < peti 0.082; obe vraca retka grana na rang 4). MR2: svaka rec pitanja
u drugom padezu, BM25 promasuje, kNN prvi. C5: "aprilu" vs "apr". Pitanje KB4
ima samo 10 retkih tokena (MAX_SPARSE_TERMS 64 se ne dostize). Ne zakljucivati
iz replike; formalno poredjenje ostaje `compare_retrieval.py` na pravom sistemu.

### Jedinica 7 — nalazi (2026-12-13), reseno isti dan

- **`image_kind` (diagram | chart) sada ide kroz ceo put**: polje `keyword` u
  semi (`index_init/index.py`), `to_document`, `parse_hits`, i `imageKind` u
  kontekstima `query-log`-a. Svrha: greske nad dijagramima odvojiti od gresaka
  nad grafikonima. Prompt nepromenjen (isti otisak). **Napisano, NIJE
  deploy-ovano**: trazi `RagIngestionStack` i `RagQueryStack`; polje u semi
  dobija tek sveze podignut domen (IndexInit ne menja postojece mapiranje).
  Na starom indeksu bulk NE pada: sema nema `dynamic: strict`, pa se polje
  mapira dinamicki (`text` + `.keyword`). Stari zapisi ga nemaju.
- Komentar o `ingested_at` ispravljen (nista ga ne cita; razdvaja `evalRunId`).
- 4 zaostale log grupe `RagSearchStack-IndexInitLogs*` OBRISANE (uz Lazarevu
  potvrdu), sadrzaj pre toga izvezen u
  `docs/dokazi/indexinit-log-grupe-2026-09-26_10-01.log` (lokalno; ukljucuje
  traceback SSL EOF incidenta 26.9.). Mehanizam ostaje: posle brisanja
  stack-a Lambda isporuci log `Delete` odgovora i ponovo napravi grupu, pa
  svako rusenje `RagSearchStack`-a ostavi jednu novu.
- Indeksiranje 2.10 (istorija Step Functions-a): 22 izvrsavanja, 109/109,
  0 ponavljanja; 13x 0.16-0.63 s, 9x 3.0-9.2 s (verovatno hladan start;
  IndexChunks logovi se cuvaju 14 dana, istekli); ceo korpus 79 s. Istorija
  izvrsavanja se cuva 90 dana: prolazi od 2.10 isticu ~31.12.2026.
- Stranica nudi 2 oblika pretrage i fiksno k=5; API vec prima svih 8 i k 1-20.
  (Reseno redizajnom j. 10: stranica nudi svih 8 i k 1-20 — vidi Faza 6.)

### Jedinica 8 i teorija GPU sloja — nalazi (2026-12-13)

Izracunato iz konfiguracije i zaglavlja safetensors fajlova pinovanih revizija
i iz `query-log`-a glavnog merenja; nista nije mereno na GPU-u.

- **Tezine Qwen-a su 6.45 GiB, ne ~5 GB**: AWQ (W4A16, grupa 128) kvantizuje
  samo jezicke slojeve; vizuelni enkoder, `embed_tokens` i `lm_head` ostaju u
  bf16. Ceo model je ~2.4x manji od bf16 (6.92 GB vs 16.6 GB), ne "oko cetiri
  puta" — rad 5.3.3 to tvrdi netacno (NIJE ispravljeno u radu, Lazar odlucuje).
  Komentari u `vllm-bootstrap.sh` ispravljeni (samo komentari; ulaze u sledeci
  deploy `RagModelServingStack`).
- **Budzet vLLM-a**: 0.62 x 23028 = 14277 MiB; tezine ~6603 MiB, ostaje
  <= 7674 MiB za KV, aktivacije i CUDA grafove. KV: 56 KiB/token (28 slojeva,
  4 KV glave x 128, GQA; bez GQA 392 KiB), pun zahtev 16384 tokena = 896 MiB.
  Izmereno 12549 MiB UKUPNO (oba procesa) je MANJE od samog limita vLLM-a —
  neobjasnjivo bez loga (velicina KV keša nije zabelezena).
- **Dekodiranje je ograniceno propusnoscu memorije**: plafon ~7.5 ms/token
  (4.49 GB po tokenu / 600 GB/s), izmereno 10.6 ms (~70% plafona). Prefill
  ~0.19 ms/token; medijana A ~483 ms se slaze sa 190 + 300 ms.
- Slika 1308x852 -> 1316x840 = 1410 vizuelnih tokena (28x28 px po tokenu);
  najgori slucaj k=20 sa 4 slike ~11000 tokena < 16384.
- `generation_config.json` pinovane revizije ima `repetition_penalty` 1.05;
  da li ga vLLM 0.29 primenjuje uz nasu temperaturu 0 — NEPROVERENO (rad 4.4.5
  pominje samo temperaturu).
- Hladan prvi upit (j. 8): pretraga 3.27 s (dva SSM citanja, prvi DNS, prvi
  upit nad sveze punjenim indeksom). TLS nije samo hladan: urllib otvara novu
  vezu pri SVAKOJ pretrazi (deo ~45 ms). Hladan start ~0.55 s. Endpoint iz SSM
  se kesira u Lambdi: posle novog podizanja domena topla Lambda moze imati star
  endpoint (rizik nizak; prvi upit padne, novi kontejner cita sveze).

**Pri sledecem paljenju GPU-a zabeleziti** (iz `journalctl`, bez izmena
konfiguracije pre zavrsetka merenja): velicinu KV keša ("GPU KV cache size" /
"Maximum concurrency"), izabrani AWQ kernel (`awq` vs `awq_marlin`), da li su
ukljuceni prefix caching i chunked prefill, da li vLLM primenjuje
`generation_config` (`repetition_penalty`), `nvidia-smi` po procesu, red
`modeli:` (pinovane revizije), i koji dtype je stvarno izabran (model je
zapisan u bf16, a AWQ kernel `awq` radi u fp16, pa vLLM verovatno prebacuje).

### Jedinica 9 — nalazi (2026-12-13); 1 i 3 uradjeni, 2 i 4 cekaju deploy

Iz koda i `query-log`-a glavnog merenja; nista nije menjano.

- Glavno merenje: 4 slike medju 5 delova najvise (3 pitanja), pa granica od 4
  slike nijednom nije presudila; najduzi odgovor 390 tokena (granica 512 nije
  dostignuta). **K1 A je petlja ponavljanja** (ista recenica 5x) pri
  temperaturi 0; sudija faithfulness 1.0, answer_accuracy 0; uzrok netacnosti
  je pretraga (tabela faza nije u top-5, jeste ometac `roadmap-2027`).
- Model iz sistemskog prompta (bez dijakritika) prepisuje "nije pronadjen".
  NE menjati: novi otisak = novo merenje.
- Predlozi: (1) zastareo naziv `test_b_salje_sliku_odmah_posle_njenog_captiona`
  (slika je sada IZMEDJU zaglavlja i opisa; isto zastarelo u "Faza 5 — odluke")
  i `unittest.main()` usred `test_prompting.py`; (2) beleziti `usage` i
  `finish_reason` iz vLLM odgovora (trazi deploy `RagQueryStack`, otisak isti);
  (3) "zlatni" test koji zakljucava tacan oblik poruke uz otisak `986c82675573`
  (otisak ne pokriva "Izvori:", zaglavlja, "Pitanje:", MAX_IMAGES ni parametre
  generisanja); (4) point-in-time recovery za `query-log` (trazi deploy
  `RagStorageStack`).
- **Uradjeno (1 i 3, bez deploy-a):** test preimenovan u
  `test_b_salje_sliku_izmedju_zaglavlja_i_opisa` (proverava i deo posle
  slike), `unittest.main()` na kraju fajla; `ZlatniOblikTest` zakljucava tacan
  oblik poruke A i B za fiksan ulaz, otisak `986c82675573`, `MAX_IMAGES` 4 i
  parametre generisanja (iz izvornog koda preko `ast`: `temperature` 0.0,
  kljucevi zahteva, `MAX_ANSWER_TOKENS` "512", handler ne salje temperaturu).
  Proveren mutacijom (izmena `_PART_END` obara test). Komentar uz
  `PROMPT_FORMAT` kaze kad se povecava (samo komentar; otisak isti). Testova 209.

## Sledeci korak

Faza 4 je zavrsena. Pred fazu 5 su bile tri odluke:

1. ~~`sparse_weights`~~ — **odluceno** (vidi "Serving sloj"): sekundarni
   eksperiment, osnovna pretraga dense+BM25. `QueryHandler` treba parametar
   koji bira izmedju dva oblika upita.
2. **Sudija za RAGAS — ODLUCENO 2026-10-01: SAMO Claude** (Sonnet 5, preko
   Anthropic-ovog OpenAI-kompatibilnog API-ja; Lazar odbio drugog sudiju).
   Qwen nije sudija: ocenjivao bi sopstvene odgovore (odeljak 2.5.3 rada).
   Obrazlozenje za rad: privatnost se odnosi na SISTEM (put pitanje ->
   odgovor ostaje privatan); sudija je merni instrument van sistema, a korpus
   je sinteticki. Rucna ocena je zlatni standard; sudija se poredi sa njom (kapa).
3. ~~Captioning prompt~~ — **prepisan u kodu (2026-09-26), NEPROVEREN na GPU-u.**
   Uputstva odvojena od oblika odgovora (sablon sa poljima `Komponente:`,
   `Veze:`, `Vrednosti:`...), izricito "bez ponavljanja ovih uputstava", i za
   dijagram "jedna stavka po strelici" uz zavrsnu proveru. U sledecem GPU
   prolazu ponovo pustiti test PDF i proveriti: nema odjeka prompta, i
   `Ruter particija -> Skladisni cvor A` vise ne fali.

Faze 4 i 5 su provereni end-to-end. Sledece, redom:

1. **Novi korpus kroz sistem** (`corpus/demo/dokumenti/`) i `pitanja.json`
   kroz A/B (trazi GPU + search, UZ POTVRDU). Iz `raw/` pre toga ukloniti
   stari korpus (Vranac) i test PDF. [staro:] Ukloniti test PDF iz `raw/`, da ne ulazi
   u indeks demo korpusa.
2. **Zatraziti povecanje Lambda konkurentnosti** (`L-B99A9384`, sada 10).
3. **Retrieval**: S3 i X1 su promasaji pretrage. Kandidati: veci `k` (8),
   ili naslov dokumenta ispred teksta chunka pri embedding-u (kontekst
   chunka). Meriti, ne pogadjati — `pitanja.json` je vec merni skup.
4. **Dopuniti pitanja** onima na kojima se ocekuje prednost B (vidi nalaze).
5. **Evaluacija — kod NAPISAN (2026-10-01), NIJE pusten.** `evaluation/`
   (vidi `evaluation/README.md`): `run_queries.py` -> `fetch_log.py` ->
   `ragas_eval.py` -> `report.py`. RAGAS 0.4.3. Metrike:
   Hit@k/MRR, `faithfulness` (tekst) + `mm_faithfulness` (sudija vidi i slike
   — inace bi B bio kaznjen za tvrdnje sa slike), `answer_accuracy`,
   `context_recall`; McNemar tacan oblik. **Sudija proveren probnim pozivom
   (2026-10-01)** na 3 izmisljena primera: tacan iz teksta -> sve 1; odgovor
   SA SLIKE -> faithfulness 0 ali mm_faithfulness 1 (potvrda zasto dve
   vernosti); izmisljen -> 0. Kvake Anthropic OpenAI-compat sloja: odbija
   `json_object` i `json_schema` bez `strict` -> instructor `Mode.MD_JSON`;
   Sonnet 5 odbija `temperature` -> ne salje se (ponovljivost daje kes sudije).
   Kljuc je u `evaluation/config.json` (u .gitignore-u). Pre pustanja jos:
   (a) deploy bge-m3 lock-a (`RagModelServingStack`, uz potvrdu),
   (b) `retainData: true` u `bin/app.ts`, (c) ko popunjava `manual.csv`.
6. ~~UI~~ — deploy-ovan i isproban na zivom API-ju (2026-09-26).

Obrazac za svaki prolaz sa GPU-om: **ASG prvi, search stack tek kad se
instanca pojavi; posle provere ASG na 0 odmah, pa `cdk destroy RagSearchStack`.**

## Poznati rizici

- Deep Learning AMI: stvarno ime je `Deep Learning OSS Nvidia Driver AMI GPU
  PyTorch * (Ubuntu 24.04)`. Pattern `Deep Learning AMI GPU PyTorch*` iz ranije
  dokumentacije **nece naci nista** — provereno, vraca nula slika. U kodu se
  AMI uzima preko javnog SSM parametra
  `/aws/service/deeplearning/ami/x86_64/oss-nvidia-driver-gpu-pytorch-2.12-ubuntu-24.04/latest/ami-id`,
  a ne preko `MachineImage.lookup`, jer bi lookup zakucao AMI ID u
  `cdk.context.json` koji je u `.gitignore`-u.
- **GPU kapacitet je po zoni, i menja se iz sata u sat.** `g5.xlarge` je
  2026-09-18 pao sa `InsufficientInstanceCapacity` u `eu-central-1a`, dok ga je
  AWS nudio u `1b` i `1c`. Zato VPC ima `maxAzs: 3` iako sistem koristi jednu
  instancu — da ASG ima gde da pokusa. Prazni public subnet-i ne kostaju nista.
  Paznja: `describe-instance-type-offerings` pokazuje da tip POSTOJI u zoni, ne
  da ima slobodnog kapaciteta; te dve stvari se lako pomesaju.
- **Kvota nije kapacitet.** 2026-09-24 `g5.xlarge` nije bilo ni u jednoj zoni
  40 minuta. "Spot placement score" za `g5.xlarge` je u celoj Evropi 1-3 od 10
  (Frankfurt 3, najbolji) — selidba regiona ne pomaze. Ublazavanje: rezervni
  `g5.2xlarge` u ASG-u; za finalnu RAGAS evaluaciju On-Demand Capacity
  Reservation cim se instanca dobije (placa se i kad miruje — samo za prozor
  evaluacije). ASG posle niza neuspeha sam uspori pokusaje na ~2 min.
  Vredi pasus u poglavlju o ogranicenjima: privatno hostovan sistem na javnom
  oblaku nosi rizik dostupnosti koji API servis nema.
- **`cdk destroy RagSearchStack` traje 15-45 min, promenljivo** (2026-09-24:
  ~40 min, 2026-09-26: 15.5 min). `IndexInitFunction`
  je Lambda u VPC-u; AWS njen ENI oslobadja asinhrono (do ~40 min), a domen se
  brise tek posle nje (funkcija zavisi od endpoint-a domena). Za to vreme
  domen i dalje radi i naplacuje se. Ne brisati ENI rucno — rizik je
  `DELETE_FAILED`.
- **`cdk.out` zakljucava paralelne CDK komande.** Dok radi `deploy`/`destroy`,
  `cdk diff` pada; koristiti `--output <drugi-dir>`.
- **Dodavanje zona trazi deploy OBA stack-a.** `VPCZoneIdentifier` na ASG-u je
  fiksna lista subnet ID-jeva, pa `RagNetworkStack` pravi nove subnet-e, ali ih
  ASG pokupi tek kad se i `RagModelServingStack` ponovo deploy-uje.
- **Dva vLLM procesa na istoj kartici:** vLLM podrazumevano uzme ~90% VRAM-a.
  Bez eksplicitnog `--gpu-memory-utilization` prvi proces pojede sve i drugi ne
  startuje. U `vllm-bootstrap.sh` je ograniceno na 0.62 za Qwen, ostatak ide
  bge-m3 i rezervi.
- **Lambda u VPC-u nema internet.** Nema NAT-a, a Lambda ENI ne dobija javnu IP
  ni u public subnet-u. Zato u `network-stack`-u postoje gateway endpointi za
  S3 i DynamoDB (besplatni), a svaka Lambda u VPC-u mora imati
  `allowPublicSubnet: true` — inace CDK odbija synth. Preko S3 endpoint-a ide i
  odgovor CloudFormation custom resource-a; bez njega deploy ne pukne nego
  **visi do timeout-a**.
- **Opisi SG pravila imaju ogranicen skup znakova:**
  `a-zA-Z0-9. _-:/()#,@[]+=&;{}!$*`. Znak `>` nije dozvoljen, pa `->` u opisu
  rusi stack tek u `CREATE` fazi — `cdk synth` i `cdk diff` to ne uhvate.
- vLLM cold start (ucitavanje 7B modela u VRAM) traje desetine sekundi do par
  minuta — ne testirati cim EC2 predje u "running", cekati `/health`.
- bge-m3 nema potvrdenu validaciju za srpski u zvanicnim benchmarcima
  (MIRACL/MKQA). Deklarisana je podrska za "100+ jezika", ali ne tvrditi
  "dokazano najbolji za srpski" bez sopstvene empirijske provere.
- `cdk destroy --all` brise i S3 bucket sa podacima. Pre finalne evaluacije
  postaviti `retainData: true` u `bin/app.ts`.
