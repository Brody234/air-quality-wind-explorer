"""Serve this-dashboard assets and bounded hourly PM2.5 EPA queries locally."""
import argparse
import csv
from datetime import date, timedelta
from functools import lru_cache
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import math
from pathlib import Path
import re
import threading
from urllib.parse import parse_qs, urlsplit
import zipfile

from epa_wind import query_wind
from epa_source import open_hourly_csv

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "epa-airdata" / "raw"
PROCESSED = ROOT / "data" / "processed"
REGIONS = {
    "Northeast": "09 23 25 33 34 36 42 44 50",
    "Midwest": "17 18 19 20 26 27 29 31 38 39 46 55",
    "South": "01 05 10 11 12 13 21 22 24 28 37 40 45 47 48 51 54",
    "West": "02 04 06 08 15 16 30 32 35 41 49 53 56",
}
REGION = {state: region for region, states in REGIONS.items() for state in states.split()}
MIN_DATE, MAX_DATE = date(2022, 1, 1), date(2025, 12, 31)
DEFAULT_START = MAX_DATE - timedelta(days=6)
SMOKE_START, SMOKE_END = date(2023, 6, 4), date(2023, 6, 10)
SOURCE = "EPA AQS AirData, parameter 88101"
MAX_DAYS = 31
ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
QUERY_LOCK = threading.Lock()
STATIC_ASSETS = {"/", "/index.html", "/style.css", "/script.js", "/favicon.ico"}


def archive_path(year):
    return RAW / f"hourly_88101_{year}.zip"


def scan_range(start, end, partition=None):
    n_days = (end - start).days + 1
    days = [(start + timedelta(days=i)).isoformat() for i in range(n_days)]
    hours = [f"{h:02d}:00" for h in range(24)]
    slots = {(d, h): 24 * i + j for i, d in enumerate(days) for j, h in enumerate(hours)}
    timestamps = [f"{d}T{h}Z" for d in days for h in hours]
    tokens = set(d.encode() for d in days)
    site_rows = {}
    # The yearly archive is partitioned by local calendar dates. On Jan 1 UTC
    # some rows may still be in the previous year's available ZIP.
    years = range(max(MIN_DATE.year, (start - timedelta(days=1)).year), end.year + 1)
    for year in ([start.year] if partition is not None else years):
        with open_hourly_csv(archive_path(year), f"hourly_88101_{year}.csv", partition) as raw:
            header = next(csv.reader([raw.readline().decode("utf-8-sig")]))
            ix = {name: header.index(name) for name in (
                "State Code", "County Code", "Site Num", "Parameter Code", "Latitude", "Longitude",
                "Date GMT", "Time GMT", "Sample Measurement", "Units of Measure", "POC", "Method Code",
                "State Name", "County Name"
            )}
            # This specific 88101 CSV has fixed comma-free fields through
            # Date GMT. Check its header position, then prefilter date bytes;
            # csv.reader handles metadata/quoted fields in selected rows.
            date_column = ix["Date GMT"]
            def candidates():
                for raw_line in raw:
                    leading = raw_line.split(b",", date_column + 1)
                    if len(leading) > date_column and leading[date_column].strip(b'"') in tokens:
                        yield raw_line.decode("utf-8", errors="replace")
            for row in csv.reader(candidates()):
                get = lambda name: row[ix[name]]
                i = slots.get((get("Date GMT"), get("Time GMT")))
                fips = get("State Code").zfill(2)
                code = get("Method Code")
                if (i is None or fips not in REGION or get("Parameter Code") != "88101"
                        or code in {"236", "238"}
                        or "micrograms/cubic meter" not in get("Units of Measure").lower()):
                    continue
                try:
                    value, lon, lat = (float(get(k)) for k in ("Sample Measurement", "Longitude", "Latitude"))
                except ValueError:
                    continue
                if not math.isfinite(value) or not (-180 <= lon <= 180 and -90 <= lat <= 90):
                    continue
                site = f'{fips}-{get("County Code").zfill(3)}-{get("Site Num").zfill(4)}'
                if site not in site_rows:
                    site_rows[site] = {
                        "id": site, "city": get("County Name"), "state": get("State Name"),
                        "fips": fips, "region": REGION[fips], "lon": lon, "lat": lat, "obs": {},
                    }
                obs = site_rows[site]["obs"]
                poc = get("POC")
                rank = (int(poc) if poc.isdigit() else 999, code)
                if i not in obs or rank < obs[i][0]:
                    obs[i] = (rank, value)
    sites = []
    for item in sorted(site_rows.values(), key=lambda row: row["id"]):
        obs = item.pop("obs")
        item["values"] = [obs[i][1] if i in obs else None for i in range(len(timestamps))]
        sites.append(item)
    return {"source": SOURCE, "timeZone": "UTC", "start": start.isoformat(),
            "endExclusive": (end + timedelta(days=1)).isoformat(), "timestamps": timestamps, "sites": sites}


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


