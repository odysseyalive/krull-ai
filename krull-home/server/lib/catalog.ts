/**
 * Parse the bash CATALOG arrays out of scripts/download-*.sh and merge them
 * into a normalized JSON catalog. The bash script remains the source of
 * truth — this parser runs at server startup and on every /api/library
 * request, so any change to the scripts is picked up immediately.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { readAria2Done } from "./downloadState.js";

export type PackageKind = "knowledge" | "wikipedia" | "maps";

export interface CatalogPackage {
  kind: PackageKind;
  key: string;
  name: string;
  description: string;
  size: string;
  /** Filename on disk relative to its target directory */
  file: string;
  /** Target directory under repo root, e.g. "zim" or "data/tiles" */
  targetDir: string;
  /** Optional category tag for grouping in the UI */
  category?: string;
  installed?: boolean;
  installedSizeBytes?: number;
  /** If a file exists on disk but failed format/integrity inspection */
  corrupt?: "html" | "magic" | "truncated" | "unreadable" | string;
  /** Bytes currently on disk when the file is corrupt (esp. truncated)
   *  so the UI can compute a "Resume (X%)" label against the expected
   *  catalog size without having to stat the file itself. */
  partialBytes?: number;
  /** Set for an entry Krull builds by crawling a website (the CRAWL list in
   *  scripts/download-knowledge.sh) instead of downloading a Kiwix file. */
  crawl?: CrawlSpec;
  /** The catalog's own file name, when `file` names a newer edition found on disk. */
  pinnedFile?: string;
}

export type Crawler = "zimit" | "e2e";

export interface CrawlSpec {
  crawler: Crawler;
  /** Where the crawl starts; also the ZIM's main page. */
  seed: string;
  /** URL prefix the crawl never leaves (same scheme, host and path prefix). */
  scope: string;
  /** Page limit. */
  limit: number;
  /** zimit only: page URLs matching this regex are skipped. */
  exclude?: string;
  /** zimit only: a sitemap whose pages are queued too. */
  sitemap?: string;
  /** e2e only: a saved e2e-proof-mcp login session, named crawl-<...>. */
  session?: string;
}

export interface CatalogBundle {
  kind: PackageKind;
  key: string;
  name: string;
  description: string;
  size: string;
  members: string[];
}

export interface Catalog {
  packages: CatalogPackage[];
  bundles: CatalogBundle[];
}

const SCRIPTS = {
  knowledge: "scripts/download-knowledge.sh",
  wikipedia: "scripts/download-wikipedia.sh",
  maps: "scripts/download-maps.sh",
} as const;

/**
 * Extract a bash array body by name. Returns the contents between
 * `NAME=(` and the matching `)`. Lines starting with # inside are
 * preserved so the caller can use them as group separators.
 */
function extractArray(text: string, name: string): string[] {
  const re = new RegExp(`^${name}=\\(\\s*$`, "m");
  const m = re.exec(text);
  if (!m) return [];
  const start = m.index + m[0].length;
  const rest = text.slice(start);
  const endRe = /^\s*\)\s*$/m;
  const end = endRe.exec(rest);
  if (!end) return [];
  return rest
    .slice(0, end.index)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function unquote(s: string): string {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1);
  }
  return s;
}

