// lintvoice's check in the browser: a port of lintvoice's document.py, engine.py and report.py, with the same
// official rule files, compiled for SaxonJS, and the same XSD files, validated by libxml2 in WebAssembly. Nothing
// leaves the page: the invoice is read from the visitor's computer and checked here.
//
// Two limits keep the page responsive. SaxonJS needs the DOM, so the rules run in the page itself, and their time
// grows faster than the invoice: at most MAX_LINES lines (300 lines take about 1.3 to 2 s on a desktop browser).
// A PDF's streams are inflated by our own stream, stopped at a limit, before pdf.js reads the file, so that a small
// PDF cannot unfold into gigabytes (pdf-guard.mjs). And one text of an XML file is at most MAX_TEXT_BYTES long, the
// limit of the command-line tool's XML reader.
import { decodeXml, UnknownEncoding } from "./xml-text.mjs";
import { validateXML, memoryPages } from "./vendor/index-browser.mjs";
import * as pdfjs from "./vendor/pdf.min.mjs";
import { computation, read } from "./invoice.mjs";
import { MAX_ATTACHMENT_BYTES, MAX_STREAM_BYTES, oversizedStream } from "./pdf-guard.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", import.meta.url).href;

const CII_NS = "urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100";
const RAM = "urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100";
const UBL_INVOICE_NS = "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2";
const UBL_CREDIT_NOTE_NS = "urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2";
const CBC = "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2";
const CAC = "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2";
const SVRL = "http://purl.oclc.org/dsdl/svrl";
const EMBEDDED_NAMES = ["factur-x.xml", "zugferd-invoice.xml", "ZUGFeRD-invoice.xml", "xrechnung.xml"];
const PROFILES = {
  "urn:factur-x.eu:1p0:minimum": "minimum",
  "urn:factur-x.eu:1p0:basicwl": "basicwl",
  "urn:cen.eu:en16931:2017#compliant#urn:factur-x.eu:1p0:basic": "basic",
  "urn:cen.eu:en16931:2017": "en16931",
  "urn:cen.eu:en16931:2017#conformant#urn:factur-x.eu:1p0:extended": "extended",
  "urn:cen.eu:en16931:2017#conformant#urn.cpro.gouv.fr:1p0:extended-ctc-fr": "extended-ctc-fr",
  "urn:ferd:CrossIndustryDocument:invoice:1p0:comfort": "zugferd-comfort",
};
const PROFILE_PREFIXES = {
  "urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung": "xrechnung",
  "urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0": "peppol",
};
const FACTURX_DIRS = { basicwl: "BASICWL", en16931: "EN16931", extended: "EXTENDED" };
const FX_LABEL = { basicwl: "BASIC WL", en16931: "EN 16931", extended: "EXTENDED" };
const NOT_FULL_INVOICE = ["minimum", "basicwl"];
const DOCTYPE_REFUSED =
  "declares a DOCTYPE: e-invoices never do, and lintvoice refuses it so that no file can make it read other files or reach the network";
const LAYER_ORDER = { en16931: 0, "factur-x": 1, "br-fr": 2, "extended-ctc-fr": 3, xsd: 4 };
export const MAX_LINES = 300;
export const MAX_TEXT_BYTES = 10_000_000; // libxml2's limit for one text, which lintvoice's command line reads XML with

class NotAnInvoice extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // for the page, which says it in the visitor's language
  }
}

const base = new URL(".", import.meta.url);
let manifest;

