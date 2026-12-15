// Deterministic 3D scene renderer for one Short. render.py calls window.init(plan) once,
// then window.renderFrame(t) for every frame; each call returns a JPEG data URL.
// Nothing depends on wall-clock time, so every render of a plan is identical.
import * as THREE from "three";

const W = 1080, H = 1920;
const ACCENT = "#FFD60A";
const FOV = 35;
const BASE_DIST = 0.86 / (2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2))); // plane fills 86% of frame height
const TRANSITION = { dissolve: 0.22, whip: 0.28 };

let plan, gl, glCanvas, out, ctx, camera, scene, meshes = [], rtA, rtB, post;

// ---------- easing / helpers ----------
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const easeOut = (x) => 1 - Math.pow(1 - x, 3);
const easeOutBack = (x) => { const c = 1.7; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); };
const lerp = (a, b, t) => a + (b - a) * t;

// ---------- depth-displaced image mesh ----------
const shotVert = /* glsl */ `
  uniform sampler2D depthMap;
  uniform float strength;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    float d = texture2D(depthMap, uv).r;
    vec3 p = position;
    p.z += (d - 0.35) * strength;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }`;
const shotFrag = /* glsl */ `
  uniform sampler2D map;
  varying vec2 vUv;
  void main() { gl_FragColor = vec4(texture2D(map, vUv).rgb, 1.0); }`;

// ---------- final pass: transition + grade + vignette + grain ----------
const postFrag = /* glsl */ `
  uniform sampler2D texA, texB;
  uniform float mixT, kind, time, flash, grade;
  varying vec2 vUv;
  vec3 blurX(sampler2D t, vec2 uv, float amt) {
    vec3 c = vec3(0.0);
    for (int i = -6; i <= 6; i++) c += texture2D(t, uv + vec2(float(i) * amt / 6.0, 0.0)).rgb;
    return c / 13.0;
  }
  float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
  void main() {
    vec3 col;
    if (kind < 0.5) {                       // single shot
      col = texture2D(texA, vUv).rgb;
    } else if (kind < 1.5) {                // dissolve
      col = mix(texture2D(texA, vUv).rgb, texture2D(texB, vUv).rgb, mixT);
    } else {                                // whip pan with motion blur
      float speed = sin(3.14159 * mixT);
      float off = easeShift(mixT);
      vec3 a = blurX(texA, vUv + vec2(off, 0.0), 0.06 * speed);
      vec3 b = blurX(texB, vUv + vec2(off - 1.0, 0.0), 0.06 * speed);
      col = (vUv.x + off < 1.0) ? a : b;
    }
    if (grade > 0.5) {
      col = (col - 0.5) * 1.08 + 0.5;                                   // contrast
      float l = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(vec3(l), col, 1.15);                                    // saturation
      col *= vec3(1.03, 1.0, 0.97);                                     // warm
      vec2 q = vUv - 0.5;
      col *= 1.0 - smoothstep(0.35, 0.85, length(q * vec2(1.0, 0.8))) * 0.55;  // vignette
      col += (hash(vUv * 1000.0 + time) - 0.5) * 0.035;                 // film grain
    }
    col = mix(col, vec3(1.0), flash);
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
  }`.replace("float off = easeShift(mixT);", "float off = mixT < 0.5 ? 4.0*mixT*mixT*mixT : 1.0 - pow(-2.0*mixT + 2.0, 3.0) / 2.0;");