function parseKnowledge(text: string): {
  packages: CatalogPackage[];
  bundles: CatalogBundle[];
} {
  const packages: CatalogPackage[] = [];
  const lines = extractArray(text, "CATALOG");
  let category = "";
  for (const line of lines) {
    if (line.startsWith("#")) {
      category = line.replace(/^#+\s*/, "").trim();
      continue;
    }
    const raw = unquote(line);
    const parts = raw.split("|");
    if (parts.length < 4) continue;
    const [key, file, description, size] = parts;
    packages.push({
      kind: "knowledge",
      key,
      name: prettyName(key),
      description,
      size,
      file: path.basename(file),
      targetDir: "zim",
      category: category || undefined,
    });
  }

  packages.push(...parseCrawl(text));

  const bundles: CatalogBundle[] = [];
  const bundleSizes: Record<string, string> = {
    "dev-essentials": "~13 MB",
    "web-dev": "~31 MB",
    "krull-stack": "~22 MB",
    "data-science": "~70 MB",
    "programming-languages": "~77 MB",
    "ai-ml": "~2.5 GB",
    "devops-infra": "~94 MB",
    sysadmin: "~5.5 GB",
    community: "~5 GB",
    "survival-essentials": "~1.9 GB",
    "cooking-essentials": "~360 MB",
    "gutenberg-essentials": "~65 GB",
    "gutenberg-stem": "~22 GB",
    "gutenberg-all-english": "~212 GB",
    "world-religions": "~8.7 GB",
    // Oxford University graduate-subject bundles (Humanities division)
    "oxford-anthropology": "~24 GB",
    "oxford-archaeology": "~8.4 GB",
    "oxford-history-of-art": "~37 GB",
    "oxford-asian-middle-eastern-studies": "~39 GB",
    "oxford-classics": "~38 GB",
    "oxford-english-language-literature": "~37 GB",
    "oxford-history": "~54 GB",
    "oxford-law": "~2.5 GB",
    "oxford-linguistics": "~8.9 GB",
    "oxford-medieval-modern-languages": "~10.2 GB",
    "oxford-music": "~15 GB",
    "oxford-philosophy": "~8.5 GB",
    "oxford-theology-religion": "~8.1 GB",
    "oxford-fine-art": "~37 GB",
    // Oxford University graduate-subject bundles (Mathematical, Physical and Life Sciences)
    "oxford-biology": "~14.8 GB",
    "oxford-chemistry": "~14.5 GB",
    "oxford-computer-science": "~76 GB",
    "oxford-earth-sciences": "~12.2 GB",
    "oxford-engineering": "~11 GB",
    "oxford-materials": "~12.1 GB",
    "oxford-mathematics": "~20 GB",
    "oxford-physics": "~14.5 GB",
    "oxford-statistics": "~1.7 GB",
    // Oxford University graduate-subject bundles (Medical Sciences)
    "oxford-clinical-medicine": "~3.7 GB",
    "oxford-clinical-neurosciences": "~8 GB",
    "oxford-medicine": "~3.8 GB",
    "oxford-neuroscience": "~5 GB",
    // Oxford University graduate-subject bundles (Social Sciences)
    "oxford-economics": "~14 GB",
    "oxford-education": "~8.2 GB",
    "oxford-geography-environment": "~18.6 GB",
    "oxford-global-area-studies": "~39 GB",
    "oxford-government": "~7.9 GB",
    "oxford-international-development": "~11.7 GB",
    "oxford-politics-international-relations": "~9.7 GB",
    "oxford-social-policy-intervention": "~11.7 GB",
    "oxford-sociology": "~9.8 GB",
  };
  const bundleDescs: Record<string, string> = {
    "dev-essentials": "Core developer docs",
    "web-dev": "Web development stack",
    "krull-stack": "Everything this repo actually uses",
    "data-science": "Data science & ML",
    "programming-languages":
      "DevDocs references for C, C++, Java, Kotlin, Dart, Ruby, Haskell, Lua, Perl, R, Julia, Scala, Elixir, Erlang, Zig, Rust, Go and Python",
    "ai-ml":
      "PyTorch, TensorFlow, NumPy, pandas, scikit-learn, Matplotlib and Polars docs, the AI, Data Science, GenAI and Cross Validated Stack Exchanges, and the Wikipedia computing subset",
    "devops-infra":
      "Docker, Kubernetes, kubectl, Terraform, OpenTofu, Ansible, Nginx and HAProxy docs plus DevOps Stack Exchange",
    sysadmin: "System administration",
    community: "Developer Q&A",
    "survival-essentials": "Survival, navigation, medicine, self-sufficiency",
    "cooking-essentials": "Cooking knowledge & recipes",
    "gutenberg-essentials": "Classic literature & reference",
    "gutenberg-stem": "Science, technology, medicine",
    "gutenberg-all-english":
      "All 18 Library of Congress categories as resumable pieces (equivalent to the 206 GB monolith, split by subject)",
    "world-religions":
      "Gutenberg LoC B (includes KJV, Douay-Rheims and World English Bibles plus Augustine, Aquinas and other theology classics), Stack Exchange Q&A for Christianity/Islam/Judaism/Hinduism/Buddhism, and TED talks on comparative religion, Christianity and Islam",
    // Oxford University graduate-subject bundles (Humanities division)
    "oxford-anthropology":
      "Cultural, archaeological, linguistic & psychological anthropology (four-field model)",
    "oxford-archaeology":
      "Field methodology talks plus LoC G primary texts for excavation history and theory",
    "oxford-history-of-art":
      "Gutenberg LoC N — the canonical art history and criticism collection",
    "oxford-asian-middle-eastern-studies":
      "Regional TED collections, Gutenberg LoC D (world history including Asia/Middle East), and LoC PL (Eastern languages/literatures)",
    "oxford-classics":
      "Gutenberg LoC PA (Greek and Latin language and literature), Latin Stack Exchange, and LoC D for ancient world history",
    "oxford-english-language-literature":
      "Gutenberg LoC PR (British) + PS (American) + PN (general/drama/criticism) plus Literature Stack Exchange for close-reading Q&A",
    "oxford-history":
      "Gutenberg LoC D (world), E (US), C (auxiliary historical sciences), Wikipedia history subset, plus History and History-of-Science Stack Exchanges",
    "oxford-law":
      "Gutenberg LoC K (jurisprudence and legal history) plus Law Stack Exchange for doctrinal Q&A",
    "oxford-linguistics":
      "Linguistics Stack Exchange, Wiktionary (full lexicographic reference), Latin SE for historical philology, and Gutenberg LoC PA",
    "oxford-medieval-modern-languages":
      "Gutenberg LoC PQ (French/Italian/Spanish/Portuguese), PT (Germanic/Scandinavian), and PC (Romance philology)",
    "oxford-music":
      "Gutenberg LoC M (musicology), Mutopia Project (2100+ free classical scores), Open Music Theory textbook, Music SE, and TED music talks",
    "oxford-philosophy":
      "Gutenberg LoC B (philosophy/psychology/religion canon), Internet Encyclopedia of Philosophy (peer-reviewed), Philosophy SE, and TED philosophy/ethics",
    "oxford-theology-religion":
      "Gutenberg LoC B (religion and philosophy) plus comparative-religion Stack Exchanges (Buddhism, Hinduism, Judaism) and TED religion talks",
    "oxford-fine-art":
      "Gutenberg LoC N — canonical art, criticism and practice texts",
    // Oxford University graduate-subject bundles (Mathematical, Physical and Life Sciences)
    "oxford-biology":
      "LibreTexts Biology, Biology Stack Exchange, Wikipedia molecular/cell biology subset, and Gutenberg science canon",
    "oxford-chemistry":
      "LibreTexts Chemistry, Chemistry Stack Exchange, Wikipedia chemistry subset, and Gutenberg science canon",
    "oxford-computer-science":
      "Jeff Erickson's Algorithms textbook, CS and Theoretical CS Stack Exchanges, and the full Stack Overflow archive",
    "oxford-earth-sciences":
      "Earth Science Stack Exchange plus Gutenberg LoC G (physical geography) and science canon",
    "oxford-engineering":
      "LibreTexts Engineering, Engineering and Electronics Stack Exchanges, and Gutenberg technology canon (LoC T)",
    "oxford-materials":
      "Matter Modeling Stack Exchange (computational materials science) plus technology and science canon",
    "oxford-mathematics":
      "Math Stack Exchange (6.9 GB canonical community), LibreTexts Mathematics, PlanetMath encyclopedia, Wikipedia math subset, and Gutenberg science",
    "oxford-physics":
      "LibreTexts Physics, Physics Stack Exchange, Wikipedia physics subset, and Gutenberg science canon",
    "oxford-statistics":
      "Cross Validated (stats.stackexchange), LibreTexts Statistics, and Learning Statistics with R",
    // Oxford University graduate-subject bundles (Medical Sciences; Clinical Psychology has no Kiwix coverage)
    "oxford-clinical-medicine":
      "LibreTexts Medicine, Medical Sciences SE, Surviving Residency guides, plus field and military medicine",
    "oxford-clinical-neurosciences":
      "TED Brain collection, Psychology/Neuroscience SE, LibreTexts Medicine neurology, and Gutenberg medicine",
    "oxford-medicine":
      "LibreTexts Medicine, Libre Pathology, Medical Sciences SE, Surviving Residency, and historical/field medicine",
    "oxford-neuroscience":
      "TED Brain, Psychology/Neuroscience SE, and LibreTexts Medicine neuroanatomy/neurology chapters",
    // Oxford University graduate-subject bundles (Social Sciences)
    "oxford-economics":
      "Gutenberg LoC H (social sciences), Economics SE, TED Economics and Behavioral Economics",
    "oxford-education":
      "Gutenberg LoC L (education), TED Education, Academia SE, and LibreTexts K-12",
    "oxford-geography-environment":
      "Gutenberg LoC G, Wikipedia geography, Encyclopedia of the Environment, TED Environment, and Wikivoyage",
    "oxford-global-area-studies":
      "Regional TED collections (Asia, Middle East), Gutenberg LoC D (world history), and LoC PL (Eastern languages)",
    "oxford-government":
      "Gutenberg LoC J (political science), TED Government, and Politics SE",
    "oxford-international-development":
      "TED International Development, CD3WD sustainable-development archive, Gutenberg LoC H, and Appropedia",
    "oxford-politics-international-relations":
      "Gutenberg LoC J, TED Politics and International Relations, and Politics SE",
    "oxford-social-policy-intervention":
      "TED Public Health, Gutenberg LoC H, and Appropedia for evidence-based intervention work",
    "oxford-sociology":
      "Gutenberg LoC H (sociology canon), TED Sociology, and Wikipedia sociology subset",
  };
  const caseRe = /(\S[\S-]*)\)\s*\n\s*echo\s+"([^"]+)"\s*;;/g;
  let caseMatch: RegExpExecArray | null;
  while ((caseMatch = caseRe.exec(text)) !== null) {
    const [, name, members] = caseMatch;
    if (name === "*") continue;
    if (!bundleSizes[name]) continue;
    bundles.push({
      kind: "knowledge",
      key: name,
      name: prettyName(name),
      description: bundleDescs[name] ?? "",
      size: bundleSizes[name] ?? "",
      members: members.trim().split(/\s+/),
    });
  }

  return { packages, bundles };
}

