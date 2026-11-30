"""The check page reads an XML file in the encoding it declares (static/check/xml-text.mjs), run in Node: the same
invoice written in several encodings gives the same text, and its declaration then says UTF-8."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
BODY = "<Invoice><Note>Paiement à 30 jours, indemnité forfaitaire : 40 €</Note></Invoice>"
CASES = {
    "none.xml": BODY.encode("utf-8"),
    "utf8.xml": ('<?xml version="1.0" encoding="UTF-8"?>\n' + BODY).encode("utf-8"),
    "utf8-bom.xml": b"\xef\xbb\xbf" + ('<?xml version="1.0" encoding="utf-8"?>\n' + BODY).encode("utf-8"),
    "latin9.xml": ("<?xml version='1.0' encoding='ISO-8859-15'?>\n" + BODY).encode("iso-8859-15"),
    "windows.xml": ('<?xml version="1.0" encoding="windows-1252"?>\n' + BODY).encode("cp1252"),
    "utf16.xml": ('<?xml version="1.0" encoding="UTF-16"?>\n' + BODY).encode("utf-16"),
    "utf16be-bom.xml": b"\xfe\xff" + BODY.encode("utf-16-be"),
    "unknown.xml": ('<?xml version="1.0" encoding="x-no-such-encoding"?>\n' + BODY).encode("utf-8"),
}


@pytest.fixture(scope="module")
def read(tmp_path_factory):
    if not shutil.which("node"):
        pytest.skip("Node is needed to run the page's reader")
    tmp = tmp_path_factory.mktemp("encodings")
    for name, data in CASES.items():
        (tmp / name).write_bytes(data)
    command = ["node", ROOT / "tests" / "xml-text.mjs", *(tmp / name for name in CASES)]
    return json.loads(subprocess.run(command, capture_output=True, check=True, encoding="utf-8").stdout)


@pytest.mark.parametrize("name", [n for n in CASES if n != "unknown.xml"])
def test_the_text_is_the_same_whatever_the_encoding(read, name):
    text = read[name]["text"]
    assert text.endswith(BODY), text
    assert "\ufeff" not in text
    if "encoding" in text:
        assert 'encoding="UTF-8"' in text or "encoding='UTF-8'" in text  # the text is no longer in the file's encoding


def test_the_encoding_named_is_the_file_s(read):
    assert {name: read[name].get("encoding") for name in CASES if name != "unknown.xml"} == {
        "none.xml": "UTF-8",
        "utf8.xml": "UTF-8",
        "utf8-bom.xml": "UTF-8",
        "latin9.xml": "ISO-8859-15",
        "windows.xml": "WINDOWS-1252",
        "utf16.xml": "UTF-16",
        "utf16be-bom.xml": "UTF-16BE",
    }


def test_an_encoding_nobody_knows_is_an_error(read):
    assert read["unknown.xml"] == {"error": "unknown-encoding"}
