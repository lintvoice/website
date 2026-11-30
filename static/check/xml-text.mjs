// An XML file's bytes as text, in the encoding the file declares. XML allows any declared encoding (ISO-8859-1,
// UTF-16…); decoding everything as UTF-8 showed such an invoice's accented words garbled. No import: the tests run
// this file in Node.
//
// The declaration of the text returned says UTF-8: the schema check writes the text out as UTF-8 before reading it,
// and would otherwise decode it a second time as declared.

const DECLARED = /^(<\?xml[^>]*?encoding\s*=\s*)(["'])([A-Za-z0-9._-]+)\2/;

export class UnknownEncoding extends Error {}

// { text, encoding }: encoding is the name the file gives (upper case), "UTF-8" when it gives none.
export function decodeXml(bytes) {
  let label = null;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = "utf-8";
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) label = "utf-16le";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = "utf-16be";
  // without a byte order mark, the declaration is ASCII in every encoding an invoice is likely to use
  const head = new TextDecoder("latin1").decode(bytes.slice(0, 200));
  const declared = (head.match(DECLARED) || [])[3];
  let decoder;
  try {
    decoder = new TextDecoder(label || declared || "utf-8"); // drops the byte order mark
  } catch {
    throw new UnknownEncoding(declared);
  }
  const decoded = decoder.decode(bytes);
  const named = (decoded.match(DECLARED) || [])[3]; // with a byte order mark, the declaration is read once decoded
  const text = decoded.replace(DECLARED, (_, before, quote) => `${before}${quote}UTF-8${quote}`);
  return { text, encoding: (named || label || "utf-8").toUpperCase() };
}
