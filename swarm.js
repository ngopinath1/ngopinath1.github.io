/*
 * Agent swarm: cursor agents carry each piece of the page in from off screen
 * and set it in place as it scrolls into view. The hero is never touched.
 *
 * Every piece of the page below the hero is a "unit": a real element (and
 * optionally one nested child) with its own short timeline, played in real
 * time once the unit's top passes TRIGGER of the viewport height. All state
 * at time tau is a pure function of tau, so frames never accumulate error.
 * A unit that leaves the viewport in either direction is reset off screen,
 * so it assembles again whenever you come across it, scrolling down or up.
 */
(() => {
  'use strict';

  const AGENTS = [
    { name: 'layout',  color: '#d0533f' },
    { name: 'scout',   color: '#b97a12' },
    { name: 'tracer',  color: '#3d7fc0' },
    { name: 'scraper', color: '#3a9160' },
    { name: 'scorer',  color: '#bd4f8a' },
    { name: 'cluster', color: '#6a62cc' },
    { name: 'alert',   color: '#1d8f85' },
    { name: 'review',  color: '#786d60' },
  ];

  // [selector, nested child selector]. The child is brought in by a second
  // agent once its parent is placed; .showcase-shot is also resized.
  const UNITS = [
    ['#work .section-heading'],
    ['#work .project-card.showcase', '.showcase-shot'],
    ['#work .project-grid > .project-card'],
    ['#earlier .section-heading'],
    ['#earlier .compact-list > article'],
    ['#leadership .section-heading'],
    ['#leadership .timeline-row'],
    ['#leadership .awards'],
    ['#skills .section-heading'],
    ['#skills .skills-table > div'],
    ['#contact .contact-card', '.contact-actions'],
  ];

  const TRIGGER = 0.88;  // a unit plays once it is this far into the viewport, from either edge
  const STAGGER = 90;    // ms between units that trigger in the same moment
  const RELEASE = 0.1;
  const SNAP = 0.45;

  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const easeOut = (x) => 1 - Math.pow(1 - x, 3);
  const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const easeIn = (x) => x * x;
  const hash = (s) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return ((h >>> 0) % 10000) / 10000;
  };

  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  let api = null;
  const start = () => { if (!api && !mq.matches) api = createSwarm(); };
  const stop = () => { if (api) { api.destroy(); api = null; } };
  mq.addEventListener('change', () => (mq.matches ? stop() : start()));
  start();

  function createSwarm() {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const root = document.documentElement;
    const overlay = document.createElement('div');
    overlay.className = 'swarm-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'swarm-guides');
    overlay.appendChild(svg);
    document.body.appendChild(overlay);
    root.classList.add('swarm-live');

    // ---------- units ----------

    const units = [];
    for (const [sel, childSel] of UNITS) {
      document.querySelectorAll(sel).forEach((el) => {
        const i = units.length;
        const pieces = [{ el, k: 0 }];
        const child = childSel && el.querySelector(childSel);
        if (child) pieces.push({ el: child, k: 1, resize: child.matches('.showcase-shot') });
        pieces.forEach((p) => {
          p.el.classList.add('swarm-piece');
          p.agent = makeAgent(AGENTS[(i * 3 + p.k) % AGENTS.length]);
          p.tf = null;
          p.mode = '';
          p.snap = -1;
        });
        units.push({ i, el, section: el.closest('section') || document.body, pieces, state: 'idle', startAt: 0, T: 0 });
      });
    }

    function makeAgent(a) {
      const el = document.createElement('div');
      el.className = 'sw-agent';
      el.hidden = true;
      el.style.setProperty('--c', a.color);
      el.innerHTML =
        '<svg class="sw-arrow" width="18" height="20" viewBox="0 0 18 20">' +
        '<path d="M2 2 L2 16.4 L5.9 12.8 L8.6 18.6 L11.1 17.5 L8.5 11.8 L13.6 11.8 Z" fill="var(--c)" ' +
        'stroke="#fff" stroke-width="1.3" stroke-linejoin="round"/></svg>' +
        `<span class="sw-label">${a.name}</span><span class="sw-dim"></span><span class="sw-ring"></span>`;
      overlay.appendChild(el);
      const lines = [0, 1].map(() => {
        const ln = document.createElementNS(SVG_NS, 'line');
        ln.setAttribute('stroke', a.color);
        ln.style.display = 'none';
        svg.appendChild(ln);
        return ln;
      });
      return {
        ...a, el, lines,
        ring: el.querySelector('.sw-ring'),
        dim: el.querySelector('.sw-dim'),
        tf: '', shown: false, press: false, ringOn: false, dimText: '', lineOn: [false, false],
      };
    }

    // ---------- geometry ----------

    // Final (assembled) boxes in document coordinates.
    function measure(u) {
      u.pieces.forEach((p) => { p.el.style.transform = 'none'; p.tf = null; });
      let top = Infinity;
      let bottom = -Infinity;
      u.pieces.forEach((p) => {
        const r = p.el.getBoundingClientRect();
        p.x = r.left + window.scrollX;
        p.y = r.top + window.scrollY;
        p.w = r.width;
        p.h = r.height;
        top = Math.min(top, p.y);
        bottom = Math.max(bottom, p.y + p.h);
      });
      u.top = top;
      u.bottom = bottom;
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

    // ---------- choreography for one unit ----------

    function build(u) {
      const vw = document.documentElement.clientWidth;
      const main = u.pieces[0];
      const side = main.w > vw * 0.6
        ? (u.i % 2 ? 'right' : 'left')
        : (main.x + main.w / 2 < vw / 2 ? 'left' : 'right');
      const key = String(u.i);
      u.T = 0;

      u.pieces.forEach((p, k) => {
        const s0 = p.resize ? 0.6 : 1;
        const w0 = p.w * s0;
        // Fully off screen, with room for the cursor label to hide too.
        const startX = side === 'left' ? -w0 - 140 : vw + 40;
        p.S0 = {
          tx: startX - p.x,
          ty: (hash(key + k + 'y') - 0.5) * 90,
          r: (hash(key + k + 'r') - 0.5) * 8,
          sx: s0,
          sy: s0,
        };
        // Held near the leading edge, so the cursor shows first and pulls it in.
        p.grab = [side === 'left' ? 0.86 : 0.14, 0.3 + 0.35 * hash(key + k + 'g')];

        const t0 = k === 0 ? 0 : u.pieces[0].legs[0].t1 + 0.04;
        const dur = 0.5 + 0.3 * Math.min(1.5, Math.abs(p.S0.tx) / vw);
        const move = {
          kind: 'move', a: p.S0, b: { tx: 0, ty: 0, r: 0, sx: s0, sy: s0 }, grab: p.grab,
          t0, t1: t0 + dur, sign: hash(key + k + 's') > 0.5 ? 1 : -1,
        };
        move.r1 = move.t1 + RELEASE;
        p.legs = [move];
        const segs = [{ k: 'leg', t0, t1: move.r1, leg: move }];
        let pos = grabPoint(p, move.b, move.grab);
        let t = move.r1;

        if (p.resize) {
          const corner = [1, 1];
          const cp = grabPoint(p, move.b, corner);
          const travel = 0.2 + 0.3 * Math.min(1, Math.hypot(cp[0] - pos[0], cp[1] - pos[1]) / vw);
          segs.push({ k: 'travel', t0: t, t1: t + travel, a: pos, b: cp, ease: easeInOut, sign: 1 });
          const rs = { kind: 'resize', a: move.b, b: { ...move.b, sx: 1, sy: 1 }, grab: corner };
          rs.h0 = t + travel;
          rs.p0 = rs.h0 + 0.14;
          rs.t0 = rs.p0 + 0.06;
          rs.t1 = rs.t0 + 0.42;
          rs.r1 = rs.t1 + RELEASE;
          p.legs.push(rs);
          segs.push({ k: 'leg', t0: rs.h0, t1: rs.r1, leg: rs });
          pos = grabPoint(p, rs.b, corner);
          t = rs.r1;
        }

        // Leave the way it came.
        const exit = [side === 'left' ? -220 : vw + 60, pos[1] + (hash(key + k + 'e') - 0.5) * 140];
        const exitDur = 0.32 + 0.25 * Math.min(1.5, Math.abs(exit[0] - pos[0]) / vw);
        segs.push({ k: 'travel', t0: t + 0.06, t1: t + 0.06 + exitDur, a: pos, b: exit, ease: easeIn, sign: -1 });
        p.agent.segs = segs;
        p.agent.start = t0;
        p.agent.end = t + 0.06 + exitDur;
        u.T = Math.max(u.T, p.agent.end, p.legs[p.legs.length - 1].t1 + SNAP);
      });
    }

    function stateAt(p, t) {
      let S = p.S0;
      for (const leg of p.legs) {
        if (t >= leg.t1) { S = leg.b; continue; }
        if (t > leg.t0) {
          const x = (t - leg.t0) / (leg.t1 - leg.t0);
          const e = leg.kind === 'move' ? easeOut(x) : easeInOut(x);
          const A = leg.a;
          const B = leg.b;
          let tx = A.tx + (B.tx - A.tx) * e;
          let ty = A.ty + (B.ty - A.ty) * e;
          if (leg.kind === 'move') {
            const dx = B.tx - A.tx;
            const dy = B.ty - A.ty;
            const len = Math.hypot(dx, dy);
            if (len > 1) {
              const bulge = Math.sin(Math.PI * e) * Math.min(80, len * 0.06) * leg.sign;
              tx += (-dy / len) * bulge;
              ty += (dx / len) * bulge;
            }
          }
          return { tx, ty, r: A.r + (B.r - A.r) * e, sx: A.sx + (B.sx - A.sx) * e, sy: A.sy + (B.sy - A.sy) * e };
        }
        break;
      }
      return S;
    }

    function cursorAt(p, t) {
      const ag = p.agent;
      if (t < ag.start || t >= ag.end) return null;
      let last = null;
      for (const sg of ag.segs) {
        if (t < sg.t0) break;
        last = sg;
        if (t >= sg.t1) continue;
        if (sg.k === 'travel') {
          const e = sg.ease((t - sg.t0) / (sg.t1 - sg.t0));
          const [ax, ay] = sg.a;
          const [bx, by] = sg.b;
          const dx = bx - ax;
          const dy = by - ay;
          const len = Math.hypot(dx, dy) || 1;
          const bend = Math.min(60, len * 0.12) * sg.sign;
          const cx = (ax + bx) / 2 + (-dy / len) * bend;
          const cy = (ay + by) / 2 + (dx / len) * bend;
          const u = 1 - e;
          return { p: [u * u * ax + 2 * u * e * cx + e * e * bx, u * u * ay + 2 * u * e * cy + e * e * by] };
        }
        const { leg } = sg;
        const S = stateAt(p, t);
        const clickAt = leg.kind === 'resize' ? leg.p0 : leg.t1;
        return {
          p: grabPoint(p, S, leg.grab),
          press: leg.kind === 'resize' ? t >= leg.p0 && t < leg.t0 + 0.06 : t >= leg.t1 - 0.04 && t < leg.r1,
          ringQ: t >= clickAt ? (t - clickAt) / 0.4 : -1,
          dim: leg.kind === 'resize' && t >= leg.p0 ? `${Math.round(p.w * S.sx)} × ${Math.round(p.h * S.sy)}` : '',
        };
      }
      // Between segments: hold where the last one ended.
      if (last && last.k === 'travel') return { p: last.b };
      if (last) return { p: grabPoint(p, last.leg.b, last.leg.grab) };
      return null;
    }

    // ---------- render ----------

    function render(u, t) {
      const sy = window.scrollY;
      const vw = document.documentElement.clientWidth;
      let band = null; // the unit's section, so guides stay inside it
      for (const p of u.pieces) {
        const tf = transformOf(p, stateAt(p, t));
        if (tf !== p.tf) { p.el.style.transform = tf; p.tf = tf; }

        let mode = '';
        let snap = 0;
        let guide = null;
        for (const leg of p.legs) {
          const from = leg.kind === 'resize' ? leg.h0 : leg.t0;
          if (leg.kind === 'resize' && t >= leg.h0 && t < leg.p0) mode = 'hover';
          else if (t >= (leg.kind === 'resize' ? leg.p0 : from) && t < leg.r1) mode = 'sel';
          if (t >= leg.t0 && t < leg.r1) {
            const e = (t - leg.t0) / (leg.t1 - leg.t0);
            const op = t < leg.t1 ? clamp((e - 0.55) / 0.35) : 1 - (t - leg.t1) / RELEASE;
            if (op > 0) {
              guide = leg.kind === 'resize'
                ? { x: p.x + p.w, y: p.y + p.h, op }
                : { x: p.x, y: p.y, op };
            }
          }
        }
        const lastLeg = p.legs[p.legs.length - 1];
        if (t >= lastLeg.t1 && t < lastLeg.t1 + SNAP) snap = 1 - (t - lastLeg.t1) / SNAP;
        if (mode !== p.mode) {
          if (mode) p.el.dataset.swarm = mode; else delete p.el.dataset.swarm;
          p.mode = mode;
        }
        const sv = Math.round(snap * 100) / 100;
        if (sv !== p.snap) { p.el.style.setProperty('--snap', sv); p.snap = sv; }
        p.el.style.setProperty('--sel', p.agent.color);

        // Alignment guides, in viewport coordinates.
        const ag = p.agent;
        if (guide && !band) band = u.section.getBoundingClientRect();
        ag.lines.forEach((ln, k) => {
          const on = !!guide;
          if (on) {
            if (k === 0) {
              ln.setAttribute('x1', guide.x); ln.setAttribute('x2', guide.x);
              ln.setAttribute('y1', band.top.toFixed(1)); ln.setAttribute('y2', band.bottom.toFixed(1));
            } else {
              const y = guide.y - sy;
              ln.setAttribute('y1', y); ln.setAttribute('y2', y);
              ln.setAttribute('x1', 0); ln.setAttribute('x2', vw);
            }
            ln.style.opacity = (guide.op * 0.75).toFixed(3);
          }
          if (on !== ag.lineOn[k]) { ln.style.display = on ? '' : 'none'; ag.lineOn[k] = on; }
        });

        // Cursor.
        const c = cursorAt(p, t);
        const shown = !!c;
        if (shown !== ag.shown) { ag.el.hidden = !shown; ag.shown = shown; }
        if (!c) continue;
        const tfc = `translate3d(${(c.p[0] - 2).toFixed(1)}px,${(c.p[1] - sy - 2).toFixed(1)}px,0)`;
        if (tfc !== ag.tf) { ag.el.style.transform = tfc; ag.tf = tfc; }
        const press = !!c.press;
        if (press !== ag.press) {
          if (press) ag.el.dataset.press = ''; else delete ag.el.dataset.press;
          ag.press = press;
        }
        const ringOn = c.ringQ !== undefined && c.ringQ >= 0 && c.ringQ < 1;
        if (ringOn) {
          ag.ring.style.transform = `scale(${(0.5 + c.ringQ).toFixed(3)})`;
          ag.ring.style.opacity = (0.8 * (1 - c.ringQ)).toFixed(3);
        } else if (ag.ringOn) {
          ag.ring.style.opacity = '0';
        }
        ag.ringOn = ringOn;
        const dim = c.dim || '';
        if (dim !== ag.dimText) { ag.dim.textContent = dim; ag.dimText = dim; }
      }
    }

    function hideAgents(u) {
      for (const p of u.pieces) {
        const ag = p.agent;
        if (ag.shown) { ag.el.hidden = true; ag.shown = false; }
        ag.lines.forEach((ln, k) => { if (ag.lineOn[k]) { ln.style.display = 'none'; ag.lineOn[k] = false; } });
      }
    }

    // ---------- unit lifecycle ----------

    let lastStart = 0;
    let raf = 0;

    function park(u) {
      // Off screen, waiting to be carried in.
      measure(u);
      build(u);
      u.state = 'idle';
      u.pieces.forEach((p) => p.el.classList.remove('is-moving'));
      render(u, 0);
      hideAgents(u);
    }

    function play(u, now) {
      measure(u);
      build(u);
      u.state = 'playing';
      // Stagger units that trigger together, but never keep one waiting long.
      u.startAt = Math.max(now, Math.min(lastStart + STAGGER, now + 400));
      lastStart = u.startAt;
      u.pieces.forEach((p) => p.el.classList.add('is-moving'));
      loop();
    }

    function finish(u) {
      u.state = 'done';
      u.pieces.forEach((p) => {
        p.el.style.transform = '';
        p.el.style.removeProperty('--snap');
        p.el.classList.remove('is-moving');
        delete p.el.dataset.swarm;
        p.tf = null;
        p.mode = '';
        p.snap = -1;
      });
      hideAgents(u);
    }

    function loop() {
      if (!raf) raf = requestAnimationFrame(tick);
    }

    function tick(now) {
      raf = 0;
      let active = false;
      for (const u of units) {
        if (u.state !== 'playing') continue;
        const t = (now - u.startAt) / 1000;
        if (t >= u.T) {
          finish(u);
          if (u.top > window.scrollY + window.innerHeight || u.bottom < window.scrollY) park(u);
          continue;
        }
        render(u, Math.max(0, t));
        active = true;
      }
      if (active) loop();
    }

    function check() {
      const top = window.scrollY;
      const vh = window.innerHeight;
      const now = performance.now();
      for (const u of units) {
        // Play once the unit is well inside the viewport from either direction;
        // park it again once it is fully out of view above or below.
        const inBand = u.top < top + vh * TRIGGER && u.bottom > top + vh * (1 - TRIGGER);
        const outOfView = u.top > top + vh || u.bottom < top;
        if (u.state === 'idle' && inBand) play(u, now);
        else if (u.state !== 'idle' && outOfView) park(u);
      }
    }

    let scrollQueued = false;
    const onScroll = () => {
      if (scrollQueued) return;
      scrollQueued = true;
      requestAnimationFrame(() => { scrollQueued = false; check(); });
    };

    // Re-measure everything that isn't finished when the layout changes.
    let relayoutQueued = false;
    const relayout = () => {
      if (relayoutQueued) return;
      relayoutQueued = true;
      requestAnimationFrame(() => {
        relayoutQueued = false;
        for (const u of units) {
          if (u.state === 'idle') park(u);
          else if (u.state === 'playing') { measure(u); build(u); }
          else { measure(u); u.pieces.forEach((p) => { p.el.style.transform = ''; }); }
        }
        check();
        loop();
      });
    };

    // Keyboard users never wait on an animation: focus finishes the unit.
    const onFocus = (e) => {
      for (const u of units) {
        if (u.state !== 'done' && u.el.contains(e.target)) {
          finish(u);
          e.target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        }
      }
    };

    // Initial state: everything waits off screen until it comes into view.
    for (const u of units) park(u);
    check();

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', relayout);
    document.addEventListener('focusin', onFocus);
    const ro = new ResizeObserver(relayout);
    ro.observe(document.body);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => api && relayout());

    // Test hook.
    window.__swarm = {
      states: () => units.map((u) => u.state),
      durations: () => units.map((u) => +u.T.toFixed(2)),
    };

    return {
      destroy() {
        if (raf) cancelAnimationFrame(raf);
        window.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', relayout);
        document.removeEventListener('focusin', onFocus);
        ro.disconnect();
        units.forEach(finish);
        units.forEach((u) => u.pieces.forEach((p) => p.el.classList.remove('swarm-piece')));
        overlay.remove();
        root.classList.remove('swarm-live');
        delete window.__swarm;
      },
    };
  }
})();
