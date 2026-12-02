/*
 * Scroll controller and agent construction.
 *
 * 1. Opening: the particle field (field.js) runs freely behind the intro.
 * 2. As the Selected Work stage rises, particles organize onto the outlines
 *    of the real tiles (their final rectangles), riding up with the stage.
 * 3. While the stage is pinned, cursor agents carry the real DOM pieces in
 *    from off screen and set them into those outlines. Each outline
 *    dissolves back into the field as its piece lands. Scrolling up runs
 *    the same timeline backwards: agents take the pieces away again.
 * 4. Past the stage, the field fades out and stops rendering.
 *
 * Everything in steps 2–4 is a pure function of scroll position, so it is
 * deterministic, reversible and correct after a refresh or anchor jump.
 * Small screens, reduced motion and short viewports get the static board.
 */
(() => {
  'use strict';

  const build = document.querySelector('.build');
  const stage = build && build.querySelector('.build-stage');
  if (!build || !stage) return;
  const Field = window.Field || { update() {}, setTargets() {}, ok: false };

  const AGENTS = [
    { name: 'layout', color: '#e2553f' },
    { name: 'scout', color: '#d8b46a' },
    { name: 'tracer', color: '#8fb3d9' },
    { name: 'scraper', color: '#9cc8a2' },
    { name: 'review', color: '#c9b8d8' },
  ];

  // Per agent, in order: [piece, kind, pieces that must be placed first].
  const JOBS = [
    [['tg-frame', 'move'], ['tg-cap', 'move', ['tg-frame']]],
    [['tr-frame', 'move'], ['tr-cap', 'move', ['tr-frame']]],
    [['bx-frame', 'move'], ['bx-cap', 'move', ['bx-frame']]],
    [['head', 'move'], ['bx-flow', 'move', ['bx-frame']]],
    [['tg-shot', 'move', ['tg-frame']], ['tg-shot', 'resize']],
  ];

  // Where each piece waits before it is carried in: side, offset along the
  // edge (fraction), rotation, starting scale.
  const START = {
    'head':     ['top', 0.2, -3, 1],
    'tg-frame': ['left', 0.45, -4, 1],
    'tg-shot':  ['bottom', 0.3, 5, 0.55],
    'tg-cap':   ['left', 0.85, 3, 1],
    'tr-frame': ['right', 0.25, 4, 1],
    'tr-cap':   ['right', 0.55, -3, 1],
    'bx-frame': ['right', 0.8, -3, 1],
    'bx-flow':  ['bottom', 0.75, 6, 1],
    'bx-cap':   ['bottom', 0.95, -4, 1],
  };

  const RELEASE = 0.12;
  const OUTLINE_FADE = 0.45;

  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
  const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const easeOut = (x) => 1 - Math.pow(1 - x, 3);

  const reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const wantsLive = () => !reduceMQ.matches && window.innerWidth > 900 && window.innerHeight >= 620;

  const pieces = [...build.querySelectorAll('[data-piece]')].map((el) => ({
    id: el.dataset.piece,
    el,
    slot: el.dataset.slot !== undefined ? Number(el.dataset.slot) : -1,
    tf: '',
    mode: '',
  }));
  const byId = Object.fromEntries(pieces.map((p) => [p.id, p]));
  const slotDone = new Float32Array(8);

  const svg = stage.querySelector('.guides');
  const agentLayer = stage.querySelector('.agents');
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const agents = AGENTS.map((a) => {
    const el = document.createElement('div');
    el.className = 'agent';
    el.hidden = true;
    el.style.setProperty('--c', a.color);
    el.innerHTML =
      '<svg class="agent-arrow" width="18" height="20" viewBox="0 0 18 20">' +
      '<path d="M2 2 L2 16.4 L5.9 12.8 L8.6 18.6 L11.1 17.5 L8.5 11.8 L13.6 11.8 Z" fill="var(--c)" ' +
      'stroke="#0b0b0a" stroke-width="1.2" stroke-linejoin="round"/></svg>' +
      `<span class="agent-label">${a.name}</span><span class="agent-dim"></span><span class="agent-ring"></span>`;
    agentLayer.appendChild(el);
    const lines = [0, 1].map(() => {
      const ln = document.createElementNS(SVG_NS, 'line');
      ln.setAttribute('stroke', a.color);
      ln.style.display = 'none';
      svg.appendChild(ln);
      return ln;
    });
    return {
      ...a, el, lines, segs: [],
      ring: el.querySelector('.agent-ring'),
      dim: el.querySelector('.agent-dim'),
      tf: '', shown: false, press: false, dimText: '', lineOn: [false, false],
    };
  });

  let live = false;
  let L = null;  // stage size
  let T = 1;     // timeline length (choreography seconds)

  // ---------- geometry ----------

  function measure() {
    pieces.forEach((p) => { p.el.style.transform = 'none'; p.tf = ''; });
    const sr = stage.getBoundingClientRect();
    L = { W: sr.width, H: sr.height };
    for (const p of pieces) {
      const r = p.el.getBoundingClientRect();
      p.x = r.left - sr.left;
      p.y = r.top - sr.top;
      p.w = r.width;
      p.h = r.height;
    }
    Field.setTargets(pieces.filter((p) => p.slot >= 0).map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h, slot: p.slot })));
  }

  function grabPoint(p, S, g) {
    const w = p.w * S.sx;
    const h = p.h * S.sy;
    const cx = w / 2;
    const cy = h / 2;
    const lx = g[0] * w - cx;
    const ly = g[1] * h - cy;
    const a = (S.r * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [p.x + S.tx + cx + lx * c - ly * s, p.y + S.ty + cy + lx * s + ly * c];
  }

  function transformOf(p, S) {
    const cx = (p.w * S.sx) / 2;
    const cy = (p.h * S.sy) / 2;
    return `translate3d(${(S.tx + cx).toFixed(2)}px,${(S.ty + cy).toFixed(2)}px,0) rotate(${S.r.toFixed(3)}deg) ` +
      `translate(${(-cx).toFixed(2)}px,${(-cy).toFixed(2)}px) scale(${S.sx.toFixed(4)},${S.sy.toFixed(4)})`;
  }

  const nd = (a, b) => Math.min(1.5, Math.hypot((a[0] - b[0]) / L.W, (a[1] - b[1]) / L.H));

  // ---------- schedule ----------

  function schedule() {
    // Start states: fully outside the stage on the chosen side.
    for (const p of pieces) {
      const [side, f, rot, s0] = START[p.id] || ['bottom', 0.5, 0, 1];
      const w = p.w * s0;
      const h = p.h * s0;
      let X; let Y;
      if (side === 'left') { X = -w - 80; Y = f * (L.H - h); }
      else if (side === 'right') { X = L.W + 80; Y = f * (L.H - h); }
      else if (side === 'top') { X = f * (L.W - w); Y = -h - 80; }
      else { X = f * (L.W - w); Y = L.H + 80; }
      p.side = side;
      p.S0 = { tx: X - p.x, ty: Y - p.y, r: rot, sx: s0, sy: s0 };
      p.legs = [];
    }

    // Legs per piece, chained: carried in, then (optionally) sized.
    const queues = JOBS.map((list, ai) => list.map(([id, kind, after = []]) => {
      const p = byId[id];
      const leg = { kind, agent: ai, p };
      p.legs.push(leg);
      return { p, leg, after: after.map((d) => byId[d]) };
    }));
    for (const p of pieces) {
      let S = p.S0;
      p.legs.forEach((leg, i) => {
        leg.a = S;
        leg.b = leg.kind === 'resize' ? { ...S, sx: 1, sy: 1 } : { tx: 0, ty: 0, r: 0, sx: S.sx, sy: S.sy };
        // Held by the edge that enters first, so the cursor leads the piece in.
        const lead = { left: [0.9, 0.4], right: [0.1, 0.4], top: [0.4, 0.88], bottom: [0.5, 0.12] }[p.side];
        leg.grab = leg.kind === 'resize' ? [1, 1] : lead;
        leg.sign = i % 2 ? 1 : -1;
        S = leg.b;
      });
    }

    const done = new Map();
    const st = agents.map((ag, i) => {
      ag.segs = [];
      return { t: i * 0.18, pos: null, q: queues[i], k: 0 };
    });

    let remaining = st.reduce((n, s) => n + s.q.length, 0);
    while (remaining > 0) {
      let best = null;
      st.forEach((s, i) => {
        const job = s.q[s.k];
        if (!job) return;
        const li = job.p.legs.indexOf(job.leg);
        let ready = 0;
        if (li > 0) {
          const prev = job.p.legs[li - 1];
          if (!done.has(prev)) return;
          ready = done.get(prev);
        }
        for (const d of job.after) {
          const last = d.legs[d.legs.length - 1];
          if (!done.has(last)) return;
          ready = Math.max(ready, done.get(last) - 0.25);
        }
        const g = grabPoint(job.p, job.leg.a, job.leg.grab);
        const travel = s.pos ? 0.35 + 0.8 * nd(s.pos, g) : 0;
        const hover = job.leg.kind === 'resize' ? 0.22 : 0;
        const begin = Math.max(s.t, ready - travel - hover);
        if (!best || begin < best.begin) best = { s, i, job, g, travel, hover, begin };
      });
      if (!best) break;
      const { s, i, job, g, travel, hover, begin } = best;
      const ag = agents[i];
      const { leg, p } = job;
      if (s.pos && travel > 0) ag.segs.push({ k: 'travel', t0: begin, t1: begin + travel, a: s.pos, b: g, sign: ag.segs.length % 2 ? 1 : -1 });
      const gEnd = grabPoint(p, leg.b, leg.grab);
      leg.h0 = begin + travel;
      leg.p0 = leg.h0 + hover;
      leg.t0 = leg.p0 + (leg.kind === 'resize' ? 0.08 : 0);
      leg.t1 = leg.t0 + (leg.kind === 'resize' ? 0.5 : 0.75 + 0.45 * nd(g, gEnd));
      leg.r1 = leg.t1 + RELEASE;
      ag.segs.push({ k: 'leg', t0: leg.h0, t1: leg.r1, p, leg });
      done.set(leg, leg.r1);
      s.pos = gEnd;
      s.t = leg.r1;
      s.k++;
      remaining--;
    }

    // Leave toward the nearest edge.
    T = 0;
    st.forEach((s, i) => {
      const ag = agents[i];
      const [x, y] = s.pos;
      const exits = [[-180, y], [L.W + 60, y], [x, -60], [x, L.H + 60]];
      const d = [x, L.W - x, y, L.H - y];
      const exit = exits[d.indexOf(Math.min(...d))];
      const t0 = s.t + 0.08;
      const t1 = t0 + 0.4 + 0.6 * nd(s.pos, exit);
      ag.segs.push({ k: 'travel', t0, t1, a: s.pos, b: exit, sign: i % 2 ? 1 : -1 });
      ag.start = ag.segs[0].t0;
      ag.end = t1;
      T = Math.max(T, t1);
    });

    // Outline release time per slot: when its piece finally lands.
    for (const p of pieces) {
      if (p.slot >= 0) p.slotAt = p.legs[p.legs.length - 1].t1;
    }
  }

  // ---------- evaluation ----------

  function stateAt(p, t) {
    let S = p.S0;
    for (const leg of p.legs) {
      if (t >= leg.t1) { S = leg.b; continue; }
      if (t > leg.t0) {
        const x = (t - leg.t0) / (leg.t1 - leg.t0);
        const e = easeInOut(x);
        const A = leg.a;
        const B = leg.b;
        let tx = A.tx + (B.tx - A.tx) * e;
        let ty = A.ty + (B.ty - A.ty) * e;
        if (leg.kind !== 'resize') {
          const dx = B.tx - A.tx;
          const dy = B.ty - A.ty;
          const len = Math.hypot(dx, dy);
          if (len > 1) {
            const bulge = Math.sin(Math.PI * e) * Math.min(90, len * 0.08) * leg.sign;
            tx += (-dy / len) * bulge;
            ty += (dx / len) * bulge;
          }
        }
        return { tx, ty, r: A.r + (B.r - A.r) * easeOut(x), sx: A.sx + (B.sx - A.sx) * e, sy: A.sy + (B.sy - A.sy) * e };
      }
      break;
    }
    return S;
  }

  function cursorAt(ag, t) {
    if (t < ag.start || t >= ag.end) return null;
    let last = null;
    for (const sg of ag.segs) {
      if (t < sg.t0) break;
      last = sg;
      if (t >= sg.t1) continue;
      if (sg.k === 'travel') {
        const e = easeInOut((t - sg.t0) / (sg.t1 - sg.t0));
        const [ax, ay] = sg.a;
        const [bx, by] = sg.b;
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy) || 1;
        const bend = Math.min(70, len * 0.14) * sg.sign;
        const cx = (ax + bx) / 2 + (-dy / len) * bend;
        const cy = (ay + by) / 2 + (dx / len) * bend;
        const u = 1 - e;
        return { p: [u * u * ax + 2 * u * e * cx + e * e * bx, u * u * ay + 2 * u * e * cy + e * e * by] };
      }
      const { p, leg } = sg;
      const S = stateAt(p, t);
      const clickAt = leg.kind === 'resize' ? leg.p0 : leg.t1;
      return {
        p: grabPoint(p, S, leg.grab),
        press: leg.kind === 'resize' ? t >= leg.p0 && t < leg.t0 + 0.05 : t >= leg.t1 - 0.05 && t < leg.r1,
        ringQ: t >= clickAt ? (t - clickAt) / 0.4 : -1,
        dim: leg.kind === 'resize' && t >= leg.p0 ? `${Math.round(p.w * S.sx)} × ${Math.round(p.h * S.sy)}` : '',
      };
    }
    if (last && last.k === 'travel') return { p: last.b };
    if (last) return { p: grabPoint(last.p, last.leg.b, last.leg.grab) };
    return null;
  }

  function renderConstruction(t) {
    for (const p of pieces) {
      const tf = transformOf(p, stateAt(p, t));
      if (tf !== p.tf) { p.el.style.transform = tf; p.tf = tf; }
      let mode = '';
      let color = '';
      for (const leg of p.legs) {
        if (leg.kind === 'resize' && t >= leg.h0 && t < leg.p0) { mode = 'hover'; color = AGENTS[leg.agent].color; }
        else if (t >= leg.p0 && t < leg.r1) { mode = 'sel'; color = AGENTS[leg.agent].color; }
      }
      if (mode !== p.mode) {
        if (mode) p.el.dataset.mode = mode; else delete p.el.dataset.mode;
        p.el.style.setProperty('--sel-o', mode === 'sel' ? '1' : mode === 'hover' ? '0.5' : '0');
        p.mode = mode;
      }
      if (color) p.el.style.setProperty('--sel', color);
      if (p.slot >= 0) slotDone[p.slot] = smooth(p.slotAt, p.slotAt + OUTLINE_FADE, t);
    }

    agents.forEach((ag) => {
      // Alignment guides for the piece this agent is setting down.
      let guide = null;
      for (const sg of ag.segs) {
        if (sg.k !== 'leg' || t < sg.leg.t0 || t >= sg.leg.r1) continue;
        const { leg, p } = sg;
        const e = (t - leg.t0) / (leg.t1 - leg.t0);
        const op = t < leg.t1 ? clamp((e - 0.5) / 0.35) : 1 - (t - leg.t1) / RELEASE;
        if (op > 0) guide = leg.kind === 'resize' ? { x: p.x + p.w, y: p.y + p.h, op } : { x: p.x, y: p.y, op };
      }
      ag.lines.forEach((ln, k) => {
        const on = !!guide;
        if (on) {
          if (k === 0) { ln.setAttribute('x1', guide.x); ln.setAttribute('x2', guide.x); ln.setAttribute('y1', 0); ln.setAttribute('y2', L.H); }
          else { ln.setAttribute('y1', guide.y); ln.setAttribute('y2', guide.y); ln.setAttribute('x1', 0); ln.setAttribute('x2', L.W); }
          ln.style.opacity = (guide.op * 0.7).toFixed(3);
        }
        if (on !== ag.lineOn[k]) { ln.style.display = on ? '' : 'none'; ag.lineOn[k] = on; }
      });

      const c = cursorAt(ag, t);
      const shown = !!c;
      if (shown !== ag.shown) { ag.el.hidden = !shown; ag.shown = shown; }
      if (!c) return;
      const tf = `translate3d(${(c.p[0] - 2).toFixed(1)}px,${(c.p[1] - 2).toFixed(1)}px,0)`;
      if (tf !== ag.tf) { ag.el.style.transform = tf; ag.tf = tf; }
      const press = !!c.press;
      if (press !== ag.press) {
        if (press) ag.el.dataset.press = ''; else delete ag.el.dataset.press;
        ag.press = press;
      }
      const ringOn = c.ringQ !== undefined && c.ringQ >= 0 && c.ringQ < 1;
      ag.ring.style.opacity = ringOn ? (0.8 * (1 - c.ringQ)).toFixed(3) : '0';
      if (ringOn) ag.ring.style.transform = `scale(${(0.5 + c.ringQ).toFixed(3)})`;
      const dim = c.dim || '';
      if (dim !== ag.dimText) { ag.dim.textContent = dim; ag.dimText = dim; }
    });
  }

  // ---------- scroll frame ----------

  // The build is a sequence, not a scrub: once the section scrolls into
  // view, the page glides onto it, scroll locks, the choreography plays on
  // its own clock, and scroll unlocks once the board is finished.
  const TRIGGER = 0.45; // start when the section's top passes 45% of the viewport
  const GLIDE_MS = 750;
  const SPEED = 1.3;     // choreography seconds per real second
  let playT = 0;
  let phase = 'idle';   // idle → glide → play → done
  let lockY = 0;

  const docTop = (el) => el.getBoundingClientRect().top + window.scrollY;
  const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

  function finish() {
    phase = 'done';
    playT = T;
    unlock();
    document.documentElement.dataset.built = '1';
    document.dispatchEvent(new Event('build:done'));
  }

  // ---------- input lock ----------

  const KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Space', ' ', 'End', 'Home']);
  const block = (e) => { if (e.cancelable) e.preventDefault(); };
  const blockKey = (e) => { if (KEYS.has(e.key) || KEYS.has(e.code)) block(e); };
  let locked = false;
  function lock() {
    if (locked) return;
    locked = true;
    window.addEventListener('wheel', block, { passive: false });
    window.addEventListener('touchmove', block, { passive: false });
    window.addEventListener('keydown', blockKey);
  }
  function unlock() {
    if (!locked) return;
    locked = false;
    window.removeEventListener('wheel', block);
    window.removeEventListener('touchmove', block);
    window.removeEventListener('keydown', blockKey);
  }

  function start() {
    phase = 'glide';
    playT = 0;
    lock();
    const from = window.scrollY;
    lockY = docTop(build);
    const t0 = performance.now();
    requestAnimationFrame(function glide(now) {
      if (phase !== 'glide') return;
      const k = clamp((now - t0) / GLIDE_MS);
      window.scrollTo({ top: from + (lockY - from) * ease(k), behavior: 'instant' });
      frame(true);
      if (k < 1) return requestAnimationFrame(glide);
      phase = 'play';
      let last = now;
      requestAnimationFrame(function play(n) {
        if (phase !== 'play') return;
        playT = Math.min(T, playT + Math.max(0, Math.min(0.05, (n - last) / 1000)) * SPEED);
        last = n;
        if (playT >= T) {
          finish();
          frame(true);
          return;
        }
        frame(true);
        requestAnimationFrame(play);
      });
    });
  }

  // ---------- frame ----------

  let lastKey = '';
  function frame(force) {
    const vh = window.innerHeight;
    if (!live) {
      // Static board: the field only lives behind the intro.
      Field.update({ organize: 0, intensity: clamp(1 - window.scrollY / (vh * 0.95)), offset: [0, 0], slotDone });
      return;
    }
    const br = build.getBoundingClientRect();
    if (phase === 'idle' && br.top < vh * TRIGGER) start();
    // Hold the page in place while the sequence runs (catches scrollbar drags).
    if (phase === 'play' && Math.abs(window.scrollY - lockY) > 1) {
      window.scrollTo({ top: lockY, behavior: 'instant' });
    }
    const sr = stage.getBoundingClientRect();
    const key = `${playT.toFixed(4)}|${sr.top.toFixed(1)}`;
    if (!force && key === lastKey) return;
    lastKey = key;

    renderConstruction(playT);

    // Particles gather into outlines as the stage rises into view, ride with
    // it, then fade out once the finished board scrolls away.
    const organize = smooth(0.95, 0.15, sr.top / vh);
    // Dim the field behind the finished board so the tiles read first.
    let landed = 0;
    for (const p of pieces) if (p.slot >= 0) landed += slotDone[p.slot];
    const calm = 1 - 0.45 * (landed / 5);
    const intensity = (sr.top < 0 ? clamp(1 + sr.top / (vh * 0.75)) : 1) * calm;
    Field.update({ organize, intensity, offset: [sr.left, sr.top], slotDone });
  }

  let raf = 0;
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; frame(false); });
  };

  // ---------- mode switching ----------

  function setLive(on) {
    live = on;
    build.classList.toggle('is-live', on);
    if (!on) {
      pieces.forEach((p) => {
        p.el.style.transform = '';
        p.el.style.removeProperty('--sel-o');
        delete p.el.dataset.mode;
        p.tf = '';
        p.mode = '';
      });
      agents.forEach((ag) => {
        ag.el.hidden = true;
        ag.shown = false;
        ag.lines.forEach((ln) => { ln.style.display = 'none'; });
        ag.lineOn = [false, false];
      });
      Field.setTargets([]);
    }
  }

  function relayout() {
    const want = wantsLive();
    if (want !== live) setLive(want);
    if (live) {
      measure();
      schedule();
      // Landing (or reloading) already past the start of the section: show it finished.
      if (phase === 'idle' && build.getBoundingClientRect().top < 0) finish();
      if (phase === 'done') playT = T;
    } else if (phase !== 'done') {
      finish();
    }
    lastKey = '';
    frame(true);
  }

  let resizeQueued = false;
  const onResize = () => {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(() => { resizeQueued = false; relayout(); });
  };

  // Keyboard: tabbing into an unfinished board jumps to the finished state.
  build.addEventListener('focusin', () => {
    if (!live) return;
    const target = document.getElementById('work').getBoundingClientRect().top + window.scrollY;
    if (phase !== 'done') finish();
    if (window.scrollY < target - 2) window.scrollTo({ top: target, behavior: 'instant' });
  });

  // In-page links (e.g. the Work nav link) go straight to the finished board.
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('a[href^="#"]') && phase !== 'done') finish();
  });

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize);
  reduceMQ.addEventListener('change', onResize);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(onResize);
  window.addEventListener('load', onResize);
  relayout();

  // Test hook.
  window.__site = {
    live: () => live,
    T: () => T,
    playT: () => playT,
    phase: () => phase,
    snapshot: () => JSON.stringify([pieces.map((p) => p.tf), agents.map((a) => [a.tf, a.shown]), [...slotDone]]),
  };
})();
