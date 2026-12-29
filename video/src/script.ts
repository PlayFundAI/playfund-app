// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY FILE YOU NEED TO EDIT.
//
// Every word on screen, every number, and how long each beat holds. Components
// read from here and never hardcode copy or timing, so retiming the whole video
// to a voiceover means changing `frames` below and nothing else.
//
// Durations are in frames at 30fps: 30 frames = 1 second.
// ─────────────────────────────────────────────────────────────────────────────

import voDurations from '../public/vo/durations.json';

export const FPS = 30;

export const sec = (s: number) => Math.round(s * FPS);

// ── Overrides, for a cut made for one club ───────────────────────────────────
// The defaults below are the film on the homepage and should stay as they are.
// A club-specific cut sets these instead of editing the file, which is what
// scripts/render-for-club.mjs does:
//
//   node scripts/render-for-club.mjs --club "Northside Select" \
//        --city "Charlotte, NC" --dues 1200 --athletes 64
//
// Remotion exposes any REMOTION_-prefixed variable to the bundle, so the
// numbers below are still the only place the film reads a figure from. No
// line is spoken with a club's own figure in it (the only figures spoken are
// the cash back offer's, the same for every club), so a re-cut needs no new
// voiceover.
const env = (typeof process === 'undefined' ? {} : process.env || {}) as Record<string, string | undefined>;
// A thousands comma or a currency sign is removed first, so 1,200 and $1,200
// both mean 1200. Not a number, not above zero, or outside the range given,
// falls back to the default.
const envNum = (name: string, dflt: number, min = 0, max = Infinity) => {
  const n = Number(String(env[name] ?? '').replace(/[,$\s]/g, ''));
  return Number.isFinite(n) && n > 0 && n >= min && n <= max ? n : dflt;
};
const envStr = (name: string, dflt: string) => (env[name] || '').trim() || dflt;

// What the season is called on the family's card, "Fall season" unless a cut
// says otherwise. The roster heading follows it: "Spring season" gives
// "Spring registration". A wording that does not end in "season" changes the
// card only.
const season = envStr('REMOTION_SEASON', 'Fall season');
const registration = / season$/i.test(season)
  ? season.replace(/ season$/i, ' registration')
  : 'Fall registration';

// ── Numbers ──────────────────────────────────────────────────────────────────
// All illustrative, in the same spirit as the marketing site's dashboard shot.
// The payout is COMPUTED from dues and the fee rather than typed, so the
// arithmetic on screen always holds: change duesPerAthlete and every figure in
// the video follows.
const duesPerAthlete = envNum('REMOTION_DUES', 1000);
// 10%, the standard rate on installments. The film shows a club whose
// families all paid that way, which is the most a club gives up.
const serviceFeeBps = envNum('REMOTION_FEE_BPS', 1000, 100, 2000);

// Sized to a real club rather than a league. A treasurer at a 60-athlete club
// does not see themselves in a 312-athlete roster, and eight names on screen
// read as a sample of 58 but as a rounding error out of 312.
const athletesTotal = Math.round(envNum('REMOTION_ATHLETES', 58));
const needsOption = Math.max(1, Math.round((athletesTotal * 2) / 58));
const deciding = Math.max(1, Math.round((athletesTotal * 6) / 58));
const funded = Math.max(1, athletesTotal - deciding - needsOption);

const gross = funded * duesPerAthlete;
const payout = Math.round(gross * (1 - serviceFeeBps / 10000));

