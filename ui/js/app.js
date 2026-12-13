// Korisnicka stranica sistema: cetiri pogleda, bez biblioteka i bez build koraka.
//
//   #sistem                 mapa sistema (dve linije: unos i pitanje)
//   #pitaj[/<id>]           pitanje -> pretraga -> prompt -> odgovor A/B
//   #rezultati[/<id>]       prolazi merenja, pitanje po pitanje
//   #tok[/<dok>[/<n>]]      put dokumenta kroz ingestion
//
// Pogled se pravi pri prvom ulasku i posle se samo skriva, da ne izgubi stanje.

import { $, h } from "./util.js";
import { onStatus } from "./api.js";

const VIEWS = {
  sistem: () => import("./sistem.js"),
  pitaj: () => import("./pitaj.js"),
  rezultati: () => import("./rezultati.js"),
  tok: () => import("./tok.js"),
};

const mounted = {};
let current = null;

async function route() {
  const parts = decodeURIComponent(location.hash.replace(/^#\/?/, "")).split("/").filter(Boolean);
  const name = VIEWS[parts[0]] ? parts[0] : "pitaj";
  const params = parts.slice(1);

  for (const a of document.querySelectorAll(".nav a")) {
    a.setAttribute("aria-current", a.dataset.view === name ? "page" : "false");
  }
  if (!mounted[name]) {
    const root = h("section", { class: "view", "aria-label": name });
    $("#views").append(root);
    try {
      const mod = await VIEWS[name]();
      mounted[name] = await mod.create(root);
    } catch (e) {
      console.error(e);
      root.replaceChildren(h("p", { class: "banner err" }, h("b", null, "Greška"), "Pogled nije mogao da se učita: " + e.message));
      mounted[name] = { root, route() {} };
    }
  }
  for (const [n, v] of Object.entries(mounted)) v.root.hidden = n !== name;
  if (current !== name) window.scrollTo(0, 0);
  current = name;
  document.title = { sistem: "Sistem", pitaj: "Pitaj", rezultati: "Rezultati merenja", tok: "Tok dokumenta" }[name] + " · Nexa RAG";
  await mounted[name].route(params);
}

addEventListener("hashchange", route);

onStatus(({ kind, text }) => {
  const dot = $("#sys-dot");
  dot.className = "dot" + (kind === "up" ? " up" : kind === "down" ? " down" : "");
  $("#sys-text").textContent = {
    unknown: "stanje sistema nepoznato",
    up: "sistem odgovara" + (text ? " · " + text : ""),
    down: "sistem ne odgovara" + (text ? " · " + text : ""),
  }[kind];
});

route();
