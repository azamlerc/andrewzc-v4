// Compare each system's size with the station count in its own Wikipedia article.
//
// Metros are compared with the Stations column of Wikipedia's List of metro
// systems, which counts each station name on the map once (interchanges once,
// like the London Underground). Rows are matched to entities by the article
// in the entity's `link`, after following redirects. Other lists are compared
// with the infobox of the article in each entity's `link` (any language).
// Lists the systems whose figure differs from `size`. It also writes a draft
// counts.json for `counts update` with every difference; decreases carry a
// "decrease" reason so they are explicit. Review the draft before applying:
// infoboxes sometimes list planned stations or a wider network first. Read-only.
//
// Usage: node andrewzc.js counts check <metros|light-rail|trams> [--out <dir>]
import { writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { JSDOM } from "jsdom";
import { fetchEntities } from "../database.js";
import { LISTS } from "./counts-update.js";

const LABEL = /^(number of )?(stations|stops)$|^nombre (de |d['’])(stations|arrêts)$|^(anzahl der )?(stationen|haltestellen|bahnhöfe)$|^(número de )?(estaciones|paradas)$|^(numero di )?(stazioni|fermate)$/i;
const AGENT = "andrewzc-v4 station counts (https://andrewzc.net)";

export function infoboxCounts(html) {
  const { document } = new JSDOM(html).window;
  for (const sup of document.querySelectorAll("sup.reference, style")) sup.remove();
  for (const br of document.querySelectorAll("table.infobox br")) br.replaceWith(" | ");
  return [...document.querySelectorAll("table.infobox tr")]
    .filter(tr => LABEL.test(tr.querySelector("th")?.textContent.trim() ?? ""))
    .map(tr => tr.querySelector("td")?.textContent.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

// The first number in the infobox is normally the operating total; the rest of
// the text (under construction, alternative counting) goes into the note.
export function firstNumber(text) {
  const match = text?.match(/\d[\d,]*/);
  return match ? Number(match[0].replaceAll(",", "")) : null;
}

export function compare(entity, raw) {
  const found = firstNumber(raw);
  if (found == null) return "missing";
  if (found === entity.size) return "same";
  return found > (entity.size ?? 0) ? "higher" : "lower";
}

export function metroTable(html) {
  const { document } = new JSDOM(html).window;
  const table = document.querySelector("table.wikitable");
  const spans = {}, rows = [];
  for (const tr of [...table.rows].slice(1)) {
    const cells = [...tr.cells], row = [];
    for (let col = 0; col < 8; col++) {
      if (spans[col]?.n > 0) { row[col] = spans[col].cell; spans[col].n--; continue; }
      const cell = cells.shift();
      if (!cell) break;
      row[col] = cell;
      if (cell.rowSpan > 1) spans[col] = { n: cell.rowSpan - 1, cell };
    }
    const href = row[0]?.querySelector("a")?.getAttribute("href") ?? "";
    const stations = firstNumber(row[5]?.textContent.replace(/\[[^\]]*\]/g, ""));
    if (href.startsWith("/wiki/") && stations) rows.push({ title: decodeURIComponent(href.slice(6)).replaceAll("_", " "), stations });
  }
  return rows;
}

async function wiki(params) {
  const url = `https://en.wikipedia.org/w/api.php?format=json&${new URLSearchParams(params)}`;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { headers: { "User-Agent": AGENT } });
    if (response.ok) return response.json();
    if (attempt === 4 || (response.status !== 429 && response.status < 500)) throw new Error(`${response.status} for ${url}`);
    await new Promise(done => setTimeout(done, 2000 * 2 ** attempt));
  }
}

async function canonical(titles) {
  const out = {};
  for (let i = 0; i < titles.length; i += 50) {
    const batch = titles.slice(i, i + 50);
    const { query } = await wiki({ action: "query", redirects: 1, titles: batch.join("|") });
    const map = Object.fromEntries([...(query.normalized ?? []), ...(query.redirects ?? [])].map(({ from, to }) => [from, to]));
    for (const title of batch) { let t = title; for (let n = 0; map[t] && n < 5; n++) t = map[t]; out[title] = t; }
  }
  return out;
}

async function metroRows(entities) {
  const json = await wiki({ action: "parse", prop: "text", page: "List of metro systems" });
  const table = metroTable(json.parse.text["*"]);
  const title = e => e.link?.match(/^https:\/\/en\.wikipedia\.org\/wiki\/([^#?]+)/)?.[1];
  const linked = entities.map(e => title(e) && decodeURIComponent(title(e)).replaceAll("_", " "));
  const names = await canonical([...new Set([...linked.filter(Boolean), ...table.map(r => r.title)])]);
  const byTitle = new Map(table.map(row => [names[row.title], row]));
  return entities.map((entity, i) => {
    const row = linked[i] && byTitle.get(names[linked[i]]);
    if (!row) return { entity, raw: "", status: "no-row" };
    const raw = `${row.stations} (${row.title})`;
    return { entity, raw, status: compare(entity, raw) };
  });
}

async function article(link) {
  const match = link?.match(/^https?:\/\/(\w+)\.wikipedia\.org\/wiki\/([^#?]+)/);
  if (!match) return null;
  const url = `https://${match[1]}.wikipedia.org/w/api.php?action=parse&format=json&redirects=1&prop=text&section=0&page=${match[2]}`;
  let response;
  for (let attempt = 0; attempt < 5; attempt++) {
    response = await fetch(url, { headers: { "User-Agent": AGENT } });
    if (response.status !== 429 && response.status < 500) break;
    await new Promise(done => setTimeout(done, 2000 * 2 ** attempt));
  }
  if (!response.ok) throw new Error(`${response.status} for ${link}`);
  const json = await response.json();
  if (json.error) throw new Error(`${json.error.info} for ${link}`);
  return json.parse.text["*"];
}

export async function run(args) {
  const [list, ...rest] = args;
  if (!LISTS[list]) throw new Error("Usage: andrewzc counts check <metros|light-rail|trams> [--out <dir>]");
  const outIndex = rest.indexOf("--out");
  const out = resolve(outIndex >= 0 ? rest[outIndex + 1] : "output/station-counts");
  const entities = await fetchEntities({ list }, { sort: { size: -1 } });
  const queue = list === "metros" ? [] : [...entities];
  const rows = list === "metros" ? await metroRows(entities) : [];
  const source = entity => (list === "metros" ? "https://en.wikipedia.org/wiki/List_of_metro_systems" : entity.link);
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let entity; (entity = queue.shift());) {
      try {
        const html = await article(entity.link);
        const raw = html ? infoboxCounts(html).join(" / ") : "";
        rows.push({ entity, raw, status: html ? compare(entity, raw) : "no-link" });
      } catch (error) {
        rows.push({ entity, raw: error.message, status: "error" });
      }
    }
  }));
  rows.sort((a, b) => (b.entity.size ?? 0) - (a.entity.size ?? 0));

  const draft = Object.fromEntries(rows.filter(row => row.status === "higher" || row.status === "lower").map(({ entity, raw, status }) => [
    entity.key, { size: firstNumber(raw), source: source(entity), note: `${list === "metros" ? "Summary table" : "Infobox"}: ${raw}`,
      ...(status === "lower" && { decrease: list === "metros" ? "Summary table count: each station name on the map counted once" : "Matches the system's Wikipedia page" }) },
  ]));
  const table = ["| Key | Size | Article | Status |", "| --- | ---: | --- | --- |",
    ...rows.filter(row => row.status !== "same").map(({ entity, raw, status }) =>
      `| ${entity.key} | ${entity.size ?? "—"} | ${raw.replaceAll("|", "\\|") || "—"} | ${status} |`)];
  await mkdir(out, { recursive: true });
  await writeFile(join(out, `${list}-check.md`), table.join("\n") + "\n");
  await writeFile(join(out, `${list}-draft.json`), JSON.stringify(draft, null, 2) + "\n");
  const tally = rows.reduce((t, row) => ({ ...t, [row.status]: (t[row.status] || 0) + 1 }), {});
  console.log(`${list}: ${JSON.stringify(tally)}. Wrote ${join(out, `${list}-check.md`)} and ${list}-draft.json`);
}
