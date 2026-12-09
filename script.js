/* EPA AirData PM2.5, hourly UTC. Wind is intentionally paused. */
let dates = [];
let sites = [];
let timeIndex = 0;
let selectedSite = null;
let sourceMeta;
let windSites = [];
let windMode = "no-magnitude";
let windLoadState = "loading";
const windSamplesByHour = new Map();
const windGridByRegion = new Map();
let loadSequence = 0;
let rangeAbort;
let rangeLoading = false;
let isPlaying = false;
let loopEnabled = false;
let playbackTimer = null;
let playbackRun = 0;
let playbackFrame = 0;
let playPaused = false;
const playbackFramesPerHour = 9;
const normalFrameInterval = 1000 / 60;
let halfSpeed = false;
const playbackRasters = new Map();
let rasterWorkers = [];
let rasterGeometry = null;
const rasterSiteVectors = new WeakMap();
const playbackWindFields = new Map();
let syncTrendMarker = () => {};
let rasterSerial = 0;
const rasterJobs = new Map();
const dateDisplay = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", month: "short", day: "numeric", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const showTime = d => dateDisplay.format(new Date(d)) + " UTC";
const trendDayLabel = d3.utcFormat("%b %d");
const trendHourLabel = d3.utcFormat("%H:%M");
const ticks = () => {
    if (dates.length <= 4) return dates;
    if (dates.length <= 24) return [0, 1, 2, 3].map(i => dates[Math.round(i * (dates.length - 1) / 3)]);
    const days = dates.filter(t => t.includes("T00:00"));
    return days.length <= 4 ? days : [0, 1, 2, 3].map(i => days[Math.round(i * (days.length - 1) / 3)]);
};
const hourLabel = t => (dates.length <= 24 ? trendHourLabel : trendDayLabel)(new Date(t));

let selectedRegion = "All";
let localZoom = null;
let mapDrag = null;
let suppressDragClick = false;

let pmThreshold = 0;




/* =========================================================
   COLORS
========================================================= */

// Fixed across dates and regions: a spike only saturates its own cell.
const colorMax = 150;
const colorLogMax = Math.log2(1 + colorMax);
const pmColorPosition = value => Math.min(1, Math.log2(1 + Math.max(0, value)) / colorLogMax);
let colorRamp;
function surfaceRamp() {
    if (!colorRamp) colorRamp = Array.from({length: 1024}, (_, i) => d3.rgb(d3.interpolateYlOrRd(i / 1023)));
    return colorRamp;
}


/* =========================================================
   SVG SETUP
========================================================= */

const mapSvg = d3.select("#map");
const mapViewport = mapSvg.append("g").attr("class", "map-viewport");

const mapWidth = 900;
const mapHeight = 520;


const projection = d3.geoAlbersUsa();

const geoPath = d3.geoPath(projection);

// Census regions for filtering, masking, and fitting the map view.
const regionFips = {
    Northeast: "09 23 25 33 34 36 42 44 50",
    Midwest: "17 18 19 20 26 27 29 31 38 39 46 55",
    South: "01 05 10 11 12 13 21 22 24 28 37 40 45 47 48 51 54",
    West: "02 04 06 08 15 16 30 32 35 41 49 53 56"
};
let surfaceStates = [];
const surfaceCanvas = document.createElement("canvas");
surfaceCanvas.width = Math.round(mapWidth * 0.65);
surfaceCanvas.height = Math.round(mapHeight * 0.65);
const surfaceContext = surfaceCanvas.getContext("2d");
const surfaceValuesByHour = new Map();
const surfaceImages = new Map();
const samplesByHour = new Map();
let surfaceUnitVectors;
const radians = Math.PI / 180;

function unitVector(lon, lat) {
    const phi = lat * radians;
    const lambda = lon * radians;
    const cosPhi = Math.cos(phi);
    return [cosPhi * Math.cos(lambda), cosPhi * Math.sin(lambda), Math.sin(phi)];
}

// Chord distance on the unit sphere is monotonic in great-circle distance.
function buildNearestTree(points, depth = 0) {
    if (!points.length) return null;
    const axis = depth % 3;
    points.sort((a, b) => a.vector[axis] - b.vector[axis] || a.index - b.index);
    const mid = points.length >> 1;
    const p = points[mid];
    return { axis, index: p.index, v: p.vector,
        left: buildNearestTree(points.slice(0, mid), depth + 1),
        right: buildNearestTree(points.slice(mid + 1), depth + 1) };
}

function nearestIndex(tree, x, y, z) {
    let best = Infinity, index = -1;
    function search(n) {
        if (!n) return;
        const dx = x - n.v[0], dy = y - n.v[1], dz = z - n.v[2];
        const d = dx * dx + dy * dy + dz * dz;
        if (d < best || (d === best && n.index < index)) { best = d; index = n.index; }
        const split = n.axis === 0 ? dx : n.axis === 1 ? dy : dz;
        search(split <= 0 ? n.left : n.right);
        if (split * split <= best) search(split <= 0 ? n.right : n.left);
    }
    search(tree);
    return index;
}

// Inverse-square distance weights with a smooth edge and a 25 km soft core.
// A wider search in sparse areas guarantees at least one contributing station.
function weightedValue(tree, x, y, z, vectors, values, nearest = nearestIndex(tree, x, y, z)) {
    if (nearest < 0) return NaN;
    const [a, b, c] = vectors[nearest];
    const near = Math.hypot(x - a, y - b, z - c);
    const radius = Math.max(180 / 6371, 1.85 * near + 85 / 6371);
    const r2 = radius * radius;
    const soft2 = (25 / 6371) ** 2;
    let sum = 0, weightTotal = 0;
    function add(node) {
        if (!node) return;
        const dx = x - node.v[0], dy = y - node.v[1], dz = z - node.v[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < r2) {
            const taper = 1 - d2 / r2;
            const weight = taper * taper / (d2 + soft2);
            sum += weight * values[node.index];
            weightTotal += weight;
        }
        const split = node.axis === 0 ? dx : node.axis === 1 ? dy : dz;
        add(split <= 0 ? node.left : node.right);
        if (split * split < r2) add(split <= 0 ? node.right : node.left);
    }
    add(tree);
    return weightTotal > 0 ? sum / weightTotal : values[nearest];
}

function pixelEstimates(tree, vectors, values, key) {
    if (surfaceValuesByHour.has(key)) return surfaceValuesByHour.get(key);
    const w = surfaceCanvas.width;
    const h = surfaceCanvas.height;
    if (!surfaceUnitVectors) {
        surfaceUnitVectors = new Float64Array(w * h * 3);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const [lon, lat] = projection.invert([(x + 0.5) * mapWidth / w, (y + 0.5) * mapHeight / h]);
                surfaceUnitVectors.set(unitVector(lon, lat), 3 * (y * w + x));
            }
        }
    }
    const field = new Float32Array(w * h);
    for (let i = 0; i < field.length; i++) {
        field[i] = weightedValue(tree, surfaceUnitVectors[i * 3], surfaceUnitVectors[i * 3 + 1],
            surfaceUnitVectors[i * 3 + 2], vectors, values);
    }
    surfaceValuesByHour.set(key, field);
    return field;
}

const trendSvg = d3.select("#trendChart");

const tooltip = d3.select("#tooltip");


/* =========================================================
   CURRENT VALUE
========================================================= */

function currentPM(site) {
    return site?.series[timeIndex]?.value ?? null;
}


/* =========================================================
   FILTERING
========================================================= */

function visibleValue(value) {
    return Number.isFinite(value) && (!pmThreshold || value >= pmThreshold);
}

function getFilteredSites() {

    return sites.filter(site => {

        const regionMatch =
            selectedRegion === "All" ||
            site.region === selectedRegion;

        const pmMatch =
            visibleValue(currentPM(site));

        return regionMatch && pmMatch;
    });
}


/* =========================================================
   LOAD US MAP
========================================================= */

// Local mode uses Python; GitHub Pages serves the same observations as
// compressed monthly static files. Relative URLs support repository subpaths.
const staticEPA = new URLSearchParams(location.search).has("static") ||
    !["localhost", "127.0.0.1", "::1", "[::1]"].includes(location.hostname);

