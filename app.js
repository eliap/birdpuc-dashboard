import { STATION_REGISTER, GRAPHQL_ENDPOINT, REVIEWS_ENDPOINT } from './config.js';
import { MISIDENTIFIED_SPECIES } from './misids.js';
import { THREATENED_SPECIES } from './threatened.js';
import { initReview2, TAG_PREFIX } from './review2.js';
import { combineReviews } from './votes.js';

// DOM refs
const tbody = document.getElementById('overview-table-body');
const projectFilter = document.getElementById('project-filter');
const statusView = document.getElementById('status-view');
const dataView = document.getElementById('data-view');
const dataCards = document.getElementById('data-cards');
const statusViewBtn = document.getElementById('status-view-btn');
const dataViewBtn = document.getElementById('data-view-btn');
const sortControl = document.getElementById('sort-control');
const sortSelect = document.getElementById('sort-select');
const misidControl = document.getElementById('misid-control');
const misidToggle = document.getElementById('misid-toggle');
const reviewViewBtn = document.getElementById('review-view-btn');
const reviewView = document.getElementById('review-view');
const review2ViewBtn = document.getElementById('review2-view-btn');
const review2View = document.getElementById('review2-view');
const reviewList = document.getElementById('review-list');
const reviewFilter = document.getElementById('review-filter');
const analysisViewBtn = document.getElementById('analysis-view-btn');
const analysisView = document.getElementById('analysis-view');

// Modal refs
const timelineModal = document.getElementById('timeline-modal');
const timelineBackdrop = document.getElementById('timeline-backdrop');
const timelineClose = document.getElementById('timeline-close');
const timelineTitle = document.getElementById('timeline-title');
const timelineSubtitle = document.getElementById('timeline-subtitle');
const timelineContent = document.getElementById('timeline-content');
const timelinePrint = document.getElementById('timeline-print');

// State for the currently displayed timeline (used by print view)
let currentTimelineData = { station: null, timeline: [] };

// Build a Set for fast misID lookups
const misidSet = new Set(MISIDENTIFIED_SPECIES.map(s => s.toLowerCase()));

// Cache fetched data so filtering doesn't re-fetch
let cachedStationData = [];
let cachedSpeciesData = [];
let cachedNewestSpecies = [];
let speciesDataLoaded = false;
let currentView = 'status';

// ─── Helpers ───
function isMisid(commonName) {
    return misidSet.has(commonName.toLowerCase());
}

// ─── Threatened species ───
// Match on genus + species from the scientific name (BirdNET reports species, listings are
// sometimes for a subspecies), falling back to common name.
const threatenedBySci = new Map();
const threatenedByCommon = new Map();
THREATENED_SPECIES.forEach(t => {
    threatenedBySci.set(binomial(t.sci), t);
    threatenedByCommon.set(t.common.toLowerCase(), t);
    (t.aka || []).forEach(a => threatenedByCommon.set(a.toLowerCase(), t));
});

function binomial(sci) {
    return (sci || '').toLowerCase().split(/\s+/).slice(0, 2).join(' ');
}

function threatInfo(commonName, scientificName) {
    // Known misIDs are never featured as threatened, whatever the Hide misIDs toggle says
    if (isMisid(commonName || '')) return null;
    return threatenedBySci.get(binomial(scientificName))
        || threatenedByCommon.get((commonName || '').toLowerCase())
        || null;
}

function threatenedIn(speciesList) {
    return filterMisids(speciesList || [])
        .map(s => ({ ...s, threat: threatInfo(s.species.commonName, s.species.scientificName) }))
        .filter(s => s.threat);
}

function statusText(t) {
    return [t.ffg && `FFG ${t.ffg}`, t.epbc && `EPBC ${t.epbc}`].filter(Boolean).join(' · ');
}

function threatBadge(t, size = 'xs') {
    const cls = size === 'xs' ? 'text-[10px] px-1.5 py-0.5' : 'text-xs px-2 py-0.5';
    return `<span class="inline-flex items-center ${cls} rounded font-semibold bg-red-50 text-red-700 border border-red-200 whitespace-nowrap" title="${statusText(t)}">${t.ffg || t.epbc}</span>`;
}

// Review state for a station + species: 'confirmed' if any clip was confirmed,
// 'incorrect' if every reviewed clip was marked incorrect, otherwise 'unconfirmed'.
// Disputed clips count as neither.
function reviewState(stationId, speciesId) {
    const rows = reviewClips().filter(r => String(r.stationId) === String(stationId) && String(r.speciesId) === String(speciesId));
    if (rows.some(r => r.status === 'confirmed')) return 'confirmed';
    if (rows.length && rows.every(r => r.status === 'incorrect')) return 'incorrect';
    return 'unconfirmed';
}

function reviewMark(state) {
    if (state === 'confirmed') return `<span class="text-green-700 font-semibold text-xs whitespace-nowrap" title="At least one clip confirmed by a reviewer">✓ confirmed</span>`;
    if (state === 'incorrect') return `<span class="text-slate-400 text-xs line-through whitespace-nowrap" title="Reviewed clips were marked incorrect">misID</span>`;
    return `<span class="text-amber-600 text-xs whitespace-nowrap" title="No clip confirmed yet. Open the timeline, play a clip and flag it for review.">unconfirmed</span>`;
}

function filterMisids(speciesList) {
    if (!misidToggle.checked) return speciesList;
    return speciesList.filter(s => !isMisid(s.species.commonName));
}

function speciesSlug(commonName) {
    return commonName.toLowerCase().replace(/['']/g, '').replace(/\s+/g, '-');
}

function birdweatherUrl(commonName) {
    return `https://app.birdweather.com/species/${speciesSlug(commonName)}`;
}

function formatTime(isoStr) {
    const d = new Date(isoStr);
    return d.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: true }) +
        ' ' + d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
}

// Currently playing clip (so we can stop previous when starting new)
let currentAudio = null;
// Web Audio API context for playback
let audioCtx = null;
// PUC soundscapes are recorded very quietly (peaks around -55 to -70 dBFS), so a
// fixed boost isn't enough. Each clip is normalised so its loudest point in the
// detection window sits just under full scale, capped so near-silent clips don't
// turn into roaring hiss.
const AUDIO_TARGET_PEAK = 0.9;
const AUDIO_MAX_GAIN = 2000; // ~+66 dB
const decodedClips = new Map(); // url -> Promise<AudioBuffer>

function decodeClip(url) {
    if (!decodedClips.has(url)) {
        const p = fetch(url)
            .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
            .then(buf => new Promise((resolve, reject) => audioCtx.decodeAudioData(buf, resolve, reject)));
        p.catch(() => decodedClips.delete(url));
        decodedClips.set(url, p);
    }
    return decodedClips.get(url);
}

// Play [start, end] seconds of a soundscape, normalised. Returns a handle with pause().
// onDone fires once when playback finishes, fails, or is stopped.
function playClip(url, start, end, onDone) {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();

    let stopped = false, node = null, finished = false;
    const finish = () => { if (!finished) { finished = true; onDone && onDone(); } };
    const handle = {
        pause() { stopped = true; if (node) { try { node.stop(); } catch (_) {} } finish(); }
    };

    decodeClip(url).then(buffer => {
        if (stopped) return;
        const sr = buffer.sampleRate;
        const s0 = Math.max(0, Math.floor(start * sr));
        const s1 = Math.min(buffer.length, Math.ceil(end * sr));
        let peak = 0;
        for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
            const data = buffer.getChannelData(ch);
            for (let i = s0; i < s1; i++) { const v = Math.abs(data[i]); if (v > peak) peak = v; }
        }
        const gain = peak > 0 ? Math.min(AUDIO_TARGET_PEAK / peak, AUDIO_MAX_GAIN) : 1;

        node = audioCtx.createBufferSource();
        node.buffer = buffer;
        const gainNode = audioCtx.createGain();
        gainNode.gain.value = gain;
        // Limiter as a safety net against clipping
        const limiter = audioCtx.createDynamicsCompressor();
        limiter.threshold.value = -3;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.1;
        node.connect(gainNode).connect(limiter).connect(audioCtx.destination);
        node.onended = finish;
        node.start(0, start, Math.max(0.1, end - start));
    }).catch(err => { console.warn('Audio playback failed:', err); finish(); });

    return handle;
}