export async function xmlFromPdf(bytes) {
  const over = await oversizedStream(bytes);
  if (over === "attached")
    throw new NotAnInvoice("attachment-too-large", `an attached file is larger than ${MAX_ATTACHMENT_BYTES / 1e6} MB once decompressed`);
  if (over)
    throw new NotAnInvoice("pdf-unreadable", `cannot read this PDF (a stream is larger than ${MAX_STREAM_BYTES / 1e6} MB once decompressed)`);
  // pdf.js 6 lists attachments as a Map (id -> {filename, ...}) and reads a content only when asked.
  let found;
  try {
    const pdf = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise;
    const byName = new Map();
    for (const [id, a] of (await pdf.getAttachments()) || []) byName.set(a.filename, id);
    const names = [...byName.keys()];
    const name = EMBEDDED_NAMES.find((n) => names.includes(n)) || names.find((n) => n.toLowerCase().endsWith(".xml"));
    if (!name) return null;
    found = { xml: new Uint8Array(await pdf.getAttachmentContent(byName.get(name))), name };
  } catch (e) {
    throw new NotAnInvoice("pdf-unreadable", `cannot read this PDF (${e.message})`);
  }
  // An attached file that did not declare itself one passed the guard under the larger limit: the same limit here.
  if (found.xml.length > MAX_ATTACHMENT_BYTES)
    throw new NotAnInvoice("attachment-too-large", `an attached file is larger than ${MAX_ATTACHMENT_BYTES / 1e6} MB once decompressed`);
  return found;
}

function profileOf(spec) {
  if (spec in PROFILES) return PROFILES[spec];
  for (const [prefix, p] of Object.entries(PROFILE_PREFIXES)) if (spec.startsWith(prefix)) return p;
  return "unknown";
}

function childText(el, steps) {
  let cur = el;
  for (const [ns, name] of steps) {
    cur = cur && [...cur.children].find((c) => c.namespaceURI === ns && c.localName === name);
  }
  return cur ? cur.textContent.trim() : "";
}

export async function load(name, bytes) {
  let source = "XML";
  if (new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-") {
    const found = await xmlFromPdf(bytes);
    if (!found) throw new NotAnInvoice("no-xml", "this PDF has no embedded invoice XML (not a Factur-X, ZUGFeRD or XRechnung PDF)");
    bytes = found.xml;
    source = `PDF (${found.name})`;
  }
  // Refused before parsing, as the CLI does (its XML reader's limit): one text, between two tags, longer than
  // MAX_TEXT_BYTES. The rules read values, and their time grows with a value's length.
  for (let from = 0; from < bytes.length; ) {
    const lt = bytes.indexOf(0x3c, from);
    if ((lt === -1 ? bytes.length : lt) - from > MAX_TEXT_BYTES)
      throw new NotAnInvoice("not-well-formed", `not well-formed XML (a text is longer than ${MAX_TEXT_BYTES} bytes)`);
    const gt = lt === -1 ? -1 : bytes.indexOf(0x3e, lt);
    if (gt === -1) break;
    from = gt + 1;
  }
  // Read in the encoding the file declares, as the CLI does; a name no browser knows makes the file unreadable.
  let text;
  try {
    text = decodeXml(bytes).text;
  } catch (e) {
    if (!(e instanceof UnknownEncoding)) throw e;
    throw new NotAnInvoice("not-well-formed", `not well-formed XML (unknown encoding ${e.message})`);
  }
  // Refused before parsing, as the CLI does: a DOCTYPE in the prolog (before the root element) is never parsed, so
  // its entities are never expanded (billion laughs) and its DTD never fetched.
  const prolog = text.slice(0, text.search(/<[A-Za-z_]/) === -1 ? text.length : text.search(/<[A-Za-z_]/));
  if (/<!DOCTYPE/i.test(prolog)) throw new NotAnInvoice("doctype", DOCTYPE_REFUSED);
  const lines = (text.match(/<(?:[\w.-]+:)?(?:IncludedSupplyChainTradeLineItem|InvoiceLine|CreditNoteLine)[\s>]/g) || []).length;
  if (lines > MAX_LINES)
    throw new NotAnInvoice("too-large", `${lines} lines: more than ${MAX_LINES}, too many for a check in the browser`);
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const error = doc.getElementsByTagName("parsererror")[0];
  if (error) throw new NotAnInvoice("not-well-formed", `not well-formed XML (${error.textContent.trim().split("\n")[0]})`);
  if (doc.doctype) throw new NotAnInvoice("doctype", DOCTYPE_REFUSED);
  const root = doc.documentElement;
  let syntax, spec, country;
  if (root.namespaceURI === CII_NS) {
    syntax = "CII";
    const ctx = [...root.children].find((c) => c.localName === "ExchangedDocumentContext");
    spec = ctx ? childText(ctx, [[RAM, "GuidelineSpecifiedDocumentContextParameter"], [RAM, "ID"]]) : "";
    const seller = [...root.getElementsByTagNameNS(RAM, "SellerTradeParty")].find((s) => s.parentElement.localName === "ApplicableHeaderTradeAgreement");
    country = seller ? childText(seller, [[RAM, "PostalTradeAddress"], [RAM, "CountryID"]]) : "";
  } else if (root.namespaceURI === UBL_INVOICE_NS || root.namespaceURI === UBL_CREDIT_NOTE_NS) {
    syntax = "UBL";
    spec = childText(root, [[CBC, "CustomizationID"]]);
    country = childText(root, [[CAC, "AccountingSupplierParty"], [CAC, "Party"], [CAC, "PostalAddress"], [CAC, "Country"], [CBC, "IdentificationCode"]]);
  } else {
    throw new NotAnInvoice("not-invoice", `not a CII or UBL invoice (root element '${root.localName}')`);
  }
  const profile = profileOf(spec);
  const d = { path: name, xml: text, source, syntax, profile, specification_id: spec, seller_country: country || null, root: root.localName };
  d.facturx = !["xrechnung", "peppol"].includes(profile) && syntax === "CII" && (source.startsWith("PDF") || spec.includes("factur-x") || profile === "extended-ctc-fr");
  return d;
}

