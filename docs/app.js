(function () {
  "use strict";

  const N = window.TaskSatNDVI;
  const E = window.TaskSatEscrow;
  const $ = (id) => document.getElementById(id);

  const MAX_AREA_HA = 5000; // keeps downloads small in the browser

  const EXAMPLE = {
    type: "Polygon",
    coordinates: [[[13.33, 48.47], [13.336, 48.47], [13.336, 48.474], [13.33, 48.474], [13.33, 48.47]]],
  };

  // ---------- map ----------

  const map = L.map("map", { zoomControl: true }).setView([48.472, 13.333], 15);
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19,
    attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
  }).addTo(map);
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, opacity: 0.8,
  }).addTo(map);

  const state = {
    geometry: null,
    fieldText: null,
    fieldHash: null,
    fieldLayer: null,
    result: null,
    resultHash: null,
    overlay: null,
    escrow: E.fresh(),
  };

  // ---------- drawing ----------

  let drawing = null; // { points: [[lat, lng]], line, markers }

  function setDrawingUI(on) {
    $("btn-draw").hidden = on;
    $("btn-finish").hidden = !on;
    $("btn-undo").hidden = !on;
    $("btn-cancel").hidden = !on;
    $("draw-hint").hidden = !on;
    map.getContainer().classList.toggle("drawing", on);
    on ? map.doubleClickZoom.disable() : map.doubleClickZoom.enable();
  }

  function redrawSketch() {
    drawing.line.setLatLngs(drawing.points.length > 2 ? [...drawing.points, drawing.points[0]] : drawing.points);
    drawing.markers.forEach((m) => m.remove());
    drawing.markers = drawing.points.map((p) =>
      L.circleMarker(p, { radius: 4, color: "#fff", weight: 2, fillColor: "#c8441a", fillOpacity: 1 }).addTo(map));
    $("btn-finish").disabled = drawing.points.length < 3;
  }

  function startDrawing() {
    stopDrawing();
    drawing = { points: [], line: L.polyline([], { color: "#c8441a", weight: 2, dashArray: "6 4" }).addTo(map), markers: [] };
    setDrawingUI(true);
    redrawSketch();
  }

  function stopDrawing() {
    if (!drawing) return;
    drawing.line.remove();
    drawing.markers.forEach((m) => m.remove());
    drawing = null;
    setDrawingUI(false);
  }

  map.on("click", (e) => {
    if (!drawing) return;
    drawing.points.push([e.latlng.lat, e.latlng.lng]);
    redrawSketch();
  });

  $("btn-draw").onclick = startDrawing;
  $("btn-cancel").onclick = stopDrawing;
  $("btn-undo").onclick = () => { drawing.points.pop(); redrawSketch(); };
  $("btn-finish").onclick = () => {
    if (drawing.points.length < 3) return;
    const ring = drawing.points.map(([lat, lng]) => [round(lng), round(lat)]);
    ring.push(ring[0]);
    stopDrawing();
    setField({ type: "Polygon", coordinates: [ring] });
  };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") stopDrawing(); });

  function round(v) { return Math.round(v * 1e6) / 1e6; }

  // ---------- field ----------

  async function setField(geometry, fit = true) {
    const area = N.areaHa(geometry);
    if (area > MAX_AREA_HA) {
      alertMsg(`That area is ${fmt(area, 0)} ha. Please draw a single field under ${MAX_AREA_HA} ha.`);
      return;
    }
    state.geometry = geometry;
    state.fieldText = JSON.stringify({
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: { name: "field" }, geometry }],
    }, null, 2);
    state.fieldHash = await N.sha256Hex(state.fieldText);

    if (state.fieldLayer) state.fieldLayer.remove();
    state.fieldLayer = L.geoJSON(geometry, { style: { color: "#c8441a", weight: 2, fillOpacity: 0.06, dashArray: "5 3" } }).addTo(map);
    if (fit) map.fitBounds(state.fieldLayer.getBounds(), { padding: [40, 40], maxZoom: 17 });
    clearResult();

    const [w, s, e, n] = N.bbox(geometry);
    const pts = N.rings(geometry).reduce((k, r) => k + r.length - 1, 0);
    $("f-area").textContent = `${fmt(area, 1)} ha`;
    $("f-points").textContent = String(pts);
    $("f-centre").textContent = `${fmt((s + n) / 2, 5)}° N, ${fmt((w + e) / 2, 5)}° E`;
    $("f-hash").textContent = state.fieldHash;
    $("f-hash").title = state.fieldHash;
    $("field-empty").hidden = true;
    $("field-info").hidden = false;
    $("btn-download").hidden = false;
    $("btn-run").disabled = false;
  }

  $("btn-example").onclick = () => { stopDrawing(); setField(EXAMPLE); };

  $("btn-download").onclick = () => {
    const blob = new Blob([state.fieldText], { type: "application/geo+json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "field.geojson";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  $("file").onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const geometry = geometryFrom(JSON.parse(await file.text()));
      stopDrawing();
      await setField(geometry);
    } catch (err) {
      alertMsg(err.message);
    }
  };

  /** First Polygon / MultiPolygon in any GeoJSON, checked to be longitude/latitude. */
  function geometryFrom(gj) {
    const crs = gj.crs && gj.crs.properties && gj.crs.properties.name;
    if (crs && !/CRS84|4326/.test(crs)) {
      throw new Error(`This file uses ${crs}. In QGIS, export it with CRS EPSG:4326 (WGS 84).`);
    }
    const geoms = gj.type === "FeatureCollection" ? gj.features.map((f) => f.geometry)
      : gj.type === "Feature" ? [gj.geometry] : [gj];
    const g = geoms.find((x) => x && (x.type === "Polygon" || x.type === "MultiPolygon"));
    if (!g) throw new Error("No polygon found in this file.");
    const coords = N.rings(g).flat();
    if (coords.some(([x, y]) => Math.abs(x) > 180 || Math.abs(y) > 90)) {
      throw new Error("Coordinates aren't longitude/latitude. Export the layer with CRS EPSG:4326.");
    }
    return g;
  }

  // ---------- NDVI ----------

  $("cloud").oninput = () => { $("cloud-val").textContent = `${$("cloud").value}%`; };
  $("opacity").oninput = () => { if (state.overlay) state.overlay.setOpacity(Number($("opacity").value)); };

  function log(msg, cls) {
    const li = document.createElement("li");
    li.textContent = msg;
    if (cls) li.className = cls;
    $("log").appendChild(li);
  }

  function clearResult() {
    if (state.overlay) state.overlay.remove();
    state.overlay = null;
    state.result = null;
    state.resultHash = null;
    $("result").hidden = true;
    $("overlay-ctl").hidden = true;
    $("log").innerHTML = "";
  }

  $("btn-run").onclick = async () => {
    if (!state.geometry) return;
    const btn = $("btn-run");
    btn.disabled = true;
    btn.textContent = "Working…";
    clearResult();
    const t0 = performance.now();
    try {
      const r = await N.run(state.geometry, {
        start: $("d-start").value,
        end: $("d-end").value,
        maxCloud: Number($("cloud").value),
        log,
      });
      state.result = r;
      state.resultHash = await N.sha256Hex(new Uint8Array(r.grid.buffer));
      showResult(r);
      log(`Done in ${fmt((performance.now() - t0) / 1000, 1)} s.`, "ok");
    } catch (err) {
      log(err.message || String(err), "err");
      if (/Failed to fetch|NetworkError|Load failed/i.test(String(err))) {
        log("The satellite data server couldn't be reached. Check your connection and try again.", "err");
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "Find scene and compute NDVI";
    }
  };

  function showResult(r) {
    const canvas = N.overlayCanvas(r);
    state.overlay = L.imageOverlay(canvas.toDataURL(), r.bounds, {
      opacity: Number($("opacity").value), className: "ndvi-overlay", interactive: false,
    }).addTo(map);
    if (state.fieldLayer) state.fieldLayer.bringToFront();

    const p = r.item.properties;
    $("r-scene").textContent = r.item.id;
    $("r-scene").title = r.item.id;
    $("r-date").textContent = (p.datetime || "").slice(0, 10);
    $("r-cloud").textContent = `${fmt(p["eo:cloud_cover"], 1)}% (whole tile)`;
    $("r-pixels").textContent = `${r.stats.pixels.toLocaleString()} × 10 m`;
    $("r-mean").textContent = fmt(r.stats.mean, 3);
    $("r-range").textContent = `${fmt(r.stats.min, 2)} to ${fmt(r.stats.max, 2)}`;
    $("r-hash").textContent = state.resultHash;
    $("r-hash").title = state.resultHash;
    const v = verdict(r.stats.mean);
    $("r-verdict").textContent = v.text;
    $("r-verdict").className = `tag ${v.cls}`;
    drawHistogram(r.grid);
    $("result").hidden = false;
    $("overlay-ctl").hidden = false;
  }

  function verdict(m) {
    if (m >= 0.6) return { text: "dense vegetation", cls: "good" };
    if (m >= 0.4) return { text: "moderate vegetation", cls: "mid" };
    if (m >= 0.2) return { text: "sparse or harvested", cls: "low" };
    return { text: "mostly bare or non-vegetated", cls: "bad" };
  }

  function drawHistogram(grid) {
    const c = $("hist"), ctx = c.getContext("2d");
    const bins = 44, counts = new Array(bins).fill(0);
    const lo = N.VMIN, hi = N.VMAX;
    for (const v of grid) {
      if (Number.isNaN(v)) continue;
      const k = Math.min(bins - 1, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * bins)));
      counts[k]++;
    }
    const max = Math.max(1, ...counts);
    const w = c.width, h = c.height, bw = w / bins;
    ctx.clearRect(0, 0, w, h);
    counts.forEach((n, k) => {
      const [r, g, b] = N.colour(lo + ((k + 0.5) / bins) * (hi - lo));
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      const bh = (n / max) * (h - 4);
      ctx.fillRect(k * bw + 1, h - bh, bw - 2, bh);
    });
  }

  // ---------- escrow simulation ----------

  function tx(msg, cls) {
    const li = document.createElement("li");
    li.innerHTML = msg;
    if (cls) li.className = cls;
    $("tx").prepend(li);
  }

  async function onEscrow(ix) {
    const s = state.escrow;
    if (ix === "reset") { state.escrow = E.fresh(); $("tx").innerHTML = ""; renderEscrow(); return; }
    if (ix === "skip") { s.now += E.DAY; tx(`Clock moved to day ${s.now / E.DAY}.`, "info"); renderEscrow(); return; }
    if (ix === "verify") {
      const o = s.order;
      if (!o || o.status !== "Delivered") { tx("Nothing delivered to verify yet.", "err"); return; }
      const local = state.result ? await N.sha256Hex(new Uint8Array(state.result.grid.buffer)) : null;
      if (local && local === o.resultHash) tx("Fingerprint check: the NDVI map you have matches the one recorded on-chain. Safe to accept.", "ok");
      else tx("Fingerprint check: the map you have does <b>not</b> match the on-chain fingerprint. Don't accept.", "err");
      return;
    }
    try {
      const msg = E.instructions[ix](s, { fieldHash: state.fieldHash, resultHash: state.resultHash });
      tx(msg, "ok");
    } catch (err) {
      const code = err.code ? ` <code>${err.code}</code>` : "";
      tx(`${ix} failed:${code} ${err.message}`, "err");
    }
    renderEscrow();
  }

  document.querySelectorAll("#card-escrow [data-ix]").forEach((b) => {
    b.onclick = () => onEscrow(b.dataset.ix);
  });

  function renderEscrow() {
    const s = state.escrow, o = s.order;
    $("w-customer").textContent = fmt(s.balances.customer, 4);
    $("w-order").textContent = fmt(s.balances.order, 4);
    $("w-provider").textContent = fmt(s.balances.provider, 4);
    $("o-day").textContent = String(s.now / E.DAY);
    const status = o ? o.status : s.closed || "No order";
    $("o-status").textContent = status;
    $("o-status").className = `tag ${o ? (o.status === "Open" ? "mid" : "good") : s.closed ? "done" : ""}`;
    $("order-view").hidden = !o;
    if (o) {
      $("o-field").textContent = o.fieldHash;
      $("o-price").textContent = `${o.price} SOL`;
      $("o-deadline").textContent = `day ${o.deadline / E.DAY}`;
      $("o-result").textContent = o.resultHash || "-";
      $("o-uri").textContent = o.resultUri || "-";
    }
  }

  // ---------- helpers ----------

  function fmt(v, d) { return Number.isFinite(v) ? v.toFixed(d) : "-"; }

  function alertMsg(msg) {
    $("field-empty").hidden = false;
    $("field-empty").textContent = msg;
    $("field-empty").classList.add("warn");
  }

  renderEscrow();
  setField(EXAMPLE, true);
})();