async function fetchEPA(kind, query, signal) {
    if (!staticEPA) {
        const response = await fetch("./api/" + kind + "?" + query, {signal});
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new Error(body.error || "EPA data lookup failed (" + response.status + ").");
        }
        return response.json();
    }
    const start = query.get("start"), end = query.get("end");
    const first = Date.parse(start), last = Date.parse(end) + 86400000;
    const months = [];
    for (const d = new Date(start.slice(0, 7) + "-01T00:00:00Z"); +d < last; d.setUTCMonth(d.getUTCMonth() + 1)) {
        months.push(d.toISOString().slice(0, 7));
    }
    const chunks = await Promise.all(months.map(async month => {
        if (!sourceMeta.months.includes(month)) throw new Error("EPA data is unavailable for " + month + ".");
        const response = await fetch("./pages-data/" + kind + "-" + month + ".json.gz", {signal});
        if (!response.ok || !response.body) throw new Error("Could not load " + kind + " data for " + month + ".");
        return new Response(response.body.pipeThrough(new DecompressionStream("gzip"), {signal})).json();
    }));
    const keys = kind === "pm25" ? ["values"] : ["speedKnots", "directionFrom"];
    const timestamps = [], byId = new Map();
    for (const chunk of chunks) {
        const startIndex = chunk.timestamps.findIndex(t => Date.parse(t) >= first);
        const pastEnd = chunk.timestamps.findIndex(t => Date.parse(t) >= last);
        if (startIndex < 0) continue;
        const endIndex = pastEnd < 0 ? chunk.timestamps.length : pastEnd;
        const offset = timestamps.length;
        timestamps.push(...chunk.timestamps.slice(startIndex, endIndex));
        for (const site of chunk.sites) {
            const fields = keys.map(key => site[key].slice(startIndex, endIndex));
            if (!fields.some(field => field.some(value => value !== null))) continue;
            if (!byId.has(site.id)) {
                byId.set(site.id, {...site, ...Object.fromEntries(keys.map(key => [key, Array((last - first) / 3600000).fill(null)]))});
            }
            const merged = byId.get(site.id);
            for (let k = 0; k < keys.length; k++) {
                for (let i = 0; i < fields[k].length; i++) merged[keys[k]][offset + i] = fields[k][i];
            }
        }
    }
    if (timestamps.length !== (last - first) / 3600000 ||
        timestamps.some((t, i) => Date.parse(t) !== first + i * 3600000)) {
        throw new Error("EPA data has an incomplete UTC timeline for this date range.");
    }
    return {timestamps, sites: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))};
}

Promise.all([
    d3.json("https://cdn.jsdelivr.net/npm/us-atlas@3/states-10m.json"),
    d3.json(staticEPA ? "./pages-data/meta.json" : "./api/pm25/meta")
])
.then(([us, meta]) => {
    sourceMeta = meta;

    const statesGeoJSON =
        topojson.feature(
            us,
            us.objects.states
        );

    projection.fitSize(
        [mapWidth, mapHeight],
        statesGeoJSON
    );


    /* STATES */

    mapViewport
        .append("g")
        .selectAll("path")
        .data(statesGeoJSON.features)
        .join("path")
        .attr("class", "state")
        .attr("data-fips", d => String(d.id).padStart(2, "0"))
        .attr("d", geoPath);


    // Draw only the U.S. states and D.C., not ocean or territories.
    surfaceStates = statesGeoJSON.features.filter(d =>
        Object.values(regionFips).some(ids => ids.split(" ").includes(String(d.id).padStart(2, "0")))
    );

    const defs = mapSvg.append("defs");
    defs.append("clipPath").attr("id", "pm-surface-clip").append("path");
    defs.append("clipPath").attr("id", "local-map-clip").append("rect");
    const pmDetail = mapViewport.append("g").attr("class", "pm-detail");
    pmDetail.append("path").attr("class", "local-pm-backdrop");

    pmDetail.append("image")
        .attr("class", "pm-surface")
        .attr("width", mapWidth)
        .attr("height", mapHeight)
        .attr("preserveAspectRatio", "none")
        .attr("clip-path", "url(#pm-surface-clip)");

    pmDetail.append("image")
        .attr("class", "pm-surface pm-surface-next")
        .attr("width", mapWidth)
        .attr("height", mapHeight)
        .attr("preserveAspectRatio", "none")
        .attr("clip-path", "url(#pm-surface-clip)")
        .style("opacity", 0);

    mapViewport.append("path")
        .attr("class", "surface-boundaries")
        .attr("d", geoPath(topojson.mesh(us, us.objects.states, (a, b) => a !== b)));

    mapViewport.append("g").attr("id", "windLayer").attr("aria-hidden", "true");
    mapViewport.append("rect").attr("class", "map-focus-outline").attr("display", "none");
    mapSvg.append("rect").attr("class", "map-drag-box").attr("display", "none");

    const legendStops = Array.from({length: 33}, (_, i) =>
        `${d3.interpolateYlOrRd(i / 32)} ${100 * i / 32}%`
    );
    d3.select(".legend-gradient").style("background", `linear-gradient(to right, ${legendStops.join(",")})`);
    d3.selectAll(".log-legend [data-pm]").style("left", function() {
        return (100 * pmColorPosition(+this.dataset.pm)) + "%";
    });


    initializeMapZoom();

    initializeUI();
    return loadRange(meta.defaultStart, meta.defaultEnd);

})
.catch(error => {

    setMapLoading(false);
    setStatus("Could not load the map or EPA data: " + error.message, true);
    console.error(error);
});


/* =========================================================
   INITIALIZE UI
========================================================= */

function setStatus(text, error = false) {
    d3.select("#dataStatus").text(text).classed("data-error", error).property("hidden", !text);
}

function setMapLoading(loading) {
    d3.select(".map-wrapper").classed("map-loading", loading);
    d3.select("#mapLoading").property("hidden", !loading);
    if (loading) {
        clearMapDrag();
        hideTooltip();
        mapSvg.classed("near-monitor", false);
    }
}

async function loadRange(start, end) {
    stopPlayback();
    if (!start || !end || start > end) {
        setStatus("Choose a start date on or before the end date.", true);
        return;
    }
    const lengthDays = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
    if (!Number.isFinite(lengthDays) || lengthDays > 31 ||
        start < sourceMeta.minDate || end > sourceMeta.maxDate) {
        setStatus("Choose up to 31 days within the available EPA dates.", true);
        return;
    }
    const token = ++loadSequence;
    rangeAbort?.abort();
    rangeAbort = new AbortController();
    rangeLoading = true;
    updatePlaybackControls();
    const apply = d3.select("#applyRange").property("disabled", true);
    setStatus("");
    setMapLoading(true);
    try {
        const q = new URLSearchParams({start, end});
        const result = await fetchEPA("pm25", q, rangeAbort.signal);
        if (token !== loadSequence) return;
        if (!result.timestamps.length || !result.sites.length) throw new Error("No EPA observations in that range.");
        const priorId = selectedSite?.id;
        dates = result.timestamps;
        sites = result.sites.map(site => {
            const {values, ...info} = site;
            return {...info, series: dates.map((date, i) => ({date, value: values[i] ?? null}))};
        });
        surfaceValuesByHour.clear();
        surfaceImages.clear();
        clearPlaybackRasters();
        samplesByHour.clear();
        windSites = [];
        windSamplesByHour.clear();
        playbackWindFields.clear();
        windLoadState = "loading";
        timeIndex = 0;
        selectedSite = sites.find(site => site.id === priorId) ||
            sites.find(site => site.id === "25-025-0042") || sites[0];
        ensureSelectedSiteVisible();
        d3.select("#timeSlider").property("disabled", false).attr("max", dates.length - 1).property("value", timeIndex);
        d3.select("#startDate").property("value", start);
        d3.select("#endDate").property("value", end);
        d3.select("#sliderStart").text(showTime(dates[0]));
        d3.select("#sliderEnd").text(showTime(dates[dates.length - 1]));
        setStatus("");
        updateDashboard();
        await loadWind(q, token, rangeAbort.signal);
    } catch (error) {
        if (error.name !== "AbortError" && token === loadSequence) {
            setStatus(error.message + (dates.length ? " Previous range is still shown." : ""), true);
        }
    } finally {
        if (token === loadSequence) {
            rangeLoading = false;
            setMapLoading(false);
            apply.property("disabled", false);
            const menu = document.querySelector("#smokeEvent");
            const loaded = dates.length ? dates[0].slice(0, 10) + ":" + dates.at(-1).slice(0, 10) : "";
            menu.value = [...menu.options].some(option => option.value === loaded) ? loaded : "";
            updatePlaybackControls();
            // Warm the beginning behind the visible dashboard, without holding the loading screen.
            if (dates.length) setTimeout(() => {
                if (token === loadSequence && !rangeLoading && !isPlaying && !playPaused) {
                    prefetchPlayback(0);
                }
            }, 0);
        }
    }
}