// A port of engine.select(), "auto" rules only.
export function select(d) {
  const notes = [];
  const wanted = new Set(["en16931", "factur-x", "br-fr"]);
  if (d.seller_country === "FR") notes.push("BR-FR rules applied: the seller's country is FR.");
  else {
    wanted.delete("br-fr");
    if (d.profile !== "minimum")
      notes.push(`BR-FR rules not applied: the seller's country is ${d.seller_country || "not given"} (--rules en16931,factur-x,br-fr applies them).`);
  }
  const sets = [];
  const full = !NOT_FULL_INVOICE.includes(d.profile);
  if (d.syntax === "CII") {
    const fx = FACTURX_DIRS[d.profile];
    if (d.facturx && fx) {
      sets.push({ id: "xsd", name: `Factur-X 1.09.2 ${FX_LABEL[d.profile]} schema`, kind: "xsd", top: `Factur-X/${fx}/1xsd`, main: `Factur-X/${fx}/1xsd/Factur-X_${fx}.xsd` });
    } else {
      sets.push({ id: "xsd", name: "CII D22B schema", kind: "xsd", top: "CII/1xsd-CII_D22B_uncoupled", main: "CII/1xsd-CII_D22B_uncoupled/CrossIndustryInvoice_100pD22B.xsd" });
    }
    if (full && wanted.has("en16931")) sets.push({ id: "en16931", name: "EN 16931 1.3.17 (CII)", sef: "en16931-cii" });
    if (d.facturx && wanted.has("factur-x")) {
      if (fx) sets.push({ id: "factur-x", name: `Factur-X 1.09.2 ${FX_LABEL[d.profile]}`, sef: `facturx-${d.profile}` });
      else if (["minimum", "basic"].includes(d.profile))
        notes.push(`No Factur-X ${d.profile.toUpperCase()} profile rules in France_RFE 1.4.0.04: profile rules skipped.`);
    }
    if (wanted.has("br-fr") && d.profile !== "minimum") {
      sets.push({ id: "br-fr", name: "BR-FR 1.4.0.04 (CII)", sef: "br-fr-cii" });
      if (d.profile === "extended-ctc-fr") sets.push({ id: "extended-ctc-fr", name: "EXTENDED-CTC-FR 1.4.0.04 (CII)", sef: "extended-ctc-fr" });
    }
  } else {
    sets.push({ id: "xsd", name: "UBL 2.1 schema", kind: "xsd", top: "UBL/1xsd_UBL2.1", main: `UBL/1xsd_UBL2.1/maindoc/UBL-${d.root}-2.1.xsd` });
    if (wanted.has("en16931")) sets.push({ id: "en16931", name: "EN 16931 1.3.17 (UBL)", sef: "en16931-ubl" });
    if (wanted.has("br-fr")) sets.push({ id: "br-fr", name: "BR-FR 1.4.0.04 (UBL)", sef: "br-fr-ubl" });
  }
  if (["xrechnung", "peppol"].includes(d.profile))
    notes.push(`${d.profile === "xrechnung" ? "XRechnung" : "Peppol BIS"} rules are not in this version: only EN 16931 was checked.`);
  if (d.profile === "unknown") notes.push(`Unknown specification identifier (BT-24) '${d.specification_id}': EN 16931 rules only.`);
  return { sets, notes };
}

