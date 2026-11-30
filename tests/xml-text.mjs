// The check page's reader of an XML file's encoding (static/check/xml-text.mjs), run in Node on the files given:
// prints JSON, each file's name with the text read and the encoding named, or the error.
//
//   node tests/xml-text.mjs <file.xml> ...
import fs from "node:fs";
import path from "node:path";
import { decodeXml, UnknownEncoding } from "../static/check/xml-text.mjs";

const out = {};
for (const file of process.argv.slice(2)) {
  try {
    out[path.basename(file)] = decodeXml(new Uint8Array(fs.readFileSync(file)));
  } catch (e) {
    out[path.basename(file)] = { error: e instanceof UnknownEncoding ? "unknown-encoding" : String(e) };
  }
}
process.stdout.write(JSON.stringify(out));
