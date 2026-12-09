# EPA AQS AirData raw inputs

Source: [EPA AirData pre-generated files](https://aqs.epa.gov/aqsweb/airdata/download_files.html).
Scope: nationwide hourly archive files, calendar years 2022–2025.
Verified 12 of 12 requested ZIPs. See manifest.csv for source URLs, file sizes and SHA-256 hashes.

- 88101: main PM2.5 mass archive (FRM/FEM series).
- 88502: supplemental PM2.5 non-FRM/FEM mass; do not blindly append to 88101.
- WIND: EPA AirData's resultant-wind archive (speed and direction are on distinct parameter rows).

Raw ZIPs are unmodified. This is not a cleaned or joined dataset; the dashboard is not pointed at these files.
When building that dataset, align hours using Date GMT and Time GMT, preserve AQS site IDs as strings,
and account for colocated instruments and EPA's [PM2.5 method advisory](https://aqs.epa.gov/aqsweb/airdata/Data_Advisory_PM25_88101_Pregen_Files.pdf).
Absence of observed wind is not zero wind; keep PM2.5 readings even without matching wind.
