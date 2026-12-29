# PlayFund pilot video

A screens-only explainer, built as code rather than screen-recorded. Beats
compose the app's real markup and its real stylesheet, so the video cannot
drift from the product.

## Why not a screen recording

Filming the app would mean adding a demo mode to a live payments app.
`submitCode()` in `public/app/index.html` POSTs a real athlete row on every
run, analytics fire on every screen view, and `seededRoster()` is random per
team, so takes would not match each other. Rendering sidesteps all three: the
video carries its own data and makes no network calls.

## Editing

Everything mutable is in [`src/script.ts`](src/script.ts): copy, every figure,
and the voiceover lines. Beat durations are *computed* from the audio, not
typed. Cutting a beat is deleting one line from `timeline`.

```bash
npm run dev       # Remotion Studio, live scrubber
npm run render    # out/playfund-pilot.mp4
npm run vo        # regenerate the voiceover and retime every beat
VO_ONLY=act2-payout npm run vo   # re-record one beat, keep the rest as recorded
```

`npm run sync-css` runs automatically before dev and render; it re-extracts the
stylesheet from `../public/app/index.html`.

## Voiceover

The committed track is ElevenLabs **Matilda** via `eleven_multilingual_v2`,
chosen by ear over three rounds of auditions.

Clips are stored as **lossless WAV**, so Remotion's own encode is the only
lossy step. They were briefly mp3 from the API re-encoded to 48kbps AAC, which
is three generations of compression and audibly muffled. Do not reintroduce an
intermediate codec to save repo space; ten clips of speech is about 2MB.

`gpt-4o-mini-tts` outputs 24kHz whatever format you ask for, so 12kHz is the
top end available from OpenAI. ElevenLabs returns 44.1kHz, which is the main
reason to switch if the track still sounds thin.

```bash
source ~/.playfund-env && VO_ENGINE=elevenlabs ELEVENLABS_VOICE_NAME=Matilda npm run vo && npm run render
```

```bash
export ELEVENLABS_API_KEY=...          # elevenlabs.io > Profile > API Keys
VO_ENGINE=elevenlabs npm run vo && npm run render
```

Keys are read from `video/.env`, which git ignores, and otherwise from the
environment. A key in `.env` wins. To store an ElevenLabs key there, run this in
`video/` and approve in the browser:

```bash
npx -y @elevenlabs/cli@latest onboard init
```

Never put a key in any file that git tracks.

### Style, not just voice

What makes TTS sound synthetic is mostly delivery: metronomic pacing, no
breath between ideas, every sentence landing on the same pitch,
over-enunciation. `scripts/vo-styles.mjs` holds two directions. `level` sets a
mood and leaves all four tells in place; `natural` names them. Switching
`level` to `natural` did more for how human the track sounds than any change
of voice did.

### Speed

`SPEED` in `src/script.ts` is the dial for how fast the voiceover plays
(currently `1.2`). Remotion preserves pitch, and the effective length of every
clip is derived from it, so the cuts stay on the words and no regeneration is
needed to change it.

Asking the engine for a brisker read does *not* work reliably: rewriting the
style direction to demand pace moved the total by 4% and made one line
slower. Set the speed here instead.

```bash
npm run timeline    # how every beat's length was arrived at
```

A beat marked FLOOR is holding longer than its line needs. That is correct for
`act3-split`, where the floor exists so the disclosure stays readable, and is
usually dead air anywhere else.

Audition before committing to a full regeneration:

```bash
source ~/.playfund-env && VO_ENGINE=openai node scripts/vo-samples.mjs
```

```bash
source ~/.playfund-env && VO_ENGINE=elevenlabs node scripts/vo-samples.mjs
```

The ElevenLabs run prints every voice on the account with its labels, then
samples the ones tagged for narration (or the first six). `ELEVENLABS_VOICES`
takes a comma-separated list of first names from that printout (`Eric,Chris`,
not the full `Eric - Smooth, Trustworthy`).

Its output is 44.1kHz against OpenAI's 24kHz. `pcm_44100` is Pro tier and
above, so the default is `mp3_44100_128`; set `ELEVENLABS_FORMAT=pcm_44100`
on a Pro account to drop the last lossy step.

