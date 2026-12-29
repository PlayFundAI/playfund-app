// ─────────────────────────────────────────────────────────────────────────────
// The narrated walk-through of the app in demo mode.
//
// Seventeen still screenshots of the real app, one per narrated line, then the
// film's closing card. The narration carries it: nothing is written on screen
// except the installment disclosure, which is the film's own, word for word.
//
// Everything mutable is here: the lines, where each shot pushes in, and the
// floors. Lengths are computed from the recorded audio, as in script.ts.
//
//   npm run vo:walkthrough       record every line
//   VO_ONLY=step-06 npm run vo:walkthrough
//   npm run render:walkthrough   out/walkthrough.mp4
//
// The voice files and durations live under public/walkthrough/vo and are
// separate from the film's, so neither can retime the other.
// ─────────────────────────────────────────────────────────────────────────────

import wtDurations from '../public/walkthrough/vo/durations.json';
import {FPS, LEAD, SPEED, TAIL, copy, sec} from './script';

const env = (typeof process === 'undefined' ? {} : process.env || {}) as Record<string, string | undefined>;

/**
 * Which set of screenshots to play: a folder under public/walkthrough holding
 * step-01.png to step-17.png at 1920x1080. `default` is the made-up club and
 * is the only set in the repository. Any other set is git-ignored: put the
 * folder there and render with REMOTION_WT_FRAMES=<folder name>.
 */
export const FRAMES_SET = ((env.REMOTION_WT_FRAMES || '').trim() || 'default').replace(/[^a-zA-Z0-9_-]/g, '');

/**
 * What a shot looks at, in pixels of the 1920x1080 screenshot. `y` is the
 * line the shot settles on: the middle of the ringed element, or of whatever
 * the line is about. `top` and `bottom` are where the app's column starts and
 * stops in that screenshot, and the shot never pans past them. A screenshot
 * taken at the top of a page starts 40 down, under the rounded corners; one
 * taken after a scroll starts at 0.
 */
export type Focus = {y: number; top: number; bottom: number};

/** The app's column in every screenshot: the same 480 pixels, left to right. */
export const COLUMN = {left: 720, width: 480};

/** A page taller than the screenshot, taken from its top. */
const at = (y: number): Focus => ({y, top: 40, bottom: 1080});
/** A page that fits in the screenshot, with its own rounded bottom edge. */
const whole = (y: number): Focus => ({y, top: 40, bottom: 1020});
/** A screenshot taken after a scroll: the column runs edge to edge. */
const scrolled = (y: number): Focus => ({y, top: 0, bottom: 1080});

export type Step = {
  id: string;
  voice: string;
  focus: Focus;
  /** Shown beside the phone for the whole step. */
  caption?: string;
  /** Shortest the step may hold, in seconds. */
  minHold?: number;
};

export const steps: Step[] = [
  {id: 'step-01', voice: 'This is PlayFund, set up for your club.', focus: whole(356)},
  {
    id: 'step-02',
    voice: 'Your dashboard opens on one number: what your club has been paid.',
    focus: at(425),
  },
  {
    id: 'step-03',
    voice: 'Under it, who has paid, who is still deciding, and who needs another option.',
    focus: scrolled(540),
  },
  {
    id: 'step-04',
    voice: 'Founding clubs get a bonus at the start of their first season.',
    focus: at(527),
  },
  {
    id: 'step-05',
    voice: "Every team has a roster with each athlete's payment status.",
    focus: at(760),
  },
  {id: 'step-06', voice: 'One button reminds the families who have not paid.', focus: scrolled(540)},
  {
    id: 'step-07',
    voice: 'Families get a link by email. There is no account to create.',
    focus: at(571),
  },
  {id: 'step-08', voice: 'They see what the dues cover, line by line.', focus: scrolled(540)},
  {
    id: 'step-09',
    voice: 'Every family gets one percent back on registration, up to ten dollars.',
    focus: at(571),
  },
  {
    id: 'step-10',
    voice: 'They can pay in full or in installments.',
    focus: whole(596),
    // The film's own disclosure, not a second wording of it. This is the only
    // step that describes a credit offer, and the floor keeps it readable.
    caption: copy.act3Split.disclosure,
    minHold: 7,
  },
  {id: 'step-11', voice: 'Either way, your club gets its money up front.', focus: whole(356)},
  {
    id: 'step-12',
    voice: 'Back on your dashboard, that family now counts as funded.',
    focus: at(520),
  },
  {
    id: 'step-13',
    voice: 'If a family is not approved for installments, they still have options.',
    focus: whole(420),
  },
  {
    id: 'step-14',
    voice:
      "They can choose your club's own plan: four payments, two weeks apart, with no fees or interest.",
    focus: at(420),
  },
  {
    id: 'step-15',
    voice:
      'After the first payment, the family sees what is paid and what is coming. ' +
      'A reminder goes out before each one.',
    focus: whole(400),
  },
  {
    id: 'step-16',
    voice:
      'You see the plan on your roster, and you are paid your share as each payment comes in. ' +
      'If a payment stays missed, PlayFund pays your club its share, up to a limit.',
    focus: scrolled(500),
  },
  {
    id: 'step-17',
    voice:
      'Setting up takes one sitting. Your bank details go to our payment partner, never to PlayFund.',
    focus: at(400),
  },
];

/** What make-vo records when VO_SET=walkthrough. */
export const voLines = steps.map((s) => ({id: s.id, voice: s.voice}));

/** Seconds of speech per step as recorded, before SPEED is applied. */
export const wtSpeech: Record<string, number> = wtDurations.seconds;

/** Shortest any step holds, so a short line is not a flash of a screen. */
const STEP_FLOOR = 3;

/** How long the film's closing card holds at the end, as in script.ts. */
const CARD_SECONDS = 4.6;

export const wtTimeline = steps.map((step) => {
  const line = (wtSpeech[step.id] ?? 0) / SPEED;
  const needed = line > 0 ? LEAD + line + TAIL : 0;
  return {
    step,
    frames: sec(Math.max(needed, step.minHold ?? STEP_FLOOR)),
    voice: line > 0,
  };
});

export const cardFrames = sec(CARD_SECONDS);
export const stepsFrames = wtTimeline.reduce((n, b) => n + b.frames, 0);
export const wtTotalFrames = stepsFrames + cardFrames;
export {FPS};
