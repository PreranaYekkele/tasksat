"""Crop-health (NDVI) map for one field, from free Sentinel-2 satellite data.

Steps:
  1. Read the field polygon (GeoJSON exported from QGIS).
  2. Search Sentinel-2 Level-2A scenes that cover the field, keep the least cloudy one.
  3. Read only the red and near-infrared bands inside the field (cloud-optimised GeoTIFFs).
  4. NDVI = (NIR - Red) / (NIR + Red)  ->  -1..1, healthy vegetation is high (about 0.6-0.9).
  5. Save a GeoTIFF, a PNG map, and order.json with SHA-256 fingerprints of the
     field file and the result file. Those fingerprints are what the Solana program stores.

Usage:
  python geo/ndvi_pipeline.py --field data/field.geojson --start 2026-06-01 --end 2026-08-31
"""

from __future__ import annotations

import argparse
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path

import geopandas as gpd
import numpy as np
import rasterio
from rasterio.mask import mask
from shapely.geometry import mapping
from shapely.geometry.base import BaseGeometry

STAC_URL = "https://earth-search.aws.element84.com/v1"  # free, no account needed
COLLECTION = "sentinel-2-l2a"

# Sentinel-2 L2A digital numbers -> surface reflectance (used when the item does not say).
DEFAULT_SCALE = 0.0001
DEFAULT_OFFSET = -0.1


# ---------- field ----------

def load_field(path: str | Path) -> gpd.GeoDataFrame:
    """Read the field and return it as one polygon in WGS 84 (EPSG:4326, longitude/latitude)."""
    gdf = gpd.read_file(path)
    if gdf.empty:
        raise ValueError(f"{path} has no features")
    if gdf.crs is None:
        gdf = gdf.set_crs(4326)
    gdf = gdf.to_crs(4326)
    field = gdf.dissolve()  # several polygons -> one shape
    if not field.geometry.iloc[0].geom_type.endswith("Polygon"):
        raise ValueError("the field must be a polygon")
    return field


def field_area_ha(field: gpd.GeoDataFrame) -> float:
    """Area in hectares, measured in the local UTM zone (degrees can't be used for area)."""
    utm = field.estimate_utm_crs()
    return float(field.to_crs(utm).area.iloc[0] / 10_000)


def sha256_file(path: str | Path) -> str:
    """Fingerprint of a file. Change one byte and this changes completely."""
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


# ---------- satellite search ----------

@dataclass
class Scene:
    id: str
    datetime: str
    cloud_cover: float
    red: str
    nir: str
    red_scale: tuple[float, float]
    nir_scale: tuple[float, float]


def _scale_offset(asset) -> tuple[float, float]:
    bands = asset.extra_fields.get("raster:bands") or [{}]
    return float(bands[0].get("scale", DEFAULT_SCALE)), float(bands[0].get("offset", DEFAULT_OFFSET))


def find_scene(geometry: BaseGeometry, start: str, end: str, max_cloud: float) -> Scene:
    """Least cloudy Sentinel-2 scene covering the field between start and end."""
    from pystac_client import Client

    search = Client.open(STAC_URL).search(
        collections=[COLLECTION],
        intersects=mapping(geometry),
        datetime=f"{start}/{end}",
        query={"eo:cloud_cover": {"lt": max_cloud}},
        max_items=100,
    )
    items = list(search.items())
    if not items:
        raise SystemExit(
            f"No scene under {max_cloud}% cloud between {start} and {end}. "
            "Try a wider date range or a higher --max-cloud."
        )
    best = min(items, key=lambda it: it.properties.get("eo:cloud_cover", 100))
    red, nir = best.assets["red"], best.assets["nir"]  # B04 and B08, both 10 m
    return Scene(
        id=best.id,
        datetime=best.properties["datetime"],
        cloud_cover=float(best.properties.get("eo:cloud_cover", -1)),
        red=red.href,
        nir=nir.href,
        red_scale=_scale_offset(red),
        nir_scale=_scale_offset(nir),
    )


# ---------- raster ----------

def read_clipped(href: str, field: gpd.GeoDataFrame, scale: float, offset: float):
    """Read one band only inside the field. Returns (reflectance, transform, crs).

    Pixels outside the field are NaN. Only the needed part of the file is downloaded.
    """
    with rasterio.open(href) as src:
        shape = field.to_crs(src.crs).geometry.iloc[0]
        data, transform = mask(src, [mapping(shape)], crop=True, filled=False)
        band = data[0].astype("float32")
        reflectance = band.filled(np.nan) * scale + offset
        reflectance[band.mask | (band.filled(0) == 0)] = np.nan  # 0 = no data in Sentinel-2
        return reflectance, transform, src.crs