function updatePlaybackControls() {
    const disabled = rangeLoading || dates.length < 2;
    d3.select("#playTime")
        .property("disabled", disabled)
        .attr("aria-pressed", String(isPlaying))
        .attr("aria-label", isPlaying ? "Pause" : playPaused ? "Resume" : "Play")
        .attr("title", isPlaying ? "Pause playback" : playPaused ? "Resume from here"
            : "Play from the timeline marker");
    d3.select("#loopTime")
        .property("disabled", disabled)
        .attr("aria-pressed", String(loopEnabled))
        .attr("title", loopEnabled ? "Turn off repeat" : "Repeat when playback reaches the end");
}

function cancelPlaybackClock() {
    if (playbackTimer !== null) cancelAnimationFrame(playbackTimer);
    playbackTimer = null;
    isPlaying = false;
    playbackRun++;
}

function stopPlayback() {
    cancelPlaybackClock();
    playbackFrame = 0;
    playPaused = false;
    d3.select("#timeSlider").property("step", "1").property("value", timeIndex);
    updatePlaybackControls();
}

// Build the next map images off the UI thread so one hour can lead directly
// into the next. Static scrubbing still uses the higher-resolution raster.
function playbackRasterWorker() {
    let pixels, width, height, ramp, context, canvas;
    self.onmessage = async ({data: job}) => {
        if (job.kind === "init") {
            ({pixels, width, height, ramp} = job);
            if (typeof OffscreenCanvas === "function") {
                canvas = new OffscreenCanvas(width, height);
                context = canvas.getContext("2d");
            }
            return;
        }
        const {vectors, values, threshold, id} = job;
        try {
            const tree = buildNearestTree(vectors.map((vector, index) => ({vector, index})));
            const rgba = new Uint8ClampedArray(width * height * 4);
            const logMax = Math.log2(151);
            for (let i = 0; i < rgba.length / 4; i++) {
                if (!Number.isFinite(pixels[3 * i])) continue;
                const estimate = weightedValue(tree, pixels[3 * i], pixels[3 * i + 1],
                    pixels[3 * i + 2], vectors, values);
                if (!Number.isFinite(estimate) || (threshold && estimate < threshold)) continue;
                const k = Math.round(1023 * Math.min(1, Math.log2(1 + Math.max(0, estimate)) / logMax));
                rgba[4 * i] = ramp[3 * k];
                rgba[4 * i + 1] = ramp[3 * k + 1];
                rgba[4 * i + 2] = ramp[3 * k + 2];
                rgba[4 * i + 3] = 255;
            }
            if (context && canvas.convertToBlob) {
                context.putImageData(new ImageData(rgba, width, height), 0, 0);
                const blob = await canvas.convertToBlob({type: "image/png"});
                self.postMessage({id, blob});
            } else {
                self.postMessage({id, rgba}, [rgba.buffer]);
            }
        } catch {
            self.postMessage({id});
        }
    };
}

function getRasterWorkers() {
    if (rasterWorkers.length || !window.Worker) return rasterWorkers;
    const width = 150, height = 87;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", {willReadFrequently: true});
    if (!context) return rasterWorkers;
    if (!rasterGeometry) {
        // Ocean pixels never appear. Add a two-pixel land margin for smooth coastlines.
        context.save();
        context.scale(width / mapWidth, height / mapHeight);
        context.beginPath();
        d3.geoPath(projection, context)({type: "FeatureCollection", features: surfaceStates});
        context.fill();
        context.restore();
        const mask = context.getImageData(0, 0, width, height).data;
        const pixels = new Float64Array(width * height * 3).fill(NaN);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            let land = false;
            for (let yy = Math.max(0, y - 2); yy <= Math.min(height - 1, y + 2) && !land; yy++) {
                for (let xx = Math.max(0, x - 2); xx <= Math.min(width - 1, x + 2) && !land; xx++) {
                    land = mask[4 * (yy * width + xx) + 3] > 0;
                }
            }
            if (!land) continue;
            const coord = projection.invert([(x + .5) * mapWidth / width, (y + .5) * mapHeight / height]);
            if (coord?.every(Number.isFinite)) pixels.set(unitVector(...coord), 3 * (y * width + x));
        }
        rasterGeometry = pixels;
    }
    const ramp = new Uint8ClampedArray(surfaceRamp().flatMap(c => [c.r, c.g, c.b]));
    const body = [buildNearestTree, nearestIndex, weightedValue].map(f => f.toString()).join("\n") +
        "\n(" + playbackRasterWorker.toString() + ")();";
    const workerUrl = URL.createObjectURL(new Blob([body], {type: "text/javascript"}));
    try {
        const count = Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
        for (let i = 0; i < count; i++) {
            const worker = new Worker(workerUrl);
            const slot = {worker, jobs: new Set()};
            rasterWorkers.push(slot);
            worker.onmessage = ({data}) => {
                const job = rasterJobs.get(data.id);
                if (!job) return;
                const finish = blob => {
                    slot.jobs.delete(data.id);
                    rasterJobs.delete(data.id);
                    if (blob && playbackRasters.get(job.key) === job) job.url = URL.createObjectURL(blob);
                    job.done(job.url);
                };
                if (data.blob) finish(data.blob);
                else if (data.rgba) {
                    context.putImageData(new ImageData(data.rgba, width, height), 0, 0);
                    canvas.toBlob(finish, "image/png");
                } else finish(null);
            };
            worker.onerror = () => {
                worker.terminate();
                rasterWorkers = rasterWorkers.filter(candidate => candidate !== slot);
                for (const id of slot.jobs) {
                    const job = rasterJobs.get(id);
                    if (!job) continue;
                    rasterJobs.delete(id);
                    playbackRasters.delete(job.key);
                    job.done(null);
                }
                slot.jobs.clear();
            };
            worker.postMessage({kind: "init", width, height, pixels: rasterGeometry, ramp});
        }
    } catch {
        // Use any workers that could be started.
    } finally {
        URL.revokeObjectURL(workerUrl);
    }
    return rasterWorkers;
}

function clearPlaybackRasters() {
    for (const job of playbackRasters.values()) {
        if (job.url) URL.revokeObjectURL(job.url);
        job.done(null);
    }
    playbackRasters.clear();
    rasterJobs.clear();
    for (const {worker} of rasterWorkers) worker.terminate();
    rasterWorkers = [];
}

function preparePlaybackHour(index) {
    const key = pmThreshold + ":" + index;
    if (playbackRasters.has(key)) return playbackRasters.get(key).promise;
    const workers = getRasterWorkers();
    if (!workers.length) return Promise.resolve(null);
    const slot = workers.reduce((best, candidate) => candidate.jobs.size < best.jobs.size ? candidate : best);
    const id = ++rasterSerial;
    const job = {key, url: null};
    job.promise = new Promise(done => { job.done = done; });
    playbackRasters.set(key, job);
    rasterJobs.set(id, job);
    slot.jobs.add(id);
    const vectors = [], values = [];
    for (const site of sites) {
        const v = site.series[index]?.value;
        if (!Number.isFinite(v)) continue;
        let vector = rasterSiteVectors.get(site);
        if (!vector) {
            vector = unitVector(site.lon, site.lat);
            rasterSiteVectors.set(site, vector);
        }
        vectors.push(vector);
        values.push(v);
    }
    slot.worker.postMessage({id, vectors, values, threshold: pmThreshold});
    return job.promise;
}

