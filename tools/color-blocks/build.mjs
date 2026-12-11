// Builds the Color Blocks illustrations on the marketing pages.
//
// The figures are drawn from a short list of joints (shoulder, elbow, hand,
// hip, knee, foot), so a pose is a few numbers and not a hand-edited path.
// Run `node tools/color-blocks/build.mjs` from the repo root. It rewrites each
// `<svg class="cb cb-NAME" ...>...</svg>` block in the pages listed at the
// bottom, and nothing else in those files. `--preview <dir>` also writes a
// contact sheet of every drawing to that folder.
//
// Colors are classes, not hex values: the page's own CSS maps them to its
// variables (see the "Color Blocks" block in each page's <style>).

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const r = n => String(Math.round(n * 10) / 10);
const P = p => `${r(p[0])},${r(p[1])}`;
const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

// A stroked line through points. `c` is a color name, `w` the width.
const line = (pts, c, w, extra = '') =>
  `<path class="l s-${c}" d="M${pts.map(P).join(' L')}" stroke-width="${r(w)}"${extra}/>`;
const circ = (p, rad, c, extra = '') =>
  `<circle class="f-${c}" cx="${r(p[0])}" cy="${r(p[1])}" r="${r(rad)}"${extra}/>`;

// ---------- figure ----------
// Drawn in a 100-unit tall space, feet on y=100, facing right. `at` is where
// the point (50,100) lands in the scene, `s` the scale, `flip` mirrors it.
function figure(o) {
  const adult = !!o.adult;
  const W = adult
    ? { arm: 5.6, leg: 7.6, sleeve: 7.8, shorts: 9.4, neck: 4.4, head: 7.6, sw: 8.6, hw: 6.4 }
    : { arm: 6.4, leg: 7.4, sleeve: 9, shorts: 11.2, neck: 5, head: 9.4, sw: 10, hw: 7.4 };
  const sh = o.sh || [50, 26], hip = o.hip || [50, 56];
  const head = o.head || [sh[0], sh[1] - 14];
  const shB = o.shB || [sh[0], sh[1] + 0.6], shF = o.shF || [sh[0], sh[1] + 0.6];
  const hipB = o.hipB || [hip[0] - 2.6, hip[1]], hipF = o.hipF || [hip[0] + 2.6, hip[1]];
  const sk = o.skin, out = [];

  const hand = (elbow, h) => {
    // A mitt: an oval along the forearm and a thumb nub on the upper side.
    const a = Math.atan2(h[1] - elbow[1], h[0] - elbow[0]) * 180 / Math.PI;
    const rr = W.arm * 0.66;
    return `<g transform="translate(${P(h)}) rotate(${r(a)})"><ellipse class="f-${sk}" cx="1.6" cy="0" rx="${r(rr + 1)}" ry="${r(rr)}"/>` +
      `<circle class="f-${sk}" cx="0.6" cy="${r(-rr)}" r="${r(rr * 0.5)}"/></g>`;
  };
  const arm = (from, a) => {
    const [elbow, h] = a;
    const sleeve = o.sleeve === undefined ? 0.5 : o.sleeve;
    let s = line([from, elbow, h], sk, W.arm);
    if (sleeve >= 1) s += line([from, elbow, lerp(elbow, h, sleeve - 1)], o.top, W.sleeve - 1);
    else s += line([from, lerp(from, elbow, sleeve)], o.top, W.sleeve);
    return s + hand(elbow, h);
  };
  const shoe = (f, a, c) => {
    // Heel under the ankle, toe forward, a thin sole in a second color.
    const sole = o.sole || (c === 'paper' ? 'ink' : 'paper');
    return `<g transform="translate(${P(f)}) rotate(${r(a)})">` +
      `<path class="f-${c} s-${c}" stroke-width="1.6" stroke-linejoin="round" d="M-3.4,-4.4 L1.6,-4.4 Q8.6,-3.4 9,0.6 L9,1.4 L-3.4,1.4 Z"/>` +
      `<path class="l s-${sole}" d="M-3.6,2.3 L9.2,2.3" stroke-width="1.5"/></g>`;
  };
  // `ang` tilts the shoe: 0 is flat on the ground, positive points the toe
  // down. Left out, it follows the shin, so a lifted foot hangs naturally.
  const leg = (from, l, ang) => {
    const [knee, f] = l;
    let a = ang;
    if (a === undefined) {
      a = Math.atan2(f[1] - knee[1], f[0] - knee[0]) * 180 / Math.PI - 90;
      a = Math.max(-40, Math.min(75, a));
    }
    const t = a * Math.PI / 180;
    const ankle = [f[0] + 3 * Math.sin(t), f[1] - 3 * Math.cos(t)];
    let s = '';
    if (o.pants) {
      s += line([from, knee, ankle], o.bottom, W.leg + 0.9);
    } else {
      s += line([from, knee, ankle], sk, W.leg);
      if (o.sock) s += line([lerp(knee, ankle, 0.62), ankle], o.sock, W.leg + 0.4);
      s += line([from, lerp(from, knee, o.shortsLen || 0.52)], o.bottom, W.shorts);
    }
    return s + shoe(f, a, o.shoe || 'paper');
  };

  // Spine direction, for a torso that leans with the pose.
  const dx = hip[0] - sh[0], dy = hip[1] - sh[1], len = Math.hypot(dx, dy);
  const px = dy / len, py = -dx / len; // unit vector across the body
  const T = [
    [sh[0] - px * W.sw, sh[1] - py * W.sw], [sh[0] + px * W.sw, sh[1] + py * W.sw],
    [hip[0] + px * W.hw, hip[1] + py * W.hw], [hip[0] - px * W.hw, hip[1] - py * W.hw],
  ];
  const torso = `<path class="f-${o.top} s-${o.top}" stroke-width="5" stroke-linejoin="round" d="M${T.map(P).join(' L')}Z"/>`;

  const hr = o.hair, R = W.head, k = R / 9.4;
  const hx = head[0], hy = head[1];
  const capPath = `M${r(hx - 9.1 * k)},${r(hy + 3.3 * k)} A${r(9.7 * k)},${r(9.7 * k)} 0 0 1 ${r(hx + 7.5 * k)},${r(hy - 6.2 * k)} Q${r(hx + 0.9 * k)},${r(hy - 2.8 * k)} ${r(hx - 2.8 * k)},${r(hy + 3.9 * k)} Z`;
  let hairBack = '', hairFront = `<path class="f-${hr}" d="${capPath}"/>`;
  switch (o.style) {
    case 'pony': hairBack = line([[hx - 4, hy - 3], [hx - 14, hy], [hx - 19, hy + 7]], hr, 4.8); break;
    case 'ponyfly': hairBack = line([[hx - 4, hy - 3], [hx - 14, hy - 4], [hx - 21, hy - 1]], hr, 4.8); break;
    case 'bun': hairBack = circ([hx - 6.6, hy - 8.6], 4.6, hr); break;
    case 'afro': hairBack = circ([hx - 1.9, hy - 3.3], 13, hr); hairFront = ''; break;
    case 'puffs': hairBack = circ([hx - 9.5, hy - 5.5], 5.6, hr) + circ([hx + 1, hy - 10.6], 5.2, hr); break;
    case 'long': hairBack = line([[hx - 4.6, hy - 1.5], [hx - 5.4, hy + 9]], hr, 8.6); break;
    case 'bob': hairBack = line([[hx - 4.8, hy - 1], [hx - 5.2, hy + 5.4]], hr, 9); break;
    case 'braids': hairBack = line([[hx - 6, hy], [hx - 9, hy + 11]], hr, 3.6) + line([[hx - 2, hy + 2], [hx - 3.4, hy + 12.4]], hr, 3.6); break;
    case 'cap':
      hairBack = line([[hx - 5.4, hy + 2], [hx - 4.6, hy + 5]], hr, 5);
      hairFront = `<path class="f-${o.cap}" d="${capPath}"/>` + line([[hx + 3.2 * k, hy - 5.9 * k], [hx + 13.4 * k, hy - 3.8 * k]], o.cap, 3.2);
      break;
    case 'band': hairFront += line([[hx - 4.4, hy - 7.6], [hx + 5.6, hy - 2]], o.cap, 2.4); break;
    default: break; // crop
  }

  const order = o.order || ['armB', 'legB', 'torso', 'legF', 'head', 'armF'];
  const parts = {
    armB: () => arm(shB, o.aB),
    legB: () => leg(hipB, o.lB, o.fB),
    torso: () => torso + (o.torsoExtra ? o.torsoExtra({ sh, hip, px, py, W }) : ''),
    legF: () => leg(hipF, o.lF, o.fF),
    head: () => hairBack + line([head, [lerp(head, sh, 0.72)[0], lerp(head, sh, 0.72)[1]]], sk, W.neck) + circ(head, R, sk) + hairFront,
    armF: () => arm(shF, o.aF),
    prop: () => o.prop || '',
  };
  for (const name of order) out.push(parts[name]());

  const [X, Y] = o.at, s = o.s || 1;
  return `<g${o.cls ? ` class="${o.cls}"` : ''} transform="translate(${r(X)},${r(Y)}) scale(${o.flip ? -s : s},${s}) translate(-50,-100)">${out.join('')}</g>`;
}

