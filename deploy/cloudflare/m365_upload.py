"""Send a PDF or EPUB from OneDrive or SharePoint to the reMarkable (hosted server only).

Why this exists: ``remarkable_upload`` reads a file from the server's own disk,
which on Cloudflare is the container's, not the user's computer. Urban Forest's
PDFs live in OneDrive and SharePoint, so this tool fetches the file through
Microsoft Graph with the signed-in user's own, read-only access, and uploads the
bytes with the same cloud upload ``remarkable_upload`` uses (spec section 2.4.1).

The Graph access token arrives in a request header that only the gateway Worker
sets (``x-remarkable-graph-token``; it removes any copy a client sends). It is
used for one Graph call per upload and never written to disk or logged. The
file stays in memory. Fork-only: deploy/cloudflare/serve.py registers it.
"""

import asyncio
import base64
import logging
import os
from typing import Any, Optional
from urllib.parse import quote

import requests
from mcp.server.mcpserver import Context

from remarkable_mcp.api import get_item_path, get_items_by_id, get_rmapi
from remarkable_mcp.responses import make_error, make_response
from remarkable_mcp.write_tools import (
    UPLOAD_ANNOTATIONS,
    _is_cloud_mode,
    _require_write_transport,
    _resolve_parent_id,
    write_enabled,
)

logger = logging.getLogger(__name__)

GRAPH_HEADER = "x-remarkable-graph-token"
GRAPH = "https://graph.microsoft.com/v1.0"
ALLOWED_FORMATS = ("pdf", "epub")
DEFAULT_MAX_MB = 64


class M365Error(Exception):
    """A failure to report to the caller as a tool error (never with a token in it)."""

    def __init__(self, error_type: str, message: str, suggestion: str):
        super().__init__(message)
        self.error_type = error_type
        self.message = message
        self.suggestion = suggestion

    def to_tool_error(self) -> str:
        return make_error(
            error_type=self.error_type, message=self.message, suggestion=self.suggestion
        )


def enabled() -> bool:
    """Registered only on the hosted server, in cloud mode, with library changes on."""
    flag = os.environ.get("REMARKABLE_M365_UPLOAD", "").lower() in ("1", "true", "yes")
    return flag and _is_cloud_mode() and write_enabled()


def max_bytes() -> int:
    try:
        megabytes = int(os.environ.get("REMARKABLE_M365_MAX_MB", DEFAULT_MAX_MB))
    except ValueError:
        megabytes = DEFAULT_MAX_MB
    return max(1, megabytes) * 1024 * 1024


def share_id(url: str) -> str:
    """Graph's encoding of a sharing or file link for /shares/{id} ("u!" + base64url)."""
    encoded = base64.urlsafe_b64encode(url.encode("utf-8")).decode("ascii")
    return "u!" + encoded.rstrip("=")


def item_url(source: str) -> str:
    """The Graph address of the file a link or OneDrive path names."""
    source = (source or "").strip()
    if source.lower().startswith("https://"):
        return f"{GRAPH}/shares/{share_id(source)}/driveItem"
    if source.startswith("/") and source.strip("/"):
        return f"{GRAPH}/me/drive/root:{quote(source.rstrip('/'), safe='/')}"
    raise M365Error(
        "invalid_source",
        "The source must be a OneDrive or SharePoint link (https://...) "
        "or a path in your OneDrive starting with '/'.",
        "Copy the file's link from OneDrive or SharePoint (Share > Copy link), "
        "or give its OneDrive path, for example '/Documents/Report.pdf'.",
    )


def _graph_failure(status: int) -> M365Error:
    if status == 401:
        return M365Error(
            "m365_sign_in_expired",
            "Microsoft 365 did not accept the sign-in.",
            "Disconnect and reconnect the reMarkable connector to sign in again.",
        )
    if status == 403:
        return M365Error(
            "m365_access_denied",
            "Your Microsoft 365 account cannot open that file.",
            "Check that you can open the link yourself, or ask the owner to share it with you.",
        )
    if status == 404:
        return M365Error(
            "m365_not_found",
            "No file was found at that link or path.",
            "Check the link or path. Paths are inside your own OneDrive; "
            "for SharePoint, use the file's link.",
        )
    if status == 429 or status >= 500:
        return M365Error(
            "m365_unavailable",
            f"Microsoft 365 is busy or unavailable (HTTP {status}).",
            "Try again in a minute.",
        )
    return M365Error(
        "m365_failed",
        f"Microsoft 365 answered HTTP {status}.",
        "Check the link or path and try again.",
    )