function formatDate(dateStr) {
    if (!dateStr) return 'Unknown';
    const d = new Date(dateStr + 'T00:00:00');
    return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatWeek(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
}

// ─── Project Filter ───
function populateProjectFilter() {
    const projects = [...new Set(STATION_REGISTER.map(s => s.project).filter(Boolean))];
    projects.sort();
    projects.forEach(project => {
        const option = document.createElement('option');
        option.value = project;
        option.textContent = project;
        projectFilter.appendChild(option);
    });
}

// ─── View Toggle ───
const allViewBtns = [statusViewBtn, dataViewBtn, reviewViewBtn, review2ViewBtn, analysisViewBtn];
const allViews = { status: statusView, data: dataView, review: reviewView, review2: review2View, analysis: analysisView };

// Keep the view, project, species and site in the address, so reloading the page comes back to them
const viewNames = { status: 'status', data: 'data', review2: 'review', analysis: 'analysis' };
function rememberPlace() {
    const place = new URLSearchParams();
    place.set('view', viewNames[currentView] || 'status');
    if (projectFilter.value !== 'all') place.set('project', projectFilter.value);
    if (currentView === 'review2') Object.entries(review2.place()).forEach(([k, v]) => { if (v) place.set(k, v); });
    history.replaceState(null, '', '#' + place);
}

function setView(view) {
    currentView = view;
    rememberPlace();
    if (view !== 'review2') review2.hide();

    // Hide all views
    Object.values(allViews).forEach(v => v.classList.add('hidden'));
    // Deactivate all buttons
    allViewBtns.forEach(btn => {
        btn.classList.remove('bg-teal-600', 'text-white');
        btn.classList.add('bg-white', 'text-slate-600', 'hover:bg-slate-50');
    });

    // Show data-view-only controls only in data view
    const showDataControls = view === 'data';
    sortControl.classList.toggle('hidden', !showDataControls);
    sortControl.classList.toggle('flex', showDataControls);
    misidControl.classList.toggle('hidden', !showDataControls);
    misidControl.classList.toggle('flex', showDataControls);

    // Activate selected view
    allViews[view].classList.remove('hidden');
    const activeBtn = { status: statusViewBtn, data: dataViewBtn, review: reviewViewBtn, review2: review2ViewBtn, analysis: analysisViewBtn }[view];
    activeBtn.classList.add('bg-teal-600', 'text-white');
    activeBtn.classList.remove('bg-white', 'text-slate-600', 'hover:bg-slate-50');

    if (view === 'data') {
        if (!speciesDataLoaded) loadSpeciesData();
        else displayCards(projectFilter.value);
    } else if (view === 'review') {
        loadReviews();
    } else if (view === 'review2') {
        if (currentAudio) { currentAudio.pause(); currentAudio = null; }
        review2.show();
    } else if (view === 'analysis') {
        loadAnalysisView();
    }
}

statusViewBtn.addEventListener('click', () => setView('status'));
dataViewBtn.addEventListener('click', () => setView('data'));
reviewViewBtn.addEventListener('click', () => setView('review'));
review2ViewBtn.addEventListener('click', () => setView('review2'));
analysisViewBtn.addEventListener('click', () => setView('analysis'));

// ─── Status View (existing) ───
async function fetchStationData(station) {
    const query = `
        query CheckStatus($stationId: ID!, $arrParam: [ID!]!, $period: InputDuration) {
            station(id: $stationId) {
                latestDetectionAt
                sensors {
                    system {
                        timestamp
                    }
                }
            }
            dailyDetectionCounts(stationIds: $arrParam, period: $period) {
                date
                total
            }
        }
    `;
    const variables = {
        stationId: String(station.id),
        arrParam: [String(station.id)],
        period: { count: 7, unit: "day" }
    };
    try {
        const res = await fetch(GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ query, variables })
        });
        const json = await res.json();
        let isLive = false;
        let daysActive = 0;
        if (!json.errors && json.data.station?.sensors?.system) {
            const lastHeartbeat = json.data.station.sensors.system.timestamp;
            if (lastHeartbeat) {
                const differenceInHours = (new Date() - new Date(lastHeartbeat)) / (1000 * 60 * 60);
                if (differenceInHours <= 2) isLive = true;
            }
        }
        if (!json.errors && json.data.dailyDetectionCounts) {
            // A 7-day period touches 8 dates, so count only the latest 7. BirdWeather's dates are in UTC.
            const firstDay = new Date(Date.now() - 6 * 86400000).toISOString().split('T')[0];
            for (const day of json.data.dailyDetectionCounts) {
                if (day.total > 0 && day.date >= firstDay) daysActive++;
            }
        }
        // Last check-in, or last detection if that was later
        const seen = [json.data?.station?.sensors?.system?.timestamp, json.data?.station?.latestDetectionAt]
            .filter(Boolean).map(t => new Date(t).getTime());
        return { isLive, daysActive, lastOnline: seen.length ? Math.max(...seen) : null };
    } catch (err) {
        console.error(`Error for ${station.id}:`, err);
        return { isLive: false, daysActive: 0 };
    }
}