// A band across the chest in a second color.
const chestBand = c => ({ sh, hip, px, py, W }) => {
  const m = lerp(sh, hip, 0.36);
  return line([[m[0] - px * (W.sw - 1.2), m[1] - py * (W.sw - 1.2)], [m[0] + px * (W.sw - 1.2), m[1] + py * (W.sw - 1.2)]], c, 4.2);
};
// A race bib.
const bib = () => ({ sh, hip }) => {
  const m = lerp(sh, hip, 0.5);
  return `<rect class="f-paper" x="${r(m[0] - 5.4)}" y="${r(m[1] - 4.6)}" width="10.8" height="8.6" rx="1.4"/>` +
    line([[m[0] - 2.4, m[1] - 0.3], [m[0] + 2.4, m[1] - 0.3]], 'ink', 1.6);
};

// ---------- balls and small shapes ----------
function soccerBall(p, R, cls = '') {
  const k = R / 15, pt = (x, y) => [p[0] + x * k, p[1] + y * k];
  const pent = [[0, -6.3], [6, -1.9], [3.7, 5.1], [-3.7, 5.1], [-6, -1.9]];
  const outer = [[0, -13.8], [13.1, -4.3], [8.1, 11.2], [-8.1, 11.2], [-13.1, -4.3]];
  return `<g${cls ? ` class="${cls}"` : ''}>${circ(p, R, 'paper')}<path class="f-ink" d="M${pent.map(q => P(pt(...q))).join(' L')}Z"/>` +
    pent.map((q, i) => line([pt(...q), pt(...outer[i])], 'ink', 2 * k)).join('') + '</g>';
}
function basketball(p, R, cls = '') {
  const k = R / 10.5, q = (x, y) => `${r(p[0] + x * k)},${r(p[1] + y * k)}`;
  return `<g${cls ? ` class="${cls}"` : ''}>${circ(p, R, 'amber')}<g class="l s-ink" stroke-width="${r(1.2 * k)}">` +
    `<path d="M${q(-10.5, 0)} L${q(10.5, 0)}"/><path d="M${q(0, -10.5)} L${q(0, 10.5)}"/>` +
    `<path d="M${q(-7.4, -7.4)} Q${q(-1.6, 0)} ${q(-7.4, 7.4)}"/><path d="M${q(7.4, -7.4)} Q${q(1.6, 0)} ${q(7.4, 7.4)}"/></g></g>`;
}
function volleyball(p, R, cls = '') {
  const k = R / 10, q = (x, y) => `${r(p[0] + x * k)},${r(p[1] + y * k)}`;
  return `<g${cls ? ` class="${cls}"` : ''}>${circ(p, R, 'paper')}<g class="l s-ink" stroke-width="${r(1.3 * k)}">` +
    `<path d="M${q(-9.6, -2.6)} Q${q(-1, -3.6)} ${q(4.2, -9)}"/><path d="M${q(-0.6, -3.2)} Q${q(2.4, 3.4)} ${q(-2.6, 9.6)}"/>` +
    `<path d="M${q(1.6, 1.2)} Q${q(6, 1.6)} ${q(9.6, -2.4)}"/></g></g>`;
}
const baseball = (p, R) => circ(p, R, 'paper') +
  `<path class="l s-amber" stroke-width="1.1" d="M${r(p[0] - R * 0.5)},${r(p[1] - R * 0.82)} Q${r(p[0] + R * 0.1)},${r(p[1])} ${r(p[0] - R * 0.5)},${r(p[1] + R * 0.82)}"/>`;

