"""The check page's guard against a PDF that unfolds into gigabytes (static/check/pdf-guard.mjs), run in Node on PDFs
written here: what it stops before pdf.js opens the file, and what it lets through."""

import io
import json
import re
import subprocess
import zlib
from pathlib import Path

import pytest
from pypdf import PdfWriter
from pypdf.generic import ArrayObject, NameObject, NumberObject, StreamObject

ROOT = Path(__file__).parent.parent
GUARD = (ROOT / "static/check/pdf-guard.mjs").read_text(encoding="utf-8")
MAX_ATTACHMENT, MAX_STREAM = (
    int(re.search(rf"{name} = ([\d_]+)", GUARD).group(1)) for name in ("MAX_ATTACHMENT_BYTES", "MAX_STREAM_BYTES")
)


def pdf(content, layers=1, marked=True, key="/Filter", flate="/FlateDecode"):
    """A one-page PDF with one attached file, whose stream is rewritten: its content behind `layers` Flate layers,
    marked as an attached file or not, the filters named under `key` as `flate`."""
    writer = PdfWriter()
    writer.add_blank_page(72, 72)
    writer.add_attachment("factur-x.xml", b"x")
    data = content
    for _ in range(layers):
        data = zlib.compress(data, 1)
    stream = next(o for o in writer._objects if isinstance(o, StreamObject) and o.get("/Type") == "/EmbeddedFile")
    stream._data = data
    stream[NameObject("/Length")] = NumberObject(len(data))
    for name in ("/Filter", "/F"):
        stream.pop(name, None)
    names = [NameObject(flate)] * layers
    if names:
        stream[NameObject(key)] = names[0] if layers == 1 else ArrayObject(names)
    if not marked:
        del stream["/Type"]
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.fixture(scope="module")
def answers(dist, tmp_path_factory):
    tmp = tmp_path_factory.mktemp("pdf-guard")
    small, attachment, stream = b"<a/>", b" " * (MAX_ATTACHMENT + 1), b" " * (MAX_STREAM + 1)
    cases = {
        "example.pdf": (dist / "examples" / "fr" / "valid.pdf").read_bytes(),
        "small.pdf": pdf(small),
        "marked.pdf": pdf(attachment),
        "marked-at-the-limit.pdf": pdf(attachment[:-1]),
        "marked-two-layers.pdf": pdf(attachment, layers=2),
        "marked-not-compressed.pdf": pdf(attachment, layers=0),
        "unmarked-under-its-limit.pdf": pdf(attachment, marked=False),
        "unmarked.pdf": pdf(stream, marked=False),
        "unmarked-two-layers.pdf": pdf(stream, layers=2, marked=False),
        "unmarked-short-key.pdf": pdf(stream, marked=False, key="/F"),
        "unmarked-short-name.pdf": pdf(stream, marked=False, flate="/Fl"),
        # a name's #xx is one byte in hexadecimal: written into the file's bytes, since the writer would escape the #
        "unmarked-escaped-name.pdf": pdf(stream, marked=False).replace(b"/FlateDecode", b"/Fl#61teDecode"),
    }
    for name, data in cases.items():
        (tmp / name).write_bytes(data)
    command = ["node", ROOT / "tests" / "pdf-guard.mjs", *(tmp / name for name in cases)]
    return json.loads(subprocess.run(command, capture_output=True, text=True, check=True).stdout)


def test_the_guard_lets_an_ordinary_pdf_through(answers):
    for name in ("example.pdf", "small.pdf", "marked-at-the-limit.pdf"):
        assert answers[name] is None, name


def test_the_guard_stops_an_attached_file_past_its_limit_whatever_its_layers(answers):
    for name in ("marked.pdf", "marked-two-layers.pdf", "marked-not-compressed.pdf"):
        assert answers[name] == "attached", name


def test_the_guard_stops_a_stream_that_does_not_say_it_is_an_attached_file(answers):
    """/Type is optional: such a stream has the other streams' limit, under every spelling of its filter."""
    assert answers["unmarked-under-its-limit.pdf"] is None
    for name in ("unmarked.pdf", "unmarked-two-layers.pdf", "unmarked-short-key.pdf", "unmarked-short-name.pdf"):
        assert answers[name] == "other", name
    assert answers["unmarked-escaped-name.pdf"] == "other"