// ---------- camera moves (p: 0..1 across the shot, extended through transitions) ----------
function placeCamera(move, p, beatT) {
  const e = easeInOut(clamp(p));
  const D = BASE_DIST;
  let x = 0, y = 0, z = D, tx = 0, ty = 0, roll = 0;
  switch (move) {
    case "hook_punch": z = lerp(D * 1.07, D * 0.84, easeOut(clamp(p * 1.3))); roll = lerp(-0.025, 0, easeOut(clamp(p * 1.3))); break;
    case "push": z = lerp(D, D * 0.8, e); x = lerp(-0.02, 0.02, e); break;
    case "pull": z = lerp(D * 0.8, D * 1.02, e); break;
    case "orbit": x = lerp(-0.16, 0.16, e); tx = x * 0.15; z = D * 0.92; break;
    case "orbit_r": x = lerp(0.16, -0.16, e); tx = x * 0.15; z = D * 0.92; break;
    case "truck_lr": x = lerp(-0.13, 0.13, e); tx = x * 0.7; z = D * 0.9; break;
    case "truck_rl": x = lerp(0.13, -0.13, e); tx = x * 0.7; z = D * 0.9; break;
    case "crane_up": y = lerp(-0.045, 0.045, e); ty = y * 0.4; z = lerp(D * 0.95, D * 0.85, e); break;
    case "flat": z = D / lerp(1.0, 1.06, p); break;                      // approximates today's zoom-only motion
    case "flat_hook": z = D / lerp(1.0, 1.15, p); break;
  }
  if (!move.startsWith("flat")) {                                        // subtle handheld drift
    x += Math.sin(beatT * 1.3) * 0.004 + Math.sin(beatT * 2.9) * 0.002;
    y += Math.sin(beatT * 1.7 + 1) * 0.003;
  }
  camera.position.set(x, y, z);
  camera.up.set(Math.sin(roll), Math.cos(roll), 0);
  camera.lookAt(tx, ty, 0);
}

// ---------- 2D overlay: captions, progress, kinetic graphics ----------
function strokeFill(text, x, y, fill, stroke = 16) {
  ctx.lineJoin = "round";
  ctx.lineWidth = stroke;
  ctx.strokeStyle = "rgba(0,0,0,0.92)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
}

function drawCaptions(t) {
  const beat = plan.beats.find((b) => t >= b.start && t < b.start + b.dur);
  if (!beat) return;
  const chunk = beat.chunks.find((c) => t >= c.start && t < c.end) ||
                (t >= beat.chunks.at(-1).start ? beat.chunks.at(-1) : null);
  if (!chunk) return;
  let size = 96;
  ctx.font = `900 ${size}px Montserrat`;
  // Lay out with each word's displayed width (the active word is drawn 10% larger) so
  // gaps stay even and the enlarged word never collides with its neighbours.
  const scaleOf = (w) => (t >= w.start && t < w.end ? 1.1 : 1);
  const measure = () => {
    const gap = size * 0.28;
    const widths = chunk.words.map((w) => ctx.measureText(w.text).width * scaleOf(w));
    return { gap, widths, total: widths.reduce((a, b) => a + b, 0) + gap * (chunk.words.length - 1) };
  };
  let m = measure();
  if (m.total > 940) { size = Math.floor(size * 940 / m.total); ctx.font = `900 ${size}px Montserrat`; m = measure(); }
  const width = m.total;
  const pop = easeOutBack(clamp((t - chunk.start) / 0.14));
  const y = H * 0.665;
  ctx.save();
  ctx.translate(W / 2, y);
  ctx.scale(lerp(0.82, 1, pop), lerp(0.82, 1, pop));
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.shadowColor = "rgba(0,0,0,0.55)";
  ctx.shadowBlur = 24;
  let x = -width / 2;
  chunk.words.forEach((w, i) => {
    const s = scaleOf(w), shown = m.widths[i], raw = shown / s;
    ctx.save();
    ctx.translate(x + shown / 2, 0);
    ctx.scale(s, s);
    strokeFill(w.text, -raw / 2, 0, w.emph ? ACCENT : "#FFFFFF");
    ctx.restore();
    x += shown + m.gap;
  });
  ctx.restore();
}

function drawProgress(t) {
  ctx.fillStyle = "rgba(255,255,255,0.22)";
  ctx.fillRect(0, 0, W, 12);
  ctx.fillStyle = ACCENT;
  ctx.fillRect(0, 0, W * clamp(t / plan.total), 12);
}