/** Default page limits per crawler (see the CRAWL comment in the script). */
const CRAWL_LIMITS: Record<Crawler, number> = { zimit: 5000, e2e: 200 };
const CRAWL_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * The scope a crawl stays in when an entry names none: the seed's folder
 * (https://site/docs/ for https://site/docs/intro, the whole host for
 * https://site/).
 */
export function defaultScope(seed: URL): string {
  const dir = seed.pathname.endsWith("/") ? seed.pathname : seed.pathname.replace(/[^/]*$/, "");
  return `${seed.protocol}//${seed.host}${dir || "/"}`;
}

/**
 * Parse the CRAWL list: KEY|SEED_URL|DESCRIPTION|SIZE|CRAWLER|OPTIONS. A
 * malformed entry (bad key, non-http seed, a scope that is not under the
 * seed's host, an unknown crawler or session name) is skipped with a log
 * line rather than offered: these values end up as a container's arguments.
 */
function parseCrawl(text: string): CatalogPackage[] {
  const out: CatalogPackage[] = [];
  let category = "";
  for (const line of extractArray(text, "CRAWL")) {
    if (line.startsWith("#")) {
      category = line.replace(/^#+\s*/, "").trim();
      continue;
    }
    const parts = unquote(line).split("|");
    if (parts.length < 4) continue;
    const [key, seedStr, description, size, crawlerStr = ""] = parts;
    // OPTIONS is the last field and may hold "|" itself (a regex alternation).
    const optStr = parts.slice(5).join("|");
    const skip = (why: string) => console.log(`[krull-home] catalog: skipped crawl entry ${key}: ${why}`);
    if (!CRAWL_KEY.test(key)) { skip("the key must be lowercase letters, digits and dashes"); continue; }
    let seed: URL;
    try {
      seed = new URL(seedStr);
    } catch {
      skip("the seed is not a URL"); continue;
    }
    if (seed.protocol !== "http:" && seed.protocol !== "https:") { skip("the seed must be http(s)"); continue; }
    const crawler = (crawlerStr.trim() || "zimit") as Crawler;
    if (crawler !== "zimit" && crawler !== "e2e") { skip(`unknown crawler ${crawlerStr}`); continue; }
    const opts: Record<string, string> = {};
    for (const tok of optStr.trim().split(/\s+/).filter(Boolean)) {
      const eq = tok.indexOf("=");
      if (eq > 0) opts[tok.slice(0, eq)] = tok.slice(eq + 1);
    }
    let scope = defaultScope(seed);
    if (opts.scope) {
      let s: URL;
      try {
        s = new URL(opts.scope);
      } catch {
        skip("scope is not a URL"); continue;
      }
      if (s.protocol !== seed.protocol || s.host !== seed.host) { skip("scope must be on the seed's host"); continue; }
      scope = s.toString();
    }
    if (!seed.toString().startsWith(scope)) { skip("the seed is outside its scope"); continue; }
    const limit = opts.limit ? parseInt(opts.limit, 10) : CRAWL_LIMITS[crawler];
    if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) { skip("limit must be 1..100000"); continue; }
    const spec: CrawlSpec = { crawler, seed: seed.toString(), scope, limit };
    if (opts.exclude) {
      try {
        new RegExp(opts.exclude);
      } catch {
        skip("exclude is not a regex"); continue;
      }
      spec.exclude = opts.exclude;
    }
    if (opts.sitemap) {
      let sm: URL;
      try {
        sm = new URL(opts.sitemap);
      } catch {
        skip("sitemap is not a URL"); continue;
      }
      if (sm.host !== seed.host) { skip("sitemap must be on the seed's host"); continue; }
      spec.sitemap = sm.toString();
    }
    if (opts.session) {
      if (!/^crawl-[A-Za-z0-9_-]{1,60}$/.test(opts.session)) { skip("session must be named crawl-<letters, digits, _ ->"); continue; }
      if (crawler !== "e2e") { skip("session is for the e2e crawler"); continue; }
      spec.session = opts.session;
    }
    const name = opts.name ? opts.name.replace(/_/g, " ").slice(0, 60) : prettyName(key);
    out.push({
      kind: "knowledge",
      key,
      name,
      description,
      size,
      // Replaced by the newest built edition on disk in loadCatalog.
      file: `${key}.zim`,
      targetDir: "zim",
      category: category || "Built from websites",
      crawl: spec,
    });
  }
  return out;
}

/**
 * A dated Kiwix file name, <base>_<YYYY-MM>.zim, split into its book and
 * its edition. Null for any other name.
 */
export function zimEdition(file: string): { base: string; date: string } | null {
  const m = /^(.+)_(\d{4}-\d{2})\.zim$/.exec(file);
  return m ? { base: m[1], date: m[2] } : null;
}

/**
 * Whether `file` (a name in the package's target folder) is this package,
 * by the same rules loadCatalog uses to call a package installed: a crawl
 * entry's dated edition, a map region's <key>.pmtiles, or a Kiwix book's
 * file of the same base with any edition date. `older` is set when that
 * edition predates the catalog pin, which loadCatalog does not count as
 * installed (the page offers the newer one).
 */
export function fileIsPackage(pkg: CatalogPackage, file: string): { older: boolean } | null {
  if (pkg.crawl) return crawlEditionRe(pkg.key).test(file) ? { older: false } : null;
  if (pkg.kind === "maps") return file === `${pkg.key}.pmtiles` ? { older: false } : null;
  const pinned = pkg.pinnedFile ?? pkg.file;
  if (file === pinned) return { older: false };
  const pin = zimEdition(pinned);
  const ed = zimEdition(file);
  if (!pin || !ed || ed.base !== pin.base) return null;
  return { older: ed.date < pin.date };
}

/** zim/<key>_<YYYY-MM-DD>.zim: a crawl entry's built editions. */
export function crawlEditionRe(key: string): RegExp {
  return new RegExp(`^${key}_(\\d{4}-\\d{2}-\\d{2})\\.zim$`);
}

function parseWikipedia(text: string): CatalogPackage[] {
  const out: CatalogPackage[] = [];
  const re = /^\s*(mini|nopic|medicine|full)\)\s*$([\s\S]*?);;/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const [, key, body] = m;
    const fileMatch = /FILE="([^"]+)"/.exec(body);
    const descMatch = /DESC="([^"]+)"/.exec(body);
    if (!fileMatch || !descMatch) continue;
    const desc = descMatch[1];
    // Pull any "~5 MB"-style size token from anywhere in the description.
    const sizeMatch = /(~?\s*[\d.]+\s*[KMGT]?B)\b/.exec(desc);
    out.push({
      kind: "wikipedia",
      key,
      name: prettyWikipediaName(key),
      description: desc.replace(/\s*\([^)]*\)\s*$/, "").trim(),
      size: sizeMatch?.[1].trim() ?? "",
      file: fileMatch[1],
      targetDir: "zim",
    });
  }
  return out;
}