// "Last online 28 Oct 2026 / 61 days ago", in Victorian time wherever the page is opened
function lastOnlineTag(time) {
    if (!time) return '';
    const inVic = (t, options) => new Date(t).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', ...options });
    const dayNumber = t => Date.parse(new Date(t).toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' })) / 86400000;
    const days = dayNumber(Date.now()) - dayNumber(time);
    const ago = days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
    const full = inVic(time, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `<div class="mt-1.5 text-xs text-slate-500 whitespace-nowrap" title="${full}">Last online <span class="font-semibold text-slate-700">${inVic(time, { day: 'numeric', month: 'short', year: 'numeric' })}</span><br>${ago}</div>`;
}

function displayTable(filterProject) {
    tbody.innerHTML = '';
    STATION_REGISTER.forEach((station, index) => {
        if (filterProject !== 'all' && station.project !== filterProject) return;
        const data = cachedStationData[index];
        if (!data) return;

        const statusBadge = data.isLive
            ? `<span class="inline-flex items-center px-3 py-1 rounded-full text-sm font-semibold bg-green-50 text-green-800 border border-green-200 shadow-sm"><span class="w-2 h-2 rounded-full bg-green-500 mr-2 animate-pulse"></span>Live</span>`
            : `<span class="inline-flex items-center px-3 py-1 rounded-full text-sm font-semibold bg-red-50 text-red-800 border border-red-200 shadow-sm"><span class="w-2 h-2 rounded-full bg-red-500 mr-2"></span>Offline</span>`;

        let activityColor = "bg-red-50 text-red-800 border-red-200";
        if (data.daysActive >= 5) activityColor = "bg-green-50 text-green-800 border-green-200";
        else if (data.daysActive >= 3) activityColor = "bg-yellow-50 text-yellow-800 border-yellow-200";
        else if (data.daysActive > 0) activityColor = "bg-orange-50 text-orange-800 border-orange-200";

        const activityBadge = `<span class="inline-block px-3 py-1 rounded-md text-sm font-semibold border ${activityColor} shadow-sm">${data.daysActive} / 7 Days</span>`;

        const tr = document.createElement('tr');
        tr.className = "hover:bg-slate-50 transition-colors duration-150";
        tr.innerHTML = `
            <td class="py-4 px-6 font-bold text-teal-800 whitespace-nowrap">${station.name}</td>
            <td class="py-4 px-6 text-center">${statusBadge}${data.isLive ? '' : lastOnlineTag(data.lastOnline)}</td>
            <td class="py-4 px-6 text-center">${activityBadge}</td>
            <td class="py-4 px-6 text-slate-700">${station.project}</td>
            <td class="py-4 px-6 text-slate-600">${station.site || '<span class="italic text-slate-400">Unassigned</span>'}</td>
        `;
        tbody.appendChild(tr);
    });
    if (tbody.children.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="py-12 text-center text-slate-400 italic">No PUCs found for this project.</td></tr>`;
    }
}

async function renderTable() {
    cachedStationData = await Promise.all(STATION_REGISTER.map(s => fetchStationData(s)));
    displayTable(projectFilter.value);
}

// ─── Data View ───
async function fetchSpeciesData(station) {
    const today = new Date().toISOString().split('T')[0];
    let period;
    if (station.installed) {
        period = { from: station.installed, to: today };
    } else {
        period = { count: 3, unit: "month" };
    }

    const query = `
        query TopSpecies($stationIds: [ID!]!, $period: InputDuration, $limit: Int) {
            topSpecies(stationIds: $stationIds, period: $period, limit: $limit) {
                species {
                    id
                    commonName
                    scientificName
                }
                count
            }
        }
    `;
    const variables = {
        stationIds: [String(station.id)],
        period,
        limit: 200
    };
    try {
        const res = await fetch(GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ query, variables })
        });
        const json = await res.json();
        if (!json.errors && json.data.topSpecies) {
            return json.data.topSpecies;
        }
        return [];
    } catch (err) {
        console.error(`Species error for ${station.id}:`, err);
        return [];
    }
}

// Fetch recent detections with audio for a species at a station
async function fetchDetections(stationId, speciesId, installedDate) {
    const today = new Date().toISOString().split('T')[0];
    const period = installedDate ? { from: installedDate, to: today } : { count: 3, unit: "month" };
    const query = `
        query Detections($stationIds: [ID!]!, $speciesId: ID!, $period: InputDuration) {
            detections(stationIds: $stationIds, speciesId: $speciesId, period: $period, first: 10, validSoundscape: true) {
                edges {
                    node {
                        id
                        timestamp
                        confidence
                        score
                        soundscape {
                            url
                            duration
                            startTime
                            endTime
                        }
                    }
                }
            }
        }
    `;
    try {
        const res = await fetch(GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, variables: { stationIds: [String(stationId)], speciesId: String(speciesId), period } })
        });
        const json = await res.json();
        if (!json.errors && json.data.detections) {
            return json.data.detections.edges.map(e => e.node);
        }
    } catch (err) {
        console.error(`Detections error:`, err);
    }
    return [];
}

// Find the newest species added by comparing topSpecies across time windows
async function fetchNewestSpecies(station, fullSpeciesList) {
    if (!station.installed || fullSpeciesList.length === 0) return null;

    const today = new Date().toISOString().split('T')[0];

    // Apply misID filter if enabled
    const filteredFull = filterMisids(fullSpeciesList);
    if (filteredFull.length === 0) return null;

    const windows = [7, 14, 28, 56];
    const labels = ['this week', 'in last 2 weeks', 'in last month', 'in last 2 months'];

    const query = `
        query TopSpecies($stationIds: [ID!]!, $period: InputDuration, $limit: Int) {
            topSpecies(stationIds: $stationIds, period: $period, limit: $limit) {
                species { commonName }
                count
            }
        }
    `;

    for (let i = 0; i < windows.length; i++) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - windows[i]);
        const cutoffStr = cutoff.toISOString().split('T')[0];

        if (cutoffStr <= station.installed) {
            return { name: null, label: 'all detected early on' };
        }

        try {
            const res = await fetch(GRAPHQL_ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                body: JSON.stringify({
                    query,
                    variables: {
                        stationIds: [String(station.id)],
                        period: { from: station.installed, to: cutoffStr },
                        limit: 200
                    }
                })
            });
            const json = await res.json();
            if (!json.errors && json.data.topSpecies) {
                const shorterNames = new Set(json.data.topSpecies.map(s => s.species.commonName));
                const newSpecies = filteredFull.filter(s => !shorterNames.has(s.species.commonName));

                if (newSpecies.length > 0) {
                    newSpecies.sort((a, b) => a.count - b.count);
                    return {
                        name: newSpecies[0].species.commonName,
                        count: newSpecies[0].count,
                        total: newSpecies.length,
                        label: labels[i]
                    };
                }
            }
        } catch (err) {
            console.error(`Newest species error for ${station.id}:`, err);
        }
    }
    return { name: null, label: 'all detected early on' };
}

// ─── Species Timeline (weekly resolution) ───
async function fetchSpeciesTimeline(station, fullSpeciesList) {
    if (!station.installed || fullSpeciesList.length === 0) return [];

    const today = new Date();
    const installDate = new Date(station.installed + 'T00:00:00');

    // Build weekly cumulative intervals from install date to today
    const weeks = [];
    const cursor = new Date(installDate);
    while (cursor < today) {
        const weekEnd = new Date(cursor);
        weekEnd.setDate(weekEnd.getDate() + 7);
        if (weekEnd > today) weekEnd.setTime(today.getTime());
        weeks.push({
            from: station.installed,
            to: weekEnd.toISOString().split('T')[0],
            label: formatWeek(cursor.toISOString().split('T')[0])
        });
        cursor.setDate(cursor.getDate() + 7);
    }

    const query = `
        query TopSpecies($stationIds: [ID!]!, $period: InputDuration, $limit: Int) {
            topSpecies(stationIds: $stationIds, period: $period, limit: $limit) {
                species { id commonName scientificName }
                count
            }
        }
    `;

    // Fetch cumulative species lists in batches
    const cumulativeResults = [];
    const batchSize = 4;
    for (let i = 0; i < weeks.length; i += batchSize) {
        const batch = weeks.slice(i, i + batchSize).map(async (week) => {
            try {
                const res = await fetch(GRAPHQL_ENDPOINT, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        query,
                        variables: {
                            stationIds: [String(station.id)],
                            period: { from: week.from, to: week.to },
                            limit: 200
                        }
                    })
                });
                const json = await res.json();
                if (!json.errors && json.data.topSpecies) {
                    return { week: week.label, to: week.to, species: json.data.topSpecies };
                }
            } catch (err) {
                console.error(`Timeline error for ${station.id}:`, err);
            }
            return { week: week.label, to: week.to, species: [] };
        });
        const results = await Promise.all(batch);
        cumulativeResults.push(...results);
    }

    // Diff successive cumulative lists to find when each species first appeared
    const seen = new Set();
    const timeline = [];

    const hidingMisids = misidToggle.checked;
    for (const result of cumulativeResults) {
        for (const entry of result.species) {
            const name = entry.species.commonName;
            if (hidingMisids && isMisid(name)) continue;
            if (!seen.has(name)) {
                seen.add(name);
                const fullEntry = fullSpeciesList.find(s => s.species.commonName === name);
                timeline.push({
                    speciesId: entry.species.id,
                    commonName: name,
                    scientificName: entry.species.scientificName,
                    firstWeek: result.week,
                    firstTo: result.to,
                    count: fullEntry ? fullEntry.count : entry.count
                });
            }
        }
    }

    // Reverse so newest first
    timeline.reverse();
    return timeline;
}

// ─── Timeline Modal ───
function openTimelineModal(station, stationIndex) {
    timelineModal.classList.remove('hidden');
    document.body.classList.add('overflow-hidden');
    timelineTitle.textContent = `${station.name} — Detection Timeline`;
    timelineSubtitle.textContent = `${station.site || station.project} · Installed ${formatDate(station.installed)}`;
    timelineContent.innerHTML = `<div class="text-center text-slate-500 py-8"><span class="animate-pulse">Loading detection timeline (weekly resolution)...</span></div>`;

    const speciesList = cachedSpeciesData[stationIndex] || [];
    const filtered = filterMisids(speciesList);

    currentTimelineData = { station, timeline: [] };

    fetchSpeciesTimeline(station, filtered).then(timeline => {
        currentTimelineData.timeline = timeline;

        if (timeline.length === 0) {
            timelineContent.innerHTML = `<p class="text-slate-400 italic text-center py-8">No species data available.</p>`;
            return;
        }

        const hidingMisids = misidToggle.checked;
        let html = `<p class="text-xs text-slate-400 mb-4">${timeline.length} species detected, newest first${hidingMisids ? ' (misIDs hidden)' : ''}. Click a species to load recent calls.</p>`;
        html += `<div class="space-y-0">`;

        let lastWeek = null;
        for (const entry of timeline) {
            if (entry.firstWeek !== lastWeek) {
                lastWeek = entry.firstWeek;
                html += `<div class="pt-3 pb-1 flex items-center gap-2">
                    <span class="text-xs font-semibold text-teal-600 uppercase tracking-wider whitespace-nowrap">Week of ${entry.firstWeek}</span>
                    <div class="flex-1 border-t border-slate-200"></div>
                </div>`;
            }

            html += `
                <div class="species-row">
                    <div class="flex items-center gap-1">
                    <button class="species-expand-btn flex-1 min-w-0 flex items-center justify-between py-2 px-3 rounded-lg hover:bg-teal-50 transition-colors text-left"
                            data-species-id="${entry.speciesId}" data-species-name="${entry.commonName}" data-station-id="${station.id}" data-installed="${station.installed || ''}">
                        <div class="flex-1 min-w-0">
                            <span class="text-slate-800 font-medium">${entry.commonName}</span>
                            ${(t => t ? threatBadge(t) : '')(threatInfo(entry.commonName, entry.scientificName))}
                            <span class="text-slate-400 text-xs ml-2 italic">${entry.scientificName}</span>
                        </div>
                        <div class="flex items-center gap-2 ml-3 flex-shrink-0">
                            <span class="text-slate-500 text-sm font-mono">${entry.count.toLocaleString()}</span>
                            <svg class="expand-chevron h-4 w-4 text-slate-300 transition-transform" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
                            </svg>
                        </div>
                    </button>
                    <button class="species-tag-btn flex-shrink-0 px-2 py-1 rounded-lg text-xs font-semibold border ${tagBtnClass(review2.isTagged(entry.speciesId))}"
                            data-species-id="${entry.speciesId}" title="Review this species at every PUC that heard it">${review2.isTagged(entry.speciesId) ? 'Open review' : 'Tag species'}</button>
                    </div>
                    <div class="species-detections hidden pl-3 pr-3 pb-2"></div>
                </div>
            `;
        }
        html += `</div>`;
        timelineContent.innerHTML = html;

        // Tag a whole species for Review2, or jump to its review if already tagged
        timelineContent.querySelectorAll('.species-tag-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const entry = timeline.find(t => String(t.speciesId) === btn.dataset.speciesId);
                if (review2.isTagged(entry.speciesId)) {
                    closeTimelineModal();
                    setView('review2');
                    review2.open(entry.speciesId);
                    return;
                }
                const paint = (label, tagged) => {
                    btn.textContent = label;
                    btn.className = `species-tag-btn flex-shrink-0 px-2 py-1 rounded-lg text-xs font-semibold border ${tagBtnClass(tagged)}`;
                };
                // Without the sheet we can't tell whether it is already tagged
                if (reviewsFailed) await fetchReviews();
                if (reviewsFailed) { paint('Not saved. Retry', false); return; }
                btn.disabled = true;
                paint('Saving…', true);
                const ok = await review2.tag({ id: entry.speciesId, commonName: entry.commonName, scientificName: entry.scientificName });
                btn.disabled = false;
                paint(ok ? 'Open review' : 'Not saved. Open review', true);
            });
        });

        // Attach expand handlers
        timelineContent.querySelectorAll('.species-expand-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const detDiv = btn.closest('.species-row').querySelector('.species-detections');
                const chevron = btn.querySelector('.expand-chevron');

                // Toggle
                if (!detDiv.classList.contains('hidden')) {
                    detDiv.classList.add('hidden');
                    chevron.classList.remove('rotate-180');
                    // Stop any playing audio
                    if (currentAudio) { currentAudio.pause(); currentAudio = null; }
                    return;
                }

                // Collapse other open rows
                timelineContent.querySelectorAll('.species-detections').forEach(d => d.classList.add('hidden'));
                timelineContent.querySelectorAll('.expand-chevron').forEach(c => c.classList.remove('rotate-180'));
                if (currentAudio) { currentAudio.pause(); currentAudio = null; }

                chevron.classList.add('rotate-180');
                detDiv.classList.remove('hidden');
                detDiv.innerHTML = '<p class="text-slate-400 text-xs py-2 animate-pulse">Loading recent calls...</p>';

                const speciesId = btn.dataset.speciesId;
                const stationId = btn.dataset.stationId;
                const installed = btn.dataset.installed;
                const speciesName = btn.dataset.speciesName;
                const detections = await fetchDetections(stationId, speciesId, installed || null);

                if (detections.length === 0) {
                    detDiv.innerHTML = '<p class="text-slate-400 text-xs py-2 italic">No recordings with audio found.</p>';
                    return;
                }

                let detHtml = `<div class="border-l-2 border-teal-200 ml-2 pl-3 space-y-2 mt-1">`;
                detections.forEach((det, i) => {
                    const scoreColor = det.score >= 7 ? 'text-green-600' : det.score >= 5 ? 'text-amber-600' : 'text-red-500';
                    const confPct = Math.round(det.confidence * 100);
                    detHtml += `
                        <div class="flex items-center gap-2 py-1">
                            <button class="play-btn flex-shrink-0 w-8 h-8 rounded-full bg-teal-600 hover:bg-teal-700 text-white flex items-center justify-center transition-colors shadow-sm"
                                    data-audio-url="${det.soundscape?.url || ''}" data-start="${det.soundscape?.startTime || 0}" data-end="${det.soundscape?.endTime || 3}" data-idx="${i}">
                                <svg class="play-icon h-4 w-4 ml-0.5" xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 24 24">
                                    <path d="M8 5v14l11-7z"/>
                                </svg>
                            </button>
                            <div class="flex-1 min-w-0">
                                <span class="text-slate-600 text-xs">${formatTime(det.timestamp)}</span>
                                <div class="flex gap-2 text-xs">
                                    <span class="${scoreColor} font-semibold">Score ${det.score.toFixed(1)}</span>
                                    <span class="text-slate-400">${confPct}% conf</span>
                                </div>
                            </div>
                            <button class="flag-btn flex-shrink-0 w-7 h-7 rounded-full hover:bg-amber-50 text-slate-300 hover:text-amber-500 flex items-center justify-center transition-colors"
                                    data-det-json='${JSON.stringify({ id: det.id, timestamp: det.timestamp, score: det.score, confidence: det.confidence, soundscape: det.soundscape }).replace(/'/g, "&#39;")}'
                                    data-species-name="${speciesName}" data-species-id="${speciesId}" data-station-id="${stationId}" data-station-name="${STATION_REGISTER.find(s => String(s.id) === String(stationId))?.name || ''}"
                                    title="Flag for review">
                                <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 21v-4m0 0V5a2 2 0 012-2h6.5l1 1H21l-3 6 3 6h-8.5l-1-1H5a2 2 0 00-2 2zm9-13.5V9" />
                                </svg>
                            </button>
                        </div>
                    `;
                });
                detHtml += `</div>`;
                detDiv.innerHTML = detHtml;

                // Attach play handlers
                detDiv.querySelectorAll('.play-btn').forEach(playBtn => {
                    playBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const url = playBtn.dataset.audioUrl;
                        const start = parseFloat(playBtn.dataset.start);
                        const end = parseFloat(playBtn.dataset.end);
                        if (!url) return;

                        // Stop previous
                        if (currentAudio) {
                            currentAudio.pause();
                            // Reset previous button icon
                            document.querySelectorAll('.play-btn .play-icon').forEach(icon => {
                                icon.innerHTML = '<path d="M8 5v14l11-7z"/>';
                            });
                        }

                        const icon = playBtn.querySelector('.play-icon');
                        icon.innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
                        const clip = playClip(url, start, end, () => {
                            icon.innerHTML = '<path d="M8 5v14l11-7z"/>';
                            if (currentAudio === clip) currentAudio = null;
                        });
                        currentAudio = clip;
                    });
                });

                // Attach flag handlers
                detDiv.querySelectorAll('.flag-btn').forEach(flagBtn => {
                    flagBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        const det = JSON.parse(flagBtn.dataset.detJson);
                        const specName = flagBtn.dataset.speciesName;
                        const specId = flagBtn.dataset.speciesId;
                        const statId = flagBtn.dataset.stationId;
                        const statName = flagBtn.dataset.stationName;

                        flagBtn.innerHTML = '<svg class="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path></svg>';
                        const ok = await flagDetection(det, specName, specId, statName, statId);
                        if (ok) {
                            flagBtn.classList.add('text-amber-500');
                            flagBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="currentColor" viewBox="0 0 24 24"><path d="M3 21v-4m0 0V5a2 2 0 012-2h6.5l1 1H21l-3 6 3 6h-8.5l-1-1H5a2 2 0 00-2 2zm9-13.5V9" /></svg>';
                            flagBtn.title = 'Flagged for review';
                            flagBtn.disabled = true;
                        } else {
                            flagBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 21v-4m0 0V5a2 2 0 012-2h6.5l1 1H21l-3 6 3 6h-8.5l-1-1H5a2 2 0 00-2 2zm9-13.5V9" /></svg>';
                            alert('Failed to flag detection');
                        }
                    });
                });
            });
        });
    });
}

function tagBtnClass(tagged) {
    return tagged ? 'bg-amber-50 text-amber-800 border-amber-300' : 'bg-white text-slate-500 border-slate-200 hover:bg-slate-50';
}

function closeTimelineModal() {
    timelineModal.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
    if (currentAudio) { currentAudio.pause(); currentAudio = null; }
}

timelineClose.addEventListener('click', closeTimelineModal);
timelineBackdrop.addEventListener('click', closeTimelineModal);
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !timelineModal.classList.contains('hidden')) {
        closeTimelineModal();
    }
});

// ─── Print Summary View ───
function openPrintSummary() {
    const { station, timeline } = currentTimelineData;
    if (!station || timeline.length === 0) return;

    const hidingMisids = misidToggle.checked;
    const stationLabel = station.name;
    const siteLabel = station.site || station.project;
    const installLabel = formatDate(station.installed);

    // Sort by detection count (most frequent first)
    const sorted = [...timeline].sort((a, b) => b.count - a.count);
    const totalSpecies = sorted.length;
    const totalDetections = sorted.reduce((sum, s) => sum + s.count, 0);

    // Build species JSON for the page to use when fetching iNat photos
    const speciesJson = JSON.stringify(sorted.map(e => ({
        commonName: e.commonName,
        scientificName: e.scientificName,
        count: e.count
    })));

    // Build the card grid HTML
    const cardsHtml = sorted.map((sp, i) => { const t = threatInfo(sp.commonName, sp.scientificName); return `
        <div class="card${t ? ' threatened' : ''}">
            <div class="rank">${i + 1}</div>
            <div class="photo-container" id="photo-${sp.commonName.replace(/[^a-zA-Z0-9]/g, '_')}">
                <div class="photo-placeholder">Loading...</div>
            </div>
            <div class="card-body">
                <div class="species-name">${sp.commonName}</div>
                <div class="scientific-name">${sp.scientificName}</div>
                <div class="detection-count">${sp.count.toLocaleString()} detections</div>
                ${t ? `<div class="threat-label">${statusText(t)}</div>` : ''}
            </div>
        </div>
    `; }).join('');

    const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${stationLabel} — Species Summary</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Amatic+SC:wght@400;700&family=Open+Sans:wght@400;600;700&display=swap" rel="stylesheet">
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: 'Open Sans', sans-serif;
            color: #1e293b;
            background: #fff;
            padding: 24px 32px;
            max-width: 1000px;
            margin: 0 auto;
        }
        .header {
            text-align: center;
            margin-bottom: 28px;
            padding-bottom: 20px;
            border-bottom: 3px solid #0d9488;
        }
        .header h1 {
            font-family: 'Amatic SC', cursive;
            font-size: 48px;
            font-weight: 700;
            color: #115e59;
            line-height: 1.1;
        }
        .header .subtitle {
            font-size: 16px;
            color: #64748b;
            margin-top: 6px;
        }
        .header .station-info {
            margin-top: 12px;
            display: flex;
            justify-content: center;
            gap: 24px;
            flex-wrap: wrap;
        }
        .header .info-item {
            font-size: 13px;
            color: #475569;
        }
        .header .info-item strong {
            color: #0d9488;
        }
        .summary-bar {
            display: flex;
            justify-content: center;
            gap: 32px;
            margin-bottom: 24px;
            font-size: 14px;
            color: #475569;
        }
        .summary-bar span strong {
            color: #115e59;
            font-weight: 700;
        }
        .species-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
            gap: 12px;
        }
        .card {
            border: 1px solid #e2e8f0;
            border-radius: 8px;
            overflow: hidden;
            background: #fff;
            break-inside: avoid;
            position: relative;
        }
        .rank {
            position: absolute;
            top: 6px;
            left: 6px;
            background: rgba(13, 148, 136, 0.85);
            color: #fff;
            font-size: 11px;
            font-weight: 700;
            width: 24px;
            height: 24px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 1;
        }
        .photo-container {
            width: 100%;
            aspect-ratio: 1;
            background: #f1f5f9;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .photo-container img {
            width: 100%;
            height: 100%;
            object-fit: cover;
        }
        .photo-placeholder {
            color: #94a3b8;
            font-size: 11px;
        }
        .photo-credit {
            font-size: 8px;
            color: #94a3b8;
            text-align: right;
            padding: 1px 4px;
            background: #f8fafc;
        }
        .card-body {
            padding: 8px 10px;
        }
        .species-name {
            font-weight: 700;
            font-size: 13px;
            color: #1e293b;
            line-height: 1.2;
        }
        .scientific-name {
            font-style: italic;
            font-size: 11px;
            color: #94a3b8;
            margin-top: 1px;
        }
        .detection-count {
            font-size: 11px;
            color: #64748b;
            margin-top: 4px;
            font-weight: 600;
        }
        .card.threatened { border: 2px solid #dc2626; }
        .threat-label {
            margin-top: 4px;
            font-size: 10px;
            font-weight: 700;
            color: #b91c1c;
            text-transform: uppercase;
            letter-spacing: 0.02em;
        }
        .footer {
            margin-top: 32px;
            padding-top: 16px;
            border-top: 1px solid #e2e8f0;
            text-align: center;
            font-size: 11px;
            color: #94a3b8;
        }
        .footer a { color: #94a3b8; }
        .no-print { margin: 16px auto; text-align: center; }
        .no-print button {
            background: #0d9488;
            color: #fff;
            font-weight: 700;
            border: none;
            padding: 10px 24px;
            border-radius: 8px;
            cursor: pointer;
            font-size: 14px;
        }
        .no-print button:hover { background: #115e59; }

        @media print {
            body { padding: 12px 16px; }
            .no-print { display: none; }
            .header h1 { font-size: 36px; }
            .species-grid { grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 8px; }
            .card { border-color: #cbd5e1; }
            .card.threatened { border-color: #dc2626; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
    </style>
</head>
<body>
    <div class="header">
        <h1>Project Platypus — BirdPuc Network</h1>
        <p class="subtitle">Bird Species Detected at This Site</p>
        <div class="station-info">
            <span class="info-item"><strong>Station:</strong> ${stationLabel}</span>
            <span class="info-item"><strong>Site:</strong> ${siteLabel}</span>
            <span class="info-item"><strong>Installed:</strong> ${installLabel}</span>
        </div>
    </div>

    <div class="summary-bar">
        <span><strong>${totalSpecies}</strong> species detected</span>
        <span><strong>${totalDetections.toLocaleString()}</strong> total detections</span>
        <span>Ranked by frequency${hidingMisids ? ' · misIDs filtered' : ''}</span>
    </div>

    <div class="no-print">
        <button onclick="window.print()">Print this page</button>
    </div>

    <div class="species-grid">
        ${cardsHtml}
    </div>

    <div class="footer">
        Generated ${new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })}.
        Bird photos from <a href="https://www.inaturalist.org" target="_blank">iNaturalist</a> (Creative Commons).
        Acoustic monitoring by <a href="https://app.birdweather.com" target="_blank">BirdWeather</a> / BirdNET.
    </div>

    <script>
    const speciesData = ${speciesJson};

    async function loadPhotos() {
        for (let i = 0; i < speciesData.length; i += 4) {
            const batch = speciesData.slice(i, i + 4);
            await Promise.all(batch.map(async (sp) => {
                const containerId = 'photo-' + sp.commonName.replace(/[^a-zA-Z0-9]/g, '_');
                const container = document.getElementById(containerId);
                if (!container) return;

                try {
                    const res = await fetch('https://api.inaturalist.org/v1/taxa?q=' + encodeURIComponent(sp.commonName) + '&per_page=1&locale=en');
                    const json = await res.json();
                    if (json.results && json.results.length > 0 && json.results[0].default_photo) {
                        const photo = json.results[0].default_photo;
                        const imgUrl = photo.medium_url || photo.square_url || photo.url;
                        const attribution = photo.attribution || '';
                        if (imgUrl) {
                            container.innerHTML = '<img src="' + imgUrl + '" alt="' + sp.commonName + '" loading="lazy">';
                            const creditDiv = document.createElement('div');
                            creditDiv.className = 'photo-credit';
                            creditDiv.textContent = attribution.length > 60 ? attribution.substring(0, 57) + '...' : attribution;
                            container.parentElement.insertBefore(creditDiv, container.nextSibling);
                        } else {
                            container.innerHTML = '<div class="photo-placeholder">No photo</div>';
                        }
                    } else {
                        container.innerHTML = '<div class="photo-placeholder">No photo</div>';
                    }
                } catch (err) {
                    container.innerHTML = '<div class="photo-placeholder">No photo</div>';
                }
            }));
        }
    }

    loadPhotos();
    </script>
</body>
</html>`;

    const printWindow = window.open('', '_blank');
    if (printWindow) {
        printWindow.document.write(htmlContent);
        printWindow.document.close();
    }
}

timelinePrint.addEventListener('click', openPrintSummary);

// ─── Card Building ───
function buildCard(station, speciesList, newestSpecies, stationIndex) {
    const filtered = filterMisids(speciesList);
    const totalSpecies = filtered.length;
    const top5 = filtered.slice(0, 5);
    const bottom5 = totalSpecies > 5 ? filtered.slice(-5).reverse() : [];

    const card = document.createElement('div');
    card.className = 'bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden flex flex-col';

    let html = `
        <div class="bg-teal-50 px-5 py-4 border-b border-slate-200">
            <h3 class="font-bold text-xl text-teal-800">${station.name}</h3>
            <p class="text-slate-600 text-sm mt-1">${station.project}</p>
        </div>
        <div class="px-5 py-4 flex-1 flex flex-col gap-4">
            <div class="grid grid-cols-2 gap-2 text-sm">
                <div>
                    <span class="text-slate-500">Site</span>
                    <p class="font-medium text-slate-800">${station.site || '<span class="italic text-slate-400">Unassigned</span>'}</p>
                </div>
                <div>
                    <span class="text-slate-500">Installed</span>
                    <p class="font-medium text-slate-800">${formatDate(station.installed)}</p>
                </div>
            </div>

            <div class="bg-teal-50 rounded-lg px-4 py-3 text-center">
                <span class="text-3xl font-bold text-teal-700">${totalSpecies}</span>
                <span class="text-sm text-teal-600 ml-1">species detected</span>
            </div>
    `;

    // Newest species — clickable to open timeline
    if (newestSpecies && newestSpecies.name) {
        html += `
            <button class="timeline-btn bg-amber-50 rounded-lg px-4 py-3 border border-amber-200 text-left hover:bg-amber-100 transition-colors cursor-pointer w-full" data-station-index="${stationIndex}">
                <div class="flex items-center justify-between">
                    <h4 class="text-xs font-semibold text-amber-700 uppercase tracking-wider mb-1">Newest Species Added</h4>
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
                    </svg>
                </div>
                <p class="text-amber-900 font-semibold">${newestSpecies.name}</p>
                <p class="text-amber-600 text-xs mt-1">Detected ${newestSpecies.label} (${newestSpecies.count} detection${newestSpecies.count !== 1 ? 's' : ''}) · Click for full timeline</p>
            </button>
        `;
    } else if (newestSpecies) {
        html += `
            <button class="timeline-btn bg-slate-50 rounded-lg px-4 py-3 border border-slate-200 text-left hover:bg-slate-100 transition-colors cursor-pointer w-full" data-station-index="${stationIndex}">
                <div class="flex items-center justify-between">
                    <h4 class="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1">Newest Species Added</h4>
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
                    </svg>
                </div>
                <p class="text-slate-400 text-sm italic">All species detected early on</p>
                <p class="text-slate-400 text-xs mt-1">Click for full timeline</p>
            </button>
        `;
    } else if (station.installed) {
        html += `
            <button class="timeline-btn bg-slate-50 rounded-lg px-4 py-3 border border-slate-200 text-left hover:bg-slate-100 transition-colors cursor-pointer w-full" data-station-index="${stationIndex}">
                <div class="flex items-center justify-between">
                    <h4 class="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1">Species Timeline</h4>
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
                    </svg>
                </div>
                <p class="text-slate-400 text-sm animate-pulse">Loading...</p>
            </button>
        `;
    }

    // Species link helper
    function speciesLink(s) {
        const url = birdweatherUrl(s.species.commonName);
        return `
            <a href="${url}" target="_blank" rel="noopener"
               class="flex justify-between items-center text-sm py-1 hover:text-teal-700 transition-colors group">
                <span class="text-slate-800 group-hover:text-teal-700">${s.species.commonName}</span>
                <span class="text-slate-500 font-mono text-xs">${s.count.toLocaleString()}</span>
            </a>
        `;
    }

    const threatened = threatenedIn(speciesList);
    if (threatened.length > 0) {
        html += `
            <button class="timeline-btn bg-red-50 rounded-lg px-4 py-3 border border-red-200 text-left hover:bg-red-100 transition-colors cursor-pointer w-full" data-station-index="${stationIndex}" title="Open the timeline to listen to and review clips">
                <h4 class="text-xs font-semibold text-red-700 uppercase tracking-wider mb-2">Threatened species detected</h4>
                <div class="space-y-1.5">
                    ${threatened.map(s => `
                        <div class="flex items-center justify-between gap-2 text-sm">
                            <span class="min-w-0"><span class="text-red-900 font-semibold">${s.species.commonName}</span> ${threatBadge(s.threat)}</span>
                            <span class="flex items-center gap-2 flex-shrink-0">
                                ${reviewMark(reviewState(station.id, s.species.id))}
                                <span class="text-red-800 font-mono text-xs">${s.count.toLocaleString()}</span>
                            </span>
                        </div>`).join('')}
                </div>
            </button>
        `;
    }

    if (top5.length > 0) {
        html += `
            <div>
                <h4 class="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Top 5 Most Common</h4>
                <div class="space-y-0 divide-y divide-slate-100">
                    ${top5.map(s => speciesLink(s)).join('')}
                </div>
            </div>
        `;
    }

    if (bottom5.length > 0) {
        html += `
            <div>
                <h4 class="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">5 Least Common</h4>
                <div class="space-y-0 divide-y divide-slate-100">
                    ${bottom5.map(s => speciesLink(s)).join('')}
                </div>
            </div>
        `;
    }

    if (totalSpecies === 0) {
        html += `<p class="text-slate-400 italic text-sm text-center py-4">No species data available</p>`;
    }

    html += `</div>`;
    card.innerHTML = html;

    // Attach timeline click handler
    card.querySelectorAll('.timeline-btn').forEach(timelineBtn => {
        timelineBtn.addEventListener('click', () => {
            const idx = parseInt(timelineBtn.dataset.stationIndex);
            openTimelineModal(STATION_REGISTER[idx], idx);
        });
    });

    return card;
}

function displayCards(filterProject) {
    dataCards.innerHTML = '';

    let items = STATION_REGISTER.map((station, index) => ({ station, index }));
    if (filterProject !== 'all') {
        items = items.filter(item => item.station.project === filterProject);
    }

    const sortVal = sortSelect.value;
    items.sort((a, b) => {
        if (sortVal === 'name-asc') return a.station.name.localeCompare(b.station.name);
        if (sortVal === 'name-desc') return b.station.name.localeCompare(a.station.name);
        const aCount = filterMisids(cachedSpeciesData[a.index] || []).length;
        const bCount = filterMisids(cachedSpeciesData[b.index] || []).length;
        if (sortVal === 'species-desc') return bCount - aCount;
        if (sortVal === 'species-asc') return aCount - bCount;
        return 0;
    });

    items.forEach(({ station, index }) => {
        const speciesList = cachedSpeciesData[index] || [];
        const newest = cachedNewestSpecies[index] || null;
        dataCards.appendChild(buildCard(station, speciesList, newest, index));
    });

    if (items.length === 0) {
        dataCards.innerHTML = `<div class="col-span-full py-12 text-center text-slate-400 italic">No PUCs found for this project.</div>`;
    }
}

// Species lists + reviews are shared by Status View badges and Data View, so fetch once.
let speciesDataPromise = null;
function ensureSpeciesData() {
    if (!speciesDataPromise) {
        speciesDataPromise = Promise.all([
            Promise.all(STATION_REGISTER.map(s => fetchSpeciesData(s))),
            fetchReviews()
        ]).then(([species]) => {
            cachedSpeciesData = species;
            speciesDataLoaded = true;
        });
    }
    return speciesDataPromise;
}

async function loadSpeciesData() {
    dataCards.innerHTML = `<div class="col-span-full py-12 text-center text-slate-500"><span class="animate-pulse">Loading species data...</span></div>`;
    await ensureSpeciesData();
    cachedNewestSpecies = new Array(STATION_REGISTER.length).fill(null);
    displayCards(projectFilter.value);

    // Fetch newest species in batches
    const batchSize = 6;
    for (let i = 0; i < STATION_REGISTER.length; i += batchSize) {
        const batch = STATION_REGISTER.slice(i, i + batchSize).map((station, j) => {
            const idx = i + j;
            return fetchNewestSpecies(station, cachedSpeciesData[idx]).then(result => {
                cachedNewestSpecies[idx] = result;
            });
        });
        await Promise.all(batch);
    }
    displayCards(projectFilter.value);
}

// ─── Review System ───
let reviewRows = [];        // raw sheet rows, several per clip; see votes.js
let clipCache = null;
const reviewClips = () => clipCache = clipCache || combineReviews(reviewRows);  // one record per clip
let cachedTagRows = [];     // species tags for Review2 live in the same sheet; see review2.js
let reviewsFailed = false;

function getReviewerName() {
    let name = localStorage.getItem('birdpuc-reviewer');
    if (!name) {
        name = prompt('Enter your first and last name (used to track who flagged/reviewed detections):');
        if (name) localStorage.setItem('birdpuc-reviewer', name.trim());
    }
    return name ? name.trim() : 'Anonymous';
}

// stillWanted: lets a background refresh drop its answer if something was saved in the meantime
async function fetchReviews(stillWanted = () => true) {
    try {
        const res = await fetch(REVIEWS_ENDPOINT);
        const data = await res.json();
        const isTag = r => String(r.detectionId).startsWith(TAG_PREFIX);
        if (!stillWanted()) return reviewClips();
        reviewRows = data.filter(r => !isTag(r));
        clipCache = null;
        cachedTagRows = data.filter(isTag);
        reviewsFailed = false;
        return reviewClips();
    } catch (err) {
        console.error('Error fetching reviews:', err);
        reviewsFailed = true;
        return [];
    }
}

async function postReview(body) {
    try {
        const res = await fetch(REVIEWS_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify(body)
        });
        return await res.json();
    } catch (err) {
        console.error('Error posting review:', err);
        return { success: false };
    }
}

