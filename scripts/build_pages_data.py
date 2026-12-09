"""Build month-sized, gzip-compressed static datasets for GitHub Pages."""
import argparse
import calendar
import csv
from datetime import date
import gzip
from pathlib import Path
import tempfile
import zipfile

from epa_wind import scan_wind
from serve_epa import DEFAULT_START, MAX_DATE, MAX_DAYS, MIN_DATE, RAW, encode, scan_range


SPECS = (
    ("pm25", "88101", {b"88101"}, scan_range),
    ("wind", "WIND", {b"61103", b"61104"}, scan_wind),
)


def export_kind(output, months, spec):
    kind, archive_code, parameters, scan = spec
    # Split each raw ZIP once using GMT, not the ZIP's local year boundary.
    with tempfile.TemporaryDirectory(prefix=f"epa-{kind}-") as scratch:
        root = Path(scratch)
        parts = {key.encode(): root / f"{key}.csv" for key in months}
        writers = {}
        header = None
        try:
            for year in range(MIN_DATE.year, MAX_DATE.year + 1):
                if not any(key[:4] in {str(year), str(year + 1), str(year - 1)} for key in months):
                    continue
                stem = f"hourly_{archive_code}_{year}"
                with zipfile.ZipFile(RAW / f"{stem}.zip") as archive, archive.open(f"{stem}.csv") as rows:
                    current = rows.readline()
                    fields = next(csv.reader([current.decode("utf-8-sig")]))
                    utc = fields.index("Date GMT")
                    param = fields.index("Parameter Code")
                    assert 0 <= param < utc
                    if header is None:
                        header = current
                    elif header.strip() != current.strip():
                        raise ValueError(f"Changed EPA header in {stem}")
                    for row in rows:
                        cols = row.split(b",", utc + 1)
                        if len(cols) <= utc or cols[param].strip(b'"') not in parameters:
                            continue
                        key = cols[utc].strip(b'"')[:7]
                        if key in parts:
                            if key not in writers:
                                writers[key] = parts[key].open("wb")
                                writers[key].write(header)
                            writers[key].write(row)
                print(f"{stem} partitioned", flush=True)
        finally:
            for f in writers.values():
                f.close()
        for key in months:
            y, m = map(int, key.split("-"))
            start = date(y, m, 1)
            end = date(y, m, calendar.monthrange(y, m)[1])
            partition = parts[key.encode()]
            if not partition.exists():
                raise ValueError(f"No source rows for {kind} {key}")
            data = scan(start, end, partition)
            assert len(data["timestamps"]) == 24 * end.day
            if not data["sites"]:
                raise ValueError(f"No usable observations for {kind} {key}")
            target = output / f"{kind}-{key}.json.gz"
            target.write_bytes(gzip.compress(encode(data), compresslevel=4, mtime=0))
            print(f"{target.name}: {len(data['sites'])} sites, {target.stat().st_size:,} bytes", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Destination outside the source checkout")
    parser.add_argument("--month", action="append", help="Limit to YYYY-MM, for local testing")
    args = parser.parse_args()
    months = [f"{y:04d}-{m:02d}" for y in range(MIN_DATE.year, MAX_DATE.year + 1) for m in range(1, 13)]
    if args.month:
        if not set(args.month) <= set(months):
            parser.error("Choose a month in the EPA archive years.")
        months = [key for key in months if key in args.month]
    args.output.mkdir(parents=True, exist_ok=True)
    for spec in SPECS:
        export_kind(args.output, months, spec)
    (args.output / "meta.json").write_bytes(encode({
        "minDate": MIN_DATE.isoformat(), "maxDate": MAX_DATE.isoformat(),
        "defaultStart": DEFAULT_START.isoformat(), "defaultEnd": MAX_DATE.isoformat(),
        "maxDays": MAX_DAYS, "timeZone": "UTC", "months": months,
    }))


if __name__ == "__main__":
    main()