Its free tier has **no commercial licence**. The committed track was generated
on a Starter subscription, which includes one, so the film in `public/` is
cleared for the marketing site. Keep that true: if you ever audition on a free
account, regenerate on the paid one before shipping what you heard.

That renders one line across voices and both styles into a temp directory, for
well under a cent. `OPENAI_VOICES`, `VO_STYLES` and `VO_SAMPLE_LINE` narrow it.

The script is ~440 characters, so a full regeneration fits ElevenLabs' free
tier about 22 times over, or costs under a cent on OpenAI.

| Variable | Applies to | Default |
|---|---|---|
| `VO_ENGINE` | all | `say` |
| `VO_VOICE`, `VO_RATE` | `say` | `Samantha`, `158` |
| `ELEVENLABS_VOICE_NAME` or `ELEVENLABS_VOICE_ID` | `elevenlabs` | first voice on the account |
| `ELEVENLABS_MODEL` | `elevenlabs` | `eleven_multilingual_v2` |
| `OPENAI_VOICE` | `openai` | `echo` |
| `VO_STYLE` | `openai` | `natural` |
| `OPENAI_TTS_MODEL` | `openai` | `gpt-4o-mini-tts` |

Running with no voice name prints every voice on the account and uses the
first, so you can see what you have before choosing.

## The wordmark

`LogoLayer` draws exactly one wordmark for the whole film. It sits top-left by
default and travels to the positions in `logoSpots` (script.ts), so it is never
cut from one place and redrawn in another. Beats must not draw their own.

## Two constraints that are not style choices

- **The video never names the payment provider.** `screen-athlete-detail`
  names both Klarna and Stripe; the marketing site says "our payment partner",
  and so does this.
- **`act3-split` holds for 8.5s** because the installment disclosure is the
  longest text in the video and has to stay readable. Do not lower that floor
  to tighten the edit.
- **The club strip in `act3-split` carries no dollar figure.** The club is paid
  dues less the service fee, so a number there would contradict the payout
  hero, which is already net of it. That strip is about *when*.

## Compositions

| id | what |
|---|---|
| `Main` | the explainer, ~0:42, narrated |
| `HeroLoop` | the payout beat alone, 8s, silent, for the homepage hero |
| `Walkthrough` | a narrated walk-through of the app in demo mode, ~1:31 |

## The walk-through

`Walkthrough` plays seventeen still screenshots of the app in demo mode, one
per narrated line, then the film's closing card. Each shot crops the
screenshot to the app's own column, shows it large, and settles on the part
the line is about, panning down the page where the page is taller than the
card. The only words added on screen are the installment disclosure during
the tenth line, which is the film's own text from `script.ts`.

Everything mutable is in [`src/walkthrough-script.ts`](src/walkthrough-script.ts):
the lines, where each shot pushes in, and the floors. Its voice files and
`durations.json` are in `public/walkthrough/vo`, apart from the film's, so
neither can retime the other.

```bash
npm run vo:walkthrough                    # record every line (same engine variables as the film)
VO_ONLY=step-06 npm run vo:walkthrough    # re-record one line
npm run timeline:walkthrough              # where each line starts and how long it holds
npm run render:walkthrough                # out/walkthrough.mp4
```

The screenshots are a folder under `public/walkthrough` holding `step-01.png`
to `step-17.png` at 1920x1080. `default` is the made-up club and is the only
set in the repository. To cut the same walk-through for another club, put its
screenshots in a sibling folder, which git ignores, and name it:

```bash
REMOTION_WT_FRAMES=my-club npx remotion render Walkthrough out/walkthrough-my-club.mp4
```

The narration never names the payment provider, but the screenshots are the
app as it is, and some of its screens do. Where a line allowed it the shot is
framed away from those words; the confirmation screen and the roster badges
still show them.

A cut of the film for one club can also name its season:
`node scripts/render-for-club.mjs --club "..." --season "Spring season"`.
Left off, the film says "Fall season".
