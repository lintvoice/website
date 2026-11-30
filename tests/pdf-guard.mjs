// The check page's PDF guard (static/check/pdf-guard.mjs), run in Node on the files given: prints JSON, each file's
// name with the guard's answer ("attached", "other" or null).
//
//   node tests/pdf-guard.mjs <file.pdf> ...
import fs from "node:fs";
import path from "node:path";
import { oversizedStream } from "../static/check/pdf-guard.mjs";

const out = {};
for (const file of process.argv.slice(2)) out[path.basename(file)] = await oversizedStream(new Uint8Array(fs.readFileSync(file)));
process.stdout.write(JSON.stringify(out));
