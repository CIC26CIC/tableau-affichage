// Lit le document Grist « Écran consignes CIC » avec la clé du compte de service,
// chiffre les données (AES-256-GCM, clé dérivée de la phrase secrète par PBKDF2)
// et prépare site/data.enc.json. Rien de lisible n'est publié ni écrit dans les journaux.
import { webcrypto as crypto } from "node:crypto";
import fs from "node:fs";

const {
  GRIST_URL = "https://grist.numerique.gouv.fr",
  GRIST_DOC_ID, GRIST_API_KEY, ECRAN_PHRASE, PAGES_URL = "", FORCE = "", GITHUB_OUTPUT,
} = process.env;
const TABLES = ["Bandeau", "Consignes", "Manifestations", "Codes_pompiers", "Numeros_utiles", "Garages",
  "Types_permanence", "Planning_garages", "Services_permanence", "Permanences"];
const ITER = 250000;
const RAFRAICHIR_MIN = 55;   // republie au moins toutes les heures (preuve de bon fonctionnement)

for (const [k, v] of Object.entries({ GRIST_DOC_ID, GRIST_API_KEY, ECRAN_PHRASE })) {
  if (!v) { console.error(`Paramètre manquant : ${k}`); process.exit(1); }
}
const b64 = u => Buffer.from(u).toString("base64");
const unb64 = s => new Uint8Array(Buffer.from(s, "base64"));
const sortie = (k, v) => GITHUB_OUTPUT && fs.appendFileSync(GITHUB_OUTPUT, `${k}=${v}\n`);

async function cle(sel) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(ECRAN_PHRASE), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: sel, iterations: ITER },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function lireTable(t) {
  const url = `${GRIST_URL.replace(/\/$/, "")}/api/docs/${GRIST_DOC_ID}/tables/${t}/records`;
  for (let essai = 1; ; essai++) {
    try {
      const r = await fetch(url, { headers: { Authorization: `Bearer ${GRIST_API_KEY}`, Accept: "application/json" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()).records.map(x => ({ id: x.id, ...x.fields }));
    } catch (e) {
      if (essai >= 3) throw new Error(`Lecture de la table ${t} impossible : ${e.message}`);
      await new Promise(ok => setTimeout(ok, 5000 * essai));
    }
  }
}

async function publicationActuelle() {
  if (!PAGES_URL) return null;
  try {
    const r = await fetch(PAGES_URL.replace(/\/?$/, "/") + "data.enc.json?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) return null;
    const enc = await r.json();
    const k = await cle(unb64(enc.salt));
    const clair = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(enc.iv) }, k, unb64(enc.ct));
    return JSON.parse(new TextDecoder().decode(clair));
  } catch { return null; }
}

const tables = {};
for (const t of TABLES) tables[t] = await lireTable(t);
// Permanences : on ne publie que les lignes remplies, en cours ou des 5 prochaines semaines.
// Les services « Papier seulement » n'ont pas d'heure d'affichage : ils ne sont jamais publiés.
const maintenant = Date.now() / 1000;
tables.Permanences = tables.Permanences
  .filter(l => String(l.Nom ?? "").trim() && typeof l.Affiche_des === "number" && l.Fin > maintenant && l.Debut < maintenant + 35 * 86400)
  .map(({ id, Service, Ferie, Nom, Grade, Tel_direct, Tel_TPH, Debut, Fin, Affiche_des, Tri }) =>
    ({ id, Service, Ferie, Nom, Grade, Tel_direct, Tel_TPH, Debut, Fin, Affiche_des, Tri }));
tables.Services_permanence = tables.Services_permanence
  .filter(s => !String(s.Support ?? "").startsWith("Papier"))
  .map(({ id, Ordre, Service, Remplace_ferie }) => ({ id, Ordre, Service, Remplace_ferie }));
console.log("Lecture Grist : OK (" + TABLES.length + " tables)");

const ancienne = await publicationActuelle();
const inchange = ancienne && JSON.stringify(ancienne.tables) === JSON.stringify(tables);
const recente = ancienne && Date.now() - Date.parse(ancienne.genere) < RAFRAICHIR_MIN * 60e3;
if (inchange && recente && !FORCE) {
  console.log("Aucun changement : pas de republication.");
  sortie("deployer", "false");
  process.exit(0);
}

const sel = crypto.getRandomValues(new Uint8Array(16));
const iv = crypto.getRandomValues(new Uint8Array(12));
const clair = new TextEncoder().encode(JSON.stringify({ genere: new Date().toISOString(), tables }));
const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cle(sel), clair));
fs.writeFileSync("site/data.enc.json", JSON.stringify({ v: 1, iter: ITER, salt: b64(sel), iv: b64(iv), ct: b64(ct) }));
console.log(inchange ? "Republication horaire." : "Données modifiées : publication.");
sortie("deployer", "true");