def fetch_file(
    source: str, graph_token: Optional[str], session: Any, limit: int
) -> tuple[str, str, bytes]:
    """Download the file: returns (file name, format, bytes)."""
    if not graph_token:
        raise M365Error(
            "m365_not_signed_in",
            "This connection has no current Microsoft 365 sign-in.",
            "Try again in a minute. If it keeps failing, disconnect and reconnect "
            "the reMarkable connector to sign in with Microsoft 365 again.",
        )
    url = item_url(source)
    try:
        response = session.get(url, headers={"Authorization": f"Bearer {graph_token}"}, timeout=30)
    except requests.RequestException:
        raise M365Error(
            "m365_unavailable", "Could not reach Microsoft 365.", "Try again in a minute."
        ) from None
    if response.status_code != 200:
        raise _graph_failure(response.status_code)

    item = response.json()
    if "folder" in item or "file" not in item:
        raise M365Error(
            "not_a_file",
            "That link or path is a folder, not a file.",
            "Give the link or path of a single PDF or EPUB file.",
        )
    name = str(item.get("name") or "")
    stem, dot, extension = name.rpartition(".")
    file_format = extension.lower() if dot else ""
    if file_format not in ALLOWED_FORMATS:
        raise M365Error(
            "unsupported_format",
            f"'{name}' is not a PDF or EPUB.",
            "Only PDF and EPUB files can go to the reMarkable.",
        )
    size = item.get("size")
    if isinstance(size, int) and size > limit:
        raise M365Error(
            "file_too_large",
            f"'{name}' is {size // (1024 * 1024)} MB; the limit is {limit // (1024 * 1024)} MB.",
            "Split the PDF, or send it through the local server.",
        )
    download_url = item.get("@microsoft.graph.downloadUrl")
    if not isinstance(download_url, str) or not download_url.startswith("https://"):
        raise M365Error(
            "m365_failed",
            "Microsoft 365 did not offer a download for that file.",
            "Check that you can download the file yourself.",
        )

    # The download address is pre-authorized and short-lived: no Graph token is
    # sent with it, and it is never put in an error or a log (it is a credential).
    try:
        download = session.get(download_url, stream=True, timeout=(10, 120))
        if download.status_code != 200:
            raise _graph_failure(download.status_code)
        chunks: list[bytes] = []
        received = 0
        for chunk in download.iter_content(chunk_size=1024 * 1024):
            received += len(chunk)
            if received > limit:
                raise M365Error(
                    "file_too_large",
                    f"'{name}' is larger than the {limit // (1024 * 1024)} MB limit.",
                    "Split the PDF, or send it through the local server.",
                )
            chunks.append(chunk)
    except requests.RequestException:
        raise M365Error(
            "m365_unavailable",
            "The download from Microsoft 365 failed.",
            "Try again in a minute.",
        ) from None
    return stem, file_format, b"".join(chunks)


def upload_bytes(client: Any, data: bytes, name: str, file_format: str, parent_folder: str) -> str:
    """Upload to the reMarkable cloud exactly as remarkable_upload's cloud branch does."""
    collection = client.get_meta_items()
    items_by_id = get_items_by_id(collection)
    parent_id = _resolve_parent_id(parent_folder, items_by_id, collection)
    if parent_id is None:
        folders = [get_item_path(i, items_by_id) for i in collection if i.is_folder]
        return make_error(
            error_type="folder_not_found",
            message=f"Folder not found: '{parent_folder}'",
            suggestion="Use remarkable_browse('/') to see available folders.",
            did_you_mean=folders[:5] if folders else None,
        )
    doc = client.upload_document(data, name, file_format, parent_id)
    return make_response(
        {
            "uploaded": True,
            "name": name,
            "uuid": doc.id,
            "format": file_format,
            "size_bytes": len(data),
            "parent_folder": parent_folder,
            "source": "microsoft-365",
            "transport": "cloud",
        },
        "Document sent from Microsoft 365 to the reMarkable cloud. "
        "Use remarkable_browse() to verify it appears.",
    )


def graph_token_from(ctx: Optional[Context]) -> Optional[str]:
    if ctx is None:
        return None
    try:
        headers = ctx.headers
    except Exception:  # outside a request (stdio, tests)
        return None
    if not headers:
        return None
    token = headers.get(GRAPH_HEADER)
    return token.strip() if isinstance(token, str) and token.strip() else None


def register(mcp: Any) -> None:
    """Add remarkable_upload_from_m365 to the server, when enabled()."""
    if not enabled():
        return

    @mcp.tool(annotations=UPLOAD_ANNOTATIONS)
    async def remarkable_upload_from_m365(
        source: str,
        parent_folder: str = "/",
        document_name: Optional[str] = None,
        ctx: Optional[Context] = None,
    ) -> str:
        """
        <usecase>Send a PDF or EPUB from OneDrive or SharePoint to the reMarkable.</usecase>
        <instructions>
        Fetches the file with the signed-in user's own Microsoft 365 access
        (read-only: only files that user can already open) and uploads it to the
        reMarkable cloud. Use this instead of remarkable_upload on the hosted
        server, which cannot read files on the user's computer.
        Requires the connector to be signed in with Microsoft 365.
        </instructions>
        <parameters>
        - source: A OneDrive or SharePoint link to the file (Share > Copy link,
          or the address bar while viewing it), or a path in the user's own
          OneDrive starting with "/", e.g. "/Documents/Contracts/Lease.pdf".
        - parent_folder: Destination folder on the tablet (default: root "/").
        - document_name: Name on the tablet (default: the file name without extension).
        </parameters>
        <examples>
        - remarkable_upload_from_m365("https://contoso.sharepoint.com/:b:/s/Team/Eabc...")
        - remarkable_upload_from_m365("/Documents/Report.pdf", parent_folder="/Work")
        </examples>
        """
        graph_token = graph_token_from(ctx)

        def _impl() -> str:
            error = _require_write_transport()
            if error:
                return error
            try:
                stem, file_format, data = fetch_file(
                    source, graph_token, requests.Session(), max_bytes()
                )
                return upload_bytes(
                    get_rmapi(), data, document_name or stem, file_format, parent_folder
                )
            except M365Error as e:
                return e.to_tool_error()
            except Exception as e:
                # The type only: a message could carry a URL with a credential in it.
                logger.warning("m365 upload failed: %s", type(e).__name__)
                return make_error(
                    error_type="upload_failed",
                    message=f"Sending the file failed ({type(e).__name__}).",
                    suggestion="Try again; if it keeps failing, check the server log.",
                )

        return await asyncio.to_thread(_impl)
