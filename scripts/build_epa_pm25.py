"""Build a compact hourly PM2.5 smoke-event slice from EPA AirData ZIPs."""
import argparse
import csv
from datetime import datetime, timedelta, timezone
import io
import json
import math
from pathlib import Path
import zipfile

REGIONS = {
    "Northeast": "09 23 25 33 34 36 42 44 50",
    "Midwest": "17 18 19 20 26 27 29 31 38 39 46 55",
    "South": "01 05 10 11 12 13 21 22 24 28 37 40 45 47 48 51 54",
    "West": "02 04 06 08 15 16 30 32 35 41 49 53 56",
}
REGION = {state: region for region, states in REGIONS.items() for state in states.split()}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--start", default="2023-06-04", help="First UTC date, inclusive")
parser.add_argument("--end", default="2023-06-11", help="End UTC date, exclusive")
args = parser.parse_args()
start = datetime.fromisoformat(args.start).replace(tzinfo=timezone.utc)
end = datetime.fromisoformat(args.end).replace(tzinfo=timezone.utc)
assert 0 < (end-start).days <= 31 and start.year == (end-timedelta(hours=1)).year
timestamps = [start + timedelta(hours=i) for i in range(int((end-start).total_seconds()/3600))]
keys = {(t.strftime("%Y-%m-%d"),t.strftime("%H:%M")):i for i,t in enumerate(timestamps)}
date_tokens = {day.encode() for day, hour in keys}
root = Path(__file__).resolve().parents[1]
archive = root/"data"/"epa-airdata"/"raw"/f"hourly_88101_{start.year}.zip"
sites = {}
excluded_original = 0
replaced_duplicates = 0
with zipfile.ZipFile(archive) as z, z.open(f"hourly_88101_{start.year}.csv") as raw:
    header = next(csv.reader([raw.readline().decode("utf-8-sig")]))
    ix = {name:header.index(name) for name in ("State Code","County Code","Site Num","Parameter Code","Latitude","Longitude",
        "Date GMT","Time GMT","Sample Measurement","Units of Measure","POC","Method Code","State Name","County Name")}
    # EPA hourly summary rows are single-line CSV; use a fast textual date prefilter,
    # then use exact Date GMT + Time GMT columns to exclude matches from Date Local.
    rows = csv.reader(line.decode("utf-8",errors="replace") for line in raw if any(token in line for token in date_tokens))
    for row in rows:
        get = lambda col: row[ix[col]]
        i=keys.get((get("Date GMT"),get("Time GMT")))
        fips=get("State Code").zfill(2)
        if i is None or fips not in REGION or get("Parameter Code")!="88101":
            continue
        code=get("Method Code")
        if code in {"236","238"}:
            excluded_original+=1
            continue
        value=float(get("Sample Measurement"))
        if not math.isfinite(value) or "micrograms/cubic meter" not in get("Units of Measure").lower():
            continue
        site=f'{fips}-{get("County Code").zfill(3)}-{get("Site Num").zfill(4)}'
        lon,lat=float(get("Longitude")),float(get("Latitude"))
        if not (math.isfinite(lon) and math.isfinite(lat) and -180<=lon<=180 and -90<=lat<=90):
            continue
        obs=sites.setdefault(site,{"id":site,"city":get("County Name"),"state":get("State Name"),
                                  "fips":fips,"region":REGION[fips],"lon":lon,"lat":lat,"observations":{}})["observations"]
        # Prefer the lowest POC for a site/hour, then method code for a stable tie-break.
        # Original 236/238 rows are excluded so corrected and original values are not double-counted.
        poc=get("POC")
        rank=(int(poc) if poc.isdigit() else 999,code)
        if i in obs: replaced_duplicates+=1
        if i not in obs or rank < obs[i][0]:
            obs[i]=(rank,value)
payload={"source":"EPA AQS AirData, parameter 88101","timeZone":"UTC","archive": archive.name,
         "start":args.start,"endExclusive":args.end,
         "timestamps":[t.isoformat(timespec="minutes").replace("+00:00","Z") for t in timestamps],
         "sites":[]}
for row in sorted(sites.values(),key=lambda d:d["id"]):
    obs=row.pop("observations")
    row["values"]=[obs[i][1] if i in obs else None for i in range(len(timestamps))]
    payload["sites"].append(row)
assert len(payload["sites"])>0
output=root/"data"/"processed"/"pm25-smoke-event.json"
out=output.with_suffix(".tmp")
with out.open("x",encoding="utf-8") as f:
    json.dump(payload,f,separators=(",",":"),ensure_ascii=False,allow_nan=False)
out.replace(output)
vals=[v for s in payload["sites"] for v in s["values"] if v is not None]
print(f'{len(sites):,} sites, {len(timestamps)} UTC hours, {len(vals):,} observations; peak {max(vals):g} µg/m³; {excluded_original:,} original T640 rows excluded; {replaced_duplicates:,} extra site/hour rows; {output.stat().st_size:,} bytes')