async function flagDetection(detection, speciesName, speciesId, stationName, stationId) {
    const reviewer = getReviewerName();
    const body = {
        action: 'flag',
        detectionId: detection.id,
        stationName,
        stationId: String(stationId),
        speciesName,
        speciesId: String(speciesId),
        timestamp: detection.timestamp,
        audioUrl: detection.soundscape?.url || '',
        startTime: detection.soundscape?.startTime || 0,
        endTime: detection.soundscape?.endTime || 3,
        score: detection.score,
        confidence: detection.confidence,
        reviewer
    };
    const result = await postReview(body);
    return result.success;
}

async function submitReview(detectionId, status, correction) {
    const reviewedBy = getReviewerName();
    const body = {
        action: 'review',
        detectionId: String(detectionId),
        status,
        correction: correction || '',
        reviewedBy
    };
    const result = await postReview(body);
    return result.success;
}

// Old Review View, hidden from the menu. It saves one shared answer per clip, so it must be moved
// to per-person answers (votes.js) before it is ever shown again.
async function loadReviews() {
    reviewList.innerHTML = '<div class="py-12 text-center text-slate-500"><span class="animate-pulse">Loading reviews...</span></div>';
    const reviews = await fetchReviews();
    displayReviews(reviews);
}

function displayReviews(reviews) {
    const filterVal = reviewFilter.value;
    let filtered = reviews;
    if (filterVal !== 'all') {
        filtered = reviews.filter(r => r.status === filterVal);
    }

    if (filtered.length === 0) {
        reviewList.innerHTML = `<div class="py-12 text-center text-slate-400 italic">
            ${reviews.length === 0 ? 'No flagged detections yet. Flag a detection from the species timeline in Data View.' : 'No detections match this filter.'}
        </div>`;
        return;
    }

    reviewList.innerHTML = '';
    filtered.forEach(review => {
        const row = document.createElement('div');
        row.className = 'px-6 py-4 flex flex-col sm:flex-row items-start sm:items-center gap-3 hover:bg-slate-50 transition-colors';

        const statusBadge = {
            needs_review: '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-200">Needs Review</span>',
            confirmed: '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-green-50 text-green-700 border border-green-200">Confirmed</span>',
            incorrect: '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-red-50 text-red-700 border border-red-200">Incorrect</span>'
        }[review.status] || '';

        const scoreColor = review.score >= 7 ? 'text-green-600' : review.score >= 5 ? 'text-amber-600' : 'text-red-500';
        const confPct = Math.round((review.confidence || 0) * 100);
        const flaggedDate = review.flaggedAt ? new Date(review.flaggedAt).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : '';

        row.innerHTML = `
            <div class="flex items-center gap-3 flex-shrink-0">
                <button class="review-play-btn flex-shrink-0 w-10 h-10 rounded-full bg-teal-600 hover:bg-teal-700 text-white flex items-center justify-center transition-colors shadow-sm"
                        data-audio-url="${review.audioUrl || ''}" data-start="${review.startTime || 0}" data-end="${review.endTime || 3}">
                    <svg class="play-icon h-5 w-5 ml-0.5" xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 24 24">
                        <path d="M8 5v14l11-7z"/>
                    </svg>
                </button>
            </div>
            <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                    <span class="font-semibold text-slate-800">${review.speciesName || 'Unknown'}</span>
                    ${statusBadge}
                </div>
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 mt-1">
                    <span>${review.stationName || ''}</span>
                    <span class="${scoreColor} font-semibold">Score ${Number(review.score || 0).toFixed(1)}</span>
                    <span>${confPct}% conf</span>
                    <span>Flagged by ${review.reviewer || '?'} ${flaggedDate}</span>
                    ${review.detectionId ? `<a href="https://app.birdweather.com/detections/${encodeURIComponent(review.detectionId)}" target="_blank" rel="noopener"
                        class="text-teal-600 hover:text-teal-800 font-semibold hover:underline whitespace-nowrap" title="Open the original recording on BirdWeather">BirdWeather ↗</a>` : ''}
                </div>
                ${review.correction ? `<p class="text-xs text-slate-600 mt-1 italic">${review.correction}</p>` : ''}
            </div>
            <div class="flex items-center gap-2 flex-shrink-0">
                ${review.status === 'needs_review' ? `
                    <button class="review-confirm-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-green-50 text-green-700 border border-green-200 hover:bg-green-100 transition-colors" data-detection-id="${review.detectionId}">
                        Correct
                    </button>
                    <button class="review-incorrect-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 transition-colors" data-detection-id="${review.detectionId}">
                        Incorrect
                    </button>
                ` : ''}
            </div>
        `;

        reviewList.appendChild(row);
    });

    // Attach play handlers
    reviewList.querySelectorAll('.review-play-btn').forEach(playBtn => {
        playBtn.addEventListener('click', () => {
            const url = playBtn.dataset.audioUrl;
            const start = parseFloat(playBtn.dataset.start);
            const end = parseFloat(playBtn.dataset.end);
            if (!url) return;

            if (currentAudio) {
                currentAudio.pause();
                document.querySelectorAll('.play-icon').forEach(icon => {
                    icon.innerHTML = '<path d="M8 5v14l11-7z"/>';
                });
            }

            const icon = playBtn.querySelector('.play-icon');
            icon.innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
            const clip = playClip(url, start, end, () => {
                icon.innerHTML = '<path d="M8 5v14l11-7z"/>';
                if (currentAudio === clip) currentAudio = null;
            });
            currentAudio = clip;
        });
    });

    // Attach confirm/incorrect handlers
    reviewList.querySelectorAll('.review-confirm-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            btn.textContent = '...';
            btn.disabled = true;
            const ok = await submitReview(btn.dataset.detectionId, 'confirmed', '');
            if (ok) loadReviews();
            else { btn.textContent = 'Correct'; btn.disabled = false; alert('Failed to submit review'); }
        });
    });

    reviewList.querySelectorAll('.review-incorrect-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const correction = prompt('What species do you think this actually is? (optional)');
            if (correction === null) return; // cancelled
            btn.textContent = '...';
            btn.disabled = true;
            const ok = await submitReview(btn.dataset.detectionId, 'incorrect', correction);
            if (ok) loadReviews();
            else { btn.textContent = 'Incorrect'; btn.disabled = false; alert('Failed to submit review'); }
        });
    });
}