const tri = (x, y, rot, c, s = 1) => `<path class="f-${c}" transform="translate(${x},${y}) rotate(${rot})" d="M0,${r(-8 * s)} L${r(7.2 * s)},${r(5.6 * s)} L${r(-7.2 * s)},${r(5.6 * s)} Z"/>`;
const sq = (x, y, rot, c, s = 1) => `<rect class="f-${c}" transform="translate(${x},${y}) rotate(${rot})" x="${r(-5 * s)}" y="${r(-5 * s)}" width="${r(10 * s)}" height="${r(10 * s)}" rx="1.5"/>`;
const bar = (x, y, rot, c, s = 1) => `<rect class="f-${c}" transform="translate(${x},${y}) rotate(${rot})" x="${r(-10 * s)}" y="${r(-2.3 * s)}" width="${r(20 * s)}" height="${r(4.6 * s)}" rx="${r(2.3 * s)}"/>`;
const quarter = (x, y, rot, c, s = 1) => `<path class="f-${c}" transform="translate(${x},${y}) rotate(${rot})" d="M0,0 L${r(15 * s)},0 A${r(15 * s)},${r(15 * s)} 0 0 1 0,${r(15 * s)} Z"/>`;
const dot = (x, y, c, rad = 5) => circ([x, y], rad, c);
function dots(x, y, cols, rows, c, gap = 15, op = 0.6) {
  let s = `<g class="f-${c}" opacity="${op}">`;
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) s += `<circle cx="${x + i * gap}" cy="${y + j * gap}" r="2.5"/>`;
  return s + '</g>';
}
const shadow = (x, y, rx, op = 0.32) => `<ellipse class="f-shade" cx="${x}" cy="${y}" rx="${rx}" ry="${r(rx * 0.17)}" opacity="${op}"/>`;

