"""Checks for the OneDrive/SharePoint upload tool (deploy/cloudflare/m365_upload.py).

No network: a fake session stands in for Microsoft Graph, and a fake client
for the reMarkable cloud.
"""

import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests

_spec = importlib.util.spec_from_file_location(
    "cloudflare_m365_upload", Path(__file__).with_name("m365_upload.py")
)
m365 = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = m365
_spec.loader.exec_module(m365)

TOKEN = "graph-token-value"
DOWNLOAD = "https://download.example/file?tempauth=secret-download-credential"
MB = 1024 * 1024


class FakeResponse:
    def __init__(self, status=200, body=None, content=b""):
        self.status_code = status
        self._body = body or {}
        self._content = content

    def json(self):
        return self._body

    def iter_content(self, chunk_size=1):
        for i in range(0, len(self._content), chunk_size):
            yield self._content[i : i + chunk_size]


class FakeSession:
    def __init__(self, item=None, item_status=200, content=b"%PDF-1.7", download_status=200):
        self.item = item
        self.item_status = item_status
        self.content = content
        self.download_status = download_status
        self.calls = []

    def get(self, url, headers=None, **kwargs):
        self.calls.append({"url": url, "headers": headers or {}})
        if url.startswith(m365.GRAPH):
            return FakeResponse(self.item_status, self.item)
        return FakeResponse(self.download_status, content=self.content)


def pdf_item(name="Lease.pdf", size=1000):
    return {"name": name, "size": size, "file": {}, "@microsoft.graph.downloadUrl": DOWNLOAD}


def test_share_id_matches_graphs_documented_encoding():
    url = "https://onedrive.live.com/redir?resid=1231244193912!12&authKey=1201919!12921!1"
    assert m365.share_id(url) == (
        "u!aHR0cHM6Ly9vbmVkcml2ZS5saXZlLmNvbS9yZWRpcj9yZXNpZD0xMjMxMjQ0MTkzOTEy"
        "ITEyJmF1dGhLZXk9MTIwMTkxOSExMjkyMSEx"
    )


def test_item_url_for_links_and_onedrive_paths():
    assert m365.item_url("https://x.sharepoint.com/:b:/s/a/E1").startswith(
        f"{m365.GRAPH}/shares/u!"
    )
    assert (
        m365.item_url("/Documents/Q4 Report.pdf")
        == f"{m365.GRAPH}/me/drive/root:/Documents/Q4%20Report.pdf"
    )
    for bad in ("", "/", "http://x.example/a.pdf", "C:\\file.pdf", "Report.pdf"):
        with pytest.raises(m365.M365Error) as e:
            m365.item_url(bad)
        assert e.value.error_type == "invalid_source"


def test_fetch_downloads_without_sending_the_graph_token_to_the_download_host():
    session = FakeSession(item=pdf_item())
    name, file_format, data = m365.fetch_file("/Lease.pdf", TOKEN, session, 64 * MB)
    assert (name, file_format, data) == ("Lease", "pdf", b"%PDF-1.7")
    assert session.calls[0]["headers"] == {"Authorization": f"Bearer {TOKEN}"}
    assert session.calls[1]["url"] == DOWNLOAD
    assert "Authorization" not in session.calls[1]["headers"]


def test_fetch_refuses_without_a_microsoft_sign_in():
    with pytest.raises(m365.M365Error) as e:
        m365.fetch_file("/Lease.pdf", None, FakeSession(item=pdf_item()), 64 * MB)
    assert e.value.error_type == "m365_not_signed_in"


@pytest.mark.parametrize(
    "item, expected",
    [
        ({"name": "Folder", "folder": {}}, "not_a_file"),
        (pdf_item(name="Notes.docx"), "unsupported_format"),
        (pdf_item(name="noextension"), "unsupported_format"),
        (pdf_item(size=65 * MB), "file_too_large"),
        ({"name": "a.pdf", "file": {}}, "m365_failed"),
    ],
)
def test_fetch_refuses_what_cannot_go_to_the_tablet(item, expected):
    with pytest.raises(m365.M365Error) as e:
        m365.fetch_file("/x", TOKEN, FakeSession(item=item), 64 * MB)
    assert e.value.error_type == expected


