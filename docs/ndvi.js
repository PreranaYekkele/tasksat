/* NDVI of a field from Sentinel-2 L2A, computed in the browser.
 *
 * 1. Search Earth Search (STAC) for scenes covering the field, least cloudy first.
 * 2. Open the red (B04) and near-infrared (B08) cloud-optimised GeoTIFFs with geotiff.js.
 * 3. Read only the pixel window around the field (HTTP range requests).
 * 4. Keep pixels whose centre lies inside the field, NDVI = (NIR - Red) / (NIR + Red).
 */
(function () {
  "use strict";

  const STAC = "https://earth-search.aws.element84.com/v1";
  const COLLECTION = "sentinel-2-l2a";
  const DEFAULT_SCALE = 0.0001;
  const DEFAULT_OFFSET = -0.1;

  // ---------- projections ----------

  /** EPSG code of the UTM zone a longitude/latitude falls in (WGS 84). */
  function utmEpsg(lon, lat) {
    const zone = Math.min(60, Math.floor((lon + 180) / 6) + 1);
    return (lat >= 0 ? 32600 : 32700) + zone;
  }

  function projDef(epsg) {
    const zone = epsg % 100;
    const south = Math.floor(epsg / 100) === 327;
    if (!((epsg >= 32601 && epsg <= 32660) || (epsg >= 32701 && epsg <= 32760))) {
      throw new Error(`Unsupported projection EPSG:${epsg}`);
    }
    return `+proj=utm +zone=${zone}${south ? " +south" : ""} +datum=WGS84 +units=m +no_defs`;
  }

  function projector(epsg) {
    return proj4("EPSG:4326", projDef(epsg));
  }

  // ---------- geometry ----------

  /** All rings of a Polygon / MultiPolygon as [[lon, lat], ...] arrays. */
  function rings(geometry) {
    if (geometry.type === "Polygon") return geometry.coordinates;
    if (geometry.type === "MultiPolygon") return geometry.coordinates.flat();
    throw new Error("The field must be a Polygon or MultiPolygon");
  }

  function bbox(geometry) {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const ring of rings(geometry)) {
      for (const [x, y] of ring) {
        if (x < w) w = x; if (x > e) e = x;
        if (y < s) s = y; if (y > n) n = y;
      }
    }
    return [w, s, e, n];
  }

  function ringArea(ring) {
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
    }
    return Math.abs(a / 2);
  }

  /** Area in hectares, measured in the field's UTM zone (degrees can't be used for area). */
  function areaHa(geometry) {
    const [w, s, e, n] = bbox(geometry);
    const p = projector(utmEpsg((w + e) / 2, (s + n) / 2));
    const polys = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    let m2 = 0;
    for (const poly of polys) {
      poly.forEach((ring, k) => {
        const a = ringArea(ring.map((c) => p.forward(c)));
        m2 += k === 0 ? a : -a; // first ring is the outline, the rest are holes
      });
    }
    return m2 / 10000;
  }

  /** Even-odd point-in-polygon test; handles holes and multipolygons. */
  function inside(x, y, projectedRings) {
    let c = false;
    for (const r of projectedRings) {
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const [xi, yi] = r[i], [xj, yj] = r[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
    }
    return c;
  }

  // ---------- STAC search ----------

  function itemEpsg(item) {
    const p = item.properties || {};
    if (p["proj:epsg"]) return Number(p["proj:epsg"]);
    if (p["proj:code"]) return Number(String(p["proj:code"]).split(":").pop());
    const red = item.assets && item.assets.red;
    if (red && red["proj:epsg"]) return Number(red["proj:epsg"]);
    return null;
  }

  function scaleOffset(asset) {
    const b = (asset["raster:bands"] || [{}])[0] || {};
    return [b.scale ?? DEFAULT_SCALE, b.offset ?? DEFAULT_OFFSET];
  }

  function covers(itemBbox, fieldBbox) {
    if (!itemBbox) return true;
    return itemBbox[0] <= fieldBbox[0] && itemBbox[1] <= fieldBbox[1] &&
           itemBbox[2] >= fieldBbox[2] && itemBbox[3] >= fieldBbox[3];
  }

  /** Scenes whose tile covers the whole field, least cloudy first. */
  async function searchScenes(geometry, start, end, maxCloud) {
    const b = bbox(geometry);
    const params = new URLSearchParams({
      collections: COLLECTION,
      bbox: b.map((v) => v.toFixed(6)).join(","),
      datetime: `${start}T00:00:00Z/${end}T23:59:59Z`,
      limit: "100",
    });
    const res = await fetch(`${STAC}/search?${params}`);
    if (!res.ok) throw new Error(`Satellite search failed (HTTP ${res.status})`);
    const json = await res.json();
    return (json.features || [])
      .filter((it) => (it.properties["eo:cloud_cover"] ?? 100) <= maxCloud)
      .filter((it) => it.assets && it.assets.red && it.assets.nir)
      .filter((it) => covers(it.bbox, b))
      .sort((a, c) => a.properties["eo:cloud_cover"] - c.properties["eo:cloud_cover"]);
  }

  // ---------- raster ----------

  const tiffCache = new Map();
  function openTiff(href) {
    if (!tiffCache.has(href)) tiffCache.set(href, GeoTIFF.fromUrl(href).then((t) => t.getImage()));
    return tiffCache.get(href);
  }

  /** Read the pixel window around a UTM bounding box from one band. */
  async function readWindow(href, utmBox) {
    const image = await openTiff(href);
    const [ox, oy] = image.getOrigin();
    const [rx, ry] = image.getResolution(); // ry is negative (rows go south)
    const W = image.getWidth(), H = image.getHeight();
    const x0 = Math.max(0, Math.floor((utmBox[0] - ox) / rx));
    const x1 = Math.min(W, Math.ceil((utmBox[2] - ox) / rx));
    const y0 = Math.max(0, Math.floor((utmBox[3] - oy) / ry));
    const y1 = Math.min(H, Math.ceil((utmBox[1] - oy) / ry));
    if (x1 <= x0 || y1 <= y0) throw new Error("The field is outside this satellite tile");
    const rasters = await image.readRasters({ window: [x0, y0, x1, y1], samples: [0] });
    return { data: rasters[0], width: x1 - x0, height: y1 - y0, x0, y0, ox, oy, rx, ry };
  }

  /** NDVI grid for the field. Pixels outside the field or without data are NaN. */
  function ndviGrid(red, nir, redSO, nirSO, projectedRings) {
    const { width, height, x0, y0, ox, oy, rx, ry } = red;
    const out = new Float32Array(width * height);
    for (let j = 0; j < height; j++) {
      const y = oy + (y0 + j + 0.5) * ry;
      for (let i = 0; i < width; i++) {
        const k = j * width + i;
        const x = ox + (x0 + i + 0.5) * rx;
        const dr = red.data[k], dn = nir.data[k];
        if (!dr || !dn || !inside(x, y, projectedRings)) { out[k] = NaN; continue; }
        const r = dr * redSO[0] + redSO[1];
        const n = dn * nirSO[0] + nirSO[1];
        const v = (n - r) / (n + r);
        out[k] = Number.isFinite(v) && n + r > 0 ? Math.max(-1, Math.min(1, v)) : NaN;
      }
    }
    return out;
  }

  function stats(grid) {
    let n = 0, sum = 0, min = Infinity, max = -Infinity;
    for (const v of grid) {
      if (Number.isNaN(v)) continue;
      n++; sum += v; if (v < min) min = v; if (v > max) max = v;
    }
    return n ? { pixels: n, mean: sum / n, min, max } : { pixels: 0, mean: NaN, min: NaN, max: NaN };
  }

  /** Full pipeline for one field. `log` receives progress messages. */
  async function run(geometry, { start, end, maxCloud, log = () => {} }) {
    log("Searching Sentinel-2 scenes…");
    const scenes = await searchScenes(geometry, start, end, maxCloud);
    if (!scenes.length) {
      throw new Error(`No scene under ${maxCloud}% cloud covers this field between ${start} and ${end}. Try a wider date range or allow more cloud.`);
    }
    log(`Found ${scenes.length} scene${scenes.length > 1 ? "s" : ""}; trying the least cloudy.`);

    for (const item of scenes.slice(0, 5)) {
      const epsg = itemEpsg(item);
      if (!epsg) continue;
      const p = projector(epsg);
      const projected = rings(geometry).map((ring) => ring.map((c) => p.forward(c)));
      const xs = projected.flat().map((c) => c[0]), ys = projected.flat().map((c) => c[1]);
      const utmBox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];

      log(`Reading red and near-infrared bands of ${item.id}…`);
      const [red, nir] = await Promise.all([
        readWindow(item.assets.red.href, utmBox),
        readWindow(item.assets.nir.href, utmBox),
      ]);
      const grid = ndviGrid(red, nir, scaleOffset(item.assets.red), scaleOffset(item.assets.nir), projected);
      const s = stats(grid);
      if (s.pixels === 0) { log("No valid pixels in this scene, trying the next one…"); continue; }

      // Corners of the pixel window, back in longitude/latitude, to place the overlay on the map.
      const left = red.ox + red.x0 * red.rx, right = left + red.width * red.rx;
      const top = red.oy + red.y0 * red.ry, bottom = top + red.height * red.ry;
      const corners = [[left, top], [right, top], [right, bottom], [left, bottom]].map((c) => p.inverse(c));
      const lons = corners.map((c) => c[0]), lats = corners.map((c) => c[1]);

      return {
        item, epsg, grid, width: red.width, height: red.height, stats: s,
        utm: { left, top, rx: red.rx, ry: red.ry },
        bounds: [[Math.min(...lats), Math.min(...lons)], [Math.max(...lats), Math.max(...lons)]],
      };
    }
    throw new Error("None of the clearest scenes had valid pixels over this field.");
  }

  // ---------- colours and fingerprints ----------

  // matplotlib "RdYlGn" stops, same colour map as the Python pipeline's PNG.
  const STOPS = [
    [165, 0, 38], [215, 48, 39], [244, 109, 67], [253, 174, 97], [254, 224, 139], [255, 255, 191],
    [217, 239, 139], [166, 217, 106], [102, 189, 99], [26, 152, 80], [0, 104, 55],
  ];
  const VMIN = -0.2, VMAX = 0.9;

  function colour(v) {
    const t = Math.max(0, Math.min(1, (v - VMIN) / (VMAX - VMIN))) * (STOPS.length - 1);
    const i = Math.min(STOPS.length - 2, Math.floor(t)), f = t - i;
    const a = STOPS[i], b = STOPS[i + 1];
    return [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * f));
  }

  function toCanvas(grid, width, height) {
    const c = document.createElement("canvas");
    c.width = width; c.height = height;
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(width, height);
    grid.forEach((v, k) => {
      if (Number.isNaN(v)) return; // stays transparent
      const [r, g, b] = colour(v);
      img.data.set([r, g, b, 255], k * 4);
    });
    ctx.putImageData(img, 0, 0);
    return c;
  }

  /** Picture of the NDVI grid resampled onto a longitude/latitude grid, so it sits exactly on the map.
   *  (The satellite pixels are on a UTM grid, which is slightly rotated against lon/lat.) */
  function overlayCanvas(r, scale = 6) {
    const p = projector(r.epsg);
    const [[s, w], [n, e]] = r.bounds;
    const W = Math.min(1600, r.width * scale), H = Math.min(1600, r.height * scale);
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(W, H);
    for (let j = 0; j < H; j++) {
      const lat = n - ((j + 0.5) / H) * (n - s);
      for (let i = 0; i < W; i++) {
        const lon = w + ((i + 0.5) / W) * (e - w);
        const [x, y] = p.forward([lon, lat]);
        const col = Math.floor((x - r.utm.left) / r.utm.rx);
        const row = Math.floor((y - r.utm.top) / r.utm.ry);
        if (col < 0 || row < 0 || col >= r.width || row >= r.height) continue;
        const v = r.grid[row * r.width + col];
        if (Number.isNaN(v)) continue;
        const [cr, cg, cb] = colour(v);
        img.data.set([cr, cg, cb, 255], (j * W + i) * 4);
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  async function sha256Hex(input) {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  window.TaskSatNDVI = { run, areaHa, bbox, rings, inside, utmEpsg, ndviGrid, stats, colour, toCanvas, overlayCanvas, sha256Hex, VMIN, VMAX };
})();
