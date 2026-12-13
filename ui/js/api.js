// Poziv POST /query i stanje sistema u zaglavlju.
//
// API kljuc NIJE u stranici ni u config.json-u (stranica je javna): unosi se u
// podesavanjima i cuva samo u localStorage ovog pregledaca.

import { store } from "./util.js";
import { config } from "./data.js";

export const ERRORS = {
  400: "Neispravan zahtev.",
  403: "API ključ nedostaje ili nije ispravan.",
  429: "Previše zahteva (ograničenje API-ja je 5 u sekundi). Sačekaj trenutak.",
  500: "Greška pri obradi pitanja.",
  503: "GPU sloj nije dostupan: GPU instanca ili vektorska baza nisu podignuti, ili se model još učitava.",
  504: "Isteklo vreme odgovora (API Gateway prekida posle 29 s).",
};

// Na snimak se prelazi samo kad SISTEM ne odgovara; greska u podesavanju
// (pogresan kljuc, neispravan zahtev) se prikazuje da bi se ispravila.
export const systemDown = (status) => status === 0 || status >= 500;

export async function connection() {
  const cfg = await config();
  return { url: store.get("apiUrl") || cfg.apiUrl || "", key: store.get("apiKey"), region: cfg.region || "" };
}

export function saveConnection(url, key) {
  store.set("apiUrl", url.trim());
  store.set("apiKey", key.trim());
}

export async function configured() {
  const c = await connection();
  return Boolean(c.url && c.key);
}

// body: {question, variant, retrieval, k, retrievalOnly}
// Vraca {status, data} ili {status, error}; status 0 = mreza, -1 = nije podeseno.
export async function query(body) {
  const { url, key } = await connection();
  if (!url || !key) return { status: -1, error: "Adresa API-ja ili API ključ nisu uneti (Veza sa sistemom, levo)." };
  let resp, data = null;
  const t0 = performance.now();
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
    });
    data = await resp.json().catch(() => null);
  } catch (e) {
    setStatus("down", "mrežna greška");
    return { status: 0, error: "Mrežna greška: sistem nije dostupan ili je adresa API-ja pogrešna." };
  }
  const roundTrip = performance.now() - t0;
  if (!resp.ok) {
    const detail = (data && (data.error || data.message)) || "";
    if (systemDown(resp.status)) setStatus("down", "greška " + resp.status);
    return { status: resp.status, error: (ERRORS[resp.status] || "Greška " + resp.status + ".") + (detail ? " " + detail : "") };
  }
  setStatus("up", data && data.model ? data.model.split("/").pop() : "");
  return { status: 200, data, roundTrip };
}

// ---- stanje u zaglavlju ----

const listeners = new Set();
let STATUS = { kind: "unknown", text: "" };

export function setStatus(kind, text = "") {
  STATUS = { kind, text };
  listeners.forEach((f) => f(STATUS));
}
export function onStatus(f) { listeners.add(f); f(STATUS); }
export const status = () => STATUS;