/**
 * Parse a map-region bbox field from the catalog entry. Returns null
 * for entries like "planet" that have an empty bbox — those skip the
 * auto-detect logic in the bash script.
 */
function parseBbox(
  bboxStr: string | undefined,
): [number, number, number, number] | null {
  if (!bboxStr) return null;
  const parts = bboxStr.split(",").map((s) => parseFloat(s));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts as [number, number, number, number];
}

/** Standard two-axis-aligned-bounding-box overlap test. */
function bboxesOverlap(
  a: [number, number, number, number],
  b: [number, number, number, number],
): boolean {
  const [aW, aS, aE, aN] = a;
  const [bW, bS, bE, bN] = b;
  return aW < bE && aE > bW && aS < bN && aN > bS;
}

/**
 * Parse chart size fields like "596" (MB), "~5 GB", "~100 MB", "~800 MB".
 * Returns the size in megabytes. Returns 0 for unparseable input.
 */
function parseSizeToMb(s: string | undefined): number {
  if (!s) return 0;
  const m = /([\d.]+)\s*(KB|MB|GB|TB|B)?/i.exec(s);
  if (!m) return 0;
  const value = parseFloat(m[1]);
  if (!Number.isFinite(value)) return 0;
  const unit = (m[2] ?? "MB").toUpperCase();
  switch (unit) {
    case "KB":
      return value / 1024;
    case "MB":
      return value;
    case "GB":
      return value * 1024;
    case "TB":
      return value * 1024 * 1024;
    default:
      return value;
  }
}