const STEP = /^(?:\*:|Q\{[^}]*\})([A-Za-z0-9_.-]+)(?:\[namespace-uri\(\)='[^']*'\])?(?:\[(\d+)\])?$/;
export function prettyLocation(location) {
  if (!location) return "";
  return "/" + location.split("/").slice(1).map((part) => {
    const m = part.match(STEP);
    if (!m) return part;
    return m[2] && m[2] !== "1" ? `${m[1]}[${m[2]}]` : m[1];
  }).join("/");
}

function clean(text) {
  text = text.split(/\s+/).filter(Boolean).join(" ");
  text = text.replace(/^\[[A-Z0-9_-]+\]\s*-\s*/, "");
  return text.replace(/^BR-FR[A-Z]*-[0-9A-Z]+\/([A-Z0-9-]+)\s*:\s*/, "$1: ");
}

// Downloads are kept for the next checks; a failed one is forgotten, so that a passing network error does not fail
// every later check in the same visit.
function cached(cache, key, load) {
  if (!cache.has(key)) {
    const pending = load();
    pending.catch(() => cache.delete(key));
    cache.set(key, pending);
  }
  return cache.get(key);
}

async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r;
}

// Where each business term is read and the totals computations: lintvoice's own terms.json, copied at build time.
const termsCache = new Map();
const terms = () => cached(termsCache, "terms", () => download(new URL("terms.json", base)).then((r) => r.json()));

const fileCache = new Map();
async function fetchText(path) {
  return cached(fileCache, path, () => download(new URL(path, base)).then((r) => r.text()));
}

async function runXsd(set, d) {
  manifest ??= await (await download(new URL("xsd/manifest.json", base))).json();
  const files = manifest[set.main];
  const preload = await Promise.all(files.map(async (f) => ({ fileName: f, contents: await fetchText(`xsd/${f}`) })));
  const main = preload.find((f) => f.fileName === set.main);
  const result = await validateXML({
    xml: [{ fileName: "invoice.xml", contents: d.xml }],
    schema: [main],
    preload: preload.filter((f) => f !== main),
    initialMemoryPages: 256,
    maxMemoryPages: memoryPages.GiB,
  });
  if (result.valid) return { findings: [] };
  const findings = result.errors.filter((e) => e.loc && e.loc.fileName === "invoice.xml").map((e) => ({
    rule: "XSD",
    severity: "error",
    message: e.message.replace(/^.*?Schemas validity error : /, "").replace(/\{[^}]*\}/g, ""),
    location: `line ${e.loc.lineNumber}`,
    rule_set: set.id,
  }));
  return { findings };
}

const stylesheets = new Map();
async function runSchematron(set, d) {
  // Each compiled rule set is fetched and parsed once, then reused for every file.
  const url = new URL(`sef/${set.sef}.sef.json`, base).href;
  const json = await cached(stylesheets, set.sef, () => download(url).then((r) => r.json()));
  const result = await SaxonJS.transform(
    { stylesheetInternal: json, stylesheetBaseURI: url, sourceText: d.xml, destination: "serialized" },
    "async",
  );
  const svrl = new DOMParser().parseFromString(result.principalResult, "application/xml");
  const findings = [];
  // the rule contexts that fired: a rule whose context never fired does not apply to this invoice
  const fired = [...new Set([...svrl.getElementsByTagNameNS(SVRL, "fired-rule")].map((f) => f.getAttribute("context")))];
  for (const f of svrl.getElementsByTagNameNS(SVRL, "*")) {
    if (f.localName !== "failed-assert" && f.localName !== "successful-report") continue;
    const flag = (f.getAttribute("flag") || "fatal").toLowerCase();
    const textEl = [...f.children].find((c) => c.localName === "text");
    findings.push({
      rule: f.getAttribute("id") || `${set.id}:no-id`,
      severity: flag === "fatal" || flag === "error" ? "error" : "warning",
      message: clean(textEl ? textEl.textContent : ""),
      location: prettyLocation(f.getAttribute("location") || ""),
      rule_set: set.id,
    });
  }
  return { findings, fired };
}

