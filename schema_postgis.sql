-- ============================================================================
-- TerraGuard AI - production PostGIS schema
-- ----------------------------------------------------------------------------
-- Mirrors the SQLite data model in backend/database.py (zones, parcels,
-- inspection_logs, scans, notices) and the records produced by
-- backend/seed_data.py, with these production upgrades:
--
--   * GeoJSON TEXT columns      -> geometry(Polygon, 4326) columns + GIST indexes
--   * bbox columns (minx..maxy) -> kept (API-compatible) but maintained by trigger;
--                                  viewport queries should use  geom && ST_MakeEnvelope(...)
--   * JSON TEXT columns         -> JSONB
--   * date / timestamp TEXT     -> DATE / TIMESTAMPTZ
--   * CHECK constraints for status, risk, confidence and geometry validity
--   * structure_footprints      -> optional normalised table of detected building
--                                  footprints (filled from parcels.analysis by
--                                  refresh_structure_footprints())
--
-- Coordinates are stored in WGS-84 (EPSG:4326). Metric work (areas, overlaps)
-- is done in UTM 43N (EPSG:32643), the same CRS used by geospatial_engine.py.
--
-- Usage:
--     createdb terraguard
--     psql -d terraguard -v ON_ERROR_STOP=1 -f database/schema_postgis.sql
--
-- The script is idempotent: re-running it never drops data.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS postgis;

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------

-- GeoJSON (text or jsonb) -> WGS-84 geometry, repaired if necessary.
CREATE OR REPLACE FUNCTION geom_from_geojson(p_geojson text)
RETURNS geometry
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS
$$
    SELECT ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(p_geojson), 4326));
$$;

-- ---------------------------------------------------------------------------
-- zones : restricted-zone overlays (floodplain, forest / eco-sensitive, canal ROW)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS zones (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    type         TEXT NOT NULL CHECK (type IN ('floodplain', 'forest', 'row')),
    description  TEXT,
    geom         geometry(Polygon, 4326) NOT NULL,
    CONSTRAINT zones_geom_valid CHECK (ST_IsValid(geom))
);
CREATE INDEX IF NOT EXISTS idx_zones_geom ON zones USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_zones_type ON zones (type);

-- ---------------------------------------------------------------------------
-- parcels : Khasra land parcels joined with their Jamabandi record and the
--           latest analysis verdict
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS parcels (
    id                     TEXT PRIMARY KEY,                 -- e.g. KH-0319-JTP

    -- cadastral identity (Khasra / revenue hierarchy)
    khasra_no              TEXT NOT NULL,
    village                TEXT,
    tehsil                 TEXT,
    district               TEXT,
    state                  TEXT,

    -- Jamabandi record of rights
    owner                  TEXT,
    owner_type             TEXT,        -- private | panchayat | government | forest_dept | irrigation_dept
    occupant               TEXT,
    permitted_use          TEXT,
    effective_use          TEXT,        -- permitted use after any approved change of land use
    land_category          TEXT,
    jamabandi_year         TEXT,        -- revenue year, e.g. '2019-20'
    khewat_no              TEXT,
    khatoni_no             TEXT,
    mutation_no            TEXT,
    clu_status             TEXT,        -- 'None' or 'Approved - <ref> (<use>)'
    clu_ref                TEXT,
    sanctioned_built_sqm   DOUBLE PRECISION CHECK (sanctioned_built_sqm >= 0),
    area_sqm               DOUBLE PRECISION CHECK (area_sqm >= 0),
    area_kanal_marla       TEXT,

    -- geometry (maintained by trigger tg_parcels_derive_geometry)
    geom                   geometry(Polygon, 4326) NOT NULL,
    centroid               geometry(Point, 4326),
    centroid_lat           DOUBLE PRECISION,
    centroid_lon           DOUBLE PRECISION,
    minx                   DOUBLE PRECISION,
    miny                   DOUBLE PRECISION,
    maxx                   DOUBLE PRECISION,
    maxy                   DOUBLE PRECISION,

    -- engine output
    imagery_params         JSONB NOT NULL DEFAULT '{}'::jsonb,   -- synthetic-scene parameters / spill point
    analysis               JSONB NOT NULL DEFAULT '{}'::jsonb,   -- metrics per year, footprints, zone_overlap, inbound, verdict
    detected_use           TEXT,
    status                 TEXT NOT NULL DEFAULT 'legal'
                           CHECK (status IN ('legal', 'under_review', 'high_risk')),
    risk_level             TEXT CHECK (risk_level IN ('low', 'medium', 'high')),
    risk_score             INTEGER CHECK (risk_score BETWEEN 0 AND 100),
    encroachment_area_sqm  DOUBLE PRECISION CHECK (encroachment_area_sqm >= 0),
    unauthorized_built_sqm DOUBLE PRECISION CHECK (unauthorized_built_sqm >= 0),
    spill_sqm              DOUBLE PRECISION CHECK (spill_sqm >= 0),
    inbound_sqm            DOUBLE PRECISION CHECK (inbound_sqm >= 0),
    confidence             DOUBLE PRECISION CHECK (confidence BETWEEN 0 AND 1),
    last_inspection        DATE,
    prior_notices          JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{no, date, outcome}, ...]

    -- full-text search over the human-readable record (complements /api/search)
    search_tsv             tsvector GENERATED ALWAYS AS (
        to_tsvector('simple',
            coalesce(khasra_no, '') || ' ' || coalesce(village, '') || ' ' || coalesce(tehsil, '') || ' ' ||
            coalesce(district, '') || ' ' || coalesce(owner, '') || ' ' || coalesce(occupant, '') || ' ' ||
            coalesce(permitted_use, '') || ' ' || coalesce(land_category, '') || ' ' || coalesce(detected_use, ''))
    ) STORED,

    CONSTRAINT parcels_geom_valid CHECK (ST_IsValid(geom))
);

