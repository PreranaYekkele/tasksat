"""Offline tests: they use small fake rasters instead of downloading real satellite data.

Run from the repo root:  python -m pytest geo/tests
"""

import json
import sys
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ndvi_pipeline as p  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
EXAMPLE_FIELD = ROOT / "data" / "field.example.geojson"


def test_ndvi_formula():
    red = np.array([[0.1, 0.2], [0.05, 0.0]], dtype="float32")
    nir = np.array([[0.5, 0.2], [0.45, 0.0]], dtype="float32")
    ndvi = p.compute_ndvi(red, nir)
    assert ndvi[0, 0] == pytest.approx((0.5 - 0.1) / (0.5 + 0.1))  # healthy crop, about 0.67
    assert ndvi[0, 1] == pytest.approx(0.0)  # bare soil-ish
    assert ndvi[1, 0] == pytest.approx(0.8)
    assert np.isnan(ndvi[1, 1])  # no data, no division by zero


def test_stats_ignore_missing_pixels():
    ndvi = np.array([[0.2, np.nan], [0.6, 0.4]], dtype="float32")
    s = p.ndvi_stats(ndvi)
    assert s["pixels"] == 3
    assert s["mean"] == pytest.approx(0.4)


def test_field_is_read_in_wgs84_with_area():
    field = p.load_field(EXAMPLE_FIELD)
    assert field.crs.to_epsg() == 4326
    assert 15 < p.field_area_ha(field) < 25  # the example is roughly 445 m x 445 m


def test_fingerprint_changes_when_the_file_changes(tmp_path):
    f = tmp_path / "a.txt"
    f.write_text("field")
    first = p.sha256_file(f)
    f.write_text("field!")
    assert p.sha256_file(f) != first
    assert len(first) == 64


def fake_band(path, value, crs="EPSG:32633"):
    """A 200 x 200 pixel, 10 m band in UTM zone 33N that covers the example field."""
    transform = from_origin(376_000, 5_371_000, 10, 10)
    data = np.full((200, 200), value, dtype="uint16")
    with rasterio.open(
        path, "w", driver="GTiff", height=200, width=200, count=1,
        dtype="uint16", crs=crs, transform=transform, nodata=0,
    ) as dst:
        dst.write(data, 1)
    return str(path)


def test_whole_pipeline_with_fake_satellite_data(tmp_path, monkeypatch):
    # Sentinel-2 style digital numbers: reflectance = DN * 0.0001 - 0.1
    red = fake_band(tmp_path / "red.tif", 1_800)  # 0.08 reflectance
    nir = fake_band(tmp_path / "nir.tif", 5_000)  # 0.40 reflectance

    def fake_find_scene(geometry, start, end, max_cloud):
        return p.Scene("S2_FAKE", "2026-07-15T10:20:00Z", 3.2, red, nir, (0.0001, -0.1), (0.0001, -0.1))

    monkeypatch.setattr(p, "find_scene", fake_find_scene)
    out = tmp_path / "out"
    order = p.run(str(EXAMPLE_FIELD), "2026-06-01", "2026-08-31", 20, str(out))

    assert (out / "ndvi.tif").exists() and (out / "ndvi.png").exists()
    assert order["ndvi"]["mean"] == pytest.approx((0.40 - 0.08) / (0.40 + 0.08), abs=1e-3)
    assert order["field_sha256"] == p.sha256_file(EXAMPLE_FIELD)
    assert order["ndvi_sha256"] == p.sha256_file(out / "ndvi.tif")
    assert json.loads((out / "order.json").read_text())["scene_id"] == "S2_FAKE"

    with rasterio.open(out / "ndvi.tif") as src:
        assert src.crs.to_epsg() == 32633
        assert src.res == (10.0, 10.0)
