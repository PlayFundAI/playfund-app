// One payment for several athletes of one family at one club.
//
// The family pays once. The processor holds one payment, and the Worker
// keeps one payments row per athlete, each for that athlete's own dues, all
// carrying the same processor payment. The list of athletes and what each
// one's share is rides along on the payment at the processor, so what was
// agreed at checkout is what gets recorded, whatever a team's dues are by
// the time the payment is reported.
//
// Nothing here moves money or talks to anything. The routes are in index.js.

// The fewest and the most athletes one combined payment can cover. The most
// is set by how much fits on the payment at the processor and by how many
// requests the Worker may make while recording it.
export const COMBINED_MIN_ATHLETES = 2;
export const COMBINED_MAX_ATHLETES = 8;

const ATHLETE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function wholeCents(n) {
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// The athlete ids a combined checkout was asked for, or null when the list
// is not one this can take: every entry an athlete id, no athlete twice,
// and between the fewest and the most.
export function combinedAthleteIds(value) {
  if (!Array.isArray(value)) return null;
  if (value.length < COMBINED_MIN_ATHLETES || value.length > COMBINED_MAX_ATHLETES) return null;
  const ids = [];
  for (const v of value) {
    if (typeof v !== "string" || !ATHLETE_ID_RE.test(v)) return null;
    const id = v.toLowerCase();
    if (ids.includes(id)) return null;
    ids.push(id);
  }
  return ids;
}

// What rides along on the payment at the processor.
// entries: [{ athlete_id, amount_cents }], in the order shown at checkout.
// athlete_id is the first athlete, for everything that expects a payment to
// name one.
export function combinedMetadata(entries) {
  return {
    athlete_id: entries[0].athlete_id,
    combined: String(entries.length),
    athlete_ids: entries.map((e) => e.athlete_id).join(","),
    athlete_amounts: entries.map((e) => String(e.amount_cents)).join(",")
  };
}

// Reads that back. Returns [{ athlete_id, amount_cents }], or null when the
// payment is not a combined one. A combined payment whose lists cannot be
// read returns an empty list, so the caller can tell it from an ordinary
// payment and stop.
export function combinedEntries(metadata) {
  if (!metadata || !metadata.combined) return null;
  const ids = String(metadata.athlete_ids || "").split(",").filter(Boolean);
  const amounts = String(metadata.athlete_amounts || "").split(",").filter(Boolean);
  if (ids.length < COMBINED_MIN_ATHLETES || ids.length !== amounts.length) return [];
  if (String(ids.length) !== String(metadata.combined)) return [];
  if (!combinedAthleteIds(ids)) return [];
  const entries = [];
  for (let i = 0; i < ids.length; i++) {
    if (!/^[0-9]+$/.test(amounts[i])) return [];
    const amount = parseInt(amounts[i], 10);
    if (!wholeCents(amount)) return [];
    entries.push({ athlete_id: ids[i].toLowerCase(), amount_cents: amount });
  }
  return entries;
}

// Whether a checkout page was opened for this athlete: the one it names, or
// any athlete of a combined one.
export function sessionCoversAthlete(sessionMetadata, athleteId) {
  if (!sessionMetadata || !athleteId) return false;
  if (sessionMetadata.athlete_id === athleteId) return true;
  return String(sessionMetadata.athlete_ids || "").split(",").includes(String(athleteId).toLowerCase());
}

// Shares an amount taken on one processor payment (a refund, say) among the
// payments rows that payment was recorded as. Each row takes what it can
// hold, in order, the rows of `firstAthleteId` before the others. Returns
// { [row id]: cents }. Whatever is over what the rows hold is left out.
export function spreadAcrossRows(rows, cents, firstAthleteId) {
  const out = {};
  let left = wholeCents(cents);
  const ordered = (rows || []).slice().sort((a, b) =>
    (b.athlete_id === firstAthleteId ? 1 : 0) - (a.athlete_id === firstAthleteId ? 1 : 0));
  for (const row of ordered) {
    if (!left) break;
    const take = Math.min(left, Math.max(0, wholeCents(row.amount_cents) - wholeCents(row.taken_cents)));
    if (take > 0) out[row.id] = take;
    left -= take;
  }
  return out;
}

// Whether an athlete's payment status means nothing is paid and no plan is
// running: none on record, "unpaid", or a plan that was cancelled.
export function isUnpaidStatus(status) {
  return !status || status === "unpaid" || status === "plan_cancelled";
}

// A list of names as a sentence reads them: "Ana", "Ana and Ben",
// "Ana, Ben and Cy".
export function nameList(names) {
  const list = (names || []).filter(Boolean);
  if (list.length <= 1) return list[0] || "";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}
