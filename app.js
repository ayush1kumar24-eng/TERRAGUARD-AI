/* ==========================================================================
   TerraGuard AI - Geospatial Command Dashboard (vanilla JS + Leaflet)
   Talks to the FastAPI backend in backend/main.py:

     GET  /api/stats  /api/zones  /api/parcels  /api/parcels/{id}
     GET  /api/parcels/{id}/timeseries  /api/parcels/{id}/imagery?year=&layer=
     GET  /api/search?q=          POST /api/analyze-parcel (multipart)
     POST /api/parcels/{id}/notice   GET /api/notices/{slug}
     GET  /api/report?format=csv|json&status=&ids=      POST /api/reset-demo
   ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------- constants */
  const STATUS = {
    legal:        { label: 'Legal / compliant',      short: 'Legal',        color: '#3ddc97' },
    under_review: { label: 'Under review',           short: 'Under review', color: '#f5b83d' },
    high_risk:    { label: 'High-risk encroachment', short: 'High risk',    color: '#ff5d5d' },
  };
  const STATUS_ORDER = ['high_risk', 'under_review', 'legal'];
  const ZONE_STYLE = {
    floodplain: { color: '#4aa3ff', fill: '#4aa3ff' },
    forest:     { color: '#53c27a', fill: '#53c27a' },
    row:        { color: '#b497ff', fill: '#b497ff' },
  };
  const LAYERS = [
    { id: 'rgb',    label: 'True colour' },
    { id: 'ndvi',   label: 'NDVI' },
    { id: 'ndbi',   label: 'NDBI' },
    { id: 'change', label: 'Change' },
  ];
  const SCAN_IMAGES = [
    { id: 'rgb', label: 'True colour' }, { id: 'ndvi', label: 'NDVI' }, { id: 'ndbi', label: 'NDBI' },
    { id: 'change', label: 'Change vs 2023' }, { id: 'change_latest', label: 'Change vs 2026' },
  ];
  const EXAMPLES = [
    'illegal construction near Okhla',
    'agricultural land converted to warehouses',
    'forest clearing in Aravali',
    'floodplain encroachment',
    'panchayat land boundary spill',
  ];
  const DEFAULT_YEARS = [2023, 2024, 2025, 2026];

  /* ------------------------------------------------------------------ state */
  const S = {
    features: [], byId: new Map(), zones: new Map(), stats: null,
    filters: new Set(STATUS_ORDER), search: null,
    selected: null, detail: null, tab: 'record', years: DEFAULT_YEARS,
    layers: new Map(), pins: new Map(), ts: new Map(),
    view: { left: 2023, right: 2026, layer: 'rgb', mode: 'side', full: false },
    scan: { mode: 'simulate', growth: 4, result: null, img: 'rgb' },
    playTimer: null,
  };
  let map, parcelLayer, pinLayer, zoneLayer, fpLayer;

  /* ---------------------------------------------------------------- helpers */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n, d = 0) => (n == null || isNaN(n) ? '-' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: d, minimumFractionDigits: d }));
  const pct = (n, d = 0) => (n == null || isNaN(n) ? '-' : (Number(n) * 100).toFixed(d) + '%');
  const area = (sqm) => (sqm >= 100000 ? `${num(sqm / 10000, 2)} ha` : `${num(sqm)} m²`);
  const title = (s) => String(s ?? '').replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
  const colorOf = (st) => (STATUS[st] || STATUS.legal).color;
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  async function api(path, opts) {
    const res = await fetch(path, opts);
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const j = await res.json();
        if (j && j.detail) msg = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail);
      } catch (_) { /* non-JSON error body */ }
      throw new Error(msg);
    }
    return res.json();
  }

  function toast(msg, kind = 'info', ms = 4200) {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), ms);
  }

  function download(url) {
    const a = document.createElement('a');
    a.href = url; a.download = ''; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
  }

  /* ------------------------------------------------------------------- boot */
  async function boot() {
    try {
      const [stats, zones, parcels] = await Promise.all([api('/api/stats'), api('/api/zones'), api('/api/parcels')]);
      S.stats = stats;
      zones.features.forEach((z) => S.zones.set(z.properties.id, z.properties));
      S.features = parcels.features;
      S.byId = new Map(S.features.map((f) => [f.id, f]));
      initMap(zones);
      renderKPIs(); renderChips(); renderInsights(); renderList(); drawParcels();
      fitAll();
      $('#mapLoading').hidden = true;
      bindGlobalEvents();
      const hash = decodeURIComponent(location.hash.slice(1));
      if (hash && S.byId.has(hash)) selectParcel(hash);
    } catch (err) {
      $('#mapLoading').textContent = 'Could not reach the TerraGuard API: ' + err.message;
      toast('API unavailable: ' + err.message, 'error', 8000);
    }
  }

  async function reloadData() {
    const [stats, parcels] = await Promise.all([api('/api/stats'), api('/api/parcels')]);
    S.stats = stats; S.features = parcels.features;
    S.byId = new Map(S.features.map((f) => [f.id, f]));
    renderKPIs(); renderChips(); renderInsights(); renderList(); drawParcels();
  }

  /* -------------------------------------------------------------------- map */
  function initMap(zonesGeoJSON) {
    map = L.map('map', { zoomControl: true, zoomSnap: 0.25, minZoom: 8, maxZoom: 19 }).setView([28.43, 77.25], 11);
    map.createPane('zones').style.zIndex = 350;
    map.createPane('parcels').style.zIndex = 450;
    map.createPane('footprints').style.zIndex = 470;

    const dark = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      subdomains: 'abcd', maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
    }).addTo(map);
    const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19, attribution: 'Tiles &copy; Esri &mdash; Maxar, Earthstar Geographics',
    });

    zoneLayer = L.geoJSON(zonesGeoJSON, {
      pane: 'zones', interactive: false,
      style: (f) => {
        const z = ZONE_STYLE[f.properties.type] || { color: '#8899aa', fill: '#8899aa' };
        return { color: z.color, weight: 1.5, dashArray: '6 5', fillColor: z.fill, fillOpacity: 0.12, pane: 'zones' };
      },
      onEachFeature: (f, layer) => f.properties.type !== 'row' && layer.bindTooltip(esc(f.properties.name), { permanent: true, direction: 'center', className: 'zone-tip', opacity: 0.85 }),
    }).addTo(map);
    parcelLayer = L.featureGroup().addTo(map);
    pinLayer = L.layerGroup();
    fpLayer = L.layerGroup().addTo(map);

    L.control.layers({ 'Dark base': dark, 'Satellite base': sat },
      { 'Restricted zones': zoneLayer, 'Khasra parcels': parcelLayer, 'Detected structures': fpLayer },
      { collapsed: true, position: 'topright' }).addTo(map);
    L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map);

    map.on('zoomend', updatePins);
    map.on('zoomend', () => $('#map').classList.toggle('z-hi', map.getZoom() >= 14));
    updatePins();
  }

  function updatePins() {
    const show = map.getZoom() < 13;
    if (show && !map.hasLayer(pinLayer)) pinLayer.addTo(map);
    if (!show && map.hasLayer(pinLayer)) map.removeLayer(pinLayer);
  }

  function isVisible(f) { return S.filters.has(f.properties.status); }

  function parcelStyle(f) {
    const st = f.properties.status, c = colorOf(st);
    const sel = S.selected === f.id;
    const dim = S.search && !S.search.map.has(f.id);
    const hit = S.search && S.search.map.has(f.id);
    return {
      pane: 'parcels', color: sel ? '#ffffff' : hit ? '#2ee6c5' : c, weight: sel ? 3 : hit ? 3 : st === 'high_risk' ? 2.2 : 1.6,
      fillColor: c, fillOpacity: dim ? 0.05 : sel ? 0.5 : st === 'high_risk' ? 0.38 : 0.28, opacity: dim ? 0.25 : 1,
      dashArray: st === 'under_review' ? '5 3' : null,
    };
  }

  function pinIcon(f) {
    const sel = S.selected === f.id;
    const dim = S.search && !S.search.map.has(f.id);
    const size = sel ? 22 : 16;
    return L.divIcon({
      className: `tg-pin ${f.properties.status === 'high_risk' ? 'high' : ''} ${dim ? 'dim' : ''} ${sel ? 'sel' : ''}`,
      html: `<span style="--c:${colorOf(f.properties.status)}"></span>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2],
    });
  }

  function tipHTML(f) {
    const p = f.properties;
    return `<b>Khasra ${esc(p.khasra_no)} &middot; ${esc(p.village)}</b><span>${esc(STATUS[p.status].short)} &middot; risk ${esc(p.risk_score)}/100</span>`;
  }

  function drawParcels() {
    parcelLayer.clearLayers(); pinLayer.clearLayers(); S.layers.clear(); S.pins.clear();
    const vis = S.features.filter(isVisible);
    L.geoJSON({ type: 'FeatureCollection', features: vis }, {
      style: parcelStyle,
      onEachFeature: (f, layer) => {
        S.layers.set(f.id, layer);
        layer.bindTooltip(tipHTML(f), { sticky: true, className: 'tg-tip', direction: 'top' });
        layer.on('click', () => selectParcel(f.id, { fit: false }));
        layer.on('mouseover', () => { if (S.selected !== f.id) layer.setStyle({ weight: 3.2, fillOpacity: 0.55 }); });
        layer.on('mouseout', () => layer.setStyle(parcelStyle(f)));
        parcelLayer.addLayer(layer);
      },
    });
    vis.forEach((f) => {
      const [lat, lon] = f.properties.centroid;
      const m = L.marker([lat, lon], { icon: pinIcon(f), keyboard: false, riseOnHover: true });
      m.bindTooltip(tipHTML(f), { className: 'tg-tip', direction: 'top', offset: [0, -8] });
      m.on('click', () => selectParcel(f.id));
      S.pins.set(f.id, m); pinLayer.addLayer(m);
    });
  }

  function restyle() {
    parcelLayer.eachLayer((l) => l.setStyle(parcelStyle(l.feature)));
    S.pins.forEach((m, id) => m.setIcon(pinIcon(S.byId.get(id))));
    if (S.selected && S.layers.has(S.selected)) S.layers.get(S.selected).bringToFront();
  }

  function fitAll() {
    const vis = S.features.filter(isVisible);
    if (!vis.length) return;
    const b = L.latLngBounds(vis.flatMap((f) => [f.properties.centroid]));
    map.fitBounds(b.pad(0.15), { maxZoom: 13 });
  }

  function fitIds(ids) {
    const pts = ids.map((id) => S.byId.get(id)).filter(Boolean).map((f) => f.properties.centroid);
    if (!pts.length) return;
    if (pts.length === 1) { map.flyTo(pts[0], 16, { duration: 0.8 }); return; }
    map.flyToBounds(L.latLngBounds(pts).pad(0.35), { maxZoom: 14, duration: 0.8 });
  }

  function flyToParcel(id) {
    const layer = S.layers.get(id);
    const pad = window.innerWidth > 1080 ? [30, 30] : [20, 20];
    if (layer) map.flyToBounds(layer.getBounds(), { maxZoom: 17, padding: pad, duration: 0.8 });
    else fitIds([id]);
  }

  /* ---------------------------------------------------------- top bar / KPIs */
  function renderKPIs() {
    const st = S.stats;
    const hot = st.by_status.high_risk || 0;
    $('#kpis').innerHTML = `
      <div class="kpi"><b>${num(st.parcels)}</b><small>Parcels</small></div>
      <div class="kpi hot"><b>${num(hot)}</b><small>High risk</small></div>
      <div class="kpi"><b>${num(st.flagged)}</b><small>Flagged</small></div>
      <div class="kpi hot"><b>${area(st.total_encroachment_sqm)}</b><small>Encroached</small></div>
      <div class="kpi ok"><b>${pct(st.avg_confidence, 1)}</b><small>Avg confidence</small></div>`;
  }

  function renderChips() {
    const counts = S.stats.by_status;
    $('#statusChips').innerHTML = STATUS_ORDER.map((k) => `
      <button class="chip" data-status="${k}" style="--c:${STATUS[k].color}" aria-pressed="${S.filters.has(k)}">
        <i></i>${esc(STATUS[k].short)}<em>${counts[k] ?? 0}</em>
      </button>`).join('');
  }

  function renderInsights() {
    const st = S.stats;
    const years = Object.keys(st.built_by_year);
    const maxB = Math.max(...Object.values(st.built_by_year), 1);
    const uses = Object.entries(st.encroachment_by_use);
    const maxU = Math.max(...uses.map((u) => u[1]), 1);
    $('#insights').innerHTML = `
      <h3>Built-up growth, all parcels</h3>
      <div class="vbars" role="img" aria-label="Built-up area by year">
        ${years.map((y) => `<div class="vb"><b>${area(st.built_by_year[y])}</b><span style="height:${Math.max(3, (st.built_by_year[y] / maxB) * 100)}%"></span><small>${esc(y)}</small></div>`).join('')}
      </div>
      <h3>Encroachment by permitted use</h3>
      ${uses.map(([k, v]) => `<div class="hbar"><span class="lbl" title="${esc(k)}">${esc(k)}</span><span class="val">${area(v)}</span><div class="bar"><span style="width:${(v / maxU) * 100}%"></span></div></div>`).join('')}`;
  }

  /* ------------------------------------------------------------- list panel */
  function renderList() {
    const ul = $('#parcelList');
    const total = S.features.length;
    let rows;
    if (S.search) {
      rows = S.search.results.map((r) => ({ f: S.byId.get(r.id), r })).filter((x) => x.f && isVisible(x.f));
      $('#listTitle').textContent = 'Search results';
    } else {
      rows = S.features.filter(isVisible).map((f) => ({ f }));
      $('#listTitle').textContent = 'Parcel register';
    }
    $('#listCount').textContent = `${rows.length} of ${total}`;

    renderIntent();
    if (!rows.length) {
      ul.innerHTML = `<li class="empty">${S.search ? 'No parcels match that description.<br>Try different words, a place name, or a status filter.' : 'No parcels match the active filters.'}</li>`;
      return;
    }
    ul.innerHTML = rows.map(({ f, r }) => {
      const p = f.properties, c = colorOf(p.status);
      const tags = r ? [
        ...(r.matched_concepts || []).map((t) => `<span class="tag">${esc(t)}</span>`),
        r.proximity ? `<span class="tag prox">${esc(r.proximity)}</span>` : '',
      ].join('') : '';
      return `<li><button class="parcel-item ${S.selected === f.id ? 'active' : ''}" data-id="${esc(f.id)}" style="--c:${c}">
        <span class="dot"></span>
        <span><div class="t">Khasra ${esc(p.khasra_no)} &middot; ${esc(p.village)}</div>
          <div class="s">${esc(p.effective_use)}</div></span>
        <span class="score">${esc(p.risk_score)}<small>risk</small></span>
        ${r ? `<span class="rel"><div class="rel-bar" title="Relevance ${pct(r.relevance)}"><span style="width:${Math.round((r.relevance || 0) * 100)}%"></span></div>
          ${tags ? `<div class="tags">${tags}</div>` : ''}<div class="snip">${esc(r.snippet)}</div></span>` : ''}
      </button></li>`;
    }).join('');
  }

  function renderIntent() {
    const box = $('#searchIntent');
    if (S.search) {
      const it = S.search.intent || {};
      const bits = [];
      if (it.concepts && it.concepts.length) bits.push(`concepts <b>${it.concepts.map(esc).join(', ')}</b>`);
      if (it.status_bias && it.status_bias.length) bits.push(`status bias <b>${it.status_bias.map((s) => esc(title(s))).join(', ')}</b>`);
      if (it.places && it.places.length) bits.push(`near <b>${it.places.map((p) => esc(title(p))).join(', ')}</b>`);
      box.innerHTML = `Matched for &ldquo;${esc(S.search.query)}&rdquo;${bits.length ? ' &mdash; ' + bits.join(' &middot; ') : ''}`;
      box.hidden = false;
    } else {
      box.innerHTML = `<span style="color:var(--muted)">Try:</span> ` + EXAMPLES.map((e) => `<button type="button" class="tag" data-example="${esc(e)}" style="border:0;cursor:pointer;margin:2px 3px 2px 0">${esc(e)}</button>`).join('');
      box.hidden = false;
    }
  }

  /* ---------------------------------------------------------------- search */
  let searchSeq = 0;
  async function runSearch(q) {
    const seq = ++searchSeq;
    try {
      const r = await api('/api/search?limit=20&q=' + encodeURIComponent(q));
      if (seq !== searchSeq) return;
      S.search = { query: q, results: r.results, intent: r.intent, map: new Map(r.results.map((x) => [x.id, x])) };
      // make sure matched parcels are not hidden by status filters
      r.results.forEach((x) => { const f = S.byId.get(x.id); if (f && !S.filters.has(f.properties.status)) S.filters.add(f.properties.status); });
      renderChips(); drawParcels(); renderList();
      if (r.results.length) fitIds(r.results.map((x) => x.id));
      else toast('No parcels matched that description.', 'info');
    } catch (err) { toast('Search failed: ' + err.message, 'error'); }
  }

  function clearSearch(refit = true) {
    searchSeq++;
    if (!S.search) return;
    S.search = null;
    $('#q').value = ''; $('#clearSearch').hidden = true;
    drawParcels(); renderList();
    if (refit && !S.selected) fitAll();
  }

  /* -------------------------------------------------------------- selection */
  async function selectParcel(id, opts = {}) {
    const f = S.byId.get(id);
    if (!f) return;
    if (!S.filters.has(f.properties.status)) { S.filters.add(f.properties.status); renderChips(); drawParcels(); }
    stopPlay();
    S.selected = id; S.detail = null; S.scan.result = null;
    S.view.left = 2023; S.view.right = 2026; S.view.full = false; document.body.classList.remove('viewer-full');
    history.replaceState(null, '', '#' + encodeURIComponent(id));
    $('#app').classList.add('has-inspector');
    $('#inspector').hidden = false;
    $('#sidebar').classList.remove('open');
    $('#inspectorBody').innerHTML = `<div class="insp-head" style="--c:${colorOf(f.properties.status)}">
      <button class="insp-close" data-action="close" aria-label="Close inspector">&times;</button>
      <div class="insp-kicker">${esc(id)}</div><h2 class="insp-title">${esc(f.properties.village)}</h2>
      <div class="insp-sub">Loading Jamabandi record&hellip;</div></div>`;
    restyle(); renderList(); highlightListItem();
    setTimeout(() => { map.invalidateSize({ animate: false }); if (opts.fit !== false) flyToParcel(id); }, 280);
    try {
      const d = await api('/api/parcels/' + encodeURIComponent(id));
      if (S.selected !== id) return;
      S.detail = d; S.years = (d.imagery && d.imagery.years) || DEFAULT_YEARS;
      drawFootprints(d);
      renderInspector();
    } catch (err) {
      toast('Could not load parcel: ' + err.message, 'error');
      $('#inspectorBody').innerHTML += `<div class="tab-panel"><div class="warn-box">${esc(err.message)}</div></div>`;
    }
  }

  function closeInspector() {
    stopPlay();
    S.selected = null; S.detail = null; S.view.full = false; document.body.classList.remove('viewer-full');
    $('#app').classList.remove('has-inspector');
    $('#inspector').hidden = true;
    fpLayer.clearLayers();
    history.replaceState(null, '', location.pathname + location.search);
    restyle(); renderList();
    setTimeout(() => map.invalidateSize({ animate: false }), 280);
  }

  function highlightListItem() {
    $$('.parcel-item').forEach((b) => b.classList.toggle('active', b.dataset.id === S.selected));
    const a = $('.parcel-item.active');
    if (a) a.scrollIntoView({ block: 'nearest' });
  }

  function drawFootprints(d) {
    fpLayer.clearLayers();
    if (!d.footprints || !d.footprints.features || !d.footprints.features.length) return;
    L.geoJSON(d.footprints, {
      pane: 'footprints', interactive: false,
      style: { color: '#ffffff', weight: 1.2, fillColor: '#ffffff', fillOpacity: 0.18, pane: 'footprints' },
    }).addTo(fpLayer);
  }

  /* ---------------------------------------------------------------- inspector */
  function renderInspector() {
    const d = S.detail, p = d.parcel, c = colorOf(p.status);
    const circ = 2 * Math.PI * 32;
    const dash = (Math.min(100, p.risk_score) / 100) * circ;
    $('#inspectorBody').innerHTML = `
      <div class="insp-head" style="--c:${c}">
        <button class="insp-close" data-action="close" aria-label="Close inspector" title="Close (Esc)">&times;</button>
        <div class="insp-kicker">${esc(p.id)} &middot; KHASRA ${esc(p.khasra_no)}</div>
        <h2 class="insp-title">${esc(p.village)}</h2>
        <div class="insp-sub">${esc(p.tehsil)} &middot; ${esc(p.district)}, ${esc(p.state)}</div>
        <div class="insp-hero">
          <div class="ring" role="img" aria-label="Risk score ${esc(p.risk_score)} of 100">
            <svg viewBox="0 0 78 78" width="78" height="78"><circle class="rb" cx="39" cy="39" r="32"/><circle class="rv" cx="39" cy="39" r="32" stroke-dasharray="${dash} ${circ}"/></svg>
            <div class="rt"><span>${esc(p.risk_score)}<small>RISK</small></span></div>
          </div>
          <div>
            <span class="badge"><i></i>${esc(p.status_label || STATUS[p.status].label)}</span>
            <div class="hero-stats">
              <div class="hs"><b>${area(p.encroachment_area_sqm)}</b><small>Encroached</small></div>
              <div class="hs"><b>${pct(p.confidence, 1)}</b><small>Confidence</small></div>
              <div class="hs"><b>${area(p.area_sqm)}</b><small>Plot area</small></div>
            </div>
          </div>
        </div>
      </div>
      <div class="tabs" role="tablist" aria-label="Parcel sections">
        ${[['record', 'Jamabandi'], ['findings', 'Findings'], ['change', 'Change detection'], ['actions', 'Actions']]
          .map(([k, l]) => `<button class="tab" role="tab" data-tab="${k}" aria-selected="${S.tab === k}">${l}</button>`).join('')}
      </div>
      <div class="tab-panels" id="tabPanels" style="--c:${c}"></div>`;
    renderTab();
  }

  function setTab(t) {
    if (S.tab === 'change' && t !== 'change') stopPlay();
    S.tab = t;
    $$('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === t)));
    renderTab();
    $('#tabPanels').scrollTop = 0;
  }

  function renderTab() {
    const host = $('#tabPanels');
    if (!host || !S.detail) return;
    const fn = { record: tabRecord, findings: tabFindings, change: tabChange, actions: tabActions }[S.tab];
    host.innerHTML = `<div class="tab-panel" role="tabpanel">${fn(S.detail)}</div>`;
    if (S.tab === 'change') bindViewer();
    if (S.tab === 'actions') bindActions();
  }

  /* ---------- tab: Jamabandi record ---------- */
  function tabRecord(d) {
    const j = d.jamabandi;
    const rows = [
      ['Khewat No.', j.khewat_no, 'mono'], ['Khatoni No.', j.khatoni_no, 'mono'], ['Mutation No.', j.mutation_no, 'mono'],
      ['Owner (Malik)', j.owner], ['Ownership type', title(j.owner_type)], ['Occupant (Kabiz)', j.occupant],
      ['Land category', j.land_category], ['Permitted use', j.permitted_use], ['Effective use', j.effective_use],
      ['Change of land use', j.clu_status],
    ];
    return `
      <div class="sec">
        <h4>Record of Rights <small>as per Jamabandi ${esc(j.year)}</small></h4>
        <div class="record">
          <div class="record-head"><b>JAMABANDI &middot; ${esc(j.year)}</b><span>Khasra ${esc(d.parcel.khasra_no)} &middot; ${esc(d.parcel.village)}</span></div>
          <div class="kv-3">
            <div><small>Plot area</small><b>${num(j.area_sqm)} m&sup2;</b></div>
            <div><small>Kanal-Marla</small><b>${esc(j.area_kanal_marla)}</b></div>
            <div><small>Sanctioned built-up</small><b>${num(j.sanctioned_built_sqm)} m&sup2;</b></div>
          </div>
          <dl class="kv">${rows.map(([k, v, cls]) => `<dt>${esc(k)}</dt><dd class="${cls || ''}">${esc(v)}</dd>`).join('')}</dl>
        </div>
      </div>
      <div class="sec">
        <h4>Record vs satellite <small>automated cross-checks</small></h4>
        <div class="checks">${(d.verdict.checks || []).map(checkHTML).join('') || '<div class="empty">No checks available.</div>'}</div>
      </div>
      <div class="sec">
        <h4>Restricted-zone overlap</h4>
        ${zoneOverlapHTML(d.zone_overlap)}
      </div>`;
  }

  function checkHTML(c) {
    const r = c.result === 'fail' ? 'fail' : c.result === 'warn' ? 'warn' : 'pass';
    const icon = { pass: '✓', fail: '✕', warn: '!' }[r];
    return `<div class="check ${r}"><span class="ci" aria-label="${r}">${icon}</span><div>
      <div class="ct">${esc(c.label)}</div>
      <div class="cr">Record: <b>${esc(c.record)}</b> &nbsp;&middot;&nbsp; Satellite: <b>${esc(c.satellite)}</b></div>
      <div class="cn">${esc(c.note)}</div></div></div>`;
  }

  function zoneOverlapHTML(ov) {
    const ids = Object.keys(ov || {});
    if (!ids.length) return '<div class="empty">No zone data.</div>';
    return ids.map((id) => {
      const name = (S.zones.get(id) || {}).name || title(id);
      const v = ov[id] || 0;
      return `<div class="overlap"><span>${esc(name)}</span><span class="v">${(v * 100).toFixed(0)}%</span><div class="bar"><span style="width:${v * 100}%"></span></div></div>`;
    }).join('');
  }

  /* ---------- tab: Findings ---------- */
  function tabFindings(d) {
    const v = d.verdict;
    const findings = [...(v.findings || [])].sort((a, b) => (b.points || 0) - (a.points || 0));
    return `
      <div class="sec"><div class="summary">${esc(v.summary)}</div></div>
      <div class="delta-row">
        <div class="delta"><small>Unauthorised built-up</small><b>${num(v.unauthorized_built_sqm)} m&sup2;</b></div>
        <div class="delta"><small>Spill onto others</small><b>${num(v.spill_sqm)} m&sup2;</b></div>
        <div class="delta"><small>Inbound encroachment</small><b>${num(v.inbound_sqm)} m&sup2;</b></div>
      </div>
      <div class="sec"><h4>Rule-engine findings <small>${findings.length} triggered</small></h4>
        ${findings.map((f) => `<div class="finding sev-${esc(f.severity)}">
          <div class="ft"><span>${esc(f.code)} &middot; ${esc(f.title)}</span><span class="fp">+${esc(f.points)} pts &middot; ${esc(f.severity)}</span></div>
          <p>${esc(f.detail)}</p></div>`).join('') || '<div class="empty">No rules triggered.</div>'}
      </div>
      ${d.inbound && d.inbound.length ? `<div class="sec"><h4>Neighbouring structures encroaching here</h4><div class="pill-list">
        ${d.inbound.map((i) => `<div class="row-card"><div><b>Khasra ${esc(i.khasra_no)}</b><small>${esc(i.owner)}</small></div>
          <div class="r">${num(i.overlap_sqm)} m&sup2;<br><a href="#${encodeURIComponent(i.parcel_id)}" data-goto="${esc(i.parcel_id)}">Open parcel</a></div></div>`).join('')}</div></div>` : ''}
      ${d.prior_notices && d.prior_notices.length ? `<div class="sec"><h4>Prior notices</h4><div class="pill-list">
        ${d.prior_notices.map((n) => `<div class="row-card"><div><b class="mono">${esc(n.no)}</b><small>${esc(n.outcome)}</small></div><div class="r">${esc(n.date)}</div></div>`).join('')}</div></div>` : ''}
      <div class="sec"><h4>Inspection log</h4>
        <ul class="timeline">${(d.logs || []).map((l) => `<li><span class="d">${esc(l.log_date)}</span> <span class="w">${esc(l.inspector)}</span><p>${esc(l.text)}</p></li>`).join('') || '<li><p>No inspections recorded.</p></li>'}</ul>
      </div>`;
  }

  /* ---------- tab: Change detection (side-by-side viewer) ---------- */
  const imgUrl = (id, year, layer) => `/api/parcels/${encodeURIComponent(id)}/imagery?year=${year}&layer=${layer}`;
  const yearOpts = (sel) => S.years.map((y) => `<option value="${y}" ${y === sel ? 'selected' : ''}>${y}</option>`).join('');

  function tabChange(d) {
    const V = S.view;
    return `
      <div class="sec">
        <h4>Multi-temporal viewer <small>${esc(d.parcel.id)}</small></h4>
        <div class="viewer ${V.full ? 'full' : ''}" id="viewer">
          <div class="viewer-bar">
            <div class="seg" id="layerSeg" role="group" aria-label="Imagery layer">
              ${LAYERS.map((l) => `<button data-layer="${l.id}" aria-pressed="${V.layer === l.id}">${l.label}</button>`).join('')}
            </div>
            <div class="seg" id="modeSeg" role="group" aria-label="Compare mode">
              <button data-mode="side" aria-pressed="${V.mode === 'side'}">Side by side</button>
              <button data-mode="swipe" aria-pressed="${V.mode === 'swipe'}">Swipe</button>
            </div>
            <span class="grow"></span>
            <button class="btn small" id="vFull" aria-label="Toggle full-screen viewer">${V.full ? 'Close' : 'Expand'}</button>
          </div>
          <div class="stage ${V.mode === 'swipe' ? 'swipe' : ''}" id="stage">
            <div class="pane a"><div class="cap"><span>A</span><select id="yearA" aria-label="Left image year">${yearOpts(V.left)}</select></div><div class="skeleton"></div><img alt="Left imagery"></div>
            <div class="pane b"><div class="cap"><span>B</span><select id="yearB" aria-label="Right image year">${yearOpts(V.right)}</select></div><div class="skeleton"></div><img alt="Right imagery"></div>
            <div class="handle" aria-hidden="true"></div>
          </div>
          <input type="range" class="swipe-range" id="swipeRange" min="0" max="100" value="50" aria-label="Swipe divider position">
          <div class="scrub">
            <button class="btn small" id="playBtn" aria-label="Play time-lapse">&#9654; Play</button>
            <input type="range" id="yearScrub" min="0" max="${S.years.length - 1}" step="1" value="${Math.max(0, S.years.indexOf(V.right))}" aria-label="Scrub right image through years">
            <span class="yr" id="yearLabel">${V.right}</span>
          </div>
          <div class="viewer-foot"><div class="swatches" id="legendSw"></div><span>Synthetic Sentinel-2 style tiles &middot; outline = khasra boundary</span></div>
        </div>
      </div>
      <div class="sec" id="tsBlock"><h4>Built-up trajectory</h4><div class="chart"><div class="empty">Loading time series&hellip;</div></div></div>`;
  }

  function bindViewer() {
    const V = S.view, id = S.selected;
    const viewer = $('#viewer'), stage = $('#stage');
    const [imgA, imgB] = $$('.pane img', stage);

    function setImg(pane, year) {
      const img = $('img', pane), sk = $('.skeleton', pane);
      $('.err', pane)?.remove();
      const url = imgUrl(id, year, V.layer);
      img.dataset.want = url; sk.hidden = false;
      img.onload = () => { if (img.dataset.want === url) sk.hidden = true; };
      img.onerror = () => {
        if (img.dataset.want !== url) return;
        sk.hidden = true;
        const e = document.createElement('div'); e.className = 'err'; e.textContent = 'Imagery unavailable for this selection.'; pane.appendChild(e);
      };
      img.alt = `${V.layer} imagery, ${year}`;
      img.src = url;
    }
    const refresh = () => { setImg(stage.children[0], V.left); setImg(stage.children[1], V.right); legend(); };

    function legend() {
      const grads = {
        ndvi: ['linear-gradient(90deg,rgb(110,60,40),rgb(196,168,120),rgb(230,218,128),rgb(160,204,92),rgb(70,156,66),rgb(12,96,44))', 'bare / built', 'dense vegetation'],
        ndbi: ['linear-gradient(90deg,rgb(24,44,96),rgb(66,112,160),rgb(214,222,216),rgb(242,196,100),rgb(224,104,52),rgb(122,16,36))', 'water / vegetation', 'built-up'],
      };
      const el = $('#legendSw');
      if (grads[V.layer]) {
        const [g, a, b] = grads[V.layer];
        el.innerHTML = `<span>${a}</span><span class="grad" style="background:${g}"></span><span>${b}</span>`;
      } else if (V.layer === 'change') {
        el.innerHTML = `<span class="sw"><i style="background:#ef4444"></i>New built-up</span><span class="sw"><i style="background:#38bdf8"></i>Removed</span><span class="sw"><i style="background:#f59e0b"></i>Vegetation loss</span><span>(vs 2023)</span>`;
      } else {
        el.innerHTML = `<span>True-colour composite (B4 / B3 / B2)</span>`;
      }
    }

    $('#layerSeg').addEventListener('click', (e) => {
      const b = e.target.closest('[data-layer]'); if (!b) return;
      V.layer = b.dataset.layer;
      $$('#layerSeg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      refresh();
    });
    $('#modeSeg').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]'); if (!b) return;
      V.mode = b.dataset.mode;
      $$('#modeSeg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      stage.classList.toggle('swipe', V.mode === 'swipe');
    });
    $('#yearA').addEventListener('change', (e) => { V.left = +e.target.value; setImg(stage.children[0], V.left); });
    $('#yearB').addEventListener('change', (e) => { setRight(+e.target.value); });
    $('#swipeRange').addEventListener('input', (e) => stage.style.setProperty('--split', e.target.value + '%'));
    $('#yearScrub').addEventListener('input', (e) => { stopPlay(); setRight(S.years[+e.target.value]); });
    $('#vFull').addEventListener('click', () => toggleFull());
    $('#playBtn').addEventListener('click', () => (S.playTimer ? stopPlay() : startPlay(setRight)));

    function setRight(y) {
      V.right = y;
      $('#yearB').value = String(y);
      $('#yearScrub').value = String(S.years.indexOf(y));
      $('#yearLabel').textContent = y;
      setImg(stage.children[1], y);
    }
    refresh();
    loadTimeseries();
  }

  function toggleFull(force) {
    const V = S.view;
    V.full = force === undefined ? !V.full : force;
    document.body.classList.toggle('viewer-full', V.full);
    const v = $('#viewer'); if (v) v.classList.toggle('full', V.full);
    const b = $('#vFull'); if (b) b.textContent = V.full ? 'Close' : 'Expand';
  }

  function startPlay(setRight) {
    const btn = $('#playBtn'); if (btn) btn.innerHTML = '&#10074;&#10074; Pause';
    let i = 0;
    setRight(S.years[0]);
    S.playTimer = setInterval(() => {
      i = (i + 1) % S.years.length;
      if (!$('#viewer')) return stopPlay();
      setRight(S.years[i]);
    }, 1300);
  }

  function stopPlay() {
    if (S.playTimer) { clearInterval(S.playTimer); S.playTimer = null; }
    const btn = $('#playBtn'); if (btn) btn.innerHTML = '&#9654; Play';
  }

  async function loadTimeseries() {
    const id = S.selected;
    try {
      if (!S.ts.has(id)) S.ts.set(id, await api(`/api/parcels/${encodeURIComponent(id)}/timeseries`));
      if (S.selected !== id || S.tab !== 'change') return;
      const ts = S.ts.get(id), host = $('#tsBlock');
      if (!host) return;
      const san = S.detail.jamabandi.sanctioned_built_sqm || 0;
      const b0 = ts.built_sqm[0], b1 = ts.built_sqm[ts.built_sqm.length - 1];
      const n0 = ts.ndvi[0], n1 = ts.ndvi[ts.ndvi.length - 1];
      host.innerHTML = `
        <h4>Built-up trajectory <small>${esc(ts.years[0])} &rarr; ${esc(ts.years[ts.years.length - 1])}</small></h4>
        <div class="delta-row">
          <div class="delta"><small>Built-up change</small><b class="${b1 > b0 ? 'up' : 'down'}">${b1 >= b0 ? '+' : ''}${num(b1 - b0)} m&sup2;</b></div>
          <div class="delta"><small>Beyond sanctioned</small><b class="${b1 > san ? 'up' : 'down'}">${b1 > san ? '+' : ''}${num(b1 - san)} m&sup2;</b></div>
          <div class="delta"><small>NDVI change</small><b class="${n1 < n0 ? 'up' : 'down'}">${n1 >= n0 ? '+' : ''}${(n1 - n0).toFixed(2)}</b></div>
        </div>
        <div class="chart">${barChartSVG(ts, san)}
          <div class="chart-legend"><span><i style="background:var(--info)"></i>Built-up area (m&sup2;)</span><span><i style="background:var(--legal)"></i>Sanctioned per Jamabandi</span><span><i style="background:var(--high)"></i>Latest</span></div>
        </div>
        <div class="chart" style="margin-top:8px">${ndviSVG(ts)}
          <div class="chart-legend"><span><i style="background:var(--legal)"></i>Mean NDVI (vegetation index)</span></div>
        </div>`;
    } catch (err) {
      const host = $('#tsBlock');
      if (host) host.innerHTML = `<h4>Built-up trajectory</h4><div class="warn-box">${esc(err.message)}</div>`;
    }
  }

  function barChartSVG(ts, san) {
    const W = 460, H = 170, L = 46, R = 10, T = 18, B = 24;
    const vals = ts.built_sqm, n = vals.length;
    const max = Math.max(...vals, san, 1) * 1.15;
    const y = (v) => T + (H - T - B) * (1 - v / max);
    const bw = ((W - L - R) / n) * 0.52, step = (W - L - R) / n;
    const ticks = [0, max / 2, max];
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Built-up area by year">
      ${ticks.map((t) => `<line class="ax" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text x="${L - 6}" y="${y(t) + 3}" text-anchor="end">${num(t)}</text>`).join('')}
      ${vals.map((v, i) => {
        const x = L + step * i + (step - bw) / 2;
        return `<rect class="bar ${i === n - 1 ? 'last' : ''}" x="${x}" y="${y(v)}" width="${bw}" height="${Math.max(1, y(0) - y(v))}" rx="3"/>
          <text x="${x + bw / 2}" y="${y(v) - 5}" text-anchor="middle">${num(v)}</text>
          <text x="${x + bw / 2}" y="${H - 7}" text-anchor="middle">${esc(ts.years[i])}</text>`;
      }).join('')}
      <line class="san" x1="${L}" x2="${W - R}" y1="${y(san)}" y2="${y(san)}"/>
    </svg>`;
  }

  function ndviSVG(ts) {
    const W = 460, H = 96, L = 46, R = 10, T = 12, B = 22;
    const vals = ts.ndvi, n = vals.length;
    const lo = Math.min(...vals, 0), hi = Math.max(...vals, 0.6);
    const x = (i) => L + ((W - L - R) / (n - 1 || 1)) * i;
    const y = (v) => T + (H - T - B) * (1 - (v - lo) / (hi - lo || 1));
    const pts = vals.map((v, i) => `${x(i)},${y(v)}`).join(' ');
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Mean NDVI by year">
      <line class="ax" x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}"/><text x="${L - 6}" y="${y(0) + 3}" text-anchor="end">0.0</text>
      <polyline class="ndvi" points="${pts}"/>
      ${vals.map((v, i) => `<circle class="ndvi-dot" cx="${x(i)}" cy="${y(v)}" r="3.5"/><text x="${x(i)}" y="${y(v) - 8}" text-anchor="middle">${v.toFixed(2)}</text><text x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(ts.years[i])}</text>`).join('')}
    </svg>`;
  }

  /* ---------- tab: Actions (re-scan, notices, reports) ---------- */
  function tabActions(d) {
    const id = d.parcel.id, sc = S.scan;
    return `
      <div class="sec">
        <h4>Run change-detection scan <small>against the 2023 baseline</small></h4>
        <div class="card">
          <form id="scanForm" class="form-grid">
            <div class="seg" id="scanMode" role="group" aria-label="Scan mode" style="justify-self:start">
              <button type="button" data-m="simulate" aria-pressed="${sc.mode === 'simulate'}">Simulate new tile</button>
              <button type="button" data-m="upload" aria-pressed="${sc.mode === 'upload'}">Upload tile</button>
            </div>
            <div class="field" id="fSim" ${sc.mode === 'simulate' ? '' : 'hidden'}>
              <label for="growth">Extra built-up as % of plot <span class="range-val" id="growthVal">${sc.growth}%</span></label>
              <input type="range" id="growth" min="0" max="40" step="0.5" value="${sc.growth}">
              <div class="hint">Injects new synthetic structures into a fresh Sentinel-2-style tile, then re-runs the full pipeline.</div>
            </div>
            <div class="field" id="fUp" ${sc.mode === 'upload' ? '' : 'hidden'}>
              <label for="tileFile">Tile file (.npz with B2,B3,B4,B8,B11 &mdash; or PNG / JPEG, max 15 MB)</label>
              <input type="file" id="tileFile" accept=".npz,.png,.jpg,.jpeg,image/png,image/jpeg">
              <div class="hint">No tile handy? <a href="/api/parcels/${encodeURIComponent(id)}/sample-tile.npz?year=2026" download>Download a sample .npz</a> for this parcel.</div>
            </div>
            <div class="btn-row"><button class="btn primary" id="scanBtn" type="submit">Run scan</button></div>
          </form>
          <div id="scanOut">${sc.result ? scanResultHTML(sc.result) : ''}</div>
        </div>
      </div>

      <div class="sec">
        <h4>Enforcement notice</h4>
        <div class="card">
          <div class="btn-row"><button class="btn danger" id="noticeBtn" ${d.parcel.status === 'legal' ? 'title="Parcel is currently compliant"' : ''}>Generate inspection notice</button></div>
          <p class="note">Creates a printable Encroachment Inspection Notice with before/after imagery (demo document &mdash; save as PDF from the browser).</p>
          <div class="pill-list" id="noticeList" style="margin-top:10px">${noticesHTML(d.notices)}</div>
        </div>
      </div>

      <div class="sec">
        <h4>Parcel compliance report</h4>
        <div class="btn-row">
          <a class="btn" href="/api/report?format=csv&ids=${encodeURIComponent(id)}" download>Download CSV</a>
          <a class="btn" href="/api/report?format=json&ids=${encodeURIComponent(id)}" download>Download JSON</a>
        </div>
      </div>

      <div class="sec"><h4>Scan history</h4><div class="pill-list" id="scanList">${scansHTML(d.scans)}</div></div>`;
  }

  function noticesHTML(list) {
    if (!list || !list.length) return '<div class="note" style="margin:0">No notices issued yet.</div>';
    return list.map((n) => `<div class="row-card"><div><b class="mono">${esc(n.notice_no)}</b><small>Issued ${esc((n.issued_at || '').slice(0, 10))} &middot; respond by ${esc(n.response_due)} &middot; ${esc(n.status)}</small></div>
      <div class="r"><a href="/api/notices/${esc(n.slug)}" target="_blank" rel="noopener">View</a> &nbsp; <a href="/api/notices/${esc(n.slug)}?download=1">Download</a></div></div>`).join('');
  }

  function scansHTML(list) {
    if (!list || !list.length) return '<div class="note" style="margin:0">No scans run yet.</div>';
    return list.map((s) => `<div class="row-card"><div><b>${esc(title(s.mode))} scan</b><small>${esc((s.created_at || '').replace('T', ' ').slice(0, 16))} UTC &middot; +${num(s.new_construction_sqm)} m&sup2; new</small></div>
      <div class="r">${esc(s.risk_score_before)} &rarr; <span style="color:${colorOf(s.status_after)}">${esc(s.risk_score_after)}</span></div></div>`).join('');
  }

  function scanResultHTML(r) {
    const v = r.verdict, prev = r.previous || {};
    const up = v.risk_score > prev.risk_score;
    const imgs = r.images || {};
    const cur = imgs[S.scan.img] ? S.scan.img : 'rgb';
    return `<div class="scan-result">
      <div class="summary" style="--c:${colorOf(v.status)}">${esc(v.summary)}</div>
      <div class="delta-row">
        <div class="delta"><small>Risk score</small><b class="${up ? 'up' : 'down'}">${esc(prev.risk_score)} &rarr; ${esc(v.risk_score)}</b></div>
        <div class="delta"><small>New construction</small><b class="${r.new_construction_sqm > 0 ? 'up' : ''}">${num(r.new_construction_sqm)} m&sup2;</b></div>
        <div class="delta"><small>Structures added</small><b>${num(r.structures_added)}</b></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <span class="badge" style="--c:${colorOf(prev.status)}"><i></i>${esc(prev.status_label)}</span><span>&rarr;</span>
        <span class="badge" style="--c:${colorOf(v.status)}"><i></i>${esc(v.status_label)}</span>
        <span class="note" style="margin:0 0 0 auto">Confidence ${pct(v.confidence, 1)}</span>
      </div>
      <p class="note">${esc(r.method)}</p>
      ${(r.warnings || []).map((w) => `<div class="warn-box">${esc(w)}</div>`).join('')}
      <div class="seg" id="scanImgSeg" style="margin-top:10px" role="group" aria-label="Scan imagery">
        ${SCAN_IMAGES.filter((i) => imgs[i.id]).map((i) => `<button data-img="${i.id}" aria-pressed="${i.id === cur}">${i.label}</button>`).join('')}
      </div>
      <div class="scan-imgs"><img id="scanImg" alt="Scan result imagery" src="${esc(imgs[cur] || '')}"></div>
      <div class="sec" style="margin-top:12px;margin-bottom:0"><h4>Findings</h4>
        ${(v.findings || []).map((f) => `<div class="finding sev-${esc(f.severity)}"><div class="ft"><span>${esc(f.code)} &middot; ${esc(f.title)}</span><span class="fp">+${esc(f.points)}</span></div><p>${esc(f.detail)}</p></div>`).join('')}
      </div></div>`;
  }

  function bindActions() {
    const id = S.selected, sc = S.scan;
    $('#scanMode').addEventListener('click', (e) => {
      const b = e.target.closest('[data-m]'); if (!b) return;
      sc.mode = b.dataset.m;
      $$('#scanMode button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      $('#fSim').hidden = sc.mode !== 'simulate'; $('#fUp').hidden = sc.mode !== 'upload';
    });
    $('#growth').addEventListener('input', (e) => { sc.growth = +e.target.value; $('#growthVal').textContent = sc.growth + '%'; });

    $('#scanForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#scanBtn');
      const fd = new FormData();
      fd.append('parcel_id', id); fd.append('mode', sc.mode); fd.append('growth_pct', String(sc.growth));
      if (sc.mode === 'upload') {
        const file = $('#tileFile').files[0];
        if (!file) { toast('Choose a .npz, PNG or JPEG tile first.', 'error'); return; }
        fd.append('file', file);
      }
      btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Scanning&hellip;';
      try {
        const r = await api('/api/analyze-parcel', { method: 'POST', body: fd });
        if (S.selected !== id) return;
        sc.result = r; sc.img = 'rgb';
        $('#scanOut').innerHTML = scanResultHTML(r);
        bindScanImages();
        toast(`Scan complete: risk ${r.previous.risk_score} → ${r.verdict.risk_score}`, 'ok');
        refreshLists(id);
      } catch (err) { toast('Scan failed: ' + err.message, 'error', 7000); }
      finally { btn.disabled = false; btn.textContent = 'Run scan'; }
    });
    bindScanImages();

    $('#noticeBtn').addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      try {
        const n = await api(`/api/parcels/${encodeURIComponent(id)}/notice`, { method: 'POST' });
        toast(`Notice ${n.notice_no} generated`, 'ok');
        await refreshLists(id);
        window.open(n.view_url, '_blank', 'noopener');
      } catch (err) { toast('Could not generate notice: ' + err.message, 'error'); }
      finally { btn.disabled = false; }
    });
  }

  function bindScanImages() {
    const seg = $('#scanImgSeg'); if (!seg) return;
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('[data-img]'); if (!b || !S.scan.result) return;
      S.scan.img = b.dataset.img;
      $$('#scanImgSeg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      $('#scanImg').src = S.scan.result.images[S.scan.img];
    });
  }

  async function refreshLists(id) {
    try {
      const d = await api('/api/parcels/' + encodeURIComponent(id));
      if (S.selected !== id || !S.detail) return;
      S.detail.scans = d.scans; S.detail.notices = d.notices;
      const nl = $('#noticeList'), sl = $('#scanList');
      if (nl) nl.innerHTML = noticesHTML(d.notices);
      if (sl) sl.innerHTML = scansHTML(d.scans);
    } catch (_) { /* non-critical */ }
  }

  /* --------------------------------------------------------- global events */
  function bindGlobalEvents() {
    // status chips
    $('#statusChips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-status]'); if (!b) return;
      const k = b.dataset.status;
      if (S.filters.has(k)) { if (S.filters.size > 1) S.filters.delete(k); else return toast('Keep at least one status visible.'); } else S.filters.add(k);
      renderChips(); drawParcels(); renderList();
    });

    // list + example chips
    $('#parcelList').addEventListener('click', (e) => {
      const b = e.target.closest('.parcel-item'); if (b) selectParcel(b.dataset.id);
    });
    $('#searchIntent').addEventListener('click', (e) => {
      const b = e.target.closest('[data-example]'); if (!b) return;
      $('#q').value = b.dataset.example; $('#clearSearch').hidden = false; runSearch(b.dataset.example);
    });

    // search
    const input = $('#q');
    const debounced = debounce((v) => runSearch(v), 320);
    input.addEventListener('input', () => {
      const v = input.value.trim();
      $('#clearSearch').hidden = !v;
      if (v.length < 2) { if (!v) clearSearch(); return; }
      debounced(v);
    });
    $('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); const v = input.value.trim(); if (v) runSearch(v); else clearSearch(); });
    $('#clearSearch').addEventListener('click', () => { clearSearch(); input.focus(); });

    // inspector delegation
    $('#inspector').addEventListener('click', (e) => {
      if (e.target.closest('[data-action="close"]')) return closeInspector();
      const t = e.target.closest('[data-tab]'); if (t) return setTab(t.dataset.tab);
      const g = e.target.closest('[data-goto]'); if (g) { e.preventDefault(); selectParcel(g.dataset.goto); }
    });

    // compliance report
    const menu = $('#reportMenu'), caret = $('#reportCaret');
    const reportURL = (fmt, scope) => `/api/report?format=${fmt}&status=${scope === 'flagged' ? 'high_risk,under_review' : 'high_risk,under_review,legal'}`;
    $('#reportBtn').addEventListener('click', () => { download(reportURL('csv', 'flagged')); toast('Downloading flagged-parcel compliance report (CSV)', 'ok'); });
    caret.addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; caret.setAttribute('aria-expanded', String(!menu.hidden)); });
    menu.addEventListener('click', (e) => {
      const a = e.target.closest('a'); if (!a) return;
      e.preventDefault(); menu.hidden = true; caret.setAttribute('aria-expanded', 'false');
      download(reportURL(a.dataset.fmt, a.dataset.scope));
      toast(`Downloading ${a.textContent.trim()}`, 'ok');
    });
    document.addEventListener('click', (e) => { if (!e.target.closest('#reportSplit')) { menu.hidden = true; caret.setAttribute('aria-expanded', 'false'); } });

    // reset
    $('#resetBtn').addEventListener('click', async () => {
      if (!confirm('Rebuild the demo database from seed data? This clears all scans and notices.')) return;
      try {
        const r = await api('/api/reset-demo', { method: 'POST' });
        if (S.selected) closeInspector();
        S.ts.clear(); clearSearch(false);
        await reloadData(); fitAll();
        toast(`Demo reset: ${r.parcels} parcels reloaded`, 'ok');
      } catch (err) { toast('Reset failed: ' + err.message, 'error'); }
    });

    // narrow-screen sidebar
    $('#toggleSidebar').addEventListener('click', () => $('#sidebar').classList.toggle('open'));

    // keyboard
    document.addEventListener('keydown', (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
      if (e.key === '/' && !typing) { e.preventDefault(); input.focus(); input.select(); }
      else if (e.key === 'Escape') {
        if (S.view.full) toggleFull(false);
        else if (typing) document.activeElement.blur();
        else if (S.selected) closeInspector();
        else if (S.search) clearSearch();
      }
    });
    window.addEventListener('resize', debounce(() => map && map.invalidateSize(), 150));
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
