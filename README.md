# TaskSat

Order a crop-health map of a field and pay for it safely on Solana.

**Live demo:** https://preranayekkele.github.io/tasksat/ (draw a field, compute NDVI from real Sentinel-2 data in your browser, walk through the escrow)

A customer draws their field in **QGIS**, a **Python** pipeline turns free **Sentinel-2** satellite data into an **NDVI** map of exactly that field, and a **Solana (Anchor)** program holds the payment in escrow until the map is delivered and verified with a SHA-256 fingerprint.

<!-- After your first run: copy output/ndvi.png to docs/ndvi.png and uncomment the next line -->
<!-- ![NDVI map of the field](docs/ndvi.png) -->

## How it works

```
QGIS                     Python (geo/)                              Solana (program/)
----                     -------------                              -----------------
draw field  ──►  field.geojson ──► find least-cloudy Sentinel-2 ──►  place_order(field_hash, price, deadline)
                                   scene (STAC, Earth Search)          payment locked in an order account (PDA)
                                   clip red + NIR bands to field
                                   NDVI = (NIR − Red) / (NIR + Red)
                                   ndvi.tif, ndvi.png, order.json ──►  deliver(result_hash, result_uri)
                                   (SHA-256 of field and result)       customer re-hashes the file, then
                                                                       accept()  → provider is paid
                                                                       claim()   → provider paid if customer is silent
                                                                       refund()  → customer repaid if nothing delivered
```

Only fingerprints and a download link go on-chain. The GeoTIFF itself stays off-chain: storing files on a blockchain is expensive, and the fingerprint is enough to prove the customer got exactly the file the provider committed to.

## Web demo

`docs/` is a static page (no build step, no server) that GitHub Pages serves directly:

- draw a field on a satellite basemap or upload a GeoJSON exported from QGIS
- the browser searches Earth Search for the least cloudy Sentinel-2 L2A scene, reads only the red and near-infrared pixels inside the field from the cloud-optimised GeoTIFFs (HTTP range requests with geotiff.js), computes NDVI and draws it on the map
- SHA-256 fingerprints of the field and of the NDVI raster are computed with the Web Crypto API
- the escrow panel steps through the same instructions, checks and error messages as the Anchor program (simulated in the page; the real rules live in `program/` and its tests)

Run it locally: `python3 -m http.server -d docs 8000`, then open http://localhost:8000.

## Repository layout

| Path | What it is |
| --- | --- |
| `docs/` | Web demo: `index.html`, `ndvi.js` (STAC search, COG reads, NDVI), `escrow.js` (program simulation), `app.js` (map and UI). Libraries in `docs/vendor/`. |
| `data/field.example.geojson` | Example field near Passau. Replace it with your own field exported from QGIS (`data/field.geojson`). |
| `geo/ndvi_pipeline.py` | Field → Sentinel-2 search → clip → NDVI → GeoTIFF, PNG, `order.json` with SHA-256 fingerprints. |
| `geo/tests/` | Offline tests with small fake rasters (no download needed). |
| `program/programs/field_order/src/lib.rs` | Anchor program: `place_order`, `deliver`, `accept`, `claim`, `refund`. |
| `program/programs/field_order/tests/` | Rust tests on LiteSVM (a Solana runtime inside the test, with clock control). |

## 1. Draw the field in QGIS

1. Add a satellite basemap: Browser → XYZ Tiles → New Connection, URL
   `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`
2. Layer → Create Layer → New Temporary Scratch Layer → Polygon, EPSG:4326.
3. Toggle editing, trace the field boundary, save edits.
4. Right-click the layer → Export → Save Features As → GeoJSON, EPSG:4326 → `data/field.geojson`.

## 2. Run the NDVI pipeline

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r geo/requirements.txt

python -m pytest geo/tests                       # offline tests
python geo/ndvi_pipeline.py --field data/field.geojson --start 2026-06-01 --end 2026-08-31
```

Outputs in `output/`: `ndvi.tif` (float32 GeoTIFF in the scene's UTM zone, 10 m pixels), `ndvi.png`, and `order.json` with the scene ID, date, cloud cover, NDVI statistics and both fingerprints.

Data source: [Element 84 Earth Search](https://earth-search.aws.element84.com/v1), collection `sentinel-2-l2a`, bands B04 (red) and B08 (near-infrared). Only the pixels inside the field are downloaded, thanks to cloud-optimised GeoTIFFs. Digital numbers are converted to reflectance with the scale and offset published in each STAC item.

## 3. Build and test the Solana program

Requires Rust, the Solana CLI and Anchor 1.1.x.

```bash
cd program
anchor build         # first build also creates this project's program keypair
anchor keys sync     # writes that keypair's program ID into lib.rs and Anchor.toml
anchor build         # rebuild with the real ID
anchor test          # runs the Rust tests on LiteSVM, no validator needed
```

What the tests check:

- placing an order locks the payment and stores the SHA-256 of `data/field.example.geojson`
- the deadline must be in the future
- full flow: deliver → customer re-hashes the file → accept → provider receives the locked amount
- only the chosen provider can deliver, and `accept` can't pay anyone else
- the provider can claim after the 1-day review window if the customer stays silent
- refund after the deadline when nothing was delivered, and no refund once the map was delivered

## Limitations and next steps

- Cloud filtering uses whole-scene cloud cover; a per-field mask from the Sentinel-2 scene classification layer (SCL) would be more accurate.
- The provider is trusted to run the pipeline honestly; the fingerprint proves *which* file was delivered, not that the NDVI is correct.
- The on-chain payment is in SOL; a stablecoin (SPL token) escrow would suit real customers better.
- A small client that reads `order.json` and calls `deliver` directly would connect the two halves end to end.