// ---------- the drawings ----------
const svg = (name, w, h, label, body, attrs = '') =>
  `<svg class="cb cb-${name}" viewBox="0 0 ${w} ${h}" ${label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"'}${attrs}>${body}</svg>`;

// Home hero. 960 wide, but the four kids all stand in the middle 690 so the
// page can crop the two ends on a phone and keep the figures large.
function heroScene() {
  const G = 286; // ground line
  let b = '';
  b += `<rect class="f-ink" width="960" height="330"/>`;
  b += `<circle class="f-green" cx="410" cy="152" r="136"/>`;
  b += `<path class="f-amber" d="M120,${G} A106,106 0 0 1 332,${G} Z"/>`;
  b += `<rect class="f-green" x="636" y="66" width="152" height="${G - 66}" rx="14"/>`;
  b += `<path class="f-mint" d="M846,0 A114,114 0 0 0 960,114 L960,0 Z"/>`;
  b += `<path class="f-gdk" d="M0,0 L96,0 A96,96 0 0 1 0,96 Z"/>`;
  b += `<rect class="f-gdk" y="${G}" width="960" height="${330 - G}"/><rect class="f-paper" y="${G}" width="960" height="5"/>`;
  b += dots(34, 138, 4, 4, 'mint');
  b += dots(862, 170, 4, 3, 'mint');
  // cones at the left end, a kit bag at the right
  b += `<path class="f-amber" d="M30,${G} L43,${G - 32} L56,${G} Z"/><rect class="f-paper" x="36" y="${G - 17}" width="14" height="5"/>`;
  b += `<path class="f-amber" d="M70,${G} L81,${G - 26} L92,${G} Z"/><rect class="f-paper" x="75.2" y="${G - 14}" width="11.6" height="4.4"/>`;
  b += `<rect class="f-amber" x="838" y="${G - 30}" width="74" height="30" rx="11"/><path class="l s-paper" stroke-width="4" d="M856,${G - 30} Q875,${G - 58} 894,${G - 30}"/><rect class="f-paper" x="868" y="${G - 21}" width="14" height="5" rx="2.5"/>`;

  // soccer: planted on the back leg, front leg through the ball
  b += shadow(222, G + 21, 40);
  b += figure({
    at: [214, G], s: 2.02, skin: 'sk1', hair: 'h4', style: 'ponyfly', top: 'paper', bottom: 'green', sock: 'mint', shoe: 'paper',
    sh: [50, 27], hip: [44.6, 56], head: [54.4, 12.6],
    aB: [[37.6, 33], [28.6, 23.6]], aF: [[62.6, 37.6], [72.6, 30.6]],
    lB: [[41.6, 77], [38, 98]], fB: 0,
    lF: [[60.6, 66.6], [78, 71]], fF: -34,
    torsoExtra: chestBand('green'),
  });
  b += `<path class="l s-paper" stroke-width="4.4" stroke-dasharray="1 12" d="M294,232 Q304,216 314,208"/>`;
  b += soccerBall([336, 196], 17, 'cb-bob');

  // basketball: off the ground, both arms up, ball just released
  b += shadow(410, G + 21, 44, 0.4);
  b += figure({
    at: [406, G - 34], s: 2.02, skin: 'sk2', hair: 'h4', style: 'afro', top: 'ink', bottom: 'paper', sock: 'paper', shoe: 'amber', sole: 'ink',
    sh: [49.6, 26.6], hip: [47.6, 56], head: [50.4, 12.4],
    aB: [[42.6, 13.6], [50.6, 0]], aF: [[60.6, 15], [62.6, 0.6]],
    lB: [[39.6, 71.6], [30.6, 86.6]],
    lF: [[57, 73], [53.6, 93]], fF: 34,
    torsoExtra: chestBand('amber'), sleeve: 0.3,
  });
  b += basketball([433, 22], 20, 'cb-float');

  // running: long stride, leaning in, a bib on the chest
  b += `<g class="f-paper"><rect x="446" y="240" width="46" height="7" rx="3.5"/><rect x="434" y="256" width="32" height="7" rx="3.5" opacity=".7"/><rect x="458" y="272" width="22" height="7" rx="3.5" opacity=".45"/></g>`;
  b += shadow(572, G + 21, 38);
  b += figure({
    at: [562, G - 4], s: 2.02, skin: 'sk5', hair: 'h3', style: 'bun', top: 'amber', bottom: 'paper', sock: 'amber', shoe: 'paper',
    sh: [52.6, 27.4], hip: [44, 55], head: [58.4, 13.6],
    aB: [[40, 33.4], [30, 42]], aF: [[64.6, 37], [73.6, 27]],
    lB: [[35, 71.6], [18.6, 70]], fB: 70,
    lF: [[60, 68.6], [65.6, 93.6]], fF: 12,
    torsoExtra: bib(),
  });

  // baseball: batting stance, bat up behind the shoulder, facing the others
  b += shadow(712, G + 21, 42, 0.26);
  const bat = `<path class="l s-wood" stroke-width="6" d="M34.6,24 L24,-5"/><path class="l s-wood" stroke-width="3.6" d="M36.6,32 L33,20"/>`;
  b += figure({
    at: [716, G], s: 2.02, flip: true, skin: 'sk3', hair: 'h4', style: 'cap', cap: 'amber', top: 'paper', bottom: 'ink', pants: true, shoe: 'paper',
    sh: [49, 27], hip: [48, 56], head: [51.6, 12.6],
    aB: [[35, 38], [35, 28]], aF: [[45.6, 40], [37.6, 30.6]],
    lB: [[39.6, 76], [32, 98]], fB: 0,
    lF: [[60, 76], [66.6, 98]], fF: 0,
    prop: bat, order: ['armB', 'legB', 'torso', 'legF', 'head', 'prop', 'armF'],
    torsoExtra: chestBand('ink'), sleeve: 0.34,
  });
  b += baseball([604, 62], 7.4);
  b += `<path class="l s-paper" stroke-width="2.6" stroke-dasharray="1 8" opacity=".8" d="M556,44 Q578,46 594,56"/>`;

  // loose shapes
  b += tri(520, 38, 18, 'amber', 1.2) + sq(826, 140, 28, 'paper', 1.1) + bar(252, 50, -28, 'paper', 1.2) + dot(150, 60, 'amber', 7);
  b += tri(92, 178, -16, 'mint') + dot(806, 40, 'green', 6) + bar(700, 30, 34, 'mint') + sq(300, 108, 14, 'mint', 0.9) + bar(906, 244, -30, 'mint', 0.9);
  return svg('hero', 960, 330, 'Four kids playing soccer, basketball, running and baseball', b, ' preserveAspectRatio="xMidYMax slice"');
}