reviewFilter.addEventListener('change', () => {
    displayReviews(reviewClips());
});

// ─── Analysis View ──────────────────────────────────────────────────────────
let analysisLoaded = false;
let landcoverData = [];
let landcoverChart = null;
let richnessChart = null;
let shannonChart = null;

const LC_COLORS = {
    native_woody_pct: '#166534',      // dark green
    native_grassland_pct: '#4ade80',  // light green
    improved_pasture_pct: '#fbbf24',  // amber/yellow
    cropping_pct: '#f97316',          // orange
    water_pct: '#3b82f6',             // blue
    built_up_pct: '#6b7280',          // grey
    other_pct: '#c4b5a0',             // tan/khaki — grassland/pasture
};

const LC_LABELS = {
    native_woody_pct: 'Native Woody',
    native_grassland_pct: 'Native Grassland',
    improved_pasture_pct: 'Improved Pasture',
    cropping_pct: 'Cropping',
    water_pct: 'Water',
    built_up_pct: 'Built-up',
    other_pct: 'Grassland / Pasture',
};

// ─── Stats helpers ───
function linearRegression(data) {
    const n = data.length;
    if (n < 2) return { slope: 0, intercept: 0, r2: 0 };
    let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0, sumY2 = 0;
    for (const { x, y } of data) {
        sumX += x; sumY += y; sumXY += x * y; sumX2 += x * x; sumY2 += y * y;
    }
    const denom = n * sumX2 - sumX * sumX;
    if (denom === 0) return { slope: 0, intercept: sumY / n, r2: 0 };
    const slope = (n * sumXY - sumX * sumY) / denom;
    const intercept = (sumY - slope * sumX) / n;
    const ssRes = data.reduce((s, d) => s + (d.y - (slope * d.x + intercept)) ** 2, 0);
    const meanY = sumY / n;
    const ssTot = data.reduce((s, d) => s + (d.y - meanY) ** 2, 0);
    const r2 = ssTot === 0 ? 0 : 1 - ssRes / ssTot;
    return { slope, intercept, r2 };
}