@lru_cache(maxsize=6)
def query(start, end):
    if (start, end) == (DEFAULT_START, MAX_DATE):
        snapshot = PROCESSED / "pm25-latest.json"
    elif (start, end) == (SMOKE_START, SMOKE_END):
        snapshot = PROCESSED / "pm25-smoke-event.json"
    else:
        snapshot = PROCESSED / f"pm25-{start}_{end}.json"
    if snapshot.is_file() and not snapshot.is_symlink():
        return snapshot.read_bytes()
    return encode(scan_range(start, end))


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def write_json(self, data, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_HEAD(self):
        if urlsplit(self.path).path not in STATIC_ASSETS:
            return self.send_error(404)
        return super().do_HEAD()

    def do_GET(self):
        path = urlsplit(self.path)
        if path.path == "/api/pm25/meta":
            return self.write_json(encode({
                "minDate": MIN_DATE.isoformat(), "maxDate": MAX_DATE.isoformat(),
                "defaultStart": DEFAULT_START.isoformat(), "defaultEnd": MAX_DATE.isoformat(),
                "maxDays": MAX_DAYS, "timeZone": "UTC",
            }))
        if path.path in {"/api/pm25", "/api/wind"}:
            try:
                q = parse_qs(path.query, keep_blank_values=True, max_num_fields=4)
                if (set(q) != {"start", "end"} or any(len(values) != 1 or not ISO_DATE.fullmatch(values[0])
                                                       for values in q.values())):
                    raise ValueError
                start, end = date.fromisoformat(q["start"][0]), date.fromisoformat(q["end"][0])
                if not MIN_DATE <= start <= end <= MAX_DATE or (end - start).days >= MAX_DAYS:
                    raise ValueError
            except ValueError:
                return self.write_json(encode({
                    "error": f"Select 1–{MAX_DAYS} inclusive UTC days between {MIN_DATE} and {MAX_DATE}."
                }), 400)
            try:
                with QUERY_LOCK:
                    reader = query_wind if path.path == "/api/wind" else query
                    result = reader(start, end)
            except (OSError, ValueError, KeyError, IndexError, csv.Error, zipfile.BadZipFile) as exc:
                self.log_error("EPA range build failed: %s", exc)
                return self.write_json(encode({"error": "Could not read the local EPA archive for this range."}), 500)
            try:
                return self.write_json(result)
            except (BrokenPipeError, ConnectionResetError):
                return
        if path.path not in STATIC_ASSETS:
            return self.send_error(404)
        return super().do_GET()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--prewarm", action="store_true", help="Verify and save the latest seven days, then exit")
    args = parser.parse_args()
    if args.prewarm:
        out = PROCESSED / "pm25-latest.json"
        payload = scan_range(DEFAULT_START, MAX_DATE)
        counts = [sum(v is not None for s in payload["sites"] for v in s["values"][24*i:24*i+24]) for i in range(7)]
        if not all(counts):
            raise RuntimeError(f"Not every default day has observations: {counts}")
        temp = out.with_suffix(".tmp")
        if out.is_symlink() or temp.is_symlink():
            raise RuntimeError("Refusing to follow snapshot symlink")
        with temp.open("xb") as f:
            f.write(encode(payload))
        temp.replace(out)
        print(f"{DEFAULT_START}–{MAX_DATE} UTC: {len(payload['sites'])} sites; daily reading counts {counts}; {out.stat().st_size} bytes")
        return
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        print(f"EPA dashboard listening at http://127.0.0.1:{args.port}/index.html", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