function prefetchPlayback(index) {
    for (let i = 0; i < 30; i++) {
        const candidate = index + i;
        if (candidate < dates.length) void preparePlaybackHour(candidate);
        else if (loopEnabled) void preparePlaybackHour(candidate % dates.length);
        else break;
    }
}

function commitPlaybackHour(index) {
    timeIndex = index;
    hideTooltip();
    updateDateLabels();
    updateRanking();
    syncTrendMarker();
}

function playbackWindPair(hour, next) {
    const at = index => {
        const key = windGridKey() + ":" + index;
        if (!playbackWindFields.has(key)) {
            const data = windSamples(index);
            if (playbackWindFields.size >= 24) playbackWindFields.delete(playbackWindFields.keys().next().value);
            playbackWindFields.set(key, landWindGrid().map(point => windAt(...point.vector, data)));
        }
        return playbackWindFields.get(key);
    };
    const a = at(hour), b = at(next);
    return landWindGrid().flatMap((point, i) => a[i] || b[i] ? [{...point, from: a[i], to: b[i]}] : []);
}

// Arrow geometry is 18 map units before scaling. In Magnitude mode, length
// starts at 6 map units and grows linearly to 27 (1.5x fixed) at 20 kt.
function windArrowScale(speed, mode = windMode) {
    const ratio = Math.min(1, Math.max(0, speed / 20));
    return mode === "magnitude" ? (6 + (27 - 6) * ratio) / 18 : 1;
}

function paintPlaybackWind(pair, phase) {
    const layer = mapSvg.select("#windLayer");
    if (windMode === "hide" || windLoadState !== "loaded") return;
    const arrows = pair.flatMap(p => {
        const u = (1 - phase) * (p.from?.u ?? 0) + phase * (p.to?.u ?? 0);
        const v = (1 - phase) * (p.from?.v ?? 0) + phase * (p.to?.v ?? 0);
        const speed = Math.hypot(u, v);
        if (speed < .05) return [];
        const bearing = (Math.atan2(u, v) / radians + 360) % 360;
        const dest = projection(destination(...p.lonLat, bearing));
        if (!dest) return [];
        const angle = Math.atan2(dest[1] - p.y, dest[0] - p.x) / radians;
        const scale = windArrowScale(speed) / (localZoom?.scale ?? 1);
        // Fade only at missing observations, never according to arrow length.
        const alpha = (p.from ? 1 : phase) * (p.to ? 1 : 1 - phase);
        return [{...p, speed, bearing, angle, scale, alpha}];
    });
    layer.selectAll("path").data(arrows, d => d.id).join(
        enter => enter.append("path").attr("class", "wind-grid-arrow")
            .attr("d", "M-9,0H9M3,-4.5L9,0L3,4.5")
    ).interrupt("wind")
        .attr("transform", d => "translate(" + d.x + "," + d.y + ") rotate(" + d.angle + ") scale(" + d.scale + ")")
        .attr("data-speed-knots", d => d.speed.toFixed(3))
        .attr("data-toward-degrees", d => d.bearing.toFixed(2))
        .style("--wind-alpha", d => d.alpha);
}

function drivePlayback(run) {
    const last = dates.length - 1;
    const endFrame = last * playbackFramesPerHour;
    const slider = d3.select("#timeSlider");
    const base = mapSvg.select(".pm-surface").interrupt("paint");
    const overlay = mapSvg.select(".pm-surface-next").interrupt("paint");
    let position = playbackFrame, lastPainted = -1, currentHour = -1;
    let lastTick = null, loopAfter = null, pair = [], windKey = null, pairHour = -1;
    let baseUrl = base.attr("href"), overlayUrl = overlay.attr("href"), lastReady = baseUrl;
    let wasReady = false;
    const prepared = index => playbackRasters.get(pmThreshold + ":" + index)?.url || null;

    function tick(now) {
        if (run !== playbackRun || !isPlaying) return;
        playbackTimer = requestAnimationFrame(tick);
        if (loopAfter !== null) {
            if (!loopEnabled) {
                stopPlayback();
                return;
            }
            if (now < loopAfter) return;
            loopAfter = null;
            position = 0;
            lastTick = null;
            lastPainted = currentHour = -1;
        }

        // Clock, not render time, controls speed. A late draw never adds an hour-long hold.
        const interval = normalFrameInterval * (halfSpeed ? 2 : 1);
        if (lastTick !== null) position += Math.max(0, now - lastTick) / interval;
        lastTick = now;
        const frame = Math.min(endFrame, Math.floor(position + 0.04));
        const hour = Math.floor(frame / playbackFramesPerHour);
        const next = Math.min(last, hour + 1);
        const currentImage = prepared(hour);
        const nextImage = prepared(next);
        const ready = Boolean(currentImage && nextImage);
        const gridChanged = windKey !== windGridKey();
        if (frame === lastPainted && ready === wasReady && !gridChanged) return;
        lastPainted = frame;
        wasReady = ready;
        const phase = (frame % playbackFramesPerHour) / playbackFramesPerHour;
        slider.property("value", hour + phase);

        if (hour !== currentHour) {
            currentHour = hour;
            commitPlaybackHour(hour);
            prefetchPlayback(hour);
        }
        if (gridChanged || pairHour !== hour) {
            windKey = windGridKey();
            pairHour = hour;
            pair = windMode === "hide" || windLoadState !== "loaded" ? [] : playbackWindPair(hour, next);
        }

        // No geometry calculation or synchronous image encoding in this loop.
        // On an unusually slow device, a late image joins as soon as it's ready.
        const nowUrl = currentImage || lastReady;
        const thenUrl = nextImage || null;
        if (nowUrl !== baseUrl) base.attr("href", baseUrl = nowUrl);
        if (thenUrl !== overlayUrl) overlay.attr("href", overlayUrl = thenUrl);
        if (currentImage) lastReady = currentImage;
        base.style("opacity", pmThreshold && thenUrl ? 1 - phase : 1);
        overlay.style("opacity", thenUrl ? phase : 0);
        paintPlaybackWind(pair, phase);

        playbackFrame = frame;
        if (frame === endFrame) {
            if (!loopEnabled) {
                stopPlayback();
                return;
            }
            loopAfter = now + 165;
        }
    }
    playbackTimer = requestAnimationFrame(tick);
}

async function togglePlayback() {
    if (isPlaying) {
        // Keep the marker and interpolated layers at the exact painted frame.
        cancelPlaybackClock();
        playPaused = true;
        updatePlaybackControls();
        return;
    }
    if (rangeLoading || dates.length < 2) return;
    const slider = d3.select("#timeSlider");
    const resuming = playPaused;
    const lastFrame = (dates.length - 1) * playbackFramesPerHour;
    if (!resuming) {
        const thumb = +slider.property("value");
        playbackFrame = Math.max(0, Math.min(lastFrame, Math.round(thumb * playbackFramesPerHour)));
    }
    if (playbackFrame === lastFrame && !loopEnabled) {
        if (resuming) stopPlayback();
        return;
    }
    playPaused = false;
    isPlaying = true;
    const run = playbackRun;
    updatePlaybackControls();
    slider.property("step", "any");
    const startHour = Math.floor(playbackFrame / playbackFramesPerHour);
    const buffer = [];
    if (!resuming) {
        for (let i = startHour; i < Math.min(startHour + 18, dates.length); i++) {
            buffer.push(preparePlaybackHour(i));
        }
    }
    prefetchPlayback(startHour);
    if (!resuming) {
        const ready = await Promise.all(buffer);
        if (run !== playbackRun || !isPlaying) return;
        if (!ready.some(Boolean)) {
            stopPlayback();
            setStatus("Map playback is unavailable in this browser. You can still scrub through hours.", true);
            return;
        }
    }
    if (run === playbackRun && isPlaying) drivePlayback(run);
}