function trendlineDataset(points, color) {
    if (points.length < 2) return null;
    const { slope, intercept, r2 } = linearRegression(points);
    const xs = points.map(p => p.x);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    return {
        type: 'line',
        label: `Trend (R²=${r2.toFixed(3)})`,
        data: [{ x: minX, y: slope * minX + intercept }, { x: maxX, y: slope * maxX + intercept }],
        borderColor: color,
        borderWidth: 2,
        borderDash: [6, 4],
        pointRadius: 0,
        fill: false,
        r2,
    };
}

function shannonDiversity(speciesList) {
    if (!speciesList || speciesList.length === 0) return 0;
    const totalCount = speciesList.reduce((sum, s) => sum + s.count, 0);
    if (totalCount === 0) return 0;
    let H = 0;
    for (const s of speciesList) {
        if (s.count > 0) {
            const p = s.count / totalCount;
            H -= p * Math.log(p);
        }
    }
    return H;
}

function simpsonDiversity(speciesList) {
    // Simpson's 1-D (probability two random individuals are different species)
    if (!speciesList || speciesList.length === 0) return 0;
    const totalCount = speciesList.reduce((sum, s) => sum + s.count, 0);
    if (totalCount <= 1) return 0;
    let D = 0;
    for (const s of speciesList) {
        if (s.count > 0) {
            const p = s.count / totalCount;
            D += p * p;
        }
    }
    return 1 - D;
}

function pielouEvenness(speciesList) {
    // Pielou's J = H' / ln(S), ranges 0-1
    if (!speciesList || speciesList.length <= 1) return 0;
    const H = shannonDiversity(speciesList);
    const S = speciesList.filter(s => s.count > 0).length;
    if (S <= 1) return 0;
    return H / Math.log(S);
}

function rarefiedRichness(speciesList, sampleSize) {
    // Individual-based rarefaction (Hurlbert 1971)
    // E(S_n) = S - sum_i( C(N-Ni, n) / C(N, n) )
    // Uses log-space to avoid overflow with large factorials
    if (!speciesList || speciesList.length === 0) return 0;
    const counts = speciesList.filter(s => s.count > 0).map(s => s.count);
    const N = counts.reduce((a, b) => a + b, 0);
    if (N === 0 || sampleSize > N) return counts.length; // can't rarefy up
    if (sampleSize <= 0) return 0;

    // log of binomial coefficient C(n, k) using Stirling-like log-gamma
    function logBinom(n, k) {
        if (k < 0 || k > n) return -Infinity;
        if (k === 0 || k === n) return 0;
        // Use the sum of logs approach for accuracy
        let result = 0;
        for (let i = 0; i < k; i++) {
            result += Math.log(n - i) - Math.log(i + 1);
        }
        return result;
    }

    const logCNn = logBinom(N, sampleSize);
    let expectedS = 0;
    for (const ni of counts) {
        const logCRemaining = logBinom(N - ni, sampleSize);
        const probAbsent = Math.exp(logCRemaining - logCNn);
        expectedS += (1 - probAbsent);
    }
    return expectedS;
}

function totalDetections(speciesList) {
    if (!speciesList || speciesList.length === 0) return 0;
    return speciesList.reduce((sum, s) => sum + s.count, 0);
}

function stationDaysActive(station) {
    if (!station.installed) return 0;
    const installed = new Date(station.installed);
    const now = new Date();
    return Math.floor((now - installed) / (1000 * 60 * 60 * 24));
}

const MIN_DETECTIONS_DEFAULT = 50;

// ─── Analysis species fetch with custom date range ───
let analysisSpeciesData = null; // separate cache for analysis view
let analysisDateFrom = null;
let analysisDateTo = null;
let currentBufferRadius = 1000;

