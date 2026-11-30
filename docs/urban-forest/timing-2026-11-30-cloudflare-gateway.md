# Timing test: the hosted server on Cloudflare (build step 3)

Dated 2026-11-30, with runs on 2026-11-16 and 2026-11-30. This is the timing test from
`deploy/cloudflare/README.md`, run against the deployed gateway on its `workers.dev`
address. Counts and timings only; no document names.

## Setup

- Deployed through Workers Builds from `release`. Container instance type `basic` (1/4 vCPU,
  1 GiB), `sleepAfter` 10 minutes, at most 2 instances.
- Client: `scripts/local/verify_cloud_mcp.py --url <gateway>/mcp --document <path>` from
  David's computer, with the temporary gateway token. Read checks only (no `--writes`).
- Documents: one handwritten Paper Pro notebook, and one PDF (the guide reMarkable puts on
  every tablet).
- Each time is one run, measured by the client, so it includes the network round trip.

## Results (milliseconds)

| Step | First start ever | Warm | Cold (woken from sleep) | Warm, PDF |
|---|---|---|---|---|
| `00 initialize` (includes any container start) | 4687 | 260 | 3718 | 221 |
| `01 remarkable_status` (first reMarkable call) | 3218 | 1007 | 5692 | 1082 |
| `02 remarkable_browse` | 617 | 469 | 455 | 953 |
| `03 remarkable_read` | — ¹ | 3105 | 3004 | 5892 |
| `04 remarkable_image` (one page render) | — ¹ | 4404 | 2427 | 5188 |

¹ That run stopped at `remarkable_read`, because the document argument was left as the
placeholder. Its first three lines are still valid.

- **First start ever** (2026-11-16): the first request after the first deploy.
- **Warm** (2026-11-16): about five minutes after the first run.
- **Cold** (2026-11-30): after 14 days with no requests, so the container had long been
  asleep.
- **Warm, PDF** (2026-11-30): about one minute after the cold run.

Every check passed in all the complete runs: status (signed in, library changes on), browse,
read, render. The gateway lists 14 tools.

## What this means

- **Waking from sleep costs about 9–10 seconds** before the first answer: about 3.7 s for
  the container to start (`initialize`), plus about 5.7 s for the first reMarkable call,
  which signs in to reMarkable again because the container's disk is fresh. Calls after
  that run at warm speed.
- **Warm calls** answer in about 0.2–1 s for status and browse. Reading or rendering a page
  takes about 2.5–6 s, because the server downloads the document from reMarkable's cloud
  and does the OCR and rendering itself.
- `basic` handled both documents without running out of memory. A long PDF has not been
  tried yet.
- **For phase 3 (spec section 4.1):** one wait of about 10 seconds at the start of a
  session is unlikely to hurt the assistants' work. Nothing here triggers phase 3. The
  four weeks of real use still decide it.

## Not measured yet

- A long PDF (memory on `basic`).
- `--writes` through the gateway (library changes).
- The Worker's own log lines (`mcp POST user=… status=… ms=…`) were not exported. The times
  above come from the client.
