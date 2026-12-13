// Prikaz prompta: isti oblik kao lambda/query_handler/prompting.py
// (build_messages), sa konstantama koje izvoz uzima iz samog koda
// (korpus.json -> prompt). Stranica zna oblik broj 2; ako kod sistema promeni
// PROMPT_FORMAT, prikaz to kaze umesto da tiho pokaze pogresan prompt.

export const KNOWN_FORMAT = 2;

function header(ctx, cfg) {
  const parts = [cfg.labels[ctx.type] || "tekst"];
  if (ctx.doc) parts.push(String(ctx.doc));
  if (ctx.page) parts.push("str. " + ctx.page);
  return "[" + ctx.rank + "] (" + parts.join(", ") + ")";
}

export function imagesToAttach(contexts, variant, cfg) {
  if (variant !== "B") return [];
  const out = [];
  for (const c of contexts) {
    if (c.type === "image" && c.img && !out.includes(c.img)) out.push(c.img);
    if (out.length === cfg.maxImages) break;
  }
  return out;
}

// contexts: [{rank, type, doc, page, text, img}] redom po rangu.
// Vraca { system, user: [{text} | {image}], attached, known }.
export function buildPrompt(question, contexts, variant, cfg) {
  const allowed = new Set(imagesToAttach(contexts, variant, cfg));
  const attached = [];
  const user = [{ text: "Izvori:" + cfg.partEnd }];
  for (const c of contexts) {
    user.push({ text: header(c, cfg) + "\n" });
    if (c.img && allowed.has(c.img) && !attached.includes(c.img)) {
      user.push({ image: c.img, rank: c.rank });
      attached.push(c.img);
    }
    user.push({ text: (c.text || "").trim() + cfg.partEnd });
  }
  user.push({ text: "Pitanje: " + question.trim() });
  return { system: cfg.system, user, attached, known: cfg.format === KNOWN_FORMAT };
}

// Tekst prompta kako ga model vidi; slika je oznaka na svom mestu.
export function promptText(p) {
  return p.user.map((x) => (x.image ? "<slika: " + x.image + ">\n" : x.text)).join("");
}
