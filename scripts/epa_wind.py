"""EPA resultant wind from hourly WIN(D) AirData extracts.

Speed parameter 61103 (knots) and direction parameter 61104 (meteorological
degrees FROM) pair only within the same AQS site, UTC hour and instrument POC.
"""
import csv
from datetime import date, timedelta
from functools import lru_cache
import json
import math
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from epa_source import open_hourly_csv

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "epa-airdata" / "raw"
OUT = ROOT / "data" / "processed"
MIN_YEAR = 2022
LATEST = (date(2025, 12, 25), date(2025, 12, 31))
SMOKE = (date(2023, 6, 4), date(2023, 6, 10))
# 50 states and DC, consistent with the dashboard PM2.5 view.
STATE_FIPS = set("01 02 04 05 06 08 09 10 11 12 13 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 44 45 46 47 48 49 50 51 53 54 55 56".split())
PARAM_UNITS = {"61103": "knots", "61104": "degrees compass"}
SNAPSHOTS = {LATEST: "wind-latest.json", SMOKE: "wind-smoke-event.json"}


def pick_instrument(instruments):
    """Pick a complete vector first, otherwise preserve one instrument's partial data."""
    def priority(item):
        poc, pair = item
        speed, direction = pair.get("61103"), pair.get("61104")
        complete = speed is not None and (speed[1] == 0 or direction is not None)
        # On incomplete reports prefer a speed over direction-only.
        quality = 0 if complete else (1 if speed is not None else 2)
        return (quality, int(poc) if poc.isdigit() else 999999, poc)

    _, pair = min(instruments.items(), key=priority)
    speed = pair["61103"][1] if "61103" in pair else None
    direction = pair["61104"][1] if "61104" in pair and speed != 0 else None
    return speed, direction


def scan_wind(start, end, partition=None):
    days = [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)]
    hours = [f"{h:02d}:00" for h in range(24)]
    slots = {(d, h): 24 * i + j for i, d in enumerate(days) for j, h in enumerate(hours)}
    tokens = {day.encode() for day in days}
    timestamps = [f"{day}T{hour}Z" for day in days for hour in hours]
    stores = {}
    years = range(max(MIN_YEAR, (start - timedelta(days=1)).year), end.year + 1)
    for year in ([start.year] if partition is not None else years):
        member = f"hourly_WIND_{year}"
        with open_hourly_csv(RAW / f"{member}.zip", f"{member}.csv", partition) as raw:
            headings = next(csv.reader([raw.readline().decode("utf-8-sig")]))
            indexes = {key: headings.index(key) for key in (
                "State Code", "County Code", "Site Num", "Parameter Code", "Latitude", "Longitude",
                "Date GMT", "Time GMT", "Sample Measurement", "Units of Measure", "POC", "Date of Last Change",
                "Method Code"
            )}
            date_column = indexes["Date GMT"]

            def candidates():
                for source_row in raw:
                    # This fixed EPA extract has no quoted commas in the fields
                    # preceding Date GMT. Full CSV parsing for matched dates.
                    fields = source_row.split(b",", date_column + 1)
                    if len(fields) > date_column and fields[date_column].strip(b'"') in tokens:
                        yield source_row.decode("utf-8", errors="replace")

            for row in csv.reader(candidates()):
                get = lambda key: row[indexes[key]]
                i = slots.get((get("Date GMT"), get("Time GMT")))
                param = get("Parameter Code")
                state = get("State Code").zfill(2)
                if i is None or state not in STATE_FIPS or PARAM_UNITS.get(param) != get("Units of Measure").lower():
                    continue
                try:
                    value, lon, lat = (float(get(key)) for key in ("Sample Measurement", "Longitude", "Latitude"))
                except ValueError:
                    continue
                if not math.isfinite(value) or not (-180 <= lon <= 180 and -90 <= lat <= 90):
                    continue
                if value < 0 or (param == "61104" and value > 360):
                    continue
                site_id = f'{state}-{get("County Code").zfill(3)}-{get("Site Num").zfill(4)}'
                if site_id not in stores:
                    stores[site_id] = {"id": site_id, "lat": lat, "lon": lon, "hours": {}}
                instrument = stores[site_id]["hours"].setdefault(i, {}).setdefault(get("POC"), {})
                # Source updates take precedence within the same parameter/POC;
                # a stable method-code/value tie-break avoids counting duplicates.
                rank = (get("Date of Last Change"), get("Method Code"), value)
                if param not in instrument or rank > instrument[param][0]:
                    instrument[param] = (rank, value)

    sites = []
    for station in sorted(stores.values(), key=lambda s: s["id"]):
        obs = station.pop("hours")
        speed_knots, direction_from = [None] * len(timestamps), [None] * len(timestamps)
        for i, instruments in obs.items():
            speed_knots[i], direction_from[i] = pick_instrument(instruments)
        station["speedKnots"] = speed_knots
        station["directionFrom"] = direction_from
        sites.append(station)
    return {"source": "EPA AQS AirData, parameters 61103 and 61104", "timeZone": "UTC",
            "timestamps": timestamps, "sites": sites}


def encoded(payload):
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


@lru_cache(maxsize=6)
def query_wind(start, end):
    snapshot = SNAPSHOTS.get((start, end), f"wind-{start}_{end}.json")
    path = OUT / snapshot
    if path.is_file() and not path.is_symlink():
        return path.read_bytes()
    return encoded(scan_wind(start, end))


def prewarm(pair):
    start, end = pair
    output = OUT / SNAPSHOTS[pair]
    temporary = output.with_suffix(".tmp")
    payload = scan_wind(start, end)
    assert payload["sites"], "No wind stations in requested snapshot"
    if output.is_symlink() or temporary.is_symlink():
        raise RuntimeError("Refusing to follow snapshot symlink")
    with temporary.open("xb") as f:
        f.write(encoded(payload))
    temporary.replace(output)
    values = [p for s in payload["sites"] for p in zip(s["speedKnots"], s["directionFrom"])]
    paired = sum(sp is not None and sp > 0 and wd is not None for sp, wd in values)
    calm = sum(sp == 0 for sp, wd in values)
    print(f"{start}–{end}: {len(payload['sites'])} wind sites, {paired:,} non-calm pairs, {calm:,} calm hours; {output.stat().st_size:,} bytes", flush=True)


if __name__ == "__main__":
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(prewarm, SNAPSHOTS))