export const data = {
  club: {
    name: envStr('REMOTION_CLUB_NAME', 'Riverside Soccer Club'),
    location: envStr('REMOTION_CLUB_CITY', 'Richmond, VA'),
    duesPerAthlete,
    funded,
    deciding,
    needsOption,
    get athletesTotal() {
      return funded + deciding + needsOption;
    },
    payout,
    // Dues collected for funded athletes, which is what the bucket counts.
    // The payout above is this less the service fee, so the two differ on
    // purpose and the three buckets sum to total dues.
    fundedAmount: funded * duesPerAthlete,
    decidingAmount: deciding * duesPerAthlete,
    needsOptionAmount: needsOption * duesPerAthlete,
  },

  // Shown inside the Act 1 phone, as the app's "What this covers" panel.
  // Must add up to duesPerAthlete.
  duesBreakdown: (() => {
    const shares = [
      {label: 'League registration', share: 0.42},
      {label: 'Coaching', share: 0.28},
      {label: 'Uniform and kit', share: 0.18},
      {label: 'Tournament travel', share: 0.12},
    ];
    const rows = shares.map((s) => ({
      label: s.label,
      amount: Math.round(duesPerAthlete * s.share),
    }));
    // The rounding remainder goes on the first line, so the four always sum
    // to dues however the dues are set.
    rows[0].amount += duesPerAthlete - rows.reduce((n, r) => n + r.amount, 0);
    return rows;
  })(),

  // The club's own bills, which is the whole reason waiting on dues hurts.
  expenses: [
    {label: 'Field and facility rental', amount: 8400},
    {label: 'Tournament entry fees', amount: 3200},
    {label: 'Referees', amount: 1100},
  ],

  // Act 2's closing beat. What a club keeps versus what actually moves.
  //
  // Deliberately describes a division of labour, not an integration: nothing
  // syncs, and a club admin marks each payment back in their own system by
  // hand. See pilot-prep-punchlist.md section 14 before strengthening any of
  // this wording.
  alongside: {
    theirs: ['Registration', 'Rosters', 'Schedules', 'Team messaging'],
    ours: ['How families pay'],
  },

  // Act 3. Four payments, two weeks apart, which is what the product actually
  // offers (see the installments section of screen-athlete-detail).
  installments: {
    total: duesPerAthlete,
    count: 4,
    everyWeeks: 2,
    // Edit these four labels to move the schedule; nothing else reads dates.
    schedule: ['March 1', 'March 15', 'March 29', 'April 12'],
    get each() {
      return duesPerAthlete / 4;
    },
  },

  // Top of the ledger. The first three match the marketing site's shot so a
  // club arriving from playfundai.com sees the same names.
  roster: [
    {name: 'Maya Rivera', age: '12U Travel', status: 'funded'},
    {name: 'Jordan Rivera', age: '12U Travel', status: 'funded'},
    {name: 'Marcus Bell', age: '14U Select', status: 'deciding'},
    {name: 'Ava Bennett', age: '14U Select', status: 'funded'},
    {name: 'Liam Carter', age: '14U Select', status: 'funded'},
    {name: 'Sophia Dawson', age: '16U Elite', status: 'funded'},
    {name: 'Noah Foster', age: '16U Elite', status: 'deciding'},
    {name: 'Isabella Grant', age: '16U Elite', status: 'funded'},
  ] as const,
} as const;

// ── Copy ─────────────────────────────────────────────────────────────────────
// `voice` is the script you'll read. It is not rendered, it lives here so the
// picture and the read stay in one file.

export const copy = {
  act1Dues: {
    voice: 'Families should be able to spread the cost of a season.',
    caption: 'A whole season,\ndue in one payment.',
    eyebrow: 'What a family sees',
    label: `${data.club.name} · ${season}`,
    amountLabel: 'Season dues',
    due: 'Due in full, March 1',
  },

  act1Expenses: {
    voice:
      "But a club can't wait on that money. Facilities, tournament fees, refs. " +
      'Those bills are often due before the season starts.',
    eyebrow: 'What a club owes',
    heading: 'Due before the season starts',
    footnote: 'Figures are examples, not a real club.',
  },

  act1Split: {
    voice:
      'PlayFund gives families time to pay, and gives the club the season up front.',
    families: {kicker: 'Families', line: 'Pay over time.'},
    clubs: {kicker: 'Clubs', line: 'Get paid up front.'},
  },

  act2Roster: {
    voice: 'Families sign up before the season.',
    caption: 'Families sign up\nbefore the season.',
    eyebrow: 'Club dashboard',
    heading: registration,
  },

  act2Payout: {
    // Says the club is paid up front and nothing about when the money
    // reaches its bank: that date is the processor's, not ours to promise.
    voice: 'The club gets its money up front.',
  },

  act2Alongside: {
    voice:
      'PlayFund works alongside any management software you already use.',
    caption: 'Works alongside\nwhat you already use.',
    theirsLabel: 'Your management software',
    oursLabel: 'PlayFund',
  },

  act3Split: {
    voice:
      'If approved, a family can split their payments up over time, ' +
      'and the club still gets its money up front.',
    // The schedule is shown, not narrated and not captioned: four dated cards
    // say "four payments, two weeks apart" without anyone reading it out.
    // Deliberately no figure here. The club is paid dues less the service
    // fee, so "$1,000" would contradict the payout hero earlier in the film,
    // which is already net of it. The point of this strip is WHEN, and the
    // amount is established elsewhere.
    clubLabel: 'The club is paid',
    clubWhen: 'However the family chooses to pay',
    clubWhen2: 'Up front',
    // Mirrors step 3 of the installments section in screen-athlete-detail,
    // with the provider genericized for a public video. Do not cut this for
    // pacing: it is the only place the video qualifies a credit offer.
    disclosure:
      'Installments are offered by our payment partner, subject to approval. Terms are set by them, not PlayFund, and some plans may affect your credit.',
  },

  // The family offer, said once, right after a family has chosen how to pay.
  // It says that families get cash back and gives no percentage and no cap,
  // so it does not need changing when worker/cashback-config.js does.
  // Re-record this one line with VO_ONLY=act3-cashback npm run vo.
  act3Cashback: {
    voice: 'And every family gets cash back on their registration, however they pay.',
    who: 'Every family',
    big: 'Cash back',
    heading: 'PlayFund Cash',
    line:
      'Families get cash back on their registration, ' +
      'whether they pay in full or in installments.',
  },

  act4Card: {
    // No line. The beat ends on a cursor settling over the button instead,
    // which asks for the click more plainly than saying it would.
    voice: '',
    headline: 'Families pay over time.\nClubs get paid up front.',
    cta: 'Explore a club pilot',
    url: 'playfundai.com',
  },
} as const;

