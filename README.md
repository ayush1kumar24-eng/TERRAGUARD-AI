# TerraGuard AI

**Geospatial intelligence and illegal-encroachment detection for land records.**
TerraGuard AI cross-checks what a Jamabandi / Khasra record *says* about a parcel against what multi-temporal satellite imagery *shows*, scores the mismatch with a transparent rule engine, and gives enforcement teams a dark-mode command dashboard to inspect, search, compare and report.

> **Demo data notice.** All parcels, owners, mutation numbers, inspection logs and notices are fictional, the zone polygons are illustrative, and the Sentinel-2 style imagery is synthetically generated (deterministic per parcel, so no downloads are needed). The maths - spectral indices, thresholds, vectorisation, overlaps - is real and runs identically on real Sentinel-2 L2A reflectance arrays you upload. Generated notices are demonstration documents, not legal instruments.

---

## Table of contents

1. [Problem statement](#problem-statement)
2. [Key features](#key-features)
3. [System architecture](#system-architecture)
4. [Folder structure](#folder-structure)
5. [Quick start](#quick-start)
6. [Using the dashboard](#using-the-dashboard)
7. [API reference](#api-reference)
8. [Data model and PostGIS](#data-model-and-postgis)
9. [How the analysis works](#how-the-analysis-works)
10. [Limitations](#limitations)

---

## Problem statement

Land records in India are maintained as text registers - the **Jamabandi** (record of rights) and **Khasra** (plot) maps - and are updated only when someone files a mutation. Encroachment on government, forest, panchayat, canal and floodplain land therefore goes unnoticed until it is entrenched: a farm plot quietly turns into godowns, a colony appears in a protected belt, a boundary wall creeps onto a neighbour.

Manual verification does not scale. Field teams need to know **where to look first**, **what changed and when**, and **why a parcel was flagged** - in a form that stands up to review.

TerraGuard AI automates the first pass:

- compares the sanctioned built-up area, permitted land use and change-of-land-use (CLU) status in the record with built-up area and land cover detected from imagery;
- checks overlap with restricted zones (Yamuna floodplain, Aravali protected belt, canal right-of-way) and with neighbouring khasras;
- ranks parcels by an explainable 0-100 risk score, with every point traceable to a named rule;
- produces evidence (before/after imagery, change maps, inspection notice, CSV/JSON register) for the follow-up.

## Key features

| Area | What you get |
|---|---|
| **Interactive map** | Leaflet map with dark and satellite bases, colour-coded Khasra polygons (green = legal, amber dashed = under review, red = high-risk), pulsing risk markers at district zoom, restricted-zone overlays, and detected building footprints for the selected parcel. |
| **Jamabandi inspector** | Record-of-rights card (khewat, khatoni, mutation, owner, occupant, land category, permitted/effective use, CLU status, area in m² and kanal-marla, sanctioned built-up) with a **record-vs-satellite** cross-check table and restricted-zone overlap. |
| **Change-detection viewer** | Side-by-side or swipe comparison of any two years (2023-2026) in true colour, NDVI, NDBI or change-map layers, a time-lapse player, full-screen mode, and a built-up / NDVI trajectory chart against the sanctioned area. |
| **Semantic search** | Natural-language search bar - *"illegal construction near Okhla"*, *"forest clearing in Aravali"* - ranking parcels by relevance, showing matched concepts, proximity to named places, and the best matching inspection-log snippet. Runs fully offline (no model download). |
| **Explainable risk engine** | Rules R0-R9 (restricted zone, built-up above record, land-use mismatch, construction in restricted zone, public land, rapid growth, vegetation loss, boundary spill, inbound encroachment, repeat violations) each add visible points. |
| **Re-scan pipeline** | Run a new scan per parcel: simulate additional construction, or upload your own `.npz` (bands B2, B3, B4, B8, B11) or PNG/JPEG tile, and see the risk score move. Scan history is stored. |
| **Compliance reporting** | One-click download of the flagged-parcel register (CSV or JSON), per-parcel exports, and printable *Encroachment Inspection Notices* with before/after imagery (save as PDF from the browser). |
| **Production schema** | `database/schema_postgis.sql` - PostGIS tables with GIST indexes, validity checks, views and spatial helper functions for the same data model. |

## System architecture

```mermaid
flowchart LR
    subgraph Browser["Browser - frontend/"]
        UI["index.html + style.css + app.js<br/>Leaflet map, inspector, viewer, search"]
    end

    subgraph API["FastAPI - backend/main.py"]
        R["REST endpoints /api/*"]
        S["Static files /static + index at /"]
    end

    subgraph Core["Analysis core"]
        GE["geospatial_engine.py<br/>scenes, NDVI/NDBI, vectorisation,<br/>overlaps, rule engine, rendering"]
        SS["semantic_search.py<br/>concept-aware TF-IDF + char n-grams<br/>+ place proximity"]
        RP["reports.py<br/>CSV, JSON, HTML notice"]
    end

    DB[("SQLite<br/>database/terraguard.db")]
    PG[("PostGIS<br/>schema_postgis.sql<br/>production target")]
    SEED["seed_data.py<br/>15 synthetic khasras + zones"]

    UI -- "fetch JSON / images" --> R
    UI -- "HTML, CSS, JS" --> S
    R --> GE
    R --> SS
    R --> RP
    R <--> DB
    SEED -- "first start / reset" --> DB
    DB -. "same data model" .-> PG
```

**Request flow.** On start-up the API creates and seeds the SQLite database (if empty) by running the real geospatial engine over every seed parcel, then builds the neighbour index and the semantic index in memory. The browser loads `/`, then calls `/api/stats`, `/api/zones` and `/api/parcels`; selecting a parcel pulls `/api/parcels/{id}` plus server-rendered imagery tiles from `/api/parcels/{id}/imagery`.

## Folder structure

```text
terraguard-ai/
├── main.py                    # root shim: lets you run `uvicorn main:app --reload`
├── requirements.txt           # Python dependencies
├── README.md
├── .gitignore
│
├── backend/                   # FastAPI application (Python package)
│   ├── __init__.py
│   ├── main.py                # routes, static mount, lifespan start-up
│   ├── database.py            # SQLite storage, schema, seeding, query helpers
│   ├── geospatial_engine.py   # imagery synthesis, indices, vectorisation, rule engine, rendering
│   ├── semantic_search.py     # offline text-guided retrieval
│   ├── reports.py             # CSV / JSON register and HTML inspection notice
│   └── seed_data.py           # 15 synthetic khasra parcels, 3 restricted zones
│
├── frontend/                  # served by FastAPI: "/" -> index.html, "/static/*" -> this folder
│   ├── index.html             # dashboard shell
│   ├── style.css              # dark command-centre theme
│   └── app.js                 # map, inspector, viewer, search, reports (vanilla JS + Leaflet)
│
└── database/
    ├── schema_postgis.sql     # production PostGIS schema (GIST indexes, views, functions)
    └── terraguard.db          # SQLite demo database - created automatically, git-ignored
```

`backend/main.py` resolves the project root as the parent of `backend/`, serves `frontend/` at `/static`, and stores the SQLite file in `database/`, which is why the folders must sit side by side exactly as above.

## Quick start

Requires **Python 3.10+**. From the project root:

```bash
pip install -r requirements.txt
uvicorn main:app --reload
```

Then open **http://127.0.0.1:8000** (interactive API docs at `/docs`).

The first start builds `database/terraguard.db` from the seed data - this takes a few seconds while the engine analyses the 15 parcels. No API keys, downloads or external services are needed. The map's base tiles (CARTO / Esri), the Leaflet library and the web font are loaded from public CDNs, so the browser needs internet access; without it the parcels, zones and all analysis still work on a plain dark canvas.

<details>
<summary>Recommended: use a virtual environment</summary>

```bash
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --reload
```
</details>

`uvicorn backend.main:app --reload` is equivalent; the root `main.py` is just a one-line import of the same app.

## Using the dashboard

1. **Scan the map.** Red pulsing markers are high-risk parcels; zoom in to see the Khasra polygons. Use the status chips in the sidebar to filter.
2. **Search in plain language.** Press `/` and type, for example, `agricultural land converted to warehouses` or `floodplain encroachment`. Results are ranked, matched concepts are shown as tags, and non-matching parcels dim on the map.
3. **Inspect a parcel.** Click a polygon, marker or list row. The inspector has four tabs:
   - **Jamabandi** - the land record, record-vs-satellite checks, restricted-zone overlap.
   - **Findings** - the verdict, rule-engine findings with points, inbound encroachment, prior notices, inspection log.
   - **Change detection** - pick the years and layer for the side-by-side (or swipe) viewer, play the time-lapse, expand to full screen.
   - **Actions** - re-scan with simulated growth or an uploaded tile, generate an inspection notice, download a parcel report, review scan history.
4. **Download the compliance report.** The top-right button downloads the flagged-parcel register as CSV in one click; the caret offers JSON and all-parcel variants.

Keyboard: `/` focus search, `Esc` close viewer / inspector / search.

## API reference

All endpoints are defined in `backend/main.py`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Liveness and parcel count |
| GET | `/api/zones` | Restricted zones as a GeoJSON FeatureCollection |
| GET | `/api/parcels?bbox=minLon,minLat,maxLon,maxLat&status=high_risk,under_review` | Parcels as GeoJSON with summary properties |
| GET | `/api/parcels/{id}` | Full detail: Jamabandi record, metrics per year, verdict and findings, zone overlap, inbound encroachment, footprints, logs, scans, notices |
| GET | `/api/parcels/{id}/timeseries` | Built-up area, built fraction, NDVI and NDBI for 2023-2026 |
| GET | `/api/parcels/{id}/imagery?year=2026&layer=rgb\|ndvi\|ndbi\|change` | Rendered JPEG tile (change layer is relative to 2023) |
| GET | `/api/parcels/{id}/sample-tile.npz?year=2026` | Downloadable `.npz` band tile to try the upload scan |
| GET | `/api/stats` | Portfolio totals, status counts, encroachment by land use, built-up by year |
| GET | `/api/search?q=...&limit=10` | Semantic search with matched concepts, proximity and snippets |
| POST | `/api/analyze-parcel` | Multipart: `parcel_id`, `mode` (`simulate` / `upload`), `growth_pct`, optional `file` (max 15 MB) |
| POST | `/api/parcels/{id}/notice` | Create an inspection notice record |
| GET | `/api/notices/{slug}[?download=1]` | Printable notice HTML |
| GET | `/api/report?format=csv\|json&status=...&ids=...` | Compliance register download |
| POST | `/api/reset-demo` | Rebuild the demo database from seed data |

## Data model and PostGIS

The running demo uses SQLite (zero setup; GeoJSON stored as text with bounding-box columns). `database/schema_postgis.sql` is the production schema for the **same five tables** - `zones`, `parcels`, `inspection_logs`, `scans`, `notices` - plus an optional `structure_footprints` table:

- `geometry(Polygon, 4326)` columns with **GIST** indexes on parcels, zones and footprints, a centroid point index, and a geography index for metre-based `ST_DWithin` queries;
- JSONB for the engine output (`analysis`, `imagery_params`, `prior_notices`), `DATE` / `TIMESTAMPTZ` for dates;
- `CHECK` constraints for status, risk score, confidence and geometry validity;
- a trigger that keeps centroid and bbox columns consistent with `geom`;
- views and functions: `v_parcel_zone_overlap`, `v_flagged_parcels`, `parcels_geojson(bbox, status[])`, `parcels_within(id, metres)`, `zone_overlaps(id)`, `refresh_structure_footprints(year)`.

```bash
createdb terraguard
psql -d terraguard -v ON_ERROR_STOP=1 -f database/schema_postgis.sql
```

The script is idempotent (safe to re-run) and requires PostgreSQL 12+ with PostGIS 3. It was validated against a real PostGIS engine by loading the 15 seed parcels, 3 zones and 40 inspection logs; zone overlaps computed in SQL match the engine's values. Note that the shipped API still talks to SQLite - pointing it at PostgreSQL means replacing the connection and SQL layer in `backend/database.py`; the schema is the target model for that port.

## How the analysis works

1. **Scenes.** For each parcel the engine synthesises Sentinel-2 style bands (B2, B3, B4, B8, B11) for 2023-2026 - or parses your uploaded `.npz` / PNG / JPEG tile.
2. **Indices.** NDVI (vegetation), NDBI (built-up), a built-up index and MNDWI (water).
3. **Detection.** Built-up pixels are thresholded, vectorised into footprints with Shapely, and measured inside the khasra, spilling over its boundary, and overlapping neighbouring parcels and restricted zones (metric work in UTM 43N).
4. **Rule engine.** Measurements are compared with the Jamabandi record. Rules R0-R9 add points to a 0-100 score; thresholds map the score to **Legal**, **Under review** or **High-risk** with a confidence value. Every finding states its rule code, evidence and points.
5. **Search.** Each parcel becomes a document (record, findings, inspection logs). Queries are matched with concept-aware TF-IDF (synonyms such as *unauthorised / encroachment / pucca* share concept tokens) blended with character n-grams for spelling tolerance, plus boosts for risk wording and a built-in gazetteer of nearby places.

## Limitations

- Imagery is synthetic and the cadastral data is fictional; this is a working MVP, not an enforcement system.
- Semantic search is lexical-conceptual (TF-IDF), not a neural embedding model; it is fast and offline but only as good as its concept lists.
- Scans are stored, but a scan does not rewrite the parcel's stored verdict - the dashboard shows the before/after comparison.
- There is no authentication or multi-user access control; do not expose the demo server publicly as-is.