function drawOverlay(t) {
  for (const b of plan.beats) {
    const o = b.overlay;
    if (!o) continue;
    const t0 = b.start + (o.at || 0) * b.dur, t1 = b.start + b.dur;
    if (t < t0 || t > t1) continue;
    const local = t - t0;
    const fade = clamp(local / 0.15) * clamp((t1 - t) / 0.2);
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (o.type === "counter") {
      const k = easeOut(clamp(local / (o.duration || 1.1)));
      const v = Math.round(lerp(o.from, o.to, k));
      const bump = local > (o.duration || 1.1) ? 1 + 0.08 * Math.max(0, 1 - (local - (o.duration || 1.1)) / 0.2) : 1;
      ctx.translate(W / 2, 560);
      ctx.scale(bump, bump);
      ctx.font = "900 240px Montserrat";
      ctx.shadowColor = "rgba(255,214,10,0.55)";
      ctx.shadowBlur = 50;
      strokeFill(`${o.prefix || ""}${v}${o.suffix || ""}`, 0, 0, "#FFFFFF", 20);
      ctx.shadowBlur = 0;
      ctx.font = "900 58px Montserrat";
      ctx.letterSpacing = "8px";
      strokeFill(o.label, 0, 165, ACCENT, 12);
    } else if (o.type === "stamp") {
      const k = clamp(local / 0.13);
      const s = lerp(2.4, 1, k * k);
      const shake = local > 0.13 && local < 0.4 ? Math.sin(local * 90) * 6 * (0.4 - local) / 0.27 : 0;
      ctx.translate(W / 2 + shake, 560);
      ctx.rotate(-0.14);
      ctx.scale(s, s);
      let fs = 120;
      ctx.font = `900 ${fs}px Montserrat`;
      const raw = ctx.measureText(o.text).width;
      if (raw > 820) { fs = Math.floor(fs * 820 / raw); ctx.font = `900 ${fs}px Montserrat`; }   // keep long stamps inside the frame
      const tw = ctx.measureText(o.text).width + 80;
      ctx.lineWidth = 14;
      ctx.strokeStyle = "#E63946";
      ctx.beginPath(); ctx.roundRect(-tw / 2, -95, tw, 190, 24); ctx.stroke();
      ctx.fillStyle = "rgba(230,57,70,0.12)"; ctx.fill();
      ctx.fillStyle = "#E63946";
      ctx.fillText(o.text, 0, 6);
    } else if (o.type === "tag") {
      const k = easeOut(clamp(local / 0.35));
      ctx.font = "900 50px Montserrat";
      ctx.textAlign = "left";
      const tw = ctx.measureText(o.text).width;
      const x = lerp(-tw - 120, 60, k), y = 190;
      ctx.fillStyle = "rgba(0,0,0,0.6)";
      ctx.beginPath(); ctx.roundRect(x, y - 45, tw + 70, 90, 16); ctx.fill();
      ctx.fillStyle = ACCENT; ctx.fillRect(x, y - 45, 12, 90);
      ctx.fillStyle = "#FFFFFF"; ctx.fillText(o.text, x + 40, y + 3);
    }
    ctx.restore();
  }
}

// ---------- timeline ----------
function shotState(t) {
  const shots = plan.shots;
  let i = shots.findIndex((s) => t >= s.start && t < s.end);
  if (i < 0) i = shots.length - 1;
  const s = shots[i];
  const kindOf = (next) => (plan.mode === "flat" ? null : next.transition);
  // Transition centred on the boundary between shot i-1 and i, or i and i+1.
  if (i > 0 && kindOf(s)) {
    const T = TRANSITION[s.transition];
    if (t < s.start + T / 2) return { a: i - 1, b: i, mix: (t - (s.start - T / 2)) / T, kind: s.transition };
  }
  if (i < shots.length - 1 && kindOf(shots[i + 1])) {
    const n = shots[i + 1], T = TRANSITION[n.transition];
    if (t > n.start - T / 2) return { a: i, b: i + 1, mix: (t - (n.start - T / 2)) / T, kind: n.transition };
  }
  return { a: i, b: null, mix: 0, kind: "single" };
}