// Parents page banner: a parent high-fives one child, a sibling holds a ball.
function familyScene() {
  const G = 240, W = 560, H = 266;
  let b = `<rect class="f-ink" width="${W}" height="${H}"/>`;
  b += `<rect class="f-green" x="52" y="24" width="164" height="${G - 24}" rx="14"/>`;
  b += `<circle class="f-amber" cx="300" cy="140" r="86"/>`;
  b += `<path class="f-mint" d="M376,${G} A88,88 0 0 1 552,${G} Z"/>`;
  b += `<rect class="f-gdk" y="${G}" width="${W}" height="${H - G}"/><rect class="f-paper" y="${G}" width="${W}" height="4.4"/>`;
  b += dots(456, 26, 5, 3, 'mint', 14);
  b += dots(14, 150, 2, 4, 'mint', 14);

  // parent: one arm out for the high five, the other on the hip
  b += shadow(136, G + 14, 40, 0.3);
  b += figure({
    at: [132, G], s: 2.12, adult: true, skin: 'sk2', hair: 'h4', style: 'bob', top: 'ink', bottom: 'paper', pants: true, shoe: 'ink',
    sh: [50.6, 25.4], hip: [48.6, 57], head: [52.6, 11.4],
    aB: [[38.6, 40], [36.6, 53.6]], aF: [[64, 34], [76.6, 26.6]],
    lB: [[46, 78], [42, 98]], fB: 0, lF: [[54, 78], [58, 98]], fF: 0,
    sleeve: 1.35,
  });
  // the child reaches up to meet the hand, back heel lifting
  b += shadow(272, G + 14, 32, 0.34);
  b += figure({
    at: [268, G], s: 1.76, flip: true, skin: 'sk1', hair: 'h4', style: 'puffs', top: 'paper', bottom: 'ink', sock: 'paper', shoe: 'paper',
    sh: [51, 26.6], hip: [48.6, 56], head: [53.6, 12.6],
    aB: [[39.6, 38], [33.6, 49]], aF: [[64, 22.6], [74.6, 10]],
    lB: [[43.6, 77], [37, 97]], fB: 16, lF: [[55.6, 77], [59, 98]], fF: 0,
    torsoExtra: chestBand('amber'),
  });
  // the clap
  b += `<g class="l s-paper" stroke-width="3.4"><path d="M213,62 L211,48"/><path d="M226,66 L236,56"/><path d="M199,66 L188,59"/></g>`;

  // sibling: facing us, ball held at the chest in both hands
  b += shadow(464, G + 14, 32, 0.22);
  const ball = soccerBall([50, 44], 10.4);
  b += figure({
    at: [464, G], s: 1.72, skin: 'sk5', hair: 'h3', style: 'pony', top: 'amber', bottom: 'ink', sock: 'paper', shoe: 'ink',
    sh: [50, 26.4], hip: [50, 56], head: [49, 12.4], shB: [41.6, 28], shF: [58.4, 28],
    aB: [[34.6, 40.6], [41, 48]], aF: [[65.4, 40.6], [59, 48]],
    lB: [[45.6, 77], [43, 98]], fB: 0, lF: [[54.6, 77], [57.6, 98]], fF: 0,
    prop: ball, order: ['legB', 'legF', 'torso', 'head', 'prop', 'armB', 'armF'],
  });
  b += tri(30, 56, -14, 'amber', 1.1) + bar(318, 26, -24, 'mint', 1) + sq(396, 96, 22, 'paper', 0.9) + dot(538, 104, 'amber', 6) + quarter(16, 96, 0, 'gdk', 1.2) + tri(400, 40, 26, 'green', 0.9);
  return svg('family', W, H, 'A parent high-fives one child while a sibling holds a soccer ball', b);
}

