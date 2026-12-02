/*
 * Particle field: a full-viewport medium of suspended particles.
 *
 * - Particle state (position, velocity) lives on the GPU and is stepped with
 *   WebGL2 transform feedback. Each particle follows curl-noise currents plus
 *   a fluid velocity field, with inertia and damping.
 * - The fluid field is a small CPU grid: cursor motion injects velocity
 *   (bigger, stronger splats when the cursor moves fast), vorticity
 *   confinement keeps swirls alive, semi-Lagrangian advection carries the
 *   wake along, and decay lets it dissipate. The grid is uploaded as a
 *   texture each frame.
 * - Particles are drawn as soft quads stretched along their velocity, so
 *   fast currents read as streaks.
 * - window.Field lets swarm.js pull particles onto target outlines
 *   (organize), release them per slot, and fade the whole field.
 *
 * No WebGL2 or reduced motion: a still, hand-placed dot field is drawn once
 * on a 2D canvas instead.
 */
(() => {
  'use strict';

  const canvas = document.querySelector('.field');
  const state = {
    organize: 0,
    offset: [0, 0],
    slotDone: new Float32Array(8),
    intensity: 1,
  };
  const api = {
    ok: false,
    setTargets() {},
    update(s) { Object.assign(state, s); },
  };
  window.Field = api;
  if (!canvas) return;

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const gl = reduce ? null : canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    premultipliedAlpha: false, powerPreference: 'high-performance',
  });

  if (!gl) {
    drawStill(canvas);
    window.addEventListener('resize', () => drawStill(canvas));
    return;
  }

  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const DPR = Math.min(window.devicePixelRatio || 1, coarse ? 1.25 : 1.5);

  // ---------- shaders ----------

  const NOISE = `
    vec3 mod289(vec3 x){return x-floor(x*(1.0/289.0))*289.0;}
    vec4 mod289(vec4 x){return x-floor(x*(1.0/289.0))*289.0;}
    vec4 permute(vec4 x){return mod289(((x*34.0)+1.0)*x);}
    vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-0.85373472095314*r;}
    float snoise(vec3 v){
      const vec2 C=vec2(1.0/6.0,1.0/3.0); const vec4 D=vec4(0.0,0.5,1.0,2.0);
      vec3 i=floor(v+dot(v,C.yyy)); vec3 x0=v-i+dot(i,C.xxx);
      vec3 g=step(x0.yzx,x0.xyz); vec3 l=1.0-g; vec3 i1=min(g.xyz,l.zxy); vec3 i2=max(g.xyz,l.zxy);
      vec3 x1=x0-i1+C.xxx; vec3 x2=x0-i2+C.yyy; vec3 x3=x0-D.yyy;
      i=mod289(i);
      vec4 p=permute(permute(permute(i.z+vec4(0.0,i1.z,i2.z,1.0))+i.y+vec4(0.0,i1.y,i2.y,1.0))+i.x+vec4(0.0,i1.x,i2.x,1.0));
      float n_=0.142857142857; vec3 ns=n_*D.wyz-D.xzx;
      vec4 j=p-49.0*floor(p*ns.z*ns.z); vec4 x_=floor(j*ns.z); vec4 y_=floor(j-7.0*x_);
      vec4 x=x_*ns.x+ns.yyyy; vec4 y=y_*ns.x+ns.yyyy; vec4 h=1.0-abs(x)-abs(y);
      vec4 b0=vec4(x.xy,y.xy); vec4 b1=vec4(x.zw,y.zw);
      vec4 s0=floor(b0)*2.0+1.0; vec4 s1=floor(b1)*2.0+1.0; vec4 sh=-step(h,vec4(0.0));
      vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy; vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
      vec3 p0=vec3(a0.xy,h.x); vec3 p1=vec3(a0.zw,h.y); vec3 p2=vec3(a1.xy,h.z); vec3 p3=vec3(a1.zw,h.w);
      vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
      p0*=norm.x; p1*=norm.y; p2*=norm.z; p3*=norm.w;
      vec4 m=max(0.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.0); m=m*m;
      return 42.0*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
    }
    vec2 curl(vec2 p, float t){
      float e=0.35;
      float a=snoise(vec3(p.x,p.y+e,t)); float b=snoise(vec3(p.x,p.y-e,t));
      float c=snoise(vec3(p.x+e,p.y,t)); float d=snoise(vec3(p.x-e,p.y,t));
      return vec2(a-b,-(c-d))/(2.0*e);
    }`;

  const UPDATE_VS = `#version 300 es
    precision highp float;
    layout(location=0) in vec2 aPos;
    layout(location=1) in vec2 aVel;
    layout(location=2) in vec4 aSeed;   // rand, depth, slot+1, accent
    layout(location=3) in vec2 aTarget;
    uniform sampler2D uFlow;
    uniform vec2 uRes, uOffset;
    uniform float uTime, uDt, uOrganize;
    uniform float uSlotDone[8];
    out vec2 vPos; out vec2 vVel;
    ${NOISE}
    void main(){
      float depth = aSeed.y;
      vec2 flow = texture(uFlow, clamp(aPos/uRes, 0.0, 1.0)).xy;
      vec2 c = curl(aPos*0.0016*(0.8+0.5*depth) + vec2(aSeed.x*0.3, 0.0), uTime*0.035 + depth*2.0);
      // Each particle has a slowly wandering home, so wakes heal over a few
      // seconds instead of leaving permanent holes in the medium.
      vec2 home = vec2(fract(aSeed.x*7919.31), fract(aSeed.x*104.729 + aSeed.y*13.7))*uRes;
      home += vec2(sin(uTime*0.05 + aSeed.x*30.0), cos(uTime*0.04 + aSeed.x*21.0))*60.0;
      vec2 toHome = home - aPos;
      if (abs(toHome.x) > uRes.x*0.5) toHome.x -= sign(toHome.x)*uRes.x;
      if (abs(toHome.y) > uRes.y*0.5) toHome.y -= sign(toHome.y)*uRes.y;
      vec2 desired = flow*(0.5+0.8*depth) + c*(10.0+22.0*depth) + toHome*0.09;
      vec2 vel = aVel + (desired - aVel)*(1.0 - exp(-uDt*2.0));
      int slot = int(aSeed.z + 0.5) - 1;
      float w = slot >= 0 ? uOrganize*(1.0 - uSlotDone[slot]) : 0.0;
      vec2 pos = aPos;
      if (w > 0.001) {
        vec2 target = aTarget + uOffset + c*1.2;
        vec2 seek = (target - pos)*4.5 + flow*0.4;
        vel = mix(vel, seek, clamp(w*uDt*7.0, 0.0, 1.0));
      }
      pos += vel*uDt;
      if (w < 0.5) {
        vec2 m = vec2(40.0);
        vec2 span = uRes + 2.0*m;
        pos = mod(pos + m, span) - m;
      }
      vPos = pos; vVel = vel;
    }`;

  const UPDATE_FS = `#version 300 es
    precision mediump float; out vec4 o; void main(){ o = vec4(0.0); }`;

  const DRAW_VS = `#version 300 es
    precision highp float;
    layout(location=0) in vec2 aCorner;
    layout(location=1) in vec2 iPos;
    layout(location=2) in vec2 iVel;
    layout(location=3) in vec4 iSeed;
    uniform vec2 uRes;
    uniform float uTime, uOrganize, uIntensity;
    uniform float uSlotDone[8];
    out vec2 vC; out vec3 vColor; out float vAlpha;
    void main(){
      float depth = iSeed.y;
      float speed = length(iVel);
      vec2 dir = speed > 0.01 ? iVel/speed : vec2(1.0, 0.0);
      vec2 perp = vec2(-dir.y, dir.x);
      float size = mix(1.1, 2.6, depth*depth);
      float len = size + min(speed*0.04, 30.0)*(0.35+0.65*depth);
      int slot = int(iSeed.z + 0.5) - 1;
      float w = slot >= 0 ? uOrganize*(1.0 - uSlotDone[slot]) : 0.0;
      vec2 p = iPos + dir*aCorner.x*len*0.5 + perp*aCorner.y*size*0.5;
      vec2 clip = p/uRes*2.0 - 1.0;
      gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
      vC = aCorner;
      float twinkle = 0.7 + 0.3*sin(uTime*(0.5+iSeed.x*1.5) + iSeed.x*60.0);
      float a = (0.16 + 0.5*depth)*twinkle;
      a *= mix(1.0, slot >= 0 ? 0.9 : 0.3, uOrganize);
      a = mix(a, 0.5, w);
      a *= 1.0 + min(speed*0.004, 0.8);
      vAlpha = a*uIntensity;
      vColor = mix(vec3(0.925, 0.91, 0.88), vec3(0.886, 0.333, 0.247), iSeed.w);
    }`;

  const DRAW_FS = `#version 300 es
    precision mediump float;
    in vec2 vC; in vec3 vColor; in float vAlpha;
    out vec4 o;
    void main(){
      float d = dot(vC, vC);
      float a = smoothstep(1.0, 0.15, d)*vAlpha;
      o = vec4(vColor*a, a);
    }`;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  function program(vs, fs, feedback) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    if (feedback) gl.transformFeedbackVaryings(p, feedback, gl.INTERLEAVED_ATTRIBS);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  let updateProg;
  let drawProg;
  try {
    updateProg = program(UPDATE_VS, UPDATE_FS, ['vPos', 'vVel']);
    drawProg = program(DRAW_VS, DRAW_FS);
  } catch (err) {
    console.warn('Field: falling back to a still image', err);
    drawStill(canvas);
    return;
  }

  const U = (p, names) => Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(p, n)]));
  const uu = U(updateProg, ['uFlow', 'uRes', 'uOffset', 'uTime', 'uDt', 'uOrganize', 'uSlotDone']);
  const ud = U(drawProg, ['uRes', 'uTime', 'uOrganize', 'uIntensity', 'uSlotDone']);

  // ---------- particles ----------

  let W = 0;
  let H = 0;
  const area = window.innerWidth * window.innerHeight;
  const MAX = Math.round(Math.min(52000, Math.max(9000, area / (coarse ? 55 : 26))));
  let count = MAX;

  const seeds = new Float32Array(MAX * 4);
  const targets = new Float32Array(MAX * 2);
  const initial = new Float32Array(MAX * 4);

  function rand(i, k) {
    const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
    return x - Math.floor(x);
  }

  for (let i = 0; i < MAX; i++) {
    seeds[i * 4] = rand(i, 1);
    seeds[i * 4 + 1] = Math.pow(rand(i, 2), 1.6);
    seeds[i * 4 + 2] = 0;
    seeds[i * 4 + 3] = rand(i, 3) < 0.035 ? 1 : 0;
    const sx = seeds[i * 4];
    const fr = (x) => x - Math.floor(x);
    initial[i * 4] = fr(sx * 7919.31) * window.innerWidth;
    initial[i * 4 + 1] = fr(sx * 104.729 + seeds[i * 4 + 1] * 13.7) * window.innerHeight;
  }

  const stateBufs = [gl.createBuffer(), gl.createBuffer()];
  stateBufs.forEach((b) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, initial, gl.DYNAMIC_COPY);
  });
  const seedBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, seedBuf);
  gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.DYNAMIC_DRAW);
  const targetBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, targetBuf);
  gl.bufferData(gl.ARRAY_BUFFER, targets, gl.DYNAMIC_DRAW);
  const quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  // VAOs: update[i] reads state i; draw[i] instances state i.
  const updateVAO = stateBufs.map((buf) => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindBuffer(gl.ARRAY_BUFFER, seedBuf);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, targetBuf);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 0, 0);
    return vao;
  });
  const drawVAO = stateBufs.map((buf) => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 16, 8); gl.vertexAttribDivisor(2, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, seedBuf);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 0, 0); gl.vertexAttribDivisor(3, 1);
    return vao;
  });
  gl.bindVertexArray(null);
  const tf = gl.createTransformFeedback();
  let cur = 0;

  // Assign a share of particles to points along each target rectangle's
  // outline (weighted by perimeter); the rest stay ambient.
  api.setTargets = (rects) => {
    const total = rects.reduce((s, r) => s + 2 * (r.w + r.h), 0);
    const share = rects.length ? 0.4 : 0;
    for (let i = 0; i < MAX; i++) {
      seeds[i * 4 + 2] = 0;
      if (!total || rand(i, 7) > share) continue;
      let d = rand(i, 8) * total;
      for (let k = 0; k < rects.length; k++) {
        const r = rects[k];
        const per = 2 * (r.w + r.h);
        if (d > per) { d -= per; continue; }
        let x; let y;
        if (d < r.w) { x = r.x + d; y = r.y; }
        else if (d < r.w + r.h) { x = r.x + r.w; y = r.y + d - r.w; }
        else if (d < 2 * r.w + r.h) { x = r.x + r.w - (d - r.w - r.h); y = r.y + r.h; }
        else { x = r.x; y = r.y + r.h - (d - 2 * r.w - r.h); }
        targets[i * 2] = x;
        targets[i * 2 + 1] = y;
        seeds[i * 4 + 2] = r.slot + 1;
        break;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, seedBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, seeds);
    gl.bindBuffer(gl.ARRAY_BUFFER, targetBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, targets);
  };

  // ---------- fluid grid ----------

  const GW = coarse ? 64 : 96;
  let GH = 60;
  let u; let v; let u2; let v2; let curlBuf; let tex; let upload;
  let cellW = 1;
  let cellH = 1;

  function makeGrid() {
    GH = Math.min(128, Math.max(24, Math.round(GW * (H / W))));
    u = new Float32Array(GW * GH); v = new Float32Array(GW * GH);
    u2 = new Float32Array(GW * GH); v2 = new Float32Array(GW * GH);
    curlBuf = new Float32Array(GW * GH);
    upload = new Float32Array(GW * GH * 2);
    cellW = W / GW;
    cellH = H / GH;
    if (tex) gl.deleteTexture(tex);
    tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, GW, GH, 0, gl.RG, gl.FLOAT, upload);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  const pointer = { x: 0, y: 0, px: 0, py: 0, has: false, moved: false };
  function onMove(x, y) {
    if (!pointer.has) { pointer.px = x; pointer.py = y; pointer.has = true; }
    pointer.x = x;
    pointer.y = y;
    pointer.moved = true;
    wake();
  }
  window.addEventListener('pointermove', (e) => onMove(e.clientX, e.clientY), { passive: true });
  window.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (t) onMove(t.clientX, t.clientY);
  }, { passive: true });
  window.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    if (t) { pointer.has = false; onMove(t.clientX, t.clientY); }
  }, { passive: true });

  function sample(f, x, y) {
    x = Math.min(GW - 1.001, Math.max(0, x));
    y = Math.min(GH - 1.001, Math.max(0, y));
    const x0 = x | 0; const y0 = y | 0;
    const fx = x - x0; const fy = y - y0;
    const i = y0 * GW + x0;
    return (f[i] * (1 - fx) + f[i + 1] * fx) * (1 - fy) + (f[i + GW] * (1 - fx) + f[i + GW + 1] * fx) * fy;
  }

  function stepFluid(dt) {
    // Cursor splat: velocity scaled by speed, radius grows with speed.
    if (pointer.moved && dt > 0) {
      const dx = pointer.x - pointer.px;
      const dy = pointer.y - pointer.py;
      let vx = dx / dt;
      let vy = dy / dt;
      const sp = Math.hypot(vx, vy);
      const cap = 5000;
      if (sp > cap) { vx *= cap / sp; vy *= cap / sp; }
      const speed = Math.min(sp, cap);
      const radius = 28 + Math.min(speed * 0.03, 120);
      const strength = 0.35 + Math.min(speed / 2500, 0.6);
      // Splat along the segment so fast moves leave a continuous wake.
      const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (radius * 0.5)));
      for (let s = 1; s <= steps; s++) {
        const cx = pointer.px + (dx * s) / steps;
        const cy = pointer.py + (dy * s) / steps;
        splat(cx, cy, vx * strength / steps * 1.6, vy * strength / steps * 1.6, radius);
      }
      pointer.px = pointer.x;
      pointer.py = pointer.y;
      pointer.moved = false;
    }

    // Vorticity confinement: amplify existing swirls.
    for (let y = 1; y < GH - 1; y++) {
      for (let x = 1; x < GW - 1; x++) {
        const i = y * GW + x;
        curlBuf[i] = (v[i + 1] - v[i - 1]) / (2 * cellW) - (u[i + GW] - u[i - GW]) / (2 * cellH);
      }
    }
    const eps = 6.0;
    for (let y = 2; y < GH - 2; y++) {
      for (let x = 2; x < GW - 2; x++) {
        const i = y * GW + x;
        const gx = (Math.abs(curlBuf[i + 1]) - Math.abs(curlBuf[i - 1])) * 0.5;
        const gy = (Math.abs(curlBuf[i + GW]) - Math.abs(curlBuf[i - GW])) * 0.5;
        const len = Math.hypot(gx, gy) + 1e-5;
        const w = curlBuf[i];
        u[i] += (gy / len) * w * eps * dt * cellW;
        v[i] += (-gx / len) * w * eps * dt * cellH;
      }
    }

    // Advect the velocity field through itself, then let it decay.
    const decay = Math.exp(-dt * 1.25);
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const i = y * GW + x;
        const bx = x - (u[i] * dt) / cellW;
        const by = y - (v[i] * dt) / cellH;
        u2[i] = sample(u, bx, by) * decay;
        v2[i] = sample(v, bx, by) * decay;
      }
    }
    [u, u2] = [u2, u];
    [v, v2] = [v2, v];

    for (let i = 0; i < GW * GH; i++) {
      upload[i * 2] = u[i];
      upload[i * 2 + 1] = v[i];
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, GW, GH, gl.RG, gl.FLOAT, upload);
  }

  function splat(px, py, vx, vy, radius) {
    const gx = px / cellW;
    const gy = py / cellH;
    const rx = radius / cellW;
    const ry = radius / cellH;
    const x0 = Math.max(0, Math.floor(gx - rx * 2));
    const x1 = Math.min(GW - 1, Math.ceil(gx + rx * 2));
    const y0 = Math.max(0, Math.floor(gy - ry * 2));
    const y1 = Math.min(GH - 1, Math.ceil(gy + ry * 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const ddx = (x - gx) / rx;
        const ddy = (y - gy) / ry;
        const g = Math.exp(-(ddx * ddx + ddy * ddy));
        const i = y * GW + x;
        u[i] += vx * g;
        v[i] += vy * g;
      }
    }
  }

  // ---------- size ----------

  function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w === W && Math.abs(h - H) < 2 && tex) return;
    const grid = !tex || Math.abs(w - W) > 1 || Math.abs(h - H) > 120;
    W = w; H = h;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    if (grid) makeGrid();
    cellW = W / GW;
    cellH = H / GH;
  }

  // ---------- loop ----------

  let raf = 0;
  let last = 0;
  let time = 0;
  let frames = 0;
  let slowFrames = 0;
  let hidden = false;

  function wake() {
    if (!raf && state.intensity > 0.001) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }
  api.update = (s) => {
    Object.assign(state, s);
    wake();
  };

  function frame(now) {
    raf = 0;
    const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
    last = now;
    time += dt;

    if (state.intensity <= 0.001) {
      if (!hidden) {
        gl.clearColor(0.043, 0.043, 0.039, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        canvas.style.visibility = 'hidden';
        hidden = true;
      }
      return; // suspended until scrolled back
    }
    if (hidden) { canvas.style.visibility = ''; hidden = false; }

    // Adaptive load: halve the particle count if frames run long.
    frames++;
    if (frames > 20 && frames < 200) {
      if (dt > 0.024) slowFrames++;
      if (slowFrames > 40 && count > 8000) { count = Math.round(count / 2); slowFrames = 0; }
    }

    resize();
    stepFluid(dt);

    // Simulate.
    gl.useProgram(updateProg);
    gl.uniform1i(uu.uFlow, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform2f(uu.uRes, W, H);
    gl.uniform2f(uu.uOffset, state.offset[0], state.offset[1]);
    gl.uniform1f(uu.uTime, time);
    gl.uniform1f(uu.uDt, dt);
    gl.uniform1f(uu.uOrganize, state.organize);
    gl.uniform1fv(uu.uSlotDone, state.slotDone);
    gl.bindVertexArray(updateVAO[cur]);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, stateBufs[1 - cur]);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    cur = 1 - cur;

    // Draw.
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.043, 0.043, 0.039, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.blendEquation(gl.FUNC_ADD);
    gl.useProgram(drawProg);
    gl.uniform2f(ud.uRes, W, H);
    gl.uniform1f(ud.uTime, time);
    gl.uniform1f(ud.uOrganize, state.organize);
    gl.uniform1f(ud.uIntensity, state.intensity);
    gl.uniform1fv(ud.uSlotDone, state.slotDone);
    gl.bindVertexArray(drawVAO[cur]);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.bindVertexArray(null);

    raf = requestAnimationFrame(frame);
  }

  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); cancelAnimationFrame(raf); raf = 0; });

  resize();
  api.ok = true;
  api.stats = () => ({ count, max: MAX, grid: [GW, GH], dpr: DPR });
  wake();

  // ---------- fallback ----------

  function drawStill(cv) {
    document.documentElement.classList.add('field-still');
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = w * dpr;
    cv.height = h * dpr;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#0b0b0a';
    ctx.fillRect(0, 0, w, h);
    // A still field: dots placed along slow flow lines.
    const n = Math.round((w * h) / 260);
    for (let i = 0; i < n; i++) {
      const r1 = rand(i, 11); const r2 = rand(i, 12); const r3 = rand(i, 13);
      let x = r1 * w;
      let y = r2 * h;
      x += Math.sin(y * 0.006 + r3) * 30;
      y += Math.cos(x * 0.005) * 24;
      const depth = Math.pow(r3, 1.6);
      ctx.globalAlpha = 0.12 + depth * 0.4;
      ctx.fillStyle = rand(i, 14) < 0.035 ? '#e2553f' : '#ece8e1';
      const s = 0.8 + depth * 1.6;
      ctx.fillRect(x, y, s, s);
    }
    ctx.globalAlpha = 1;
    // Only the intro shows it; fade on scroll like the live field.
    const fade = () => { cv.style.opacity = String(Math.max(0, 1 - window.scrollY / (window.innerHeight * 0.9))); };
    window.addEventListener('scroll', fade, { passive: true });
    fade();
  }
})();
