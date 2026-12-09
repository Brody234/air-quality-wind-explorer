# Air Quality & Wind Explorer

Interactive map of historical, hourly U.S. PM2.5 and wind observations. Explore custom UTC date ranges, four example smoke events, wind direction and speed, and the 25 highest county station readings each hour. Drag a box to zoom; click outside it or press Escape to reset.

## Run locally

From this repository’s root, run:

~~~sh
python3 -B -u scripts/serve_epa.py --port 8765
~~~

Open [localhost:8765](http://127.0.0.1:8765/index.html). No Node packages are required. The map, D3 and TopoJSON are loaded from jsDelivr.

## GitHub Pages

In the repository, choose **Settings → Pages → Build and deployment → Source → GitHub Actions**, then run **Deploy dashboard to GitHub Pages**. The workflow publishes the HTML, CSS, JavaScript and compressed monthly data; no Python server runs on Pages. The repo keeps all source and EPA archives. The local and hosted views support one to 31 UTC days between January 1, 2022 and December 31, 2025. The hosted view needs a browser that supports gzip decompression streams.

## Data and interpretation

The official [EPA AirData hourly archives](https://aqs.epa.gov/aqsweb/airdata/download_files.html) are in `data/epa-airdata/raw/`; their URLs are in the [manifest](data/epa-airdata/manifest.csv). The PM2.5 map uses parameter 88101 at reporting stations, with distance-weighted estimates between sites. Colors are estimates in µg/m³, not AQI. The threshold filters displayed estimates; it is not a regulatory 24-hour comparison. The county ranking uses the highest observed station in each county at the selected hour. Wind uses resultant speed and direction (61103/61104) from a separate network, with interpolated arrows pointing where the wind is going. The display does not establish a smoke source.