// Spot: a volleyball player reaching for the ball. Sits on a light section.
function spotVolley() {
  let b = `<circle class="f-green" cx="104" cy="98" r="66"/><path class="f-gdk" d="M38,98 A66,66 0 0 0 170,98 Z"/>`;
  b += `<path class="f-ink" d="M10,160 L10,128 A32,32 0 0 1 42,160 Z"/><circle class="f-amber" cx="168" cy="32" r="26"/>`;
  b += dots(6, 30, 3, 3, 'green', 13, 0.7);
  b += figure({
    at: [100, 150], s: 1.3, skin: 'sk3', hair: 'h1', style: 'braids', top: 'paper', bottom: 'ink', sock: 'paper', shoe: 'paper',
    sh: [50.6, 26.6], hip: [47, 55.6], head: [52.4, 12.6],
    aB: [[38.6, 34], [30, 26.6]], aF: [[58.6, 12.6], [65.6, -1]],
    lB: [[39.6, 71], [28.6, 83]], lF: [[56.6, 72.6], [55, 92]], fF: 30,
    torsoExtra: chestBand('amber'), sleeve: 0.3,
  });
  b += volleyball([168, 32], 15, 'cb-float');
  b += tri(198, 84, 15, 'amber') + bar(194, 122, 40, 'ink', 0.8) + sq(58, 12, 20, 'ink', 0.8) + dot(204, 150, 'green', 4.4) + bar(24, 96, -30, 'gdk', 0.8);
  return svg('spot cb-volley', 220, 170, 'A kid jumping to hit a volleyball', b);
}

