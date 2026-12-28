// Review View (review2 in the code): review a whole species across every PUC that heard it.
//
// Saves through the existing Apps Script endpoint, using its "flag" and "review" actions:
//   - a clip verdict is a normal Reviews row (flagged first if the clip has no row yet)
//   - a species tag is a Reviews row whose detectionId is "species-tag-<speciesId>" and whose
//     status is needs_review (open), species_done (finished) or species_untagged (removed).
// app.js keeps tag rows out of the old Review View, which is hidden from the menu.

export const TAG_PREFIX = 'species-tag-';
const DONE = 'species_done', UNTAGGED = 'species_untagged', OPEN = 'needs_review';
const PAGE = 10;
const PLAY = '<path d="M8 5v14l11-7z"/>';
const PAUSE = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';

// deps: { stations, endpoint, playClip, threatInfo, threatBadge, fetchReviews, reviewsFailed,
//         getReviews, getTagRows, postReview, getReviewerName, getProject }
export function initReview2(deps) {
    const root = document.getElementById('review2-view');
    const $ = name => root.querySelector(`[data-r2="${name}"]`);
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    const today = () => new Date().toISOString().split('T')[0];
    const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

    let species = [];            // every species heard across the network
    let loaded = false, loading = null;
    const sites = new Map();     // speciesId -> [{ station, count }]
    const clips = new Map();     // "speciesId|stationId" -> { nodes, cursor, more, loading, error }
    let selected = null, openSite = null, hideReviewed = false, strong = false, asking = null;
    let playing = null, audio = null;

    // Changes show immediately and stay here until the sheet has accepted them
    const pending = new Map();   // detectionId (or tag id) -> { status, correction, run, failed }
    const chains = new Map();    // detectionId (or tag id) -> promise, so saves for one row stay in order

    root.innerHTML = `
        <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
            <p data-r2="saving" role="status" class="text-sm text-slate-500"></p>
            <label class="text-sm text-slate-600">Reviewing as
                <input data-r2="who" class="ml-1 w-40 bg-white border border-slate-200 rounded-lg px-3 py-1.5 text-sm" placeholder="Your name"></label>
        </div>
        <div class="grid md:grid-cols-[17rem_1fr] gap-6 items-start">
            <div class="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
                <div class="bg-teal-50 px-4 py-3 border-b border-slate-200"><h2 class="font-bold text-teal-800">Species for review</h2></div>
                <div class="p-3 border-b border-slate-100">
                    <input data-r2="add" list="r2-species" aria-label="Tag a species for review" class="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm" placeholder="Tag a species…">
                    <datalist id="r2-species"></datalist>
                    <p data-r2="add-msg" class="text-xs text-red-600 mt-1 hidden">No PUC has heard a species by that name.</p>
                </div>
                <div data-r2="list" class="max-h-72 md:max-h-[70vh] overflow-y-auto"></div>
            </div>
            <div data-r2="detail" class="min-w-0 bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden"></div>
        </div>`;

    // ─── BirdWeather ───
    async function gql(query) {
        const res = await fetch(deps.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
        const json = await res.json();
        if (!json.data) throw new Error(json.errors?.[0]?.message || 'BirdWeather error');
        return json.data;
    }
    const period = st => `period:{from:"${st.installed}",to:"${today()}"}`;

    async function loadSites(id) {
        if (sites.has(id)) return;
        const data = await gql('{' + deps.stations.map(st => `s${st.id}:topSpecies(stationIds:["${st.id}"],speciesId:"${id}",${period(st)},limit:1){count}`).join(' ') + '}');
        sites.set(id, deps.stations.map(st => ({ station: st, count: data['s' + st.id]?.[0]?.count || 0 }))
            .filter(x => x.count).sort((a, b) => b.count - a.count));
    }

    async function loadClips(sp, stId) {
        const key = `${sp}|${stId}`;
        const c = clips.get(key) || { nodes: [], cursor: null, more: true };
        if (c.loading) return;
        c.loading = true; c.error = false;
        clips.set(key, c);
        renderDetail();
        try {
            const st = deps.stations.find(s => s.id === stId);
            const { detections: d } = await gql(`{detections(stationIds:["${stId}"],speciesId:"${sp}",${period(st)},first:${PAGE},validSoundscape:true${strong ? ',scoreGte:7' : ''}${c.cursor ? `,after:"${c.cursor}"` : ''}){pageInfo{hasNextPage endCursor} nodes{id timestamp score confidence soundscape{url startTime endTime}}}}`);
            c.nodes.push(...d.nodes);
            c.cursor = d.pageInfo.endCursor;
            c.more = d.pageInfo.hasNextPage;
        } catch (err) { console.error('Clip error:', err); c.error = true; }
        c.loading = false;
        if (clips.get(key) === c) renderDetail();
    }

    // ─── Review state ───
    const spec = id => species.find(s => s.id === String(id));
    const rowsFor = id => deps.getReviews().filter(r => String(r.detectionId) === String(id));
    // {status, correction} for a reviewed clip, or null
    function verdict(id) {
        const p = pending.get(String(id));
        if (p) return p.status === OPEN ? null : p;
        return rowsFor(id).find(r => r.status === 'confirmed' || r.status === 'incorrect') || null;
    }
    const flaggedRow = id => verdict(id) ? null : rowsFor(id).find(r => r.status === OPEN);
    const speciesRows = (sp, st) => deps.getReviews().filter(r => String(r.speciesId) === String(sp) && (!st || String(r.stationId) === String(st)));

    function tally(sp, st) {
        const ids = new Set(speciesRows(sp, st).map(r => String(r.detectionId)));
        for (const [id, p] of pending) if (p.sp === String(sp) && (!st || p.st === String(st))) ids.add(id);
        let yes = 0, no = 0;
        ids.forEach(id => { const v = verdict(id); if (v?.status === 'confirmed') yes++; else if (v?.status === 'incorrect') no++; });
        return { yes, no };
    }
    const tallyText = t => t.yes + t.no
        ? `<span class="text-green-700">${t.yes} correct</span> · <span class="text-red-700">${t.no} incorrect</span>`
        : '<span class="text-slate-400">no clips reviewed</span>';

    // 'open' | 'done' | null. A species with clips waiting is open even if nobody tagged it,
    // and reopens if a clip is flagged after its review was finished.
    function tagState(sp) {
        const id = TAG_PREFIX + sp, p = pending.get(id);
        const row = deps.getTagRows().find(r => String(r.detectionId) === id);
        const status = p?.status || row?.status;
        if (status === OPEN) return 'open';
        const closedAt = p ? Infinity : row ? new Date(row.reviewedAt || 0).getTime() : -1;
        if (speciesRows(sp).some(r => flaggedRow(r.detectionId) && new Date(r.flaggedAt || 0).getTime() > closedAt)) return 'open';
        return status === DONE ? 'done' : null;
    }

    // ─── Saving ───
    function queue(id, change, flagBody, rows) {
        id = String(id);
        const who = deps.getReviewerName();
        $('who').value = localStorage.getItem('birdpuc-reviewer') || '';
        change.run = () => {
            change.failed = false;
            const next = (chains.get(id) || Promise.resolve()).then(async () => {
                let row = rows().find(r => String(r.detectionId) === id);
                if (!row) {
                    const res = await deps.postReview({ action: 'flag', ...flagBody, detectionId: id, reviewer: who });
                    if (!res?.success) throw new Error('flag not saved');
                    row = { ...flagBody, detectionId: id, reviewer: who, status: OPEN, correction: '', flaggedAt: new Date().toISOString(), reviewedAt: '' };
                    rows().push(row);
                }
                if (row.status !== change.status || change.status !== OPEN || row.correction) {
                    const res = await deps.postReview({ action: 'review', detectionId: id, status: change.status, correction: change.correction || '', reviewedBy: who });
                    if (!res?.success) throw new Error('review not saved');
                    row.status = change.status;
                    row.correction = change.correction ? `${who}: ${change.correction}` : '';
                    row.reviewedAt = new Date().toISOString();
                }
                if (pending.get(id) === change) pending.delete(id);
            }).catch(err => { console.error('Review2 save failed:', err); change.failed = true; }).then(render);
            chains.set(id, next);
        };
        pending.set(id, change);
        change.run();
    }

    function setVerdict(clip, status, correction = '') {
        const st = deps.stations.find(s => s.id === openSite), s = spec(selected);
        queue(clip.id, { status, correction, sp: s.id, st: st.id }, {
            stationName: st.name, stationId: st.id, speciesName: s.commonName, speciesId: s.id,
            timestamp: clip.timestamp, audioUrl: clip.soundscape?.url || '',
            startTime: clip.soundscape?.startTime || 0, endTime: clip.soundscape?.endTime || 3,
            score: clip.score, confidence: clip.confidence
        }, deps.getReviews);
        render();
    }

    function setTag(s, status) {
        queue(TAG_PREFIX + s.id, { status, correction: '' }, { speciesName: s.commonName, speciesId: s.id }, deps.getTagRows);
        render();
    }

    window.addEventListener('beforeunload', e => { if (pending.size) e.preventDefault(); });

    // ─── Playback ───
    function updateIcons() {
        root.querySelectorAll('[data-play]').forEach(b => {
            const on = b.dataset.play === playing;
            b.querySelector('svg').innerHTML = on ? PAUSE : PLAY;
            b.setAttribute('aria-label', on ? 'Stop' : 'Play');
        });
    }
    function stop() { const a = audio; audio = null; playing = null; a?.pause(); updateIcons(); }
    function togglePlay(clip) {
        const id = String(clip.id), wasPlaying = playing === id;
        stop();
        if (wasPlaying || !clip.soundscape?.url) return;
        playing = id;
        updateIcons();
        const handle = deps.playClip(clip.soundscape.url, clip.soundscape.startTime || 0, clip.soundscape.endTime || 3, () => {
            if (audio === handle) { audio = null; playing = null; updateIcons(); }
        });
        audio = handle;
    }

    // ─── Rendering ───
    const badge = s => { const t = deps.threatInfo(s.commonName, s.scientificName); return t ? deps.threatBadge(t) : ''; };
    const when = iso => new Date(iso).toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

    function clipList(sp, st) {
        const nodes = clips.get(`${sp}|${st}`)?.nodes || [];
        const seen = new Set(nodes.map(n => String(n.id)));
        const extra = [];
        speciesRows(sp, st).forEach(r => {
            const id = String(r.detectionId);
            if (seen.has(id)) return;
            seen.add(id);
            extra.push({ id, timestamp: r.timestamp, score: Number(r.score) || 0, confidence: Number(r.confidence) || 0,
                soundscape: { url: r.audioUrl, startTime: Number(r.startTime) || 0, endTime: Number(r.endTime) || 3 } });
        });
        return [...nodes, ...extra]
            .filter(n => (!strong || n.score >= 7) && (!hideReviewed || !verdict(n.id) || String(n.id) === asking || pending.get(String(n.id))?.failed))
            .sort((a, b) => (!!flaggedRow(b.id) - !!flaggedRow(a.id)) || new Date(b.timestamp) - new Date(a.timestamp));
    }

    function renderList() {
        const button = s => `
            <button data-species="${esc(s.id)}" class="w-full text-left px-4 py-3 border-l-4 ${selected === s.id ? 'border-teal-600 bg-teal-50' : 'border-transparent hover:bg-slate-50'}">
                <span class="flex flex-wrap items-center gap-x-2"><span class="font-semibold text-sm text-slate-800">${esc(s.commonName)}</span>${badge(s)}</span>
                <span class="block text-xs text-slate-500 mt-0.5">${tallyText(tally(s.id))}</span>
            </button>`;
        const byName = (a, b) => a.commonName.localeCompare(b.commonName);
        const open = species.filter(s => tagState(s.id) === 'open').sort(byName);
        const done = species.filter(s => tagState(s.id) === 'done').sort(byName);
        $('list').innerHTML = (open.map(button).join('') || '<p class="px-4 py-6 text-sm text-slate-400">Nothing waiting. Tag a species above, or from a PUC\'s timeline in Data View.</p>')
            + (done.length ? `<h3 class="px-4 pt-4 pb-1 text-xs font-semibold text-slate-500 border-t border-slate-100">Finished</h3>${done.map(button).join('')}` : '');
    }

    function clipRow(n) {
        const id = String(n.id), v = verdict(id), f = flaggedRow(id), p = pending.get(id);
        const scoreColor = n.score >= 7 ? 'text-green-600' : n.score >= 5 ? 'text-amber-600' : 'text-red-500';
        const mark = (status, label, on, off) => `<button data-mark="${status}" data-id="${esc(id)}" aria-pressed="${v?.status === status}" class="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${v?.status === status ? on : off}">${label}</button>`;
        return `<div class="py-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
            <button data-play="${esc(id)}" aria-label="${playing === id ? 'Stop' : 'Play'}" class="flex-shrink-0 w-9 h-9 rounded-full bg-teal-600 hover:bg-teal-700 text-white flex items-center justify-center"><svg class="h-5 w-5" fill="currentColor" viewBox="0 0 24 24">${playing === id ? PAUSE : PLAY}</svg></button>
            <div class="flex-1 min-w-[10rem]">
                <div class="text-sm text-slate-700">${when(n.timestamp)}</div>
                <div class="flex flex-wrap gap-x-3 text-xs text-slate-500">
                    <span class="${scoreColor} font-semibold">Score ${n.score.toFixed(1)}</span>
                    <span>${Math.round(n.confidence * 100)}% conf</span>
                    <a class="text-teal-600 font-semibold hover:underline" target="_blank" rel="noopener" href="https://app.birdweather.com/detections/${encodeURIComponent(id)}">BirdWeather ↗</a>
                    ${f ? `<span class="text-amber-700 font-semibold">Flagged by ${esc(f.reviewer || 'someone')}</span>` : ''}
                    ${p?.failed ? `<button data-retry="${esc(id)}" class="text-red-700 font-semibold underline">Not saved. Retry</button>` : ''}
                </div>
                ${v?.correction && asking !== id ? `<div class="text-xs text-slate-600 mt-0.5 italic">${esc(v.correction)}</div>` : ''}
            </div>
            <div class="flex gap-2">
                ${mark('confirmed', 'Correct', 'bg-green-600 text-white border-green-600', 'bg-white text-green-700 border-green-200 hover:bg-green-50')}
                ${mark('incorrect', 'Incorrect', 'bg-red-600 text-white border-red-600', 'bg-white text-red-700 border-red-200 hover:bg-red-50')}
            </div>
            ${asking === id ? `<form data-what="${esc(id)}" class="basis-full flex flex-wrap gap-2 md:pl-12">
                <input name="what" list="r2-species" aria-label="What is it actually?" placeholder="What is it actually? (optional)" class="flex-1 min-w-[12rem] border border-slate-200 rounded-lg px-3 py-1.5 text-sm">
                <button class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-700 text-white">Save</button></form>` : ''}
        </div>`;
    }

    function siteBlock(s, { station: st, count }) {
        const open = openSite === st.id, t = tally(s.id, st.id), c = clips.get(`${s.id}|${st.id}`);
        const rows = open ? clipList(s.id, st.id) : [];
        const chip = t.yes ? '<span class="text-xs font-semibold text-green-700">✓ Confirmed here</span>'
            : t.no ? '<span class="text-xs font-semibold text-red-700">Incorrect so far</span>' : '';
        const footer = c?.loading ? '<p class="py-3 text-sm text-slate-500 animate-pulse">Loading clips…</p>'
            : c?.error ? '<button data-more class="mt-2 text-sm font-semibold text-red-700 underline">Clips did not load. Try again</button>'
            : c?.more ? `<button data-more class="mt-2 px-4 py-2 rounded-lg text-sm font-semibold text-teal-700 border border-teal-200 hover:bg-teal-50">Load ${PAGE} more clips</button>`
            : `<p class="pt-3 text-xs text-slate-400">${rows.length ? 'That is every clip with audio.' : 'No clips to show.'}</p>`;
        return `<div>
            <button data-site="${esc(st.id)}" aria-expanded="${open}" class="w-full text-left px-6 py-3 flex items-center gap-3 hover:bg-slate-50">
                <svg class="h-4 w-4 flex-shrink-0 text-slate-400 transition-transform ${open ? 'rotate-90' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M9 5l7 7-7 7"/></svg>
                <span class="flex-1 min-w-0"><span class="font-semibold text-sm text-slate-800">${esc(st.site || st.project)}</span> <span class="text-xs text-slate-500">${esc(st.name)}</span>
                    <span class="block text-xs text-slate-500">${tallyText(t)}</span></span>
                <span class="text-right">${chip}<span class="block text-xs text-slate-500">${plural(count, 'detection')}</span></span>
            </button>
            ${open ? `<div class="px-6 pb-4 md:pl-12"><div class="divide-y divide-slate-100">${rows.map(clipRow).join('')}</div>${footer}</div>` : ''}
        </div>`;
    }

    function renderDetail() {
        const el = $('detail'), s = spec(selected);
        if (!s) { el.innerHTML = '<p class="p-10 text-center text-sm text-slate-400">Choose a species to see where it was heard.</p>'; return; }
        // Keep a half-typed correction when a save or clip load redraws the page
        const typing = el.querySelector('[data-what]');
        const draft = typing && { id: typing.dataset.what, value: typing.what.value, focused: document.activeElement === typing.what };

        const state = tagState(s.id), project = deps.getProject();
        const all = sites.get(s.id), list = all?.filter(x => project === 'all' || x.station.project === project);
        const total = list?.reduce((sum, x) => sum + x.count, 0);
        el.innerHTML = `
            <div class="bg-teal-50 px-6 py-4 border-b border-slate-200 flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h2 class="font-bold text-xl text-teal-800 flex flex-wrap items-center gap-2">${esc(s.commonName)} ${badge(s)}</h2>
                    <p class="text-sm text-slate-500"><i>${esc(s.scientificName)}</i>${list ? ` · ${plural(total, 'detection')} at ${plural(list.length, 'PUC')}${project === 'all' ? '' : ' in this project'}` : ''}</p>
                    <p class="text-sm mt-1">${tallyText(tally(s.id))}</p>
                </div>
                <div class="flex gap-2">
                    ${state ? '<button data-tag="remove" class="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 border border-slate-200 bg-white hover:bg-slate-50">Remove tag</button>' : ''}
                    <button data-tag="${state === 'open' ? 'done' : 'open'}" class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-teal-600 text-white hover:bg-teal-700">${state === 'open' ? 'Finish review' : state === 'done' ? 'Reopen review' : 'Tag for review'}</button>
                </div>
            </div>
            <div class="px-6 py-3 border-b border-slate-100 flex flex-wrap gap-x-6 gap-y-2 text-sm text-slate-600">
                <label><input type="checkbox" data-filter="reviewed" class="mr-1.5 accent-teal-600" ${hideReviewed ? 'checked' : ''}>Hide reviewed clips</label>
                <label><input type="checkbox" data-filter="strong" class="mr-1.5 accent-teal-600" ${strong ? 'checked' : ''}>Only strong matches (score 7+)</label>
            </div>
            ${!list ? '<p class="p-8 text-center text-sm text-slate-500 animate-pulse">Finding every PUC that heard it…</p>'
                : `<div class="divide-y divide-slate-100">${list.map(x => siteBlock(s, x)).join('') || `<p class="p-8 text-sm text-slate-400">${all.length ? 'No PUC in this project has heard this species.' : 'No PUC has heard this species since it was installed.'}</p>`}</div>`}`;

        const form = draft && el.querySelector('[data-what]');
        if (form && form.dataset.what === draft.id) {
            form.what.value = draft.value;
            if (draft.focused) form.what.focus({ preventScroll: true });
        }
    }

    function renderSaving() {
        const all = [...pending.values()], failed = all.filter(p => p.failed).length;
        $('saving').innerHTML = failed ? `<button data-retry-all class="text-red-700 font-semibold underline">${plural(failed, 'change')} not saved. Retry</button>`
            : all.length ? 'Saving…' : '';
    }

    function render() {
        if (!loaded) return;
        renderList(); renderDetail(); renderSaving();
    }

    // ─── Actions ───
    function select(id) {
        stop();
        selected = String(id); openSite = null; asking = null;
        render();
        const want = selected;
        loadSites(want).then(() => { if (selected === want) renderDetail(); }).catch(err => {
            console.error('Site error:', err);
            if (selected === want) $('detail').innerHTML = '<p class="p-8 text-sm text-red-700">Could not load the sites from BirdWeather. Select the species again to retry.</p>';
        });
    }

    async function load() {
        if (!loaded) $('detail').innerHTML = '<p class="p-10 text-center text-sm text-slate-500 animate-pulse">Loading species and reviews…</p>';
        try {
            const from = deps.stations.map(s => s.installed).filter(Boolean).sort()[0];
            const [data] = await Promise.all([
                species.length ? null : gql(`{topSpecies(stationIds:[${deps.stations.map(s => `"${s.id}"`)}],period:{from:"${from}",to:"${today()}"},limit:500){species{id commonName scientificName}}}`),
                // Don't re-read the sheet while saves are on their way to it
                pending.size ? null : deps.fetchReviews()
            ]);
            // Without the sheet we can't tell what is already reviewed, and would save duplicates
            if (deps.reviewsFailed()) throw new Error('Reviews sheet did not load');
            if (data) species = data.topSpecies.map(x => ({ ...x.species, id: String(x.species.id) }));
            deps.getReviews().concat(deps.getTagRows()).forEach(r => {
                if (r.speciesId && !spec(r.speciesId)) species.push({ id: String(r.speciesId), commonName: String(r.speciesName), scientificName: '' });
            });
            root.querySelector('#r2-species').innerHTML = species.map(s => s.commonName).sort().map(n => `<option value="${esc(n)}">`).join('');
            loaded = true;
            render();
        } catch (err) {
            console.error('Review2 load failed:', err);
            loaded = false;
            $('list').innerHTML = '';
            $('detail').innerHTML = '<p class="p-8 text-sm text-red-700">The species or reviews did not load. <button data-reload class="font-semibold underline">Try again</button></p>';
        }
    }
    function show() {
        $('who').value = localStorage.getItem('birdpuc-reviewer') || '';
        loading = loading || load().finally(() => { loading = null; });
        return loading;
    }

    root.addEventListener('change', e => {
        const el = e.target;
        if (el === $('who')) {
            const name = el.value.trim();
            if (name) localStorage.setItem('birdpuc-reviewer', name); else localStorage.removeItem('birdpuc-reviewer');
        } else if (el === $('add')) {
            const name = el.value.trim().toLowerCase(), s = species.find(x => x.commonName.toLowerCase() === name);
            $('add-msg').classList.toggle('hidden', !name || !!s);
            if (s) { el.value = ''; if (tagState(s.id) !== 'open') setTag(s, OPEN); select(s.id); }
        } else if (el.dataset.filter === 'reviewed') { hideReviewed = el.checked; renderDetail(); }
        else if (el.dataset.filter === 'strong') {
            strong = el.checked;
            clips.clear();
            if (openSite) loadClips(selected, openSite); else renderDetail();
        }
    });

    root.addEventListener('submit', e => {
        e.preventDefault();
        const id = e.target.dataset.what, clip = clipList(selected, openSite).find(n => String(n.id) === id);
        const correction = e.target.what.value.trim();
        asking = null;
        if (clip && correction) setVerdict(clip, 'incorrect', correction); else renderDetail();
    });

    root.addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        const d = b.dataset;
        if (d.species) {
            select(d.species);
            if (window.innerWidth < 768) $('detail').scrollIntoView({ behavior: 'smooth' });
        } else if (d.site) {
            stop();
            asking = null;
            openSite = openSite === d.site ? null : d.site;
            renderDetail();
            if (openSite && !clips.has(`${selected}|${openSite}`)) loadClips(selected, openSite);
        } else if (d.play) {
            const clip = clipList(selected, openSite).find(n => String(n.id) === d.play);
            if (clip) togglePlay(clip);
        } else if (d.mark) {
            const clip = clipList(selected, openSite).find(n => String(n.id) === d.id);
            if (!clip) return;
            // Clicking the active verdict undoes it: the clip goes back to "needs review"
            const undo = verdict(d.id)?.status === d.mark;
            asking = !undo && d.mark === 'incorrect' ? d.id : null;
            setVerdict(clip, undo ? OPEN : d.mark);
            if (asking) root.querySelector('[data-what] input')?.focus({ preventScroll: true });
        } else if (d.retry) { pending.get(d.retry)?.run(); render(); }
        else if ('retryAll' in d) { [...pending.values()].filter(p => p.failed).forEach(p => p.run()); render(); }
        else if ('more' in d) loadClips(selected, openSite);
        else if (d.tag) setTag(spec(selected), { open: OPEN, done: DONE, remove: UNTAGGED }[d.tag]);
        else if ('reload' in d) show();
    });

    return {
        show,
        hide: stop,
        projectChanged() { stop(); if (loaded) renderDetail(); },
        refresh() { stop(); clips.clear(); sites.clear(); openSite = null; species = []; return show().then(() => { if (loaded && selected) select(selected); }); },
        isTagged: speciesId => tagState(speciesId) === 'open',
        // Resolves to true once the sheet has accepted the tag
        tag(s) {
            const id = TAG_PREFIX + s.id;
            setTag({ ...s, id: String(s.id) }, OPEN);
            return chains.get(id).then(() => !pending.has(id));
        },
        // Open the view on one species (used by the Data View timeline)
        async open(speciesId) { stop(); selected = String(speciesId); openSite = null; asking = null; await show(); if (loaded) select(speciesId); }
    };
}