/** Format a megabyte number as a short human-readable size string. */
function formatMb(mb: number): string {
  if (mb >= 1024) {
    const gb = mb / 1024;
    return gb >= 10 ? `~${Math.round(gb)} GB` : `~${gb.toFixed(1)} GB`;
  }
  if (mb >= 10) return `~${Math.round(mb)} MB`;
  return `~${mb.toFixed(1)} MB`;
}

interface ChartSection {
  id: string;
  sizeMb: number;
  bbox: [number, number, number, number];
}

/**
 * Parse a bbox-keyed bash array like NCDS_SECTIONS or FAA_SECTIONS.
 * Line format:  "id|description|size_mb|west,south,east,north"
 */
function parseChartSections(text: string, arrayName: string): ChartSection[] {
  const out: ChartSection[] = [];
  const lines = extractArray(text, arrayName);
  for (const line of lines) {
    if (line.startsWith("#")) continue;
    const raw = unquote(line);
    const parts = raw.split("|");
    if (parts.length < 4) continue;
    const [id, , sizeStr, bboxStr] = parts;
    const bbox = parseBbox(bboxStr);
    if (!bbox) continue;
    const sizeMb = parseSizeToMb(sizeStr);
    out.push({ id, sizeMb, bbox });
  }
  return out;
}