def test_fetch_stops_a_download_larger_than_the_limit_even_if_size_was_wrong():
    session = FakeSession(item=pdf_item(size=10), content=b"x" * (2 * MB + 1))
    with pytest.raises(m365.M365Error) as e:
        m365.fetch_file("/x.pdf", TOKEN, session, 2 * MB)
    assert e.value.error_type == "file_too_large"


@pytest.mark.parametrize(
    "status, expected",
    [
        (401, "m365_sign_in_expired"),
        (403, "m365_access_denied"),
        (404, "m365_not_found"),
        (429, "m365_unavailable"),
        (503, "m365_unavailable"),
        (400, "m365_failed"),
    ],
)
def test_graph_errors_become_plain_messages(status, expected):
    with pytest.raises(m365.M365Error) as e:
        m365.fetch_file("/x.pdf", TOKEN, FakeSession(item_status=status), 64 * MB)
    assert e.value.error_type == expected


def test_errors_never_carry_the_token_or_the_download_address():
    class Failing(FakeSession):
        def get(self, url, headers=None, **kwargs):
            if url == DOWNLOAD:
                raise requests.ConnectionError(f"failed for {url}")
            return super().get(url, headers, **kwargs)

    with pytest.raises(m365.M365Error) as e:
        m365.fetch_file("/x.pdf", TOKEN, Failing(item=pdf_item()), 64 * MB)
    text = e.value.to_tool_error()
    assert "secret-download-credential" not in text
    assert TOKEN not in text


def test_upload_bytes_uses_the_cloud_upload_with_the_resolved_folder():
    uploaded = {}

    class Client:
        def get_meta_items(self):
            return []

        def upload_document(self, data, name, file_format, parent_id):
            uploaded.update(data=data, name=name, format=file_format, parent=parent_id)
            return SimpleNamespace(id="doc-1")

    result = json.loads(m365.upload_bytes(Client(), b"%PDF", "Lease", "pdf", "/"))
    assert uploaded == {"data": b"%PDF", "name": "Lease", "format": "pdf", "parent": ""}
    assert result["uploaded"] is True
    assert result["uuid"] == "doc-1"

    missing = json.loads(m365.upload_bytes(Client(), b"%PDF", "Lease", "pdf", "/Nowhere"))
    assert missing["_error"]["type"] == "folder_not_found"


def test_graph_token_is_read_from_the_gateway_header_only():
    ctx = SimpleNamespace(headers={m365.GRAPH_HEADER: f" {TOKEN} "})
    assert m365.graph_token_from(ctx) == TOKEN
    assert m365.graph_token_from(SimpleNamespace(headers={})) is None
    assert m365.graph_token_from(SimpleNamespace(headers=None)) is None
    assert m365.graph_token_from(None) is None


def test_registered_only_when_enabled_in_cloud_mode_with_writes(monkeypatch):
    registered = []
    fake_mcp = SimpleNamespace(tool=lambda **kw: lambda fn: registered.append(fn.__name__))
    for name in ("REMARKABLE_USE_SSH", "REMARKABLE_USE_USB_WEB", "REMARKABLE_USE_LOCAL_DIR"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("REMARKABLE_LOCAL_DIR", raising=False)
    monkeypatch.delenv("REMARKABLE_READ_ONLY", raising=False)

    monkeypatch.delenv("REMARKABLE_M365_UPLOAD", raising=False)
    m365.register(fake_mcp)
    assert registered == []

    monkeypatch.setenv("REMARKABLE_M365_UPLOAD", "1")
    monkeypatch.setenv("REMARKABLE_READ_ONLY", "1")
    m365.register(fake_mcp)
    assert registered == []

    monkeypatch.delenv("REMARKABLE_READ_ONLY")
    m365.register(fake_mcp)
    assert registered == ["remarkable_upload_from_m365"]
