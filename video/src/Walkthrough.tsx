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
import {FRAMES_SET, Step, cardFrames, stepsFrames, wtTimeline} from './walkthrough-script';

// The window the screenshots play in. It leaves a strip above for the
// wordmark, so the mark never sits on top of the app, and a strip below for
// the one caption.
const WIN = {x: 152, y: 84, w: 1616, h: 909};

/** Frames a shot takes to travel from the whole screen to its focus. */
const PUSH = 60;
/** How far in every shot already is when it opens. */
const OPEN = 1.3;

const Shot: React.FC<{step: Step; durationInFrames: number}> = ({step, durationInFrames}) => {
  const frame = useCurrentFrame();
  const {focus} = step;

  // Open on most of the phone, push in to the focus, then keep creeping so
  // the picture is never frozen.
  const arrive = interpolate(frame, [10, 10 + PUSH], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.inOut(Easing.cubic),
  });
  const drift = interpolate(frame, [0, durationInFrames], [0, 0.02]);
  const scale = OPEN + (Math.max(focus.scale, OPEN) - OPEN) * arrive + drift;

  // Aim the focus point at the centre of the window, but never move far
  // enough to show the ground behind an edge of the screenshot.
  const room = (scale - 1) / 2;
  const clamp = (v: number) => Math.max(-room, Math.min(room, v));
  const tx = clamp((0.5 - focus.x) * scale) * WIN.w;
  const ty = clamp((0.5 - focus.y) * scale) * WIN.h;

  return (
    <Stage>
      <div
        style={{
          position: 'absolute',
          left: WIN.x,
          top: WIN.y,
          width: WIN.w,
          height: WIN.h,
          borderRadius: 18,
          overflow: 'hidden',
          background: '#FFFFFF',
          boxShadow: '0 18px 50px rgba(0,70,67,0.14), 0 0 0 1px #E8EDEC',
        }}
      >
        <Img
          src={staticFile(`walkthrough/${FRAMES_SET}/${step.id}.png`)}
          style={{
            width: WIN.w,
            height: WIN.h,
            objectFit: 'cover',
            transform: `translate(${tx}px, ${ty}px) scale(${scale})`,
          }}
        />
      </div>
      {step.caption ? (
        <div
          style={{
            position: 'absolute',
            left: WIN.x,
            width: WIN.w,
            top: WIN.y + WIN.h + 12,
            textAlign: 'center',
            fontSize: 21,
            lineHeight: 1.4,
            color: '#4B5563',
            padding: '0 60px',
            boxSizing: 'border-box',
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
          top: at(44, end.y),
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
