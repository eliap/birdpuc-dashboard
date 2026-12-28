// Turns rows of the Reviews sheet into one record per clip. Each person's answer has its own row:
//   <clipId>                 a flagged clip, or an answer from before answers were kept per person
//   vote-<clipId>-<name>     one person's answer: confirmed, incorrect, maybe, or needs_review (withdrawn)
//   settled-<clipId>         the final say on a clip, which overrides everyone's answers
// A clip's status is confirmed, incorrect, disputed (some say correct, some incorrect), maybe (nobody is
// sure) or needs_review (flagged, no answer). A maybe never outweighs or disputes a definite answer.

const OPEN = 'needs_review';
const UNNAMED = ' earlier';      // can't clash with a name, because names are trimmed

export const nameKey = name => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
export const voteId = (clipId, name) => `vote-${clipId}-${nameKey(name)}`;
export const settleId = clipId => `settled-${clipId}`;

const answered = status => status === 'confirmed' || status === 'incorrect' || status === 'maybe';

// The script saves notes as "Name: note"
function splitNote(text) {
    const m = /^([^:]{1,60}): ?([\s\S]*)$/.exec(String(text ?? ''));
    return m ? { name: m[1].trim(), note: m[2].trim() } : { name: '', note: String(text ?? '').trim() };
}

export function combineReviews(rows) {
    const clips = new Map();
    for (const row of rows) {
        const id = String(row.detectionId);
        const vote = /^vote-(\d+)-([\s\S]+)$/.exec(id), settle = /^settled-(\d+)$/.exec(id);
        const clipId = vote?.[1] || settle?.[1] || id;
        if (!clips.has(clipId)) clips.set(clipId, { row, votes: new Map(), earlier: new Map(), settled: undefined, flag: null, flaggedAt: 0 });
        const c = clips.get(clipId), { name, note } = splitNote(row.correction);

        // The script only ever updates the first row with a given ID, so later duplicates are ignored
        if (settle) {
            if (c.settled === undefined) c.settled = answered(row.status) ? { status: row.status, name: String(row.reviewer || '') } : null;
        } else if (vote) {
            const key = vote[2];
            if (!c.votes.has(key)) c.votes.set(key, { key, name: String(row.reviewer || key), status: row.status, note });
        } else {
            c.flaggedAt = Math.max(c.flaggedAt, new Date(row.flaggedAt || 0).getTime() || 0);
            if (answered(row.status)) {
                // These rows only say who answered if that person left a note
                const key = nameKey(name) || UNNAMED;
                if (!c.earlier.has(key)) c.earlier.set(key, { key, name: name || 'Earlier review', status: row.status, note });
            } else c.flag = c.flag || row;
        }
    }

    const out = [];
    for (const [clipId, c] of clips) {
        const votes = [...new Map([...c.earlier, ...c.votes]).values()].filter(v => answered(v.status));
        const statuses = new Set(votes.map(v => v.status).filter(s => s !== 'maybe'));
        const status = c.settled?.status || (statuses.size > 1 ? 'disputed' : [...statuses][0]) || (votes.length ? 'maybe' : null) || (c.flag ? OPEN : null);
        if (!status) continue;   // every answer was withdrawn
        out.push({ ...c.row, detectionId: clipId, status, votes, settled: c.settled || null,
            reviewer: c.flag?.reviewer || c.row.reviewer, flaggedAt: c.flaggedAt,
            correction: votes.filter(v => v.note).map(v => `${v.name}: ${v.note}`).join(' · ') });
    }
    return out;
}