function initializeLaptopFit() {
    const dashboard = document.querySelector(".dashboard");
    const map = document.querySelector("#map");
    const card = document.querySelector(".map-card");
    let queued = false;
    const fit = () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
            queued = false;
            const mapRect = map.getBoundingClientRect();
            const tail = card.getBoundingClientRect().bottom - mapRect.bottom;
            const bottomPadding = parseFloat(getComputedStyle(dashboard).paddingBottom) || 0;
            const target = Math.floor(window.innerHeight - (mapRect.top + window.scrollY) - tail - bottomPadding - 3);
            map.style.setProperty("--fit-map-height", Math.max(260, target) + "px");
        });
    };
    const observer = new ResizeObserver(fit);
    for (const selector of [".filter-panel", "#dataStatus", ".map-card .card-header", ".time-control"]) {
        observer.observe(document.querySelector(selector));
    }
    window.addEventListener("resize", fit);
    fit();
}

// Zoom all layers together without changing the projection or resampling EPA data.
function mapBoundsTransform([[left, top], [right, bottom]], padding, maxScale) {
    const width = right - left, height = bottom - top;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return {x: 0, y: 0, scale: 1};
    }
    const scale = Math.min((mapWidth - 2 * padding) / width, (mapHeight - 2 * padding) / height, maxScale);
    const x = mapWidth / 2 - scale * (left + right) / 2;
    const y = mapHeight / 2 - scale * (top + bottom) / 2;
    return {x, y, scale};
}

const zoomTransform = ({x, y, scale}) => "translate(" + x + "," + y + ") scale(" + scale + ")";

function fitMapBounds(bounds) {
    return zoomTransform(mapBoundsTransform(bounds, 24, 4));
}

function boxBetween(a, b) {
    return [[Math.min(a[0], b[0]), Math.min(a[1], b[1])],
        [Math.max(a[0], b[0]), Math.max(a[1], b[1])]];
}

function setMapRect(selection, [[left, top], [right, bottom]]) {
    return selection.attr("x", left).attr("y", top)
        .attr("width", right - left).attr("height", bottom - top);
}

function insideLocalZoom([x, y]) {
    if (!localZoom) return true;
    const [[left, top], [right, bottom]] = localZoom.bounds;
    return x >= left && x <= right && y >= top && y <= bottom;
}

function setLocalZoom(bounds) {
    const transform = bounds ? mapBoundsTransform(bounds, 38, 18) : null;
    localZoom = bounds ? {bounds, scale: transform.scale} : null;
    windGridByRegion.delete("local");
    for (const key of playbackWindFields.keys()) {
        if (key.startsWith("local:")) playbackWindFields.delete(key);
    }
    // Include a revision so a new box redraws the current animation frame immediately.
    localZoomRevision++;
    mapSvg.classed("local-zoom", Boolean(bounds)).classed("near-monitor", false);
    const outline = mapSvg.select(".map-focus-outline").attr("display", bounds ? null : "none");
    mapSvg.selectAll(".pm-detail, #windLayer").attr("clip-path", bounds ? "url(#local-map-clip)" : null);
    if (bounds) {
        setMapRect(mapSvg.select("#local-map-clip rect"), bounds);
        setMapRect(outline, bounds);
        animateMapZoom(zoomTransform(transform), 420);
    }
    hideTooltip();
}

let localZoomRevision = 0;

function resetLocalZoom() {
    setLocalZoom(null);
    selectedRegion = "All";
    d3.select("#regionFilter").property("value", "All");
    zoomToRegion();
    // A region change uses a different land mask. Refresh the clip without
    // disturbing an interpolated PM frame already being shown during playback.
    syncPMSurfaceClip();
    if (!isPlaying) {
        if (!playPaused) updateDashboard();
        else refreshZoomWind();
    }
}

function refreshZoomWind() {
    if (isPlaying) return; // The animation checks the grid revision on its next frame.
    if (!playPaused || windMode === "hide" || windLoadState !== "loaded") {
        drawWind();
        return;
    }
    const position = +d3.select("#timeSlider").property("value");
    const hour = Math.floor(position);
    paintPlaybackWind(playbackWindPair(hour, Math.min(dates.length - 1, hour + 1)), position - hour);
}

function clearMapDrag() {
    const drag = mapDrag;
    mapDrag = null;
    mapSvg.classed("drawing-box", false).select(".map-drag-box").attr("display", "none");
    const svg = mapSvg.node();
    if (drag && svg.hasPointerCapture(drag.id)) svg.releasePointerCapture(drag.id);
}

function initializeMapZoom() {
    const svg = mapSvg.node();
    const screenPoint = event => {
        const [x, y] = d3.pointer(event, svg);
        return [Math.min(mapWidth, Math.max(0, x)), Math.min(mapHeight, Math.max(0, y))];
    };
    const toMap = point => new DOMPoint(...point).matrixTransform(
        mapViewport.node().getScreenCTM().inverse().multiply(svg.getScreenCTM())
    );
    const moveBox = event => {
        if (mapDrag?.id !== event.pointerId) return false;
        if (!mapDrag.active && Math.hypot(event.clientX - mapDrag.clientX, event.clientY - mapDrag.clientY) < 6) {
            return false;
        }
        if (!mapDrag.active) {
            mapDrag.active = true;
            svg.setPointerCapture(event.pointerId);
            mapViewport.interrupt("region-zoom");
            mapSvg.classed("drawing-box", true).classed("near-monitor", false);
            hideTooltip();
        }
        setMapRect(mapSvg.select(".map-drag-box"), boxBetween(mapDrag.start, screenPoint(event)))
            .attr("display", null);
        return true;
    };

    mapSvg.on("pointerdown", event => {
        if (event.button !== 0 || !event.isPrimary || rangeLoading || !dates.length) return;
        suppressDragClick = false;
        mapDrag = {id: event.pointerId, start: screenPoint(event),
            clientX: event.clientX, clientY: event.clientY, active: false};
    }).on("pointerup", event => {
        if (mapDrag?.id !== event.pointerId) return;
        const {start, active} = mapDrag;
        if (active) {
            suppressDragClick = true;
            const [x, y] = screenPoint(event);
            const a = toMap(start), b = toMap([x, y]);
            const inProjection = p => [Math.max(0, Math.min(mapWidth, p.x)), Math.max(0, Math.min(mapHeight, p.y))];
            const bounds = boxBetween(inProjection(a), inProjection(b));
            if (Math.abs(x - start[0]) >= 7 && Math.abs(y - start[1]) >= 7 &&
                bounds[1][0] - bounds[0][0] >= 1 && bounds[1][1] - bounds[0][1] >= 1) {
                setLocalZoom(bounds);
                refreshZoomWind();
            }
        }
        clearMapDrag();
    }).on("pointercancel lostpointercapture", event => {
        if (mapDrag?.id === event.pointerId) clearMapDrag();
    }).on("click", event => {
        if (suppressDragClick) {
            suppressDragClick = false;
            return;
        }
        if (rangeLoading) return;
        if (!insideLocalZoom(d3.pointer(event, mapViewport.node()))) {
            resetLocalZoom();
            return;
        }
        const hit = sampleMapPoint(event);
        if (hit) selectSite(hit.site);
    }).on("pointermove", event => {
        if (moveBox(event) || rangeLoading) return;
        const hit = sampleMapPoint(event);
        mapSvg.classed("near-monitor", Boolean(hit));
        if (hit) showTooltip(event, hit.site, hit.estimate, hit.lonLat);
        else hideTooltip();
    }).on("pointerleave", () => {
        if (!mapDrag?.active) clearMapDrag();
        mapSvg.classed("near-monitor", false);
        hideTooltip();
    });
    d3.select(window).on("keydown.map-zoom", event => {
        if (event.key !== "Escape") return;
        if (mapDrag) {
            suppressDragClick = mapDrag.active;
            clearMapDrag();
        } else if (localZoom) resetLocalZoom();
    });
}

function zoomToRegion() {
    // Frame the mainland for West; Alaska and Hawaii remain in the national insets.
    const ids = regionFips[selectedRegion]?.split(" ").filter(id => id !== "02" && id !== "15");
    const transform = ids ? fitMapBounds(geoPath.bounds({
        type: "FeatureCollection",
        features: surfaceStates.filter(d => ids.includes(String(d.id).padStart(2, "0")))
    })) : "translate(0,0) scale(1)";

    hideTooltip();
    mapSvg.classed("near-monitor", false);
    animateMapZoom(transform, 260);
}