const BUFFER_RADIUS_LABELS = { 50: '50 m', 500: '500 m', 1000: '1 km', 5000: '5 km' };

function landcoverJsonFilename(radiusM) {
    return radiusM === 1000 ? 'landcover.json' : `landcover_${radiusM}.json`;
}

// Resolved against this script, because the Analysis page's address is /analysis/
const fetchLandcover = file => fetch(new URL(file, import.meta.url));

async function fetchSpeciesForAnalysis(station, dateFrom, dateTo) {
    const period = { from: dateFrom, to: dateTo };
    const query = `
        query TopSpecies($stationIds: [ID!]!, $period: InputDuration, $limit: Int) {
            topSpecies(stationIds: $stationIds, period: $period, limit: $limit) {
                species { id commonName scientificName }
                count
            }
        }
    `;
    const variables = { stationIds: [String(station.id)], period, limit: 200 };
    try {
        const res = await fetch(GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ query, variables })
        });
        const json = await res.json();
        if (!json.errors && json.data.topSpecies) return json.data.topSpecies;
        return [];
    } catch (err) {
        console.error(`Analysis species error for ${station.id}:`, err);
        return [];
    }
}

function getFilteredStationRegister() {
    const proj = projectFilter.value;
    if (!proj) return STATION_REGISTER;
    return STATION_REGISTER.filter(s => s.project === proj);
}

function updateLatestDeployHint() {
    const hintEl = document.getElementById('latest-deploy-hint');
    if (!hintEl) return;
    const filtered = getFilteredStationRegister().filter(s => s.installed);
    if (filtered.length === 0) { hintEl.textContent = ''; return; }
    const latest = filtered.map(s => s.installed).sort().pop();
    hintEl.textContent = `Latest deployment: ${latest}`;
}

function initAnalysisDatePickers() {
    const toEl = document.getElementById('analysis-date-to');
    if (!toEl.value) {
        toEl.value = new Date().toISOString().split('T')[0];
    }
    updateLatestDeployHint();
}

async function loadAnalysisView() {
    if (analysisLoaded) return;

    initAnalysisDatePickers();

    // Load land cover data for current buffer radius
    const radiusM = parseInt(document.getElementById('buffer-radius')?.value || '1000', 10);
    currentBufferRadius = radiusM;
    const lcFile = landcoverJsonFilename(radiusM);
    try {
        const resp = await fetchLandcover(lcFile);
        if (!resp.ok) throw new Error(`${lcFile} not found (${resp.status})`);
        landcoverData = await resp.json();
    } catch (err) {
        document.getElementById('landcover-chart-container').innerHTML =
            `<p class="text-slate-400 italic text-center py-8">Could not load ${lcFile}. Run: <code>python landcover.py --radius ${radiusM}</code></p>`;
        landcoverData = [];
    }

    // Update heading
    const heading = document.getElementById('landcover-heading');
    if (heading) heading.textContent = `Surrounding Land Cover (${BUFFER_RADIUS_LABELS[radiusM]} radius)`;

    // Fetch species data for the selected date range
    const dateFrom = document.getElementById('analysis-date-from').value;
    const dateTo = document.getElementById('analysis-date-to').value;
    const statusEl = document.getElementById('analysis-params-status');
    if (statusEl) statusEl.textContent = 'Fetching bird data from BirdWeather...';

    analysisSpeciesData = await Promise.all(
        STATION_REGISTER.map(s => fetchSpeciesForAnalysis(s, dateFrom, dateTo))
    );
    analysisDateFrom = dateFrom;
    analysisDateTo = dateTo;

    if (statusEl) statusEl.textContent = `Bird data: ${dateFrom} to ${dateTo} · Buffer: ${BUFFER_RADIUS_LABELS[radiusM]}`;

    // Also ensure main species data is loaded (other views need it)
    if (!speciesDataLoaded) {
        cachedSpeciesData = analysisSpeciesData;
        speciesDataLoaded = true;
    }

    renderStationMap();
    refreshAnalysisCharts();
    analysisLoaded = true;
}

// ─── Station Map (Leaflet + ESRI Satellite) ───
let stationMap = null;
let stationMarkerLayer = null;

function ensureMapInitialised() {
    const mapEl = document.getElementById('station-map');
    if (!mapEl) return false;

    if (stationMap) return true; // already initialised

    // Centre on the mean lat/lon of all stations (prefer config overrides)
    const meanLat = landcoverData.reduce((s, d) => {
        const reg = STATION_REGISTER.find(r => r.name === d.name);
        return s + (reg?.latOverride ?? d.lat);
    }, 0) / landcoverData.length;
    const meanLon = landcoverData.reduce((s, d) => {
        const reg = STATION_REGISTER.find(r => r.name === d.name);
        return s + (reg?.lonOverride ?? d.lon);
    }, 0) / landcoverData.length;

    stationMap = L.map(mapEl, { scrollWheelZoom: true }).setView([meanLat, meanLon], 10);

    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        attribution: 'Tiles &copy; Esri',
        maxZoom: 18,
    }).addTo(stationMap);

    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 18,
        opacity: 0.6,
    }).addTo(stationMap);

    stationMarkerLayer = L.layerGroup().addTo(stationMap);
    return true;
}

function renderStationMap() {
    if (!landcoverData || landcoverData.length === 0) return;
    if (!ensureMapInitialised()) return;

    // Clear existing markers
    stationMarkerLayer.clearLayers();

    // Use the same project filter as the charts
    const filtered = getFilteredLandcover();

    const markers = [];
    for (const station of filtered) {
        const reg = STATION_REGISTER.find(s => s.name === station.name);
        const siteName = reg?.site || '';
        const project = reg?.project || '';
        const nativeWoody = station.landcover_1km.native_woody_pct;

        // Use coordinate overrides from config if available (corrects BirdWeather GPS errors)
        const lat = reg?.latOverride ?? station.lat;
        const lon = reg?.lonOverride ?? station.lon;

        const marker = L.circleMarker([lat, lon], {
            radius: 8,
            fillColor: '#f59e0b',
            color: '#fff',
            weight: 2,
            fillOpacity: 0.9,
        });

        marker.bindTooltip(station.name, {
            permanent: false,
            direction: 'top',
            offset: [0, -10],
            className: 'station-tooltip',
        });

        marker.bindPopup(
            `<strong>${station.name}</strong><br>`
            + (siteName ? `${siteName}<br>` : '')
            + (project ? `<em>${project}</em><br>` : '')
            + `Native woody: ${nativeWoody}%<br>`
            + `${lat.toFixed(5)}, ${lon.toFixed(5)}`
        );

        stationMarkerLayer.addLayer(marker);
        markers.push(marker);
    }

    // Fit bounds to visible markers
    if (markers.length > 0) {
        const group = L.featureGroup(markers);
        stationMap.fitBounds(group.getBounds().pad(0.15));
    }
}

function getFilteredLandcover() {
    const selectedProject = projectFilter.value;
    let filtered = landcoverData;
    if (selectedProject !== 'all') {
        const projectStationNames = new Set(
            STATION_REGISTER.filter(s => s.project === selectedProject).map(s => s.name)
        );
        filtered = landcoverData.filter(s => projectStationNames.has(s.name));
    }
    return [...filtered].sort((a, b) => b.landcover_1km.native_woody_pct - a.landcover_1km.native_woody_pct);
}

function refreshAnalysisCharts() {
    if (!landcoverData || landcoverData.length === 0) return;
    const sorted = getFilteredLandcover();
    renderStationMap();
    renderLandcoverChart(sorted);
    renderScatterPlots(sorted);
}

function renderLandcoverChart(sorted) {
    const labels = sorted.map(s => s.name);
    const lcKeys = Object.keys(LC_LABELS);

    const datasets = lcKeys.map(key => ({
        label: LC_LABELS[key],
        data: sorted.map(s => s.landcover_1km[key]),
        backgroundColor: LC_COLORS[key],
        borderWidth: 0,
        borderSkipped: false,
    }));

    // Adjust canvas height based on station count
    const chartContainer = document.getElementById('landcover-chart-container');
    const chartHeight = Math.max(400, sorted.length * 28);
    chartContainer.style.height = chartHeight + 'px';

    if (landcoverChart) landcoverChart.destroy();
    const ctx = document.getElementById('landcover-chart').getContext('2d');
    landcoverChart = new Chart(ctx, {
        type: 'bar',
        data: { labels, datasets },
        options: {
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                x: {
                    stacked: true,
                    max: 100,
                    title: { display: true, text: '% of 1 km buffer area', font: { size: 12 } },
                    ticks: { callback: v => v + '%' },
                    grid: { color: '#f1f5f9' },
                },
                y: {
                    stacked: true,
                    grid: { display: false },
                    ticks: { font: { size: 11, weight: 'bold' } },
                },
            },
            plugins: {
                legend: {
                    position: 'top',
                    labels: { boxWidth: 14, padding: 16, font: { size: 11 } },
                },
                tooltip: {
                    callbacks: {
                        label: ctx => `${ctx.dataset.label}: ${ctx.raw}%`,
                    },
                },
            },
        },
    });
}

let rarefiedChart = null;
let pielouChart = null;