/**
 * Global terrain PMTiles downloaded by the default path for every
 * region. The bash script hardcodes this as "z0-9, ~700 MB" — see
 * download_terrain() in scripts/download-maps.sh.
 */
const GLOBAL_TERRAIN_MB = 700;

function parseMaps(text: string): CatalogPackage[] {
  // Parse auxiliary arrays first so we can compute overlap totals per region.
  const ncdsSections = parseChartSections(text, "NCDS_SECTIONS");
  const faaSections = parseChartSections(text, "FAA_SECTIONS");

  const out: CatalogPackage[] = [];
  const lines = extractArray(text, "CATALOG");
  for (const line of lines) {
    if (line.startsWith("#")) continue;
    const raw = unquote(line);
    const parts = raw.split("|");
    if (parts.length < 3) continue;
    const [key, description, sizeStr, bboxStr] = parts;

    const baseMb = parseSizeToMb(sizeStr);
    const bbox = parseBbox(bboxStr);

    // Replicate the bash script's default download path:
    //   base OSM tiles + global terrain + auto-detected nautical + aero.
    // Regions with an empty bbox (like "planet") skip the nautical and
    // aero auto-detection — matches the `if [ -n "$REGION_BBOX" ]`
    // guard in the script.
    let nauticalMb = 0;
    let aeroMb = 0;
    if (bbox) {
      nauticalMb = ncdsSections
        .filter((s) => bboxesOverlap(bbox, s.bbox))
        .reduce((sum, s) => sum + s.sizeMb, 0);
      aeroMb = faaSections
        .filter((s) => bboxesOverlap(bbox, s.bbox))
        .reduce((sum, s) => sum + s.sizeMb, 0);
    }

    const totalMb = baseMb + GLOBAL_TERRAIN_MB + nauticalMb + aeroMb;

    // Build a human-readable description that shows the breakdown so
    // the user knows what they're actually getting.
    const breakdown: string[] = [];
    if (baseMb > 0) breakdown.push(`${formatMb(baseMb)} base`);
    breakdown.push(`${formatMb(GLOBAL_TERRAIN_MB)} terrain`);
    if (nauticalMb > 0) breakdown.push(`${formatMb(nauticalMb)} nautical`);
    if (aeroMb > 0) breakdown.push(`${formatMb(aeroMb)} aero`);

    out.push({
      kind: "maps",
      key,
      name: description,
      description: `Offline maps for ${description}. Includes ${breakdown.join(" + ")}.`,
      size: formatMb(totalMb),
      file: `${key}.pmtiles`,
      targetDir: "data/tiles",
      category: "Base regions",
    });
  }
  return out;
}