function animateMapZoom(transform, duration) {
    // Start from the currently displayed transform, including interrupted zooms.
    mapViewport.interrupt("region-zoom");
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        mapViewport.attr("transform", transform);
    } else {
        mapViewport.transition("region-zoom").duration(duration).ease(d3.easeCubicInOut)
            .attr("transform", transform);
    }
}

function initializeUI() {
    for (const [selector, value] of [["#startDate", sourceMeta.defaultStart], ["#endDate", sourceMeta.defaultEnd]]) {
        d3.select(selector).attr("min", sourceMeta.minDate).attr("max", sourceMeta.maxDate).property("value", value);
    }

    d3.select("#dateRange").on("submit", (event) => {
        event.preventDefault();
        void loadRange(d3.select("#startDate").property("value"), d3.select("#endDate").property("value"));
    });

    d3.select("#smokeEvent").on("change", function() {
        if (!this.value) return;
        const [start, end] = this.value.split(":");
        void loadRange(start, end);
    });

    d3.selectAll("#startDate, #endDate").on("input.playback", stopPlayback);
    d3.select("#playTime").on("click", () => void togglePlayback());
    d3.select("#loopTime").on("click", () => {
        loopEnabled = !loopEnabled;
        updatePlaybackControls();
        if (loopEnabled && (isPlaying || playPaused)) prefetchPlayback(timeIndex);
    });
    d3.select("#halfSpeed").on("click", function() {
        halfSpeed = !halfSpeed;
        d3.select(this).attr("aria-pressed", String(halfSpeed))
            .attr("title", halfSpeed ? "Return to normal speed" : "Use half speed");
    });

    d3.select("#timeSlider").on("input", function() {
        const requested = Math.round(+this.value);
        stopPlayback();
        timeIndex = requested;
        this.value = requested;
        updateDashboard();
    });

    d3.select("#windMode").on("change", function() {
        const wasPlaying = isPlaying || playPaused;
        stopPlayback();
        windMode = this.value;
        if (wasPlaying) updateDashboard();
        else drawWind();
    });
    initializeLaptopFit();

    d3.select("#regionFilter").on("change", function() {
        stopPlayback();
        setLocalZoom(null);
        selectedRegion = this.value;
        zoomToRegion();
        ensureSelectedSiteVisible();
        updateDashboard();
    });

    d3.select("#pmFilter").on("change", function() {
        stopPlayback();
        clearPlaybackRasters();
        pmThreshold = +this.value;
        ensureSelectedSiteVisible();
        updateDashboard();
    });

    d3.select("#resetButton").on("click", () => {
        stopPlayback();
        setLocalZoom(null);
        selectedRegion = "All";
        zoomToRegion();
        if (pmThreshold) clearPlaybackRasters();
        pmThreshold = 0;
        d3.select("#regionFilter").property("value", "All");
        d3.select("#pmFilter").property("value", "0");
        ensureSelectedSiteVisible();
        updateDashboard();
    });
}

/* =========================================================
   ENSURE SELECTION STILL EXISTS AFTER FILTER
========================================================= */

function ensureSelectedSiteVisible() {

    const filtered =
        getFilteredSites();

    if (
        filtered.length > 0 &&
        !filtered.some(
            d => d.id === selectedSite?.id
        )
    ) {
        selectedSite = filtered[0];
    }
}


/* =========================================================
   MAIN UPDATE
========================================================= */

function updateDashboard(duration = 0) {
    if (!dates.length) return;
    hideTooltip();
    updateDateLabels();

    updateMap(duration);

    updateRanking();

    drawTrendChart();

    updateSelectedLabels();

}


/* =========================================================
   DATE LABEL
========================================================= */

function updateDateLabels() {

    d3.select("#currentDate")
        .text(
            `${showTime(dates[timeIndex])}`
        );

    d3.select("#sliderDate")
        .text(
            `${showTime(dates[timeIndex])}`
        );
}


/* =========================================================
   MAP
========================================================= */

function updateMap(duration, preparedImage = null) {
    drawPMSurface(duration, preparedImage);
    drawWind(duration);
}

async function loadWind(query, token, signal) {
    try {
        const wind = await fetchEPA("wind", query, signal);
        if (token !== loadSequence) return;
        if (!Array.isArray(wind.timestamps) || wind.timestamps.length !== dates.length ||
            dates.some((date, i) => Date.parse(date) !== Date.parse(wind.timestamps[i]))) {
            throw new Error("Wind timestamps do not match PM2.5");
        }
        windSites = wind.sites;
        windLoadState = "loaded";
    } catch (error) {
        if (error.name === "AbortError" || token !== loadSequence) return;
        windLoadState = "error";
        console.error(error);
    }
    drawWind();
}

// EPA gives the bearing the wind comes FROM. Interpolate flow vectors instead
// of angles so that 359° and 1° do not average to 180° before this conversion.
function windComponents(speed, from) {
    if (!Number.isFinite(speed) || speed < 0) return null;
    if (speed === 0) return [0, 0];
    if (!Number.isFinite(from)) return null;
    const theta = from * radians;
    return [-speed * Math.sin(theta), -speed * Math.cos(theta)];
}

function windSamples(hour = timeIndex) {
    if (!windSamplesByHour.has(hour)) {
        const vectors = [], east = [], north = [];
        for (const site of windSites) {
            const flow = windComponents(site.speedKnots[hour], site.directionFrom[hour]);
            if (!flow) continue;
            vectors.push(unitVector(site.lon, site.lat));
            east.push(flow[0]);
            north.push(flow[1]);
        }
        if (windSamplesByHour.size >= 12) {
            windSamplesByHour.delete(windSamplesByHour.keys().next().value);
        }
        const tree = buildNearestTree(vectors.map((vector, index) => ({index, vector})));
        windSamplesByHour.set(hour, {tree, vectors, east, north});
    }
    return windSamplesByHour.get(hour);
}

function windAt(x, y, z, data = windSamples()) {
    if (!data.tree) return null;
    const {tree, vectors, east, north} = data;
    const nearest = nearestIndex(tree, x, y, z);
    const u = weightedValue(tree, x, y, z, vectors, east, nearest);
    const v = weightedValue(tree, x, y, z, vectors, north, nearest);
    const speed = Math.hypot(u, v);
    if (!Number.isFinite(speed)) return null;
    return {u, v, speed, bearing: speed < 0.05 ? null : (Math.atan2(u, v) / radians + 360) % 360};
}

// Use a small destination step so arrows follow geographic bearing in the
// Albers projection (including its differently oriented Alaska inset).
function destination(lon, lat, bearing) {
    const phi = lat * radians, lambda = lon * radians, theta = bearing * radians;
    const step = 0.003;
    const p = Math.asin(Math.sin(phi) * Math.cos(step) + Math.cos(phi) * Math.sin(step) * Math.cos(theta));
    const l = lambda + Math.atan2(Math.sin(theta) * Math.sin(step) * Math.cos(phi),
        Math.cos(step) - Math.sin(phi) * Math.sin(p));
    return [((l / radians + 540) % 360) - 180, p / radians];
}

const windGridKey = () => localZoom ? "local:" + localZoomRevision : selectedRegion;