// ── Timeline ─────────────────────────────────────────────────────────────────
// Durations are COMPUTED from the voiceover, not typed. Re-record the track,
// run `npm run vo`, and every beat retimes itself to the new read.
//
// Each beat holds for: a lead-in, the line itself, then a tail so the picture
// lands before the cut. `minHold` is the floor for beats whose animation needs
// longer than the line does, or whose text needs reading time.

export type BeatId =
  | 'act1-dues'
  | 'act1-expenses'
  | 'act1-split'
  | 'act2-roster'
  | 'act2-payout'
  | 'act2-alongside'
  | 'act3-split'
  | 'act3-cashback'
  | 'act4-card';

/**
 * Playback rate for the voiceover. The engine's own pace control turned out
 * to be unreliable (asking for a brisk read moved the total by 4% and made
 * one line slower), so speed is set here instead. Remotion preserves pitch.
 *
 * This is the dial to turn if the read feels slow or rushed. Nothing else
 * needs to change: the effective length of every clip is derived from it, so
 * the cuts stay on the words.
 */
export const SPEED = 1.1;

/** Silence before the line starts, in seconds. */
export const LEAD = 0.3;
/** Silence after the line ends, before the cut. */
export const TAIL = 0.7;

const spec: {id: BeatId; minHold: number}[] = [
  {id: 'act1-dues', minHold: 4},
  {id: 'act1-expenses', minHold: 6},
  {id: 'act1-split', minHold: 4},
  {id: 'act2-roster', minHold: 3.2},
  {id: 'act2-payout', minHold: 3.2},
  {id: 'act2-alongside', minHold: 5},
  // The disclosure appears part-way in and is the longest text in the video.
  // This floor is what keeps it on screen long enough to actually be read;
  // do not lower it to tighten the edit.
  {id: 'act3-split', minHold: 8.5},
  {id: 'act3-cashback', minHold: 5},
  {id: 'act4-card', minHold: 4.6},
];

/** Seconds of speech per beat as recorded, before SPEED is applied. */
export const speech: Partial<Record<BeatId, number>> = voDurations.seconds;

/** How long a line actually takes on screen, once sped up. */
export const spokenFor = (id: BeatId) => (speech[id] ?? 0) / SPEED;

/**
 * Where the wordmark sits during a beat. It lives top-left by default and
 * travels to these positions, so it is never cut and re-placed: one mark
 * moving through the film. Coordinates are the centre of the mark, in a
 * 1920x1080 frame.
 */
export type LogoSpot = {x: number; y: number; scale: number; onDark?: boolean};

export const LOGO_HOME: LogoSpot = {x: 118, y: 62, scale: 1};

export const logoSpots: Partial<Record<BeatId, LogoSpot>> = {
  // Above the two cards: the mark arriving is what makes them a PlayFund
  // claim rather than two assertions.
  'act1-split': {x: 960, y: 286, scale: 1.7},
  // Stays home, but the cash back card sits on ink, so the mark turns white.
  'act3-cashback': {...LOGO_HOME, onDark: true},
  // Centre of the closing card, on ink.
  'act4-card': {x: 960, y: 300, scale: 1.9, onDark: true},
};

/** Per-beat minimum hold, exposed so tooling need not duplicate it. */
export const floors: Record<BeatId, number> = Object.fromEntries(
  spec.map((b) => [b.id, b.minHold]),
) as Record<BeatId, number>;

export const timeline: {id: BeatId; frames: number; voice: boolean}[] = spec.map(
  (beat) => {
    const line = spokenFor(beat.id);
    const needed = line > 0 ? LEAD + line + TAIL : 0;
    return {
      id: beat.id,
      frames: sec(Math.max(needed, beat.minHold)),
      voice: line > 0,
    };
  },
);

/** Frames of cross-dissolve between beats. */
export const TRANSITION = sec(0.35);

export const totalFrames = timeline.reduce((n, b) => n + b.frames, 0);

/** First frame of a beat, for jumping straight to it in Remotion Studio. */
export const startOf = (id: BeatId) => {
  let n = 0;
  for (const beat of timeline) {
    if (beat.id === id) return n;
    n += beat.frames;
  }
  throw new Error(`Unknown beat: ${id}`);
};