/**
 * The extra map files scripts/download-maps.sh puts beside a region's
 * <key>.pmtiles in data/tiles: global and per-region terrain, and the
 * nautical and aero chart sections. Their names, for recognising them in
 * a backup: null when `file` is none of them.
 */
export async function mapExtraFor(repo: string, file: string): Promise<string | null> {
  if (file === "terrain-global.pmtiles") return "Global terrain";
  const text = await fs.readFile(path.join(repo, SCRIPTS.maps), "utf8");
  let m = /^terrain-(.+)\.pmtiles$/.exec(file);
  if (m) {
    const region = parseMaps(text).find((p) => p.key === m![1]);
    return region ? `Terrain for ${region.name}` : null;
  }
  m = /^(nautical|aero)-(.+)\.mbtiles$/.exec(file);
  if (m) {
    const sections = parseChartSections(text, m[1] === "nautical" ? "NCDS_SECTIONS" : "FAA_SECTIONS");
    if (sections.some((s) => s.id === m![2])) return `${m[1] === "nautical" ? "Nautical" : "Aero"} chart ${m[2]}`;
  }
  return null;
}

function prettyName(key: string): string {
  // TED keeps its all-caps brand when we strip the prefix. Handled
  // before the generic title-caser runs so "TED" doesn't become "Ted".
  if (key.startsWith("ted-")) {
    const rest = key
      .slice(4)
      .replace(/-/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
    return `TED — ${rest}`;
  }
  return key
    .replace(/^devdocs-/, "")
    .replace(/^stackexchange-/, "Stack Exchange — ")
    .replace(/^gutenberg-?/, "Gutenberg — ")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function prettyWikipediaName(key: string): string {
  switch (key) {
    case "mini":
      return "Wikipedia Mini";
    case "nopic":
      return "Wikipedia (no images)";
    case "medicine":
      return "Wikipedia Medicine";
    case "full":
      return "Wikipedia Full (with images)";
    default:
      return `Wikipedia ${key}`;
  }
}

/**
 * Inspect a downloaded file and return whether it's the kind of file
 * the catalog says it should be.
 *
 * For ZIM files (knowledge / wikipedia) we check both magic bytes AND
 * truncation. The ZIM header at offset 72 holds a uint64 pointing at
 * the file's trailing 16-byte MD5 checksum; if the file is shorter
 * than checksumPos + 16, the download was interrupted.
 *
 * Returns:
 *   { ok: true, sizeBytes }                — looks valid
 *   { ok: false, reason: "missing" }       — file isn't there
 *   { ok: false, reason: "html" }          — got an HTML error page
 *   { ok: false, reason: "magic" }         — wrong file format
 *   { ok: false, reason: "truncated" }     — partial download
 */
export async function inspectPackageFile(
  filePath: string,
  kind: PackageKind,
): Promise<
  | { ok: true; sizeBytes: number }
  | { ok: false; reason: string; sizeBytes?: number }
> {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return { ok: false, reason: "missing" };
  }

  // aria2c is still on it (download-log.sh): the file may be full size
  // with holes, so it is partial whatever its header says.
  const aria2Done = await readAria2Done(filePath);
  if (aria2Done !== null) {
    return { ok: false, reason: "truncated", sizeBytes: aria2Done };
  }

  let fh;
  try {
    fh = await fs.open(filePath, "r");
  } catch {
    return { ok: false, reason: "unreadable", sizeBytes: stat.size };
  }
  try {
    const head = Buffer.alloc(80);
    const { bytesRead } = await fh.read(head, 0, 80, 0);
    if (bytesRead < 4) {
      return { ok: false, reason: "truncated", sizeBytes: stat.size };
    }

    // HTML 404 pages from a stale mirror look like text starting with
    // "<!DOCTYPE" or "<html" — reject those before any format checks.
    const headStr = head.slice(0, Math.min(bytesRead, 16)).toString("utf8");
    if (/^\s*<(?:!doctype|html)/i.test(headStr)) {
      return { ok: false, reason: "html", sizeBytes: stat.size };
    }

    if (kind === "knowledge" || kind === "wikipedia") {
      // ZIM magic: 5A 49 4D 04
      if (
        head[0] !== 0x5a ||
        head[1] !== 0x49 ||
        head[2] !== 0x4d ||
        head[3] !== 0x04
      ) {
        return { ok: false, reason: "magic", sizeBytes: stat.size };
      }
      if (bytesRead >= 80) {
        // ZIM header offset 72: uint64 little-endian, position of the
        // trailing MD5 checksum block (16 bytes).
        const checksumPos = Number(head.readBigUInt64LE(72));
        if (stat.size < checksumPos + 16) {
          return { ok: false, reason: "truncated", sizeBytes: stat.size };
        }
      }
    }

    if (kind === "maps") {
      // PMTiles v3 header (127 bytes): 7-byte ASCII "PMTiles" magic,
      // then a u8 spec version, then four (offset, length) u64 LE pairs
      // describing the root directory, JSON metadata, leaf directories,
      // and tile data sections. The file must extend past the end of
      // every section — a truncated download (e.g. the ~128 GB planet
      // aborted mid-stream) will still start with "PMTiles" but be
      // shorter than tile_data_offset + tile_data_length.
      if (
        bytesRead < 7 ||
        head.slice(0, 7).toString("ascii") !== "PMTiles"
      ) {
        return { ok: false, reason: "magic", sizeBytes: stat.size };
      }
      if (bytesRead >= 72) {
        if (head[7] !== 3) {
          // Only v3 is in the wild for protomaps/planetiler output; an
          // unknown version is more likely garbage than a real spec bump.
          return { ok: false, reason: "magic", sizeBytes: stat.size };
        }
        // Four (offset, length) pairs at bytes 8..71.
        let requiredSize = 0n;
        for (let i = 0; i < 4; i++) {
          const off = head.readBigUInt64LE(8 + i * 16);
          const len = head.readBigUInt64LE(16 + i * 16);
          const end = off + len;
          if (end > requiredSize) requiredSize = end;
        }
        if (BigInt(stat.size) < requiredSize) {
          return { ok: false, reason: "truncated", sizeBytes: stat.size };
        }
      }
    }

    return { ok: true, sizeBytes: stat.size };
  } finally {
    await fh.close();
  }
}

export async function loadCatalog(repo: string): Promise<Catalog> {
  const [knowledgeText, wikipediaText, mapsText] = await Promise.all([
    fs.readFile(path.join(repo, SCRIPTS.knowledge), "utf8"),
    fs.readFile(path.join(repo, SCRIPTS.wikipedia), "utf8"),
    fs.readFile(path.join(repo, SCRIPTS.maps), "utf8"),
  ]);

  const knowledge = parseKnowledge(knowledgeText);
  const wikipedia = parseWikipedia(wikipediaText);
  const maps = parseMaps(mapsText);

  const packages = [...knowledge.packages, ...wikipedia, ...maps];

  // The download scripts fall back to the newest dated edition when a
  // pinned ZIM has been rotated off download.kiwix.org (see
  // scripts/lib/kiwix-resolve.sh), so the file on disk can carry a newer
  // date than the catalog pin. Count a same-book file dated at or after
  // the pin as this package; an older edition still shows as not
  // installed so the user can update it.
  const zimFiles: string[] = await fs
    .readdir(path.join(repo, "zim"))
    .catch(() => []);
  for (const pkg of packages) {
    if (pkg.crawl) {
      // A built site: the newest dated edition (a rebuild removes the rest).
      const re = crawlEditionRe(pkg.key);
      const built = zimFiles.filter((f) => re.test(f)).sort();
      if (built.length > 0) pkg.file = built[built.length - 1];
      continue;
    }
    if (pkg.kind === "maps" || zimFiles.includes(pkg.file)) continue;
    const newer = zimFiles.filter((f) => fileIsPackage(pkg, f)?.older === false).sort();
    if (newer.length > 0) {
      pkg.pinnedFile = pkg.file;
      pkg.file = newer[newer.length - 1];
    }
  }

  await Promise.all(
    packages.map(async (pkg) => {
      const full = path.join(repo, pkg.targetDir, pkg.file);
      const result = await inspectPackageFile(full, pkg.kind);
      if (result.ok) {
        pkg.installed = true;
        pkg.installedSizeBytes = result.sizeBytes;
      } else {
        pkg.installed = false;
        // A file that exists on disk but failed inspection is *corrupt*
        // — it's important to surface this distinct state so the UI
        // can offer a re-install instead of pretending nothing's there.
        if (result.reason !== "missing") {
          pkg.corrupt = result.reason;
          if (typeof result.sizeBytes === "number") {
            pkg.partialBytes = result.sizeBytes;
          }
        }
      }
    }),
  );

  return { packages, bundles: knowledge.bundles };
}
