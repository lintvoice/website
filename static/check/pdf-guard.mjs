// The check page's guard against a PDF that unfolds into gigabytes: read before pdf.js opens the file. On its own,
// with no import, so that it also runs outside a browser (the tests run it in Node).
export const MAX_ATTACHMENT_BYTES = 5_000_000; // about 14 times a 300-line invoice
// Any other stream. Wide enough for a page scanned in colour and kept without loss (A4 at 300 dpi is 26 MB), and
// below what brings a tab down: on a desktop, Chromium, WebKit and Firefox each read an unmarked attachment of 256 MB
// (128 MB in 2 s or less); one of 512 MB ends Firefox's tab, one of 1 GiB WebKit's.
export const MAX_STREAM_BYTES = 100_000_000;

// A stream's filters as pdf.js reads them: under /Filter or its short form /F, one name or a list of names, a name's
// #xx being one byte in hexadecimal (/Fl#61teDecode is /FlateDecode).
function filtersOf(dict) {
  const value = (key) => [...dict.matchAll(new RegExp(`/${key}\\s*(\\[[^\\]]*\\]|/[^\\s/<>\\[\\]()%]+)`, "g"))].at(-1);
  const found = value("F(?=[\\s\\[/])") || value("Filter");
  const names = found ? found[1].match(/\/[^\s/<>[\]()%]+/g) || [] : [];
  return names.map((n) => n.slice(1).replace(/#([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))));
}

// Says whether a stream of the PDF is larger than its limit once decompressed: "attached" for one that declares
// itself an attached file (/Type /EmbeddedFile, limit MAX_ATTACHMENT_BYTES), "other" for any other (limit
// MAX_STREAM_BYTES), null when none is. Every stream is read, since /Type is optional and pdf.js reads an attachment
// without it. Each one is inflated as a stream and stopped past its limit, one /FlateDecode layer after the other:
// a small first layer can hide a second one that unfolds into gigabytes. A stream object cannot sit inside an
// object stream, so its dictionary is in clear.
// Not seen: what hides behind another filter (/ASCII85Decode, /LZWDecode...) or behind a filter given by reference.
export async function oversizedStream(bytes) {
  const text = new TextDecoder("latin1").decode(bytes);
  const objects = /\d+\s+\d+\s+obj\s*<<([\s\S]*?)>>\s*stream\r?\n/g;
  for (let m; (m = objects.exec(text)); ) {
    const dict = m[1];
    const attached = /\/Type\s*\/EmbeddedFile\b/.test(dict);
    const limit = attached ? MAX_ATTACHMENT_BYTES : MAX_STREAM_BYTES;
    // The stream's bytes: its /Length when the PDF gives it as a number, else up to "endstream" without the line end
    // before it. Those extra bytes matter: Firefox stops inflating at once on input after the end of the data.
    const start = m.index + m[0].length;
    const length = [...dict.matchAll(/\/Length\s+(\d+)(\s+\d+\s+R)?/g)].at(-1);
    let end;
    if (length && !length[2]) end = Math.min(start + Number(length[1]), bytes.length);
    else {
      end = text.indexOf("endstream", start);
      if (end === -1) end = bytes.length;
      while (end > start && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end--;
    }
    const data = bytes.subarray(start, end);
    const filters = filtersOf(dict);
    let layers = 0;
    while (layers < filters.length && (filters[layers] === "FlateDecode" || filters[layers] === "Fl")) layers++;
    let size = 0;
    if (layers) {
      let stream = new Blob([data]).stream();
      for (let i = 0; i < layers; i++) stream = stream.pipeThrough(new DecompressionStream("deflate"));
      const reader = stream.getReader();
      try {
        for (let r; !(r = await reader.read()).done; ) {
          size += r.value.length;
          if (size > limit) break;
        }
      } catch {
        // a damaged stream: pdf.js will say the PDF cannot be read
      } finally {
        reader.cancel().catch(() => {});
      }
    } else {
      size = data.length;
    }
    if (size > limit) return attached ? "attached" : "other";
  }
  return null;
}