def compute_ndvi(red: np.ndarray, nir: np.ndarray) -> np.ndarray:
    """NDVI = (NIR - Red) / (NIR + Red). NaN where there is no valid data."""
    red = red.astype("float32")
    nir = nir.astype("float32")
    total = nir + red
    with np.errstate(divide="ignore", invalid="ignore"):
        ndvi = (nir - red) / total
    ndvi[~np.isfinite(ndvi) | (total <= 0)] = np.nan
    return np.clip(ndvi, -1, 1)


def ndvi_stats(ndvi: np.ndarray) -> dict:
    valid = ndvi[np.isfinite(ndvi)]
    if valid.size == 0:
        return {"pixels": 0, "mean": None, "min": None, "max": None}
    return {
        "pixels": int(valid.size),
        "mean": round(float(valid.mean()), 4),
        "min": round(float(valid.min()), 4),
        "max": round(float(valid.max()), 4),
    }


def save_geotiff(path: Path, ndvi: np.ndarray, transform, crs) -> None:
    profile = {
        "driver": "GTiff",
        "height": ndvi.shape[0],
        "width": ndvi.shape[1],
        "count": 1,
        "dtype": "float32",
        "crs": crs,
        "transform": transform,
        "nodata": np.nan,
        "compress": "deflate",
    }
    with rasterio.open(path, "w", **profile) as dst:
        dst.write(ndvi, 1)
        dst.set_band_description(1, "NDVI")


def save_png(path: Path, ndvi: np.ndarray, title: str) -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig, ax = plt.subplots(figsize=(6, 6))
    im = ax.imshow(ndvi, cmap="RdYlGn", vmin=-0.2, vmax=0.9)
    ax.set_title(title, fontsize=10)
    ax.axis("off")
    fig.colorbar(im, ax=ax, fraction=0.046, pad=0.04, label="NDVI")
    fig.savefig(path, dpi=150, bbox_inches="tight")
    plt.close(fig)


# ---------- main ----------

def run(field_path: str, start: str, end: str, max_cloud: float, out_dir: str) -> dict:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    field = load_field(field_path)
    area = field_area_ha(field)
    print(f"Field: {area:.1f} ha")

    scene = find_scene(field.geometry.iloc[0], start, end, max_cloud)
    print(f"Scene: {scene.id}  ({scene.datetime[:10]}, {scene.cloud_cover:.1f}% cloud)")

    red, transform, crs = read_clipped(scene.red, field, *scene.red_scale)
    nir, _, _ = read_clipped(scene.nir, field, *scene.nir_scale)
    ndvi = compute_ndvi(red, nir)
    stats = ndvi_stats(ndvi)
    print(f"NDVI mean {stats['mean']}  (min {stats['min']}, max {stats['max']}, {stats['pixels']} pixels)")

    tif, png = out / "ndvi.tif", out / "ndvi.png"
    save_geotiff(tif, ndvi, transform, crs)
    save_png(png, ndvi, f"NDVI  {scene.datetime[:10]}  ({area:.1f} ha)")

    order = {
        "field_file": str(field_path),
        "field_sha256": sha256_file(field_path),
        "field_area_ha": round(area, 2),
        "scene_id": scene.id,
        "scene_date": scene.datetime[:10],
        "cloud_cover": scene.cloud_cover,
        "ndvi_file": str(tif),
        "ndvi_sha256": sha256_file(tif),
        "ndvi": stats,
    }
    (out / "order.json").write_text(json.dumps(order, indent=2))
    print(f"Saved {tif}, {png}, {out / 'order.json'}")
    return order


def main() -> None:
    p = argparse.ArgumentParser(description="NDVI map of a field from Sentinel-2")
    p.add_argument("--field", default="data/field.geojson", help="GeoJSON polygon of the field")
    p.add_argument("--start", default="2026-06-01", help="first date to search (YYYY-MM-DD)")
    p.add_argument("--end", default="2026-08-31", help="last date to search (YYYY-MM-DD)")
    p.add_argument("--max-cloud", type=float, default=20, help="max scene cloud cover in percent")
    p.add_argument("--out", default="output", help="output folder")
    a = p.parse_args()
    run(a.field, a.start, a.end, a.max_cloud, a.out)


if __name__ == "__main__":
    main()