function renderShot(idx, t, target) {
  const s = plan.shots[idx];
  const pad = 0.3;   // camera keeps moving through the transition on either side
  const p = (t - (s.start - pad)) / (s.end - s.start + 2 * pad);
  meshes.forEach((m, j) => (m.visible = j === idx));
  placeCamera(s.move, p, t);
  gl.setRenderTarget(target);
  gl.render(scene, camera);
}

window.renderFrame = function (t) {
  const st = shotState(t);
  renderShot(st.a, t, rtA);
  if (st.b !== null) renderShot(st.b, t, rtB);
  const u = post.material.uniforms;
  u.texA.value = rtA.texture;
  u.texB.value = rtB.texture;
  u.mixT.value = clamp(st.mix);
  u.kind.value = st.kind === "single" ? 0 : st.kind === "dissolve" ? 1 : 2;
  u.time.value = t * 30.0;
  u.flash.value = plan.mode === "flat" ? 0 : 0.85 * clamp(1 - t / 0.18);   // opening flash on frame 0
  gl.setRenderTarget(null);
  gl.render(post.scene, post.camera);

  ctx.drawImage(glCanvas, 0, 0);
  if (plan.mode !== "flat") drawOverlay(t);
  drawCaptions(t);
  drawProgress(t);
  return out.toDataURL("image/jpeg", 0.92);
};

window.init = async function (p) {
  plan = p;
  glCanvas = document.createElement("canvas");
  glCanvas.width = W; glCanvas.height = H;
  gl = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, preserveDrawingBuffer: true });
  gl.setPixelRatio(1);
  gl.setSize(W, H, false);
  gl.outputColorSpace = THREE.LinearSRGBColorSpace;   // pass colours through untouched

  out = document.createElement("canvas");
  out.width = W; out.height = H;
  document.body.appendChild(out);
  ctx = out.getContext("2d");

  camera = new THREE.PerspectiveCamera(FOV, W / H, 0.01, 10);
  scene = new THREE.Scene();
  rtA = new THREE.WebGLRenderTarget(W, H, { samples: 4 });
  rtB = new THREE.WebGLRenderTarget(W, H, { samples: 4 });

  const geo = new THREE.PlaneGeometry(1, 1, 384, 384);
  const loader = new THREE.TextureLoader();
  const load = (url) => new Promise((res, rej) => loader.load(url, (tx) => { tx.colorSpace = THREE.NoColorSpace; tx.anisotropy = 8; res(tx); }, undefined, rej));
  for (const s of plan.shots) {
    const [map, depth] = await Promise.all([load(s.image), load(s.depth)]);
    const mat = new THREE.ShaderMaterial({
      uniforms: { map: { value: map }, depthMap: { value: depth }, strength: { value: plan.mode === "flat" ? 0 : s.strength } },
      vertexShader: shotVert, fragmentShader: shotFrag,
    });
    const m = new THREE.Mesh(geo, mat);
    m.visible = false;
    scene.add(m);
    meshes.push(m);
  }

  post = { scene: new THREE.Scene(), camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
  post.material = new THREE.ShaderMaterial({
    uniforms: { texA: { value: null }, texB: { value: null }, mixT: { value: 0 }, kind: { value: 0 }, time: { value: 0 }, flash: { value: 0 }, grade: { value: 1 } },   // production assemble.py also grades + vignettes, so keep the comparison fair
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: postFrag,
  });
  post.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), post.material));

  await document.fonts.load("900 96px Montserrat");
  return { shots: plan.shots.length, gl: gl.getContext().getParameter(gl.getContext().VERSION) };
};

window.rendererReady = true;