function landWindGrid() {
    const gridKey = localZoom ? "local" : selectedRegion;
    if (windGridByRegion.has(gridKey)) return windGridByRegion.get(gridKey);
    const ids = regionFips[selectedRegion]?.split(" ");
    const land = ids
        ? surfaceStates.filter(d => ids.includes(String(d.id).padStart(2, "0")))
        : surfaceStates;
    const context = document.createElement("canvas").getContext("2d");
    const grid = [];
    if (context) {
        context.beginPath();
        d3.geoPath(projection, context)({type: "FeatureCollection", features: land});
        // Reject points close to shore so complete equal-length arrows remain over land.
        const inside = (x, y) => context.isPointInPath(x, y, "evenodd");
        const scale = localZoom?.scale ?? 1;
        const spacing = (localZoom ? 30 : 38) / scale, clearance = 10 / scale;
        const [[left, top], [right, bottom]] = localZoom?.bounds ?? [[0, 0], [mapWidth, mapHeight]];
        const gridStart = (low, high) => high - low < spacing ? (low + high) / 2 : low + ((high - low) % spacing + spacing) / 2;
        const startX = localZoom ? gridStart(left, right) : spacing / 2;
        const startY = localZoom ? gridStart(top, bottom) : spacing / 2;
        for (let y = startY; y < bottom; y += spacing) for (let x = startX; x < right; x += spacing) {
            if (!inside(x, y) || !inside(x - clearance, y) || !inside(x + clearance, y) ||
                !inside(x, y - clearance) || !inside(x, y + clearance)) continue;
            const lonLat = projection.invert([x, y]);
            if (!lonLat || !lonLat.every(Number.isFinite)) continue;
            grid.push({id: x + ":" + y, x, y, lonLat, vector: unitVector(...lonLat)});
        }
    }
    windGridByRegion.set(gridKey, grid);
    return grid;
}

function drawWind(duration = 0) {
    const layer = mapSvg.select("#windLayer");
    const caption = d3.select("#windStatus");
    if (windMode === "hide" || windLoadState !== "loaded") {
        layer.selectAll("path").remove();
        caption.text(windMode === "hide" ? "Wind hidden" : windLoadState === "loading" ? "" : "Wind unavailable for this range");
        return;
    }
    const data = windSamples();
    if (!data.tree) {
        layer.selectAll("path").remove();
        caption.text("No wind observations for this hour");
        return;
    }
    const arrows = landWindGrid().flatMap(point => {
        const wind = windAt(...point.vector, data);
        if (wind?.bearing == null) return [];
        const next = projection(destination(...point.lonLat, wind.bearing));
        if (!next) return [];
        const angle = Math.atan2(next[1] - point.y, next[0] - point.x) / radians;
        return [{...point, ...wind, angle}];
    });
    const joined = layer.selectAll("path").data(arrows, d => d.id);
    const exiting = joined.exit().interrupt("wind");
    if (duration) exiting.transition("wind").duration(duration).ease(d3.easeLinear)
        .style("--wind-alpha", 0).remove();
    else exiting.remove();

    const entered = joined.enter().append("path").attr("class", "wind-grid-arrow")
        .attr("d", "M-9,0H9M3,-4.5L9,0L3,4.5");
    entered.merge(joined).each(function(d) {
        const node = this;
        const path = d3.select(node).interrupt("wind");
        const from = node.windFlow;
        const draw = (angle, speed) => {
            const scale = windArrowScale(speed) / (localZoom?.scale ?? 1);
            path.attr("transform", "translate(" + d.x + "," + d.y + ") rotate(" + angle + ") scale(" + scale + ")");
        };
        path.attr("data-speed-knots", d.speed.toFixed(3)).attr("data-toward-degrees", d.bearing.toFixed(2));
        if (!duration || !from) {
            node.windFlow = {u: d.u, v: d.v};
            draw(d.angle, d.speed);
            path.style("--wind-alpha", duration ? 0 : 1);
            if (duration) path.transition("wind").duration(duration).ease(d3.easeLinear).style("--wind-alpha", 1);
            return;
        }

        // Blend flow components, not raw compass angles, across the hour.
        // With no directional flow, keep the previous heading until a direction returns.
        path.transition("wind").duration(duration).ease(d3.easeLinear).tween("flow", () => t => {
            const u = from.u + t * (d.u - from.u);
            const v = from.v + t * (d.v - from.v);
            const speed = Math.hypot(u, v);
            node.windFlow = {u, v};
            if (t === 1) {
                draw(d.angle, d.speed);
                path.style("--wind-alpha", 1);
                return;
            }
            path.style("--wind-alpha", 1);
            if (speed < 0.05) return;
            const bearing = (Math.atan2(u, v) / radians + 360) % 360;
            const projected = projection(destination(...d.lonLat, bearing));
            if (projected) draw(Math.atan2(projected[1] - d.y, projected[0] - d.x) / radians, speed);
        });
    });
    caption.text(!arrows.length ? "No directional wind for this hour"
        : windMode === "magnitude" ? "Wind flows toward arrowheads. Length scales linearly up to 20 kt."
        : "Wind flows toward arrowheads. Arrow length is fixed.");
}


function surfaceSamples() {
    const key = timeIndex;
    if (!samplesByHour.has(key)) {
        // Region filters clip the display, not the set of candidates for the closest station.
        const samples = sites.filter(site => Number.isFinite(currentPM(site)));
        const vectors = samples.map(site => unitVector(site.lon, site.lat));
        const values = samples.map(currentPM);
        const tree = buildNearestTree(vectors.map((vector, index) => ({index, vector})));
        if (samplesByHour.size >= 12) {
            const oldest = samplesByHour.keys().next().value;
            samplesByHour.delete(oldest);
            surfaceValuesByHour.delete(oldest);
        }
        samplesByHour.set(key, {samples, tree, vectors, values, key});
    }
    return samplesByHour.get(key);
}

function surfaceImage() {
    const {samples, tree, vectors, values, key} = surfaceSamples();
    if (!samples.length || !surfaceContext) return null;
    const imageKey = key + ":" + pmThreshold;
    if (!surfaceImages.has(imageKey)) {
        const estimates = pixelEstimates(tree, vectors, values, key);
        const ramp = surfaceRamp();
        const pixels = surfaceContext.createImageData(surfaceCanvas.width, surfaceCanvas.height);
        for (let i = 0; i < estimates.length; i++) {
            if (!visibleValue(estimates[i])) continue;
            const color = ramp[Math.round(1023 * pmColorPosition(estimates[i]))];
            pixels.data[4 * i] = color.r;
            pixels.data[4 * i + 1] = color.g;
            pixels.data[4 * i + 2] = color.b;
            pixels.data[4 * i + 3] = 255;
        }
        surfaceContext.putImageData(pixels, 0, 0);
        if (surfaceImages.size >= 24) surfaceImages.delete(surfaceImages.keys().next().value);
        surfaceImages.set(imageKey, surfaceCanvas.toDataURL("image/png"));
    }
    return surfaceImages.get(imageKey);
}

function syncPMSurfaceClip() {
    const clip = mapSvg.select("#pm-surface-clip path");
    const region = regionFips[selectedRegion]?.split(" ");
    const features = region
        ? surfaceStates.filter(d => region.includes(String(d.id).padStart(2, "0")))
        : surfaceStates;
    const path = geoPath({type: "FeatureCollection", features});
    clip.attr("d", path);
    mapSvg.select(".local-pm-backdrop").attr("d", path);
}

function drawPMSurface(duration = 0, preparedImage = null) {
    mapSvg.classed("pm-threshold-active", pmThreshold > 0);
    const layer = mapSvg.select(".pm-surface");
    const nextLayer = mapSvg.select(".pm-surface-next").interrupt("paint");
    syncPMSurfaceClip();
    const image = preparedImage || surfaceImage();
    if (!image) {
        layer.attr("href", null);
        nextLayer.attr("href", null).style("opacity", 0);
        return;
    }
    const prior = nextLayer.attr("href") || layer.attr("href");
    layer.interrupt("paint").style("opacity", 1);
    if (!duration || !prior || prior === image) {
        layer.attr("href", image);
        nextLayer.attr("href", null).style("opacity", 0);
        return;
    }

    if (prior !== layer.attr("href")) layer.attr("href", prior);
    if (pmThreshold) layer.transition("paint").duration(duration).ease(d3.easeLinear).style("opacity", 0);
    nextLayer.attr("href", image).style("opacity", 0).transition("paint")
        .duration(duration).ease(d3.easeLinear).style("opacity", 1)
        .on("end", () => {
            layer.attr("href", image).style("opacity", 1);
            nextLayer.attr("href", null).style("opacity", 0);
        });
}