-- spatial indexes
CREATE INDEX IF NOT EXISTS idx_parcels_geom      ON parcels USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_parcels_centroid  ON parcels USING GIST (centroid);
CREATE INDEX IF NOT EXISTS idx_parcels_geog      ON parcels USING GIST ((geom::geography));   -- metre-based ST_DWithin
-- attribute indexes (mirror idx_parcels_status / idx_parcels_bbox of the SQLite schema)
CREATE INDEX IF NOT EXISTS idx_parcels_status    ON parcels (status);
CREATE INDEX IF NOT EXISTS idx_parcels_bbox      ON parcels (minx, maxx, miny, maxy);
CREATE INDEX IF NOT EXISTS idx_parcels_risk      ON parcels (risk_score DESC, id);
CREATE INDEX IF NOT EXISTS idx_parcels_village   ON parcels (village);
CREATE INDEX IF NOT EXISTS idx_parcels_owner_type ON parcels (owner_type);
CREATE INDEX IF NOT EXISTS idx_parcels_search    ON parcels USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_parcels_analysis  ON parcels USING GIN (analysis jsonb_path_ops);

-- keep centroid and bbox columns consistent with geom
CREATE OR REPLACE FUNCTION tg_parcels_derive_geometry() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
    NEW.centroid     := ST_Centroid(NEW.geom);
    NEW.centroid_lat := ST_Y(NEW.centroid);
    NEW.centroid_lon := ST_X(NEW.centroid);
    NEW.minx := ST_XMin(NEW.geom);
    NEW.miny := ST_YMin(NEW.geom);
    NEW.maxx := ST_XMax(NEW.geom);
    NEW.maxy := ST_YMax(NEW.geom);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_parcels_derive_geometry ON parcels;
CREATE TRIGGER tg_parcels_derive_geometry
    BEFORE INSERT OR UPDATE OF geom ON parcels
    FOR EACH ROW EXECUTE FUNCTION tg_parcels_derive_geometry();

