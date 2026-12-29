import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Easing,
  Img,
  Sequence,
  interpolate,
  staticFile,
  useCurrentFrame,
} from 'remotion';
import {LEAD, LOGO_HOME, SPEED, TRANSITION, logoSpots, sec} from './script';
import {BeatWrap} from './components/BeatWrap';
import {Wordmark} from './components/LogoLayer';
import {Stage} from './components/Stage';
import {Act4Card} from './beats/Act4Card';
import {COLUMN, FRAMES_SET, Step, cardFrames, stepsFrames, wtTimeline} from './walkthrough-script';

// The card the app plays in: the app's own column, cropped out of the
// screenshot and shown large. It is wider than a phone on purpose, so the
// words in it are readable in a 1080p frame; the film's bezel at this height
// would show the same column at little more than half the width.
const CARD = {x: 580, y: 40, w: 760, h: 1000};

/** Screen pixels per screenshot pixel. */
const K = CARD.w / COLUMN.width;
/** How much of the screenshot's height the card shows at once. */
const VISIBLE = CARD.h / K;

/** Frames a shot takes to settle on its focus. */
const PUSH = 60;
/** How far the shot travels down the page as it settles, in screenshot pixels. */
const TRAVEL = 60;
/** How far it pushes in. */
const ZOOM = 0.04;

const Shot: React.FC<{step: Step; durationInFrames: number}> = ({step, durationInFrames}) => {
  const frame = useCurrentFrame();
  const {focus} = step;

  const arrive = interpolate(frame, [10, 10 + PUSH], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.inOut(Easing.cubic),
  });

  // The top edge of what the card shows. It ends with the focus in the
  // middle and starts a little above that, and at both ends stays inside the
  // app's column, so the page ground never shows.
  const within = (top: number) =>
    Math.max(focus.top, Math.min(focus.bottom - VISIBLE, top));
  const end = within(focus.y - VISIBLE / 2);
  const start = within(end - TRAVEL);
  const top = start + (end - start) * arrive;

  // A slight push toward the focus, which also keeps a held shot alive.
  const drift = interpolate(frame, [0, durationInFrames], [0, 0.012]);
  const zoom = 1 + ZOOM * arrive + drift;
  const originY = (focus.y - top) * K;

  return (
    <Stage>
      <div
        style={{
          position: 'absolute',
          left: CARD.x,
          top: CARD.y,
          width: CARD.w,
          height: CARD.h,
          borderRadius: 30,
          overflow: 'hidden',
          background: '#FFFFFF',
          boxShadow:
            '0 2px 6px rgba(0,70,67,0.10), 0 24px 60px rgba(0,70,67,0.16), 0 0 0 1px #E8EDEC',
        }}
      >
        <div
          style={{
            position: 'absolute',
            inset: 0,
            transform: `scale(${zoom})`,
            transformOrigin: `50% ${originY}px`,
          }}
        >
          <Img
            src={staticFile(`walkthrough/${FRAMES_SET}/${step.id}.png`)}
            style={{
              position: 'absolute',
              left: -COLUMN.left * K,
              top: -top * K,
              width: 1920 * K,
              height: 1080 * K,
              maxWidth: 'none',
            }}
          />
        </div>
      </div>
      {step.caption ? (
        <div
          style={{
            position: 'absolute',
            left: 96,
            width: 410,
            top: 430,
            fontSize: 25,
            lineHeight: 1.5,
            color: '#4B5563',
            opacity: interpolate(frame, [18, 34], [0, 1], {
              extrapolateLeft: 'clamp',
              extrapolateRight: 'clamp',
            }),
          }}
        >
          {step.caption}
        </div>
      ) : null}
    </Stage>
  );
};

/** One wordmark: top-left over the shots, then it walks to the closing card. */
const Mark: React.FC = () => {
  const frame = useCurrentFrame();
  const end = logoSpots['act4-card']!;
  const t = interpolate(frame, [stepsFrames - 12, stepsFrames + 12], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.inOut(Easing.cubic),
  });
  const at = (a: number, b: number) => a + (b - a) * t;
  return (
    <AbsoluteFill style={{pointerEvents: 'none'}}>
      <div
        style={{
          position: 'absolute',
          left: at(LOGO_HOME.x, end.x),
          top: at(LOGO_HOME.y, end.y),
          transform: `translate(-50%, -50%) scale(${at(1, end.scale)})`,
        }}
      >
        <div style={{position: 'relative'}}>
          <div style={{opacity: 1 - t}}>
            <Wordmark onDark={false} />
          </div>
          <div style={{position: 'absolute', inset: 0, opacity: t}}>
            <Wordmark onDark />
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

/**
 * The walk-through: a loop over `wtTimeline` in walkthrough-script.ts, then the
 * film's own closing card. Order, words and lengths all live there.
 */
export const Walkthrough: React.FC = () => {
  let at = 0;
  return (
    <AbsoluteFill style={{background: '#F4F7F6'}}>
      {wtTimeline.map((beat, i) => {
        const overlap = i === 0 ? 0 : TRANSITION;
        const from = at - overlap;
        const duration = beat.frames + overlap;
        at += beat.frames;
        return (
          <Sequence key={beat.step.id} name={beat.step.id} from={from} durationInFrames={duration}>
            <BeatWrap durationInFrames={duration}>
              <Shot step={beat.step} durationInFrames={duration} />
            </BeatWrap>
            {beat.voice ? (
              <Sequence from={overlap + sec(LEAD)} name={`vo:${beat.step.id}`}>
                <Audio
                  src={staticFile(`walkthrough/vo/${beat.step.id}.wav`)}
                  playbackRate={SPEED}
                />
              </Sequence>
            ) : null}
          </Sequence>
        );
      })}
      <Sequence
        name="closing card"
        from={stepsFrames - TRANSITION}
        durationInFrames={cardFrames + TRANSITION}
      >
        <BeatWrap durationInFrames={cardFrames + TRANSITION + TRANSITION}>
          <Act4Card />
        </BeatWrap>
      </Sequence>
      <Mark />
    </AbsoluteFill>
  );
};