function sampleMapPoint(event) {
    const fips = event.target.closest(".state")?.dataset.fips;
    const region = regionFips[selectedRegion]?.split(" ");
    if (!fips || !surfaceStates.some(d => String(d.id).padStart(2, "0") === fips)
        || (region && !region.includes(fips))) return null;

    const point = d3.pointer(event, mapViewport.node());
    if (!insideLocalZoom(point)) return null;
    const lonLat = projection.invert(point);
    if (!lonLat || !lonLat.every(Number.isFinite)) return null;
    const {samples, tree, vectors, values} = surfaceSamples();
    const [x, y, z] = unitVector(...lonLat);
    const nearest = nearestIndex(tree, x, y, z);
    const site = samples[nearest];
    const estimate = weightedValue(tree, x, y, z, vectors, values, nearest);
    return site && visibleValue(estimate) ? {site, estimate, lonLat} : null;
}


/* =========================================================
   SELECT SITE
========================================================= */

function selectSite(site) {

    selectedSite = site;

    updateDashboard();
}


/* =========================================================
   TOOLTIP
========================================================= */

function showTooltip(event, site, estimate, lonLat) {
    tooltip.selectAll("*").remove();
    tooltip.append("strong").text(site.city.trim() + ", " + site.state);
    tooltip.append("div").text("Observed at nearest station: " + currentPM(site) + " µg/m³");
    tooltip.append("div").text("Estimated here: " + estimate.toFixed(1) + " µg/m³");
    if (windMode !== "hide" && windLoadState === "loaded") {
        const flow = windAt(...unitVector(...lonLat));
        if (flow) tooltip.append("div").text("Estimated wind: " + flow.speed.toFixed(1) + " kt" +
            (flow.bearing == null ? " (calm)" : ", toward " + (Math.round(flow.bearing) % 360) + "°"));
    }
    tooltip.append("div").text(showTime(dates[timeIndex]));
    tooltip.style("opacity", 1)
        .style("left", Math.min(event.clientX + 15, window.innerWidth - 260) + "px")
        .style("top", Math.min(event.clientY + 15, window.innerHeight - 174) + "px");
}

function hideTooltip() {

    tooltip
        .style("opacity", 0);
}


/* =========================================================
   RANKING
========================================================= */

const countyKey = site => site.id.slice(0, 6);  // AQS state code and county code

function highestByCounty(samples, valueOf) {
    const leaders = new Map();
    for (const site of samples) {
        const key = countyKey(site);
        const old = leaders.get(key);
        if (!old || valueOf(site) > valueOf(old) ||
            (valueOf(site) === valueOf(old) && site.id < old.id)) {
            leaders.set(key, site);
        }
    }
    return [...leaders.values()].sort((a, b) => valueOf(b) - valueOf(a) || countyKey(a).localeCompare(countyKey(b)));
}

function updateRanking() {
    const ranked = highestByCounty(getFilteredSites(), currentPM).slice(0, 25);


    const rows =
        d3.select(
            "#rankingTable tbody"
        )
        .selectAll("tr.county-rank")
        .data(ranked, countyKey);


    const rowsEnter =
        rows
            .enter()
            .append("tr")
            .attr("class", "county-rank")
            .on(
                "click",
                (event, d) => {
                    selectSite(d);
                }
            );


    rowsEnter
        .append("td")
        .attr("class", "rank-number");

    rowsEnter
        .append("td")
        .attr("class", "location-cell");

    rowsEnter
        .append("td")
        .attr("class", "pm-value");


    const merged =
        rowsEnter.merge(rows).order();


    merged
        .classed(
            "selected-row",
            d => Boolean(selectedSite && countyKey(d) === countyKey(selectedSite))
        );


    merged
        .select(".rank-number")
        .text(
            (d, i) => i + 1
        );


    merged.select(".location-cell").each(function(site) {
        const cell = d3.select(this);
        cell.selectAll("*").remove();
        cell.append("span").attr("class", "location-name").text(site.city.trim() + ", " + site.state);
    });




    merged
        .select(".pm-value")
        .text(
            d =>
                `${currentPM(d)}`
        );


    rows.exit().remove();
    const emptyRow = d3.select("#rankingTable tbody").selectAll(".empty-ranking")
        .data(ranked.length ? [] : ["No counties have readings matching this hour and filter."])
        .join("tr").attr("class", "empty-ranking");
    emptyRow.selectAll("td").data(d => [d]).join("td").attr("colspan", 3).text(d => d);
}


/* =========================================================
   LABEL
========================================================= */

function updateSelectedLabels() {

    d3.select(
        "#selectedLocationLabel"
    )
    .text(selectedSite ? selectedSite.city.trim() + ", " + selectedSite.state + " · EPA " + selectedSite.id : "No station selected");
}


/* =========================================================
   TREND CHART
========================================================= */

function drawTrendChart() {

    trendSvg.selectAll("*").remove();
    syncTrendMarker = () => {};
    if (!selectedSite) return;


    const width = 400;
    const height = 190;
    const margin = {top: 12, right: 27, bottom: 30, left: 55};


    const innerWidth =
        width -
        margin.left -
        margin.right;

    const innerHeight =
        height -
        margin.top -
        margin.bottom;


    const g =
        trendSvg
            .append("g")
            .attr(
                "transform",
                `translate(
                    ${margin.left},
                    ${margin.top}
                )`
            );


    const data =
        selectedSite.series;


    const x =
        d3.scalePoint()
            .domain(dates)
            .range([
                0,
                innerWidth
            ]);


    const y =
        d3.scaleLinear()
            .domain([
                0,
                Math.max(
                    60,
                    d3.max(
                        data,
                        d => d.value
                    ) + 8 || 0
                )
            ])
            .nice()
            .range([
                innerHeight,
                0
            ]);


    /* GRID */

    g.append("g")
        .attr("class", "grid")
        .call(
            d3.axisLeft(y)
                .ticks(5)
                .tickSize(
                    -innerWidth
                )
                .tickFormat("")
        );


    /* AREA */

    const area =
        d3.area()
            .defined(d => Number.isFinite(d.value))
            .x(
                d => x(d.date)
            )
            .y0(innerHeight)
            .y1(
                d => y(d.value)
            )
            .curve(
                d3.curveLinear
            );


    g.append("path")
        .datum(data)
        .attr(
            "class",
            "trend-area"
        )
        .attr(
            "d",
            area
        );


    /* LINE */

    const line =
        d3.line()
            .defined(d => Number.isFinite(d.value))
            .x(
                d => x(d.date)
            )
            .y(
                d => y(d.value)
            )
            .curve(
                d3.curveLinear
            );


    g.append("path")
        .datum(data)
        .attr(
            "class",
            "trend-line"
        )
        .attr(
            "d",
            line
        );


    /* CURRENT DATE LINE */

    const currentLine = g.append("line").attr("class", "current-line").attr("y1", 0).attr("y2", innerHeight);
    const currentPoint = g.append("circle").attr("class", "current-point").attr("r", 5);
    syncTrendMarker = () => {
        const currentX = x(dates[timeIndex]);
        const current = data[timeIndex]?.value;
        currentLine.attr("x1", currentX).attr("x2", currentX);
        currentPoint.style("display", Number.isFinite(current) ? null : "none");
        if (Number.isFinite(current)) currentPoint.attr("cx", currentX).attr("cy", y(current));
    };
    syncTrendMarker();

    /* X AXIS */

    g.append("g")
        .attr(
            "class",
            "axis"
        )
        .attr(
            "transform",
            `translate(
                0,
                ${innerHeight}
            )`
        )
        .call(
            d3.axisBottom(x).tickValues(ticks()).tickFormat(hourLabel)
        );


    /* Y AXIS */

    g.append("g")
        .attr(
            "class",
            "axis"
        )
        .call(
            d3.axisLeft(y)
                .ticks(5)
        );


    /* Y LABEL */

    g.append("text")
        .attr(
            "class",
            "axis-label"
        )
        .attr(
            "transform",
            "rotate(-90)"
        )
        .attr(
            "x",
            -innerHeight / 2
        )
        .attr("y", -40)
        .attr(
            "text-anchor",
            "middle"
        )
        .text(
            "PM2.5 (µg/m³)"
        );
}