-- ---------------------------------------------------------------------------
-- inspection_logs : field-inspector remarks (feed the semantic search index)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inspection_logs (
    id         BIGSERIAL PRIMARY KEY,
    parcel_id  TEXT NOT NULL REFERENCES parcels (id) ON DELETE CASCADE,
    log_date   DATE,
    inspector  TEXT,
    text       TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_parcel ON inspection_logs (parcel_id, log_date DESC);
CREATE INDEX IF NOT EXISTS idx_logs_fts    ON inspection_logs USING GIN (to_tsvector('simple', coalesce(text, '')));

-- ---------------------------------------------------------------------------
-- scans : every change-detection run (simulated or uploaded tile)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scans (
    id                    BIGSERIAL PRIMARY KEY,
    parcel_id             TEXT NOT NULL REFERENCES parcels (id) ON DELETE CASCADE,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    mode                  TEXT CHECK (mode IN ('simulate', 'upload')),
    method                TEXT,
    new_construction_sqm  DOUBLE PRECISION,
    built_inside_sqm      DOUBLE PRECISION,
    risk_score_before     INTEGER,
    risk_score_after      INTEGER,
    status_after          TEXT CHECK (status_after IN ('legal', 'under_review', 'high_risk')),
    summary               TEXT
);
CREATE INDEX IF NOT EXISTS idx_scans_parcel  ON scans (parcel_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_scans_created ON scans (created_at DESC);

-- ---------------------------------------------------------------------------
-- notices : generated encroachment inspection notices
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notices (
    id                     BIGSERIAL PRIMARY KEY,
    notice_no              TEXT NOT NULL UNIQUE,            -- TG/ENC/<year>/<khasra digits>-<seq>
    parcel_id              TEXT NOT NULL REFERENCES parcels (id) ON DELETE CASCADE,
    issued_at              TIMESTAMPTZ,
    response_due           DATE,
    status                 TEXT,
    encroachment_area_sqm  DOUBLE PRECISION,
    risk_score             INTEGER,
    issued_by              TEXT
);
CREATE INDEX IF NOT EXISTS idx_notices_parcel ON notices (parcel_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_notices_due    ON notices (response_due);

-- ---------------------------------------------------------------------------
-- structure_footprints : optional normalised view of detected buildings so they
-- can be queried spatially (e.g. footprints that cross a khasra boundary)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS structure_footprints (
    id         BIGSERIAL PRIMARY KEY,
    parcel_id  TEXT NOT NULL REFERENCES parcels (id) ON DELETE CASCADE,
    year       SMALLINT NOT NULL,
    geom       geometry(Polygon, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_footprints_geom   ON structure_footprints USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_footprints_parcel ON structure_footprints (parcel_id, year);

-- Rebuild structure_footprints for one analysis year from parcels.analysis.
-- The seeded analysis stores the footprints of the latest scene (2026).
-- Returns the number of footprints written.
CREATE OR REPLACE FUNCTION refresh_structure_footprints(p_year smallint DEFAULT 2026)
RETURNS bigint
LANGUAGE plpgsql AS
$$
DECLARE
    n bigint;
BEGIN
    DELETE FROM structure_footprints WHERE year = p_year;

    INSERT INTO structure_footprints (parcel_id, year, geom)
    SELECT p.id, p_year,
           (ST_Dump(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON((f.feature -> 'geometry')::text), 4326)))).geom
    FROM parcels p
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(p.analysis -> 'footprints' -> 'features') = 'array'
             THEN p.analysis -> 'footprints' -> 'features' ELSE '[]'::jsonb END
    ) AS f(feature)
    WHERE f.feature -> 'geometry' IS NOT NULL;

    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$$;

-- ---------------------------------------------------------------------------
-- views and query functions used by dashboards / BI tools
-- ---------------------------------------------------------------------------

-- Share of every parcel that lies inside every restricted zone (metric CRS).
CREATE OR REPLACE VIEW v_parcel_zone_overlap AS
SELECT p.id                                   AS parcel_id,
       z.id                                   AS zone_id,
       z.name                                 AS zone_name,
       round((ST_Area(ST_Transform(ST_Intersection(p.geom, z.geom), 32643))
              / NULLIF(ST_Area(ST_Transform(p.geom, 32643)), 0))::numeric, 4) AS overlap_ratio
FROM parcels p
JOIN zones   z ON p.geom && z.geom AND ST_Intersects(p.geom, z.geom);

-- The flagged-parcel register behind the compliance report (CSV / JSON).
CREATE OR REPLACE VIEW v_flagged_parcels AS
SELECT p.id                                       AS parcel_id,
       p.khasra_no, p.village, p.tehsil, p.district, p.state,
       p.owner, p.owner_type, p.permitted_use, p.effective_use, p.detected_use,
       p.status, p.risk_level, p.risk_score,
       p.encroachment_area_sqm, p.unauthorized_built_sqm, p.spill_sqm, p.inbound_sqm,
       p.sanctioned_built_sqm,
       (p.analysis -> 'metrics' -> '2023' ->> 'built_inside_sqm')::double precision AS built_2023_sqm,
       (p.analysis -> 'metrics' -> '2026' ->> 'built_inside_sqm')::double precision AS built_2026_sqm,
       (p.analysis -> 'metrics' -> '2023' ->> 'ndvi_mean')::double precision        AS ndvi_2023,
       (p.analysis -> 'metrics' -> '2026' ->> 'ndvi_mean')::double precision        AS ndvi_2026,
       p.confidence, p.last_inspection,
       p.centroid_lat, p.centroid_lon,
       p.geom
FROM parcels p
WHERE p.status <> 'legal'
ORDER BY p.risk_score DESC, p.id;

-- GeoJSON FeatureCollection equivalent of GET /api/parcels
--   p_bbox   : {minLon, minLat, maxLon, maxLat} or NULL
--   p_status : e.g. ARRAY['high_risk','under_review'] or NULL
CREATE OR REPLACE FUNCTION parcels_geojson(
    p_bbox   double precision[] DEFAULT NULL,
    p_status text[]             DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE AS
$$
    SELECT jsonb_build_object(
        'type', 'FeatureCollection',
        'features', COALESCE(jsonb_agg(
            jsonb_build_object(
                'type', 'Feature',
                'id', p.id,
                'geometry', ST_AsGeoJSON(p.geom)::jsonb,
                'properties', jsonb_build_object(
                    'id', p.id, 'khasra_no', p.khasra_no, 'village', p.village, 'tehsil', p.tehsil,
                    'district', p.district, 'state', p.state, 'owner', p.owner, 'owner_type', p.owner_type,
                    'permitted_use', p.permitted_use, 'effective_use', p.effective_use,
                    'detected_use', p.detected_use, 'status', p.status,
                    'status_label', p.analysis -> 'verdict' ->> 'status_label',
                    'risk_level', p.risk_level, 'risk_score', p.risk_score,
                    'encroachment_area_sqm', p.encroachment_area_sqm, 'confidence', p.confidence,
                    'area_sqm', p.area_sqm, 'centroid', jsonb_build_array(p.centroid_lat, p.centroid_lon))
            ) ORDER BY p.risk_score DESC, p.id), '[]'::jsonb))
    FROM parcels p
    WHERE (p_bbox IS NULL OR p.geom && ST_MakeEnvelope(p_bbox[1], p_bbox[2], p_bbox[3], p_bbox[4], 4326))
      AND (p_status IS NULL OR p.status = ANY (p_status));
$$;

-- Parcels whose boundary lies within p_metres of the given parcel (geodesic).
CREATE OR REPLACE FUNCTION parcels_within(p_parcel_id text, p_metres double precision DEFAULT 250)
RETURNS TABLE (parcel_id text, khasra_no text, owner text, status text, distance_m double precision)
LANGUAGE sql STABLE AS
$$
    SELECT o.id, o.khasra_no, o.owner, o.status,
           ST_Distance(o.geom::geography, s.geom::geography)
    FROM parcels s
    JOIN parcels o ON o.id <> s.id AND ST_DWithin(o.geom::geography, s.geom::geography, p_metres)
    WHERE s.id = p_parcel_id
    ORDER BY 5, o.id;
$$;

-- Zones that intersect the given parcel, with the overlapped area in m2.
CREATE OR REPLACE FUNCTION zone_overlaps(p_parcel_id text)
RETURNS TABLE (zone_id text, zone_name text, overlap_sqm double precision, overlap_ratio double precision)
LANGUAGE sql STABLE AS
$$
    SELECT z.id, z.name,
           ST_Area(ST_Transform(ST_Intersection(p.geom, z.geom), 32643)),
           ST_Area(ST_Transform(ST_Intersection(p.geom, z.geom), 32643))
               / NULLIF(ST_Area(ST_Transform(p.geom, 32643)), 0)
    FROM parcels p
    JOIN zones z ON p.geom && z.geom AND ST_Intersects(p.geom, z.geom)
    WHERE p.id = p_parcel_id
    ORDER BY 3 DESC;
$$;

COMMENT ON TABLE zones                IS 'Restricted-zone overlays (floodplain, forest / eco-sensitive belt, canal right-of-way).';
COMMENT ON TABLE parcels              IS 'Khasra parcels joined with Jamabandi record and the latest engine verdict.';
COMMENT ON TABLE inspection_logs      IS 'Field inspection remarks; indexed by the semantic search.';
COMMENT ON TABLE scans                IS 'Change-detection scan history (simulated or uploaded Sentinel-2 style tiles).';
COMMENT ON TABLE notices              IS 'Generated encroachment inspection notices (demo documents).';
COMMENT ON TABLE structure_footprints IS 'Optional normalised building footprints derived from parcels.analysis.';
COMMENT ON COLUMN parcels.geom        IS 'Khasra boundary, WGS-84 polygon.';
COMMENT ON COLUMN parcels.analysis    IS 'JSONB: metrics per year (2023-2026), footprints GeoJSON, zone_overlap, inbound, verdict.';