// Spot: arms up, confetti. Sits on the dark offer band.
function spotCheer() {
  let b = `<circle class="f-green" cx="110" cy="92" r="66"/><path class="f-gdk" d="M44,92 A66,66 0 0 0 176,92 Z"/>`;
  b += figure({
    at: [110, 150], s: 1.24, skin: 'sk1', hair: 'h4', style: 'bun', top: 'amber', bottom: 'paper', sock: 'paper', shoe: 'ink',
    sh: [50, 26.4], hip: [50, 55], head: [50, 12.4], shB: [42.6, 27], shF: [57.4, 27],
    aB: [[35, 15.6], [27, 1.6]], aF: [[65, 15.6], [73, 1.6]],
    lB: [[39, 70.6], [30, 86]], fB: 40, lF: [[61, 70.6], [70, 86]], fF: 30,
    order: ['legB', 'legF', 'torso', 'head', 'armB', 'armF'], sleeve: 0.3,
  });
  b += `<g class="cb-drift">` + tri(30, 34, 15, 'amber') + sq(190, 40, 25, 'paper', 0.9) + bar(20, 108, 50, 'mint', 0.8) + dot(198, 112, 'amber', 5) + `</g>`;
  b += `<g class="cb-drift2">` + quarter(162, 6, 90, 'mint', 0.8) + tri(204, 74, -20, 'green', 0.8) + dot(12, 66, 'green', 4) + bar(64, 12, -25, 'paper', 0.7) + sq(38, 142, 40, 'mint', 0.7) + tri(184, 148, 10, 'amber', 0.8) + `</g>`;
  return svg('spot cb-cheer', 220, 170, 'A kid jumping with arms up among confetti shapes', b);
}

// Spot: keeping a soccer ball up on one knee.
function spotJuggle() {
  let b = `<rect class="f-amber" x="48" y="24" width="124" height="126" rx="14"/><path class="f-green" d="M152,150 A50,50 0 0 1 202,100 L202,150 Z"/>`;
  b += `<rect class="f-ink" x="14" y="150" width="192" height="6" rx="3"/>`;
  b += dots(12, 40, 2, 4, 'green', 13, 0.7);
  b += figure({
    at: [98, 150], s: 1.2, skin: 'sk5', hair: 'h1', style: 'crop', top: 'ink', bottom: 'paper', sock: 'ink', shoe: 'paper',
    sh: [48, 26.6], hip: [48.6, 56], head: [50, 12.6],
    aB: [[35.6, 31.6], [25.6, 36]], aF: [[62, 31], [73, 24]],
    lB: [[47, 77.6], [45, 98]], fB: 0, lF: [[65, 61.6], [66.6, 81]], fF: 6,
    torsoExtra: chestBand('paper'),
  });
  b += soccerBall([123, 86], 11.6, 'cb-bob');
  b += tri(192, 44, 20, 'ink', 0.9) + bar(30, 118, -36, 'amber', 0.8) + sq(186, 78, 30, 'amber', 0.7) + dot(34, 20, 'ink', 4);
  return svg('spot cb-juggle', 220, 170, 'A kid keeping a soccer ball up on one knee', b);
}

