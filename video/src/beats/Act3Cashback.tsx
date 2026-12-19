import React from 'react';
import {spring, useCurrentFrame, useVideoConfig} from 'remotion';
import {Stage} from '../components/Stage';
import {appCss} from '../app-css';
import {copy} from '../script';

/**
 * The family offer, as the home page's own card: who it is for, the figure,
 * its name, then the one sentence that qualifies it. On ink, like the
 * founding club section the card comes from.
 *
 * Every word and figure is in script.ts and repeats the published offer.
 * Nothing here says how or when cash back is sent.
 */
export const Act3Cashback: React.FC = () => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const c = copy.act3Cashback;

  const card = spring({frame, fps, config: {damping: 200}, durationInFrames: 26});
  const big = spring({frame: frame - 8, fps, config: {damping: 200}, durationInFrames: 24});
  const rest = spring({frame: frame - 18, fps, config: {damping: 200}, durationInFrames: 24});

  return (
    <Stage background="#004643">
      <style>{appCss}</style>
      <div
        style={{
          width: 860,
          background: 'var(--white)',
          borderRadius: 22,
          padding: '54px 60px 56px',
          opacity: card,
          transform: `translateY(${(1 - card) * 24}px)`,
          boxShadow: '0 18px 48px rgba(0,0,0,0.18)',
        }}
      >
        <div style={{fontSize: 22, fontWeight: 700, color: 'var(--ink-soft)'}}>{c.who}</div>
        <div
          style={{
            fontFamily: "'Anton', sans-serif",
            fontSize: 150,
            lineHeight: 1.05,
            color: 'var(--ink)',
            margin: '10px 0 14px',
            opacity: big,
            transform: `translateY(${(1 - big) * 14}px)`,
          }}
        >
          {c.big}
        </div>
        <div style={{opacity: rest}}>
          <div style={{fontSize: 30, fontWeight: 700, color: 'var(--fund-green-dk)'}}>
            {c.heading}
          </div>
          <div
            style={{
              marginTop: 12,
              fontSize: 27,
              lineHeight: 1.45,
              color: 'var(--ink-soft)',
            }}
          >
            {c.line}
          </div>
        </div>
      </div>
    </Stage>
  );
};