function renderScatterPlots(sorted) {
    const minDays = parseInt(document.getElementById('min-days-filter')?.value || '0', 10);
    const minDet = parseInt(document.getElementById('min-detections-filter')?.value || '0', 10);

    // Build scatter data with all metrics (use analysis-specific species data if available)
    const speciesSource = analysisSpeciesData || cachedSpeciesData;
    const allData = sorted.map(station => {
        const stationIdx = STATION_REGISTER.findIndex(s => s.name === station.name);
        const speciesList = stationIdx >= 0 ? (speciesSource[stationIdx] || []) : [];
        const filtered = filterMisids(speciesList);
        const nDet = totalDetections(filtered);
        const richness = filtered.length;
        const H = shannonDiversity(filtered);
        const J = pielouEvenness(filtered);
        const nativeWoody = station.landcover_1km.native_woody_pct;
        const reg = STATION_REGISTER[stationIdx];
        const days = reg ? stationDaysActive(reg) : 0;
        return { name: station.name, nativeWoody, richness, H, J, nDet, days, filtered };
    });

    // Apply filters
    const scatterData = allData.filter(d => d.days >= minDays && d.nDet >= minDet);

    // Determine rarefaction sample size (minimum total detections across included stations)
    const rarefySample = scatterData.length > 0
        ? Math.min(...scatterData.map(d => d.nDet))
        : 0;

    // Compute rarefied richness at that common sample size
    for (const d of scatterData) {
        d.rareRich = rarefiedRichness(d.filtered, rarefySample);
    }

    // Station count message
    const countEl = document.getElementById('scatter-station-count');
    if (countEl) {
        const excluded = sorted.length - scatterData.length;
        countEl.textContent = `Showing ${scatterData.length} of ${sorted.length} stations`
            + (excluded > 0 ? ` (${excluded} excluded by filters)` : '')
            + (rarefySample > 0 ? ` · Rarefied to ${rarefySample} detections` : '');
    }

    // Shared x-axis max: round up to nearest 10 above the highest native woody %
    const xMax = scatterData.length > 0
        ? Math.ceil(Math.max(...scatterData.map(d => d.nativeWoody)) / 10) * 10
        : 100;

    // ── Helper to build a scatter chart ──
    function makeScatter({ canvasId, chartRef, pts, color, yLabel, tooltipFn }) {
        const trend = trendlineDataset(pts, color);
        if (chartRef) chartRef.destroy();
        const ctx = document.getElementById(canvasId).getContext('2d');
        const datasets = [{
            data: pts,
            backgroundColor: color,
            pointRadius: 6,
            pointHoverRadius: 9,
        }];
        if (trend) datasets.push(trend);

        return new Chart(ctx, {
            type: 'scatter',
            data: { datasets },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        title: { display: true, text: '% Native Woody Vegetation (1 km)', font: { size: 12 } },
                        ticks: { callback: v => v + '%' },
                        min: 0, max: xMax,
                        grid: { color: '#f1f5f9' },
                    },
                    y: {
                        title: { display: true, text: yLabel, font: { size: 12 } },
                        beginAtZero: true,
                        grid: { color: '#f1f5f9' },
                    },
                },
                plugins: {
                    legend: {
                        display: true,
                        labels: { filter: item => item.text && item.text.startsWith('Trend'), font: { size: 11 } },
                    },
                    tooltip: { callbacks: { label: tooltipFn } },
                },
            },
        });
    }

    // 1. Raw species richness
    richnessChart = makeScatter({
        canvasId: 'richness-scatter',
        chartRef: richnessChart,
        pts: scatterData.map(d => ({ x: d.nativeWoody, y: d.richness })),
        color: '#0d9488',
        yLabel: 'Species Richness (raw)',
        tooltipFn: ctx => {
            if (ctx.datasetIndex > 0) return null;
            const d = scatterData[ctx.dataIndex];
            return `${d.name}: ${d.richness} spp (${d.nDet} det), ${d.nativeWoody.toFixed(1)}% woody`;
        },
    });

    // 2. Rarefied richness
    rarefiedChart = makeScatter({
        canvasId: 'rarefied-scatter',
        chartRef: rarefiedChart,
        pts: scatterData.map(d => ({ x: d.nativeWoody, y: Math.round(d.rareRich * 10) / 10 })),
        color: '#059669',
        yLabel: `Rarefied Richness (n=${rarefySample})`,
        tooltipFn: ctx => {
            if (ctx.datasetIndex > 0) return null;
            const d = scatterData[ctx.dataIndex];
            return `${d.name}: ${d.rareRich.toFixed(1)} spp (rarefied), ${d.nativeWoody.toFixed(1)}% woody`;
        },
    });

    // 3. Shannon H'
    shannonChart = makeScatter({
        canvasId: 'shannon-scatter',
        chartRef: shannonChart,
        pts: scatterData.map(d => ({ x: d.nativeWoody, y: Math.round(d.H * 100) / 100 })),
        color: '#7c3aed',
        yLabel: "Shannon H′",
        tooltipFn: ctx => {
            if (ctx.datasetIndex > 0) return null;
            const d = scatterData[ctx.dataIndex];
            return `${d.name}: H′=${d.H.toFixed(2)}, ${d.nativeWoody.toFixed(1)}% woody`;
        },
    });

    // 4. Pielou's J
    pielouChart = makeScatter({
        canvasId: 'pielou-scatter',
        chartRef: pielouChart,
        pts: scatterData.map(d => ({ x: d.nativeWoody, y: Math.round(d.J * 1000) / 1000 })),
        color: '#d97706',
        yLabel: "Pielou's J (evenness)",
        tooltipFn: ctx => {
            if (ctx.datasetIndex > 0) return null;
            const d = scatterData[ctx.dataIndex];
            return `${d.name}: J=${d.J.toFixed(3)}, ${d.nativeWoody.toFixed(1)}% woody`;
        },
    });
}

// ─── Scatter filter controls trigger re-render ───
// ─── Min-days / min-detections just re-render scatters (no re-fetch) ───
['min-days-filter', 'min-detections-filter'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', () => {
        if (currentView === 'analysis' && landcoverData.length > 0) {
            const sorted = getFilteredLandcover();
            renderScatterPlots(sorted);
        }
    });
});

// ─── Apply button: re-fetch species data and/or reload landcover for new radius ───
document.getElementById('apply-analysis-params')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('analysis-params-status');
    const radiusM = parseInt(document.getElementById('buffer-radius')?.value || '1000', 10);
    const dateFrom = document.getElementById('analysis-date-from').value;
    const dateTo = document.getElementById('analysis-date-to').value;

    if (!dateFrom || !dateTo) {
        if (statusEl) statusEl.textContent = 'Please set both date fields.';
        return;
    }

    const radiusChanged = radiusM !== currentBufferRadius;
    const datesChanged = dateFrom !== analysisDateFrom || dateTo !== analysisDateTo;

    // Reload landcover if buffer radius changed
    if (radiusChanged) {
        const lcFile = landcoverJsonFilename(radiusM);
        if (statusEl) statusEl.textContent = `Loading ${lcFile}...`;
        try {
            const resp = await fetchLandcover(lcFile);
            if (!resp.ok) throw new Error(`${lcFile} not found`);
            landcoverData = await resp.json();
            currentBufferRadius = radiusM;
            const heading = document.getElementById('landcover-heading');
            if (heading) heading.textContent = `Surrounding Land Cover (${BUFFER_RADIUS_LABELS[radiusM]} radius)`;
        } catch (err) {
            if (statusEl) statusEl.textContent = `Could not load ${lcFile}. Run: python landcover.py --radius ${radiusM}`;
            return;
        }
    }

    // Re-fetch species data if dates changed
    if (datesChanged) {
        if (statusEl) statusEl.textContent = `Fetching bird data ${dateFrom} to ${dateTo}...`;
        analysisSpeciesData = await Promise.all(
            STATION_REGISTER.map(s => fetchSpeciesForAnalysis(s, dateFrom, dateTo))
        );
        analysisDateFrom = dateFrom;
        analysisDateTo = dateTo;
    }

    if (statusEl) statusEl.textContent = `Bird data: ${analysisDateFrom} to ${analysisDateTo} · Buffer: ${BUFFER_RADIUS_LABELS[currentBufferRadius]}`;

    // Re-render everything
    refreshAnalysisCharts();
});

// ─── Shared Controls ───
populateProjectFilter();

projectFilter.addEventListener('change', () => {
    rememberPlace();
    if (currentView === 'status') displayTable(projectFilter.value);
    else if (currentView === 'analysis') {
        updateLatestDeployHint();
        refreshAnalysisCharts();
    }
    else if (currentView === 'review2') review2.projectChanged();
    else displayCards(projectFilter.value);
});

sortSelect.addEventListener('change', () => {
    displayCards(projectFilter.value);
});

misidToggle.addEventListener('change', () => {
    if (currentView === 'data') {
        // Re-render cards immediately with new filter state
        displayCards(projectFilter.value);
        // Re-fetch newest species in background with updated filter
        cachedNewestSpecies = new Array(STATION_REGISTER.length).fill(null);
        const batchSize = 6;
        (async () => {
            for (let i = 0; i < STATION_REGISTER.length; i += batchSize) {
                const batch = STATION_REGISTER.slice(i, i + batchSize).map((station, j) => {
                    const idx = i + j;
                    return fetchNewestSpecies(station, cachedSpeciesData[idx]).then(result => {
                        cachedNewestSpecies[idx] = result;
                    });
                });
                await Promise.all(batch);
            }
            displayCards(projectFilter.value);
        })();
    }
});

document.getElementById('refresh-btn').addEventListener('click', () => {
    if (currentView === 'status') {
        tbody.innerHTML = `<tr id="loading-row"><td colspan="5" class="py-12 text-center text-slate-500"><span class="inline-block animate-pulse">Refreshing BirdPuc Data...</span></td></tr>`;
        renderTable();
    } else if (currentView === 'review') {
        loadReviews();
    } else if (currentView === 'review2') {
        review2.refresh();
    } else if (currentView === 'analysis') {
        analysisLoaded = false;
        loadAnalysisView();
    } else {
        speciesDataLoaded = false;
        speciesDataPromise = null;
        cachedNewestSpecies = [];
        loadSpeciesData();
    }
});

// ─── Review2 View ───
const review2 = initReview2({
    stations: STATION_REGISTER,
    endpoint: GRAPHQL_ENDPOINT,
    playClip, threatInfo, threatBadge, fetchReviews, postReview, getReviewerName,
    reviewsFailed: () => reviewsFailed,
    getReviewRows: () => reviewRows,
    rowsChanged: () => { clipCache = null; },
    getTagRows: () => cachedTagRows,
    getProject: () => projectFilter.value,
    moved: () => { if (currentView === 'review2') rememberPlace(); }
});

// Boot
const bootView = new URLSearchParams(location.search).get('view');
const lastPlace = new URLSearchParams(location.hash.slice(1));
if ([...projectFilter.options].some(o => o.value === lastPlace.get('project'))) projectFilter.value = lastPlace.get('project');
if (bootView === 'analysis') {
    // Standalone Analysis page, reached at /analysis (see analysis/index.html)
    const home = new URL('.', import.meta.url).href;
    history.replaceState(null, '', home + 'analysis/');
    document.title = 'BirdPuc Analysis';
    document.getElementById('view-toggle').outerHTML =
        `<a href="${home}" class="text-sm font-semibold text-teal-700 hover:underline">← Back to dashboard</a>`;
    setView('analysis');
} else {
    renderTable();
    if (bootView === 'settle') {
        // Unlisted address where disputed clips can be settled (see settle/index.html)
        history.replaceState(null, '', new URL('settle/', import.meta.url).href);
        review2.allowSettling();
    }
    const view = lastPlace.get('view') || (bootView === 'settle' ? 'review' : 'status');
    if (view === 'review') {
        if (lastPlace.get('species')) review2.open(lastPlace.get('species'), lastPlace.get('site'));
        setView('review2');
    } else if (view === 'data') setView('data');
}
// A link to another view or species, opened in a tab that is already on the dashboard
window.addEventListener('hashchange', () => location.reload());