// Spot: a kid with a basketball under one arm, waving.
function spotWave() {
  let b = `<circle class="f-ink" cx="112" cy="88" r="64"/>`;
  b += `<path class="f-mint" d="M22,60 A32,32 0 0 1 54,28 L54,60 Z"/>`;
  b += `<rect class="f-ink" x="14" y="150" width="192" height="6" rx="3"/>`;
  b += dots(176, 26, 3, 3, 'green', 13, 0.7);
  b += figure({
    at: [112, 150], s: 1.2, skin: 'sk2', hair: 'h2', style: 'long', top: 'green', bottom: 'paper', sock: 'amber', shoe: 'paper',
    sh: [50, 26.4], hip: [50, 56], head: [51, 12.4], shB: [42, 28], shF: [58, 28],
    aB: [[33, 38.6], [36.6, 50]], aF: [[68.6, 22], [72.6, 8]],
    lB: [[46, 77], [43.6, 98]], fB: 0, lF: [[54.6, 77], [58, 98]], fF: 0,
    prop: basketball([33, 47], 10.5), order: ['legB', 'legF', 'torso', 'head', 'prop', 'armB', 'armF'],
    torsoExtra: chestBand('paper'),
  });
  b += tri(196, 96, 20, 'amber', 0.9) + bar(28, 104, 40, 'green', 0.8) + sq(160, 16, 24, 'amber', 0.7) + dot(22, 132, 'amber', 4);
  return svg('spot cb-wave', 220, 170, 'A kid waving with a basketball under one arm', b);
}

const drawings = {
  hero: heroScene(), family: familyScene(),
  'spot cb-volley': spotVolley(), 'spot cb-cheer': spotCheer(),
  'spot cb-juggle': spotJuggle(), 'spot cb-wave': spotWave(),
};

// ---------- write into the pages ----------
const pages = ['public/index.html', 'public/for-parents.html'];
for (const page of pages) {
  const file = join(ROOT, page);
  let html = readFileSync(file, 'utf8'), n = 0;
  for (const [name, markup] of Object.entries(drawings)) {
    const open = `<svg class="cb cb-${name}"`;
    const i = html.indexOf(open);
    if (i === -1) continue;
    const j = html.indexOf('</svg>', i) + 6;
    html = html.slice(0, i) + markup + html.slice(j);
    n++;
  }
  writeFileSync(file, html);
  console.log(`${page}: ${n} drawing${n === 1 ? '' : 's'}`);
}

const pv = process.argv.indexOf('--preview');
if (pv !== -1) {
  const css = readFileSync(join(ROOT, 'public/index.html'), 'utf8').match(/\/\* ── Color Blocks[\s\S]*?\/\* ── end Color Blocks ── \*\//);
  const sheet = `<!DOCTYPE html><meta charset="utf-8"><style>:root{--ink:#004643;--green:#5BA888;--green-dk:#3D8A6A;--paper:#FFFFFF;--paper-dim:#F4F7F6;--amber:#C2833B}
body{margin:20px;background:#F4F7F6;font-family:sans-serif}svg{display:block;margin:0 0 20px}${css ? css[0] : ''}
.cb-hero{width:960px;height:330px}.cb-family{width:560px}.cb-spot{width:440px;display:inline-block}.dark{background:#004643;display:inline-block}</style>` +
    drawings.hero + drawings.family + drawings['spot cb-volley'] + `<span class="dark">${drawings['spot cb-cheer']}</span>` + drawings['spot cb-juggle'] + drawings['spot cb-wave'];
  writeFileSync(join(process.argv[pv + 1], 'sheet.html'), sheet);
}