function group(findings) {
  const groups = new Map();
  for (const f of findings) {
    const key = `${f.rule}\u0000${f.severity}`;
    if (!groups.has(key)) groups.set(key, { rule: f.rule, severity: f.severity, rule_set: f.rule_set, messages: new Map() });
    const g = groups.get(key);
    if (!g.messages.has(f.message)) g.messages.set(f.message, []);
    g.messages.get(f.message).push(f.location);
  }
  const sev = { error: 0, warning: 1 };
  return [...groups.values()].sort((a, b) =>
    sev[a.severity] - sev[b.severity] || (LAYER_ORDER[a.rule_set] ?? 9) - (LAYER_ORDER[b.rule_set] ?? 9) || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}

// The same JSON as one entry of `lintvoice check --format json`'s "files".
export async function check(name, bytes) {
  let d;
  try {
    d = await load(name, bytes);
  } catch (e) {
    if (e instanceof NotAnInvoice) return { path: name, status: e.code === "too-large" ? "too-large" : "unreadable", code: e.code, error: e.message };
    throw e;
  }
  const { sets, notes } = select(d);
  const findings = [], seen = new Map(), notRun = [], fired = {};
  const timings = {};
  for (const set of sets) {
    const t0 = performance.now();
    let found;
    const run = () => (set.kind === "xsd" ? runXsd(set, d) : runSchematron(set, d));
    try {
      // A rule set that fails is tried once more (a passing network or browser error) before the check is
      // reported as incomplete.
      found = await run().catch(() => run());
    } catch (e) {
      notRun.push({ rule_set: set.id, ...(set.sef ? { sef: set.sef } : {}), name: set.name, error: String(e.message || e).split(/\s+/).join(" ") });
      continue;
    } finally {
      timings[set.id] = Math.round(performance.now() - t0);
    }
    if (found.fired) fired[set.sef] = found.fired;
    for (const f of found.findings) {
      if (!seen.has(f.rule)) seen.set(f.rule, set.id);
      if (seen.get(f.rule) === set.id) findings.push(f);
    }
  }
  const errors = findings.filter((f) => f.severity === "error");
  let spec = null;
  let values = null;
  try {
    spec = await terms();
    values = read(d.xml, spec);
  } catch {
    // the values are an aid: a file the rules could check never fails for them
  }
  return {
    path: name,
    status: errors.length ? "errors" : notRun.length ? "incomplete" : "ok",
    document: { syntax: d.syntax, profile: d.profile, specification_id: d.specification_id, source: d.source, seller_country: d.seller_country },
    rule_sets: sets.map((s) => ({ id: s.id, name: s.name })),
    notes,
    not_run: notRun,
    summary: { errors: errors.length, warnings: findings.length - errors.length, rules_failed: new Set(errors.map((f) => f.rule)).size },
    findings: group(findings).map((g) => {
      const calc = values && computation(g.rule, values, spec);
      return {
        rule: g.rule, severity: g.severity, rule_set: g.rule_set,
        count: [...g.messages.values()].reduce((n, l) => n + l.length, 0),
        messages: [...g.messages.entries()].map(([message, locations]) => ({ message, locations })),
        ...(calc ? { computation: calc } : {}),
      };
    }),
    // what the invoice says, read as lintvoice reads it (terms.json): to show an error with the invoice's values
    values,
    // for each compiled rule file that ran, the rule contexts that fired (a rule page tells from them whether its
    // rule applies to the invoice)
    fired,
    timings_ms: timings,
  };
}
