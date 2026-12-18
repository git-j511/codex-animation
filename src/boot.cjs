'use strict';

// 原版
// 渲染 7.5 秒的 Codex 开机动画。传入秒数，返回 1920 × 1080 的 RGB24 像素。
// 为了减少内存分配，render 会复用同一块 Uint8Array。需要保留上一帧时请先调用 .slice()。
// 每一帧都根据绝对时间和固定随机种子计算，可在不同的 worker 中独立渲染。

const { createCanvas, Path2D } = require('@napi-rs/canvas');

const { sin, cos, PI, exp, pow, abs, atan2, sqrt, min, max, floor, hypot } = Math;
const TAU = PI * 2, W = 1920, H = 1080, X = W / 2, Y = H / 2;

// 固定种子保证帧间粒子的编号和位置连续，调整取样顺序会改变整个粒子场。
const rng = (s = 414) => () => ((s = Math.imul(1664525, s) + 1013904223 | 0) >>> 0) / 4294967296;
const sat = x => min(1, max(0, x)), mix = (x, y, s) => x + (y - x) * s;

function s(a, b, x) {
  x = sat((x - a) / (b - a));
  return x * x * (3 - 2 * x);
}

function e(a, b, x) {
  x = sat((x - a) / (b - a));
  return x * x * x * (x * (6 * x - 15) + 10);
}
const pulse = (x, w) => exp(-x * x / (w * w));

// 渲染缓冲中的颜色按 RGB 连续交错排列。
const N = W * H * 3;
const base = new Float32Array(N);
const F = base;
let T = 0, M;
const halo = new Float32Array(N);
const frame = new Uint8Array(N);

// 预计算曝光曲线。将高动态范围的线性光强压缩到显示器的 8 位通道。
const grad = new Float32Array(100001);
for (let i = 0; i <= 100000; i++) {
  let u = i * 0.0005;
  grad[i] = 254 * pow(u / (0.82 + u), 0.81);
}

// 把一个点的能量分给相邻四个像素，保留亚像素位置。
function spark(x, y, r, g, b) {
  let a = floor(x), c = floor(y);
  if (a < 0 || c < 0 || a >= W - 1 || c >= H - 1) return;
  x -= a;
  y -= c;
  let i = (c * W + a) * 3;
  let z = (1 - x) * (1 - y);
  F[i] += r * z;
  F[i + 1] += g * z;
  F[i + 2] += b * z;
  z = x * (1 - y);
  F[i + 3] += r * z;
  F[i + 4] += g * z;
  F[i + 5] += b * z;
  i += W * 3;
  z = (1 - x) * y;
  F[i] += r * z;
  F[i + 1] += g * z;
  F[i + 2] += b * z;
  z = x * y;
  F[i + 3] += r * z;
  F[i + 4] += g * z;
  F[i + 5] += b * z;
}

function segment(x, y, tx, ty, r, g, b) {
  if (min(x, tx) >= W || max(x, tx) < 0 || min(y, ty) >= H || max(y, ty) < 0) return;
  const dx = tx - x, dy = ty - y, d = sqrt(dx * dx + dy * dy), n = 1 + floor(d * 1.32);
  const k = d / n;
  for (let i = 0; i < n; i++) spark(x + dx * ((i + 0.5) / n), y + dy * ((i + 0.5) / n), r * k, g * k, b * k);
}

function light(x, y, rx, ry, r, g, b) {
  let y0 = max(0, floor(y - ry * 2.45)), y1 = min(H, y + ry * 2.45);
  let x0 = max(0, floor(x - rx * 2.45)), x1 = min(W, x + rx * 2.45);
  if (x0 >= x1 || y0 >= y1) return;
  let k = 1 / (ry * ry), l = 1 / (rx * rx);
  for (let v = y0; v < y1; v++) {
    let q = exp(-(v - y) * (v - y) * k);
    for (let u = x0, i = (v * W + x0) * 3; u < x1; u++, i += 3) {
      let z = q * exp(-(u - x) * (u - x) * l);
      F[i] += z * r;
      F[i + 1] += z * g;
      F[i + 2] += z * b;
    }
  }
}

function glint(x, y, a, scale = 1) {
  if (a < 0.001) return;
  light(x, y, 65 * scale, 49 * scale, 0.018 * a, 0.046 * a, 0.17 * a);
  light(x, y, 65 * scale, 1.6 * scale, 0.16 * a, 0.37 * a, 1.2 * a);
  light(x, y, 11 * scale, 9 * scale, 0.6 * a, 1.4 * a, 4 * a);
  light(x, y, 3 * scale, 3 * scale, 14 * a, 20 * a, 30 * a);
}

// 用于产生辉光的图像金字塔。第零层共用底图内存。
const pyramid = [];
for (let w = W, h = H; w > 9; w = Math.ceil(w / 2), h = Math.ceil(h / 2)) pyramid.push({ w, h, data : pyramid.length ? new Float32Array(w * h * 3) : base });

// 对浮点颜色缓冲做多级降采样，再逐级上采样叠加光晕。
function bloom() {
  for (let k = 1; k < pyramid.length; k++) {
    let { w, h, data } = pyramid[k - 1], { w: ww, h: hh, data: out } = pyramid[k], inc = w * 3;
    for (let y = 0, i = 0; y < hh; y++) {
      let p = y * 2 * inc, j = y * 2 + 1 < h ? inc : 0;
      for (let x = 0; x < ww; x++, p += 6) {
        let q = x * 2 + 1 < w ? 3 : 0;
        for (let c = p; c < p + 3; c++) {
          let sum = (data[c] + data[c + q] + data[c + j] + data[c + q + j]) * 0.25;
          out[i++] = k === 1 ? sum / (1 + 0.32 * sum) : sum;
        }
      }
    }
  }
  let power = [0, 0.028, 0.042, 0.059, 0.066, 0.12, 0.14, 0.11, 0.09, 0.08];
  for (let k = pyramid.length - 1; k >= 1; k--) {
    let { w, h, data } = pyramid[k - 1], { w: ww, h: hh, data: src } = pyramid[k], inc = ww * 3;
    let out = k === 1 ? halo : data, p = power[k - 1], gain = k === pyramid.length - 1 ? power[k] : 1;
    for (let y = 0, i = 0; y < h; y++) {
      let m = y >> 1, p0 = m * inc, p1 = min(hh - 1, max(0, m + (y & 1 ? 1 : -1))) * inc;
      for (let x = 0; x < w; x++) {
        let a = (x >> 1) * 3, l = min(inc - 3, max(0, a + (x & 1 ? 3 : -3)));
        for (let c = 0; c < 3; c++, i++) {
          out[i] = data[i] * p + gain * (0.5625 * src[p0 + a + c] + 0.1875 * (src[p1 + a + c] + src[p0 + l + c]) + 0.0625 * src[p1 + l + c]);
        }
      }
    }
  }
}

// 把光晕合回画面，加入轻微抖动以减少暗部色带。
function develop() {
  let noise = 128394872, drift = floor(T * 60) * 17413 + 12551;
  for (let i = 0; i < N;) {
    noise = Math.imul(1664525, noise) + 1013904223 | 0;
    drift = Math.imul(1664525, drift) + 1013904223 | 0;
    let grain = 1.4 * noise / 2147483648 + 0.68 * drift / 2147483648;
    for (let k = 0; k < 3; k++, i++) {
      let x = min(100000, max(0, (F[i] + halo[i])) * 2000), n = x | 0;
      const v = grad[n] + ((grad[n + 1] || grad[n]) - grad[n]) * (x - n);
      frame[i] = max(0, min(255, v + grain + 1 + k * 1.3));
    }
  }
  return frame;
}

// 各阶段的运动参数。返回图标的中心、大小、转角和亮度包络。
function motion(t) {
  const rise = e(2.75, 4.72, t), settle = e(1.35, 4.3, t);
  const lock = s(1.23, 2.58, t);
  return { x : X, y : Y - 88 * rise - 2 * e(4.58, 7.6, t), r : 150 + 23 * s(0, 1.83, t) - 57 * settle - 4 * s(4, 7.6, t),
   twist : -1.0 * (1 - e(0.82, 3.56, t)), rise, lock,
   flash : pulse(t - 3.17, 0.24), intro : pulse(t - 1.65, 1.15), roll : e(0.86, 3.38, t) };
}

// 深色背景、柔光和不同景深的微粒。
function background() {
  const { x, y, r, intro, flash } = M, t = T;
  let a = 0.45 + 0.62 * intro + 0.3 * flash + 0.2 * s(1, 0, t) + 0.33 * pulse(t - 4, 1.4);
  for (let v = 0, i = 0; v < H; v++) {
    let dy = (v - Y) / H, dy2 = (v - y) / H;
    for (let u = 0; u < W; u++, i += 3) {
      let dx = (u - X) / W, d = dx * dx * 3.16 + dy * dy * 3.7, shade = 1 / (1 + 2 * d + 5 * d * d);
      let z = dx * dx * 5.0 + dy2 * dy2 * 1.9, fog = 1 / (1 + z * 12 + z * z * 80);
      let p = (0.009 * shade + 0.021 * fog) * a;
      F[i] = p * 0.165;
      F[i + 1] = p * 0.47;
      F[i + 2] = p * 1.51;
    }
  }
  let rand = rng(128);
  for (let i = 0; i < 720; i++) {
    let px = (rand() - 0.5) * W, py = (rand() - 0.5) * H, depth = rand() ** 3;
    let seed = rand(), _speed = rand(), br = rand() ** 4;
    let drift = 0.92 + 0.09 * depth + 0.08 * sin(0.4 * t + seed * 3) + 0.11 * M.rise;
    let xx = X + px * drift + 28 * depth * sin(seed * 7 + t * 0.6), yy = Y + py * drift - 18 * depth * t;
    let q = (0.5 + 0.5 * sin(seed * 81 + t * 2.2)) ** 3;
    let b = (0.014 + 0.84 * br) * (0.12 + 0.95 * q) * a * s(103, 280, hypot(xx - X, yy - y)) * s(692, 210, abs(yy - Y));
    if (depth > 0.80) light(xx, yy, depth * 2.2, depth * 2.2, b * 0.076, b * 0.13, b * 0.24);
    else spark(xx, yy, b * 0.47, b * 0.77, b * 1.55);
  }
}

// 三组曲面光丝在中心汇聚。固定种子的散点沿每条曲线移动。
function silk() {
  const t = T, { y, flash, rise } = M;
  let a = 1.02 + 1.24 * pulse(t - 1.64, 1.25) + 1.15 * pulse(t - 3.72, 1) + 0.35 * pulse(t - 0.32, 0.6);
  const rnd = rng(436);
  for (let band = 0; band < 3; band++) {
    let phase = band * 2.1, level = band === 0 ? 1 : band === 1 ? 0.50 : 0.42;
    for (let j = 0; j <= 120; j++) {
      let u = j / 120, d = u * 2 - 1, salt = rnd(), free = rnd() ** 6;
      let ridge = 0.53 + 0.38 * cos(u * 14 + phase) + 0.36 * salt ** 3 + 1.5 * pulse(u - 0.6, 0.048);
      const q = 1.5 * level * a * (0.2 + ridge) * (0.017 + 0.036 * salt ** 2) * (1 - 0.68 * free);
      const ca = rnd() * TAU, cb = rnd(), cc = rnd(), _cd = rnd();
      let lx, ly;
      for (let n = 0; n <= 355; n++) {
        const l = (n - 177) / 174, dist = abs(l), sway = cos(4 * l - t * 0.33 + phase);
        let freq = (5.46 * l + phase + t * 0.85);
        let angle = freq + u * 1.96 + 0.32 * sin(l * 6 + t);
        let depth = sin(angle);
        let cx = X + 995 * l;
        let cy = Y + (1 - 0.84 * exp(-dist * dist * 7)) * (184 * sin(3.88 * l + t * 0.54 + phase) + 61 * cos(l * 6.43 + phase - t * 0.76)
             + 165 * d * sin(freq - 0.83) + 65 * sin(angle * 1.2) * d + 77 * sin(angle) + free * (62 * sin(7 * l + ca + t) + 88 * sway));
        cy += 25 * sin(l * 2 + t + phase) - 63 * rise - 58 * l;
        cy = mix(cy, Y + (cy - Y) * 1.1 + 93 * (band - 1), rise * 0.57);
        let fade = (0.06 + s(0.11, 0.51, dist) * 0.94) * (1 - 0.64 * s(0.72, 1.22, dist));
        let beam = 1.45 * pulse(l - 0.46 * sin(t * 0.75 + phase + u * 0.72), 0.23) + 0.38;
        let charge = pulse(dist - 0.92 + (0.59 * t - 0.2) + 0.09 * u, 0.145);
        let rush = pulse(dist - 1.19 * (t - 3.06) + 0.15 * u, 0.155);
        let brightness = q * beam * fade * (1 + 0.6 * depth) * (1 + 0.67 * pulse(u - 0.65, 0.08) + 4 * charge + 4.32 * rush);
        let blue = 0.5 + 0.5 * sin(0.65 - t * 0.52 + l * 3 + u * 1.9 + band);
        let red = 0.066 + 0.29 * blue * blue + 0.22 * charge + 0.21 * rush;
        let green = 0.21 + 0.37 * (1 - blue) + 0.16 * charge + 0.15 * rush;
        if (n > 0) segment(lx, ly, cx, cy, brightness * red, brightness * green, brightness * 1.22);
        if (rnd() < 0.05) {
          let size = rnd() ** 4, dy = (rnd() - 0.5) * 19 * (1 + free * 7), _ff = rnd();
          let pt = brightness * (2 + size * 78) * (0.45 + 0.54 * cos(t * 2.4 + cb * 88 + n));
          if (pt > 0) spark(cx + 4 * sin(n + cc * 77 + t), cy + dy, pt * (red + 0.12), pt * (green + 0.25), pt * 1.2);
        }
        lx = cx;
        ly = cy;
      }
    }
  }
}

// 云形标志由每隔 60 度排列的六个圆弧构成。
const turn = PI / 3, offset = PI / 12, center = 0.519, rad = 0.501;

function cloudR(phi) {
  const d = phi - offset - turn * floor((phi - offset) / turn + 0.5);
  return center * cos(d) + sqrt(rad * rad - center * center * sin(d) ** 2);
}

// 两束光丝先沿弧线进入画面，再绕着云形轮廓收紧。
function spiral() {
  let t = T, { x, y, r, twist, rise, flash } = M;
  for (let side of[-1, 1]) {
    const time = t + 0.073 * side;
    let on = s(0.06, 1.34, time) * (1 - s(3.24, 4.29, time));
    if (! on) continue;
    let coil = e(0.51, 3.33, time);
    let fold = e(1.53, 3.16, time);
    let release = e(3.16, 4.62, time);
    for (let j = 0; j < 166; j++) {
      const rnd = rng(931 + j * 719 + side * 13059);
      let u = j / 166, p = 2 * u - 1, j1 = rnd(), j2 = rnd(), j3 = rnd();
      let j4 = rnd(), j5 = rnd(), _j6 = rnd();
      let free = j1 ** 6;
      let tight = 0.42 * (1 - coil) + 0.58 * (1 - fold);
      let begin = -PI * 0.5 + 0.61 * twist + side * 0.13 + 0.18 * p * tight;
      let theta = begin + PI * (side > 0 ? 1 : 0);
      let scale = (0.65 + 0.35 * coil) * r;
      let height = scale + (162 + 55 * side + 96 * sin(p * 1.6) + 108 * free) * tight + release * (510 + 122 * p);
      let startx = x + cos(theta) * height, starty = y + sin(theta) * height;
      let stripe = 0.4 + 0.48 * cos(11 * u - 1) + 0.26 * cos(37 * u + 0.8) + 0.26 * j3;
      let intensity = 2.38 * on * (0.006 + 0.022 * j2 + 0.018 * stripe + 0.12 * pulse(u - 0.55, 0.037)) * (1 - 0.62 * free);
      let head = -1.7 + 3.6 * s(0.15, 3.1, time - 0.36 * p - 0.15 * j4);
      let lx, ly;
      for (let m = -146; m <= 230; m++) {
        let z = m / (m < 0 ? 146 : 212);
        let power = s(head + 0.022, head - 0.34, z);
        if (power <= 0) break;
        let cx, cy, dep;
        if (m < 0) {
          let b = -z, spin = 4.91 * b + p * 1.5 + side * 0.96 - time * 1.91;
          let rot = sin(spin), cr = cos(spin);
          let cf = sin(b * PI * 0.91), sp = s(0, 0.46, b);
          cx = startx + side * b * (1251 + 130 * cf * p) + 113 * cf * cr * sp * tight;
          cy = starty + (Y - starty) * s(0, 0.68, b) + side * (110 * sin(b * 6.7 + time * 1.2 + side) * sp + 130 * cf * sin(b * 4.3 - time * 1.37)
               + sp * (150 * rot + 102 * p * cos(3.1 * b - time * 1.26) + free * (118 * sin(5 * b + j5 * 6 + time) + 77 * (j3 - 0.5)))) * (1.02 - 0.21 * fold);
          dep = 0.5 + 0.5 * cr;
          power *= 1 - s(2.38, 3.75, time + b * 0.63);
        } else {
          let phi = theta + z * PI * (1.02 + 0.58 * coil + 0.4 * j3 * (1 - fold) + 0.08 * p);
          let roll = z * 4.57 + p * 1.76 + side - time;
          let swirl = (47 * sin(roll) + 19 * p + free * (44 + 51 * cos(roll + j3 * 4))) * tight;
          let radial = mix(height, scale * cloudR(phi - twist), s(-0.06, 1.22 - 0.65 * fold, z)) + swirl * sin(PI * z)
                 + release * (190 + 157 * j3) * sin(z * PI) + release * 255 * s(0, 0.24, z);
          cx = x + radial * cos(phi);
          cy = y + radial * sin(phi);
          power *= s(1.09, 0.71, z) * (0.32 + 0.42 * tight) * (1 - s(2.88, 3.47, time) * s(0.41, 0, z));
          dep = 0.5 + 0.5 * sin(roll);
        }
        let a0 = (0.36 + 0.46 * dep + 1.6 * pulse(z - head + 0.22, 0.11) + 0.48 * pulse(z - 0.16, 0.25)) * power;
        let lightness = intensity * a0;
        const tint = 0.5 + 0.5 * sin(p * 1.7 + z * 4 - side * 0.8 + 0.19 * t);
        let rr = 0.045 + 0.21 * tint ** 2 + 0.38 * stripe ** 4, gg = 0.25 + 0.39 * (1 - tint) + 0.33 * stripe ** 4;
        let bb = 1.65;
        if (m > - 146) segment(lx, ly, cx, cy, lightness * rr, lightness * gg, lightness * bb);
        if (rnd() < 0.049) {
          let df = rnd(), bn = rnd(), off = rnd(), bl = rnd(), q = rnd();
          let scale = (3 + 100 * free) * (1 + s(3.18, 4.15, t) * 6);
          let nd = lightness * (3 + 136 * df ** 5) * (0.52 + 0.48 * sin(t * 3.71 + j2 * 19 + 44 * bn));
          let px = cx + scale * (off - 0.5), py = cy + scale * (bl - 0.5);
          if (q < 0.972) spark(px, py, nd * (rr + 0.14), nd * (gg + 0.16), nd * 1.4);
          else if (nd > 0.025) light(px, py, 1.48, 1.48, nd * 0.063, nd * 0.12, nd * 0.32);
        }
        lx = cx;
        ly = cy;
      }
    }
  }
}

// 用六个圆弧建立轮廓，通过边缘距离和表面法线计算玻璃的高光与折射。
function emblem() {
  const t = T, { x, y, r, twist, rise, lock, flash } = M;
  const develop = s(1.14, 2.47, t), form = e(2, 3.55, t), density = s(1.28, 3.24, t);
  const swipe = 2.3 * (s(2.48, 4.94, t) - 0.5);
  const a = 0.36 * develop + 0.38 * flash + 0.38 * pulse(t - 3.4, 0.92);
  if (a) {
    light(x, y, r * 1.61, r * 1.52, 0.011 * a, 0.055 * a, 0.33 * a);
    light(x - r * 0.53, y - r * 0.51, r * 0.85, r * 0.72, 0.068 * a, 0.057 * a, 0.22 * a);
    light(x + r * 0.15, y + r * 0.78, r * 1.1, r * 0.56, 0.009 * a, 0.048 * a, 0.4 * a);
  }
  if (! develop) return;
  const lim = r * 1.07;
  const phi0 = twist + offset;
  const move = t * 0.89;
  for (let j = floor(y - lim); j < y + lim; j++) for (let i = floor(x - lim); i < x + lim; i++) {
    const u = (i - x) / r, v = (j - y) / r;
    let rho = sqrt(u * u + v * v), phi = atan2(v, u);
    if (rho > 1.04) continue;
    let theta = phi0 + turn * floor((phi - phi0) / turn + 0.5);
    let ux = u - center * cos(theta), vy = v - center * sin(theta), dd = sqrt(ux * ux + vy * vy);
    let phi2 = theta + (phi > theta ? turn : -turn);
    let ax2 = u - center * cos(phi2), ay2 = v - center * sin(phi2), dd2 = sqrt(ax2 * ax2 + ay2 * ay2);
    let bd = 0.035 + 0.19 * s(0.05, 0.35, rad - dd);
    let blend = 0.5 * sat(1 - (dd2 - dd) / bd);
    let d = rad - dd + bd * blend * blend;
    if (rho < 0.4) d = mix(0.58, d, s(0.16, 0.4, rho));
    let alpha = s(-1, 1, d * r);
    if (alpha <= 0) continue;
    let nx = mix(ux / (dd + 0.0001), ax2 / (dd2 + 0.0001), blend), ny = mix(vy / (dd + 0.0001), ay2 / (dd2 + 0.0001), blend);
    let steep = 0.86 * exp(-12 * d) + 0.08 * exp(-4 * d);
    let dx = steep * nx + u * 0.235, dy = steep * ny + v * 0.26;
    let env1 = sin(4 * dx + 2.7 * dy - 2.6 + move * 0.5), env2 = cos(dy * 4 - 2 * dx + move * 0.67);
    let sun = 0.5 - 0.5 * cos(phi + move * 1.1);
    let border = pulse(d - 0.010, 0.009) * (0.26 + 1.2 * sun + 0.28 * cos(phi * 6 + move));
    let glaze = pulse(d - 0.036, 0.018) * (0.6 + 0.44 * sin(phi * 4 - 1.27 * t));
    let rim = exp(-d * 13);
    let arcLight = pow(abs(cos(2 * phi - t * 0.74 - 0.6)), 8);
    let cap = 0.31 * s(0.22, -0.83, v + 0.19 * u) + 0.22 * pulse(v + 0.47 + 0.48 * u + 0.16 * sin(u * 3.4 - move), 0.47) + 0.19 * pulse(u - 0.71, 0.68);
    let wave = sin(3.1 * u + 1.3 * t) + sin(v + 0.67 * t);
    let arc = v + 0.67 - u * u * 0.31 + u * 0.19 + 0.07 * wave - 0.31 * dy;
    let shine = s(-0.58, -0.69, arc - 0.58) * 0.23 + 0.44 * pulse(arc, 0.19);
    let bottom = v - 0.76 + 0.34 * u * u + 0.07 * wave - 0.25 * dy;
    let caustic = 0.84 * pulse(bottom, 0.146) + 0.57 * pulse(bottom - 0.087, 0.051);
    let sheen = pulse(dx + 0.54 * dy - swipe * 1.34, 0.105) * pulse(t - 3.84, 0.82);
    let hue = 0.5 + 0.5 * sin(u * 3 + v * 2.4 - 1.5 + 0.61 * t);
    let inner = pow(sat(1.06 - env1 * 0.31 + env2 * 0.15), 4);
    let rr = 0.009 + 0.135 * cap + 0.19 * shine + 0.011 * caustic + 0.067 * hue + 0.011 * inner;
    let gg = 0.024 + 0.41 * cap + 0.28 * shine + 0.30 * caustic + 0.071 * (1 - hue) + 0.025 * inner;
    let bb = 1.01 + 1.95 * cap + 2.2 * shine + caustic * 2.05 + 0.74 * hue + 0.38 * inner;
    let glass = 0.055 + 0.945 * form;
    let reflection = pow(sat(0.5 - 0.5 * sin(8 * dx + 6 * dy + move)), 9) + 0.23 * pow(sat(0.5 - 0.5 * env2), 7);
    let gloss = reflection * rim * 2.66;
    let pearl = border * (1.18 + 0.68 * arcLight) + glaze * glaze * (0.32 + 1.61 * arcLight) + gloss;
    let ref = pulse(d - 0.093, 0.014) * (0.16 + arcLight * 0.34) + rim * (0.65 - 0.59 * glaze);
    let fire = flash * (0.44 + rim * 1.2);
    let white = 0.14 * sheen + 0.038 * flash;
    let shineThrough = 1 - 0.55 * pulse(d - 0.047, 0.028);
    rr = rr * glass * shineThrough + white + 0.65 * pearl + (0.12 + 0.12 * hue) * ref + 0.12 * fire;
    gg = gg * glass * shineThrough + white * 0.97 + pearl * 0.87 + ref * 0.45 + 0.41 * fire;
    bb = bb * glass * shineThrough + white * 1.68 + pearl * 1.6 + ref * 2.55 + fire;
    let edge = s(0.16, 0.007, d);
    let reveal = develop * s(-0.52, 0.36, develop * 1.51 - 0.73 + 0.6 * sin(phi * 2 + 0.74 * t) + 0.31 * edge);
    let coverage = (reveal * edge + density * (1 - edge)) * alpha;
    let index = (j * W + i) * 3;
    F[index] = mix(F[index], rr, coverage);
    F[index + 1] = mix(F[index + 1], gg, coverage);
    F[index + 2] = mix(F[index + 2], bb, coverage);
  }

  // 两个高光点沿图标轮廓移动。
  for (let j = 0; j < 2; j++) {
    let travel = e(1.32, 3.38, t - 0.09 * j);
    let a = (j === 0 ? 1 : 0.83) * s(0, 0.23, travel) * s(1, 0.74, travel);
    let theta = PI * j + travel * 1.36 * PI - 2.15;
    let lx, ly;
    for (let k = 270; k >= 0; k--) {
      let ph = theta - k * 0.0064;
      let rad = r * cloudR(ph - twist);
      let cx = x + rad * cos(ph), cy = y + rad * sin(ph);
      let q = a * (1 - k / 270) ** 3;
      if (k < 270) segment(lx, ly, cx, cy, 7 * q, 12 * q, 25 * q);
      lx = cx;
      ly = cy;
    }
    glint(lx, ly, a, 0.96);
  }
}

function dist(x, y, ax, ay, bx, by) {
  let u = bx - ax, v = by - ay;
  let q = sat(((x - ax) * u + (y - ay) * v) / (u * u + v * v + 0.00001));
  u = x - ax - q * u;
  v = y - ay - q * v;
  return sqrt(u * u + v * v);
}

// 基于点到线段的距离绘制终端光标和尖括号。
function prompt() {
  const t = T, { x, y, r, rise, flash } = M;
  let lock = e(0.41, 1.13, t), appear = e(0.56, 1.15, t);
  let a = s(0.034, 0.29, t) * (1 - 0.86 * pulse(t - 0.414, 0.065));
  let R = r * (0.79 + 0.21 * lock);
  let w = R * 0.0705;
  let left = x + R * (0.061 * lock - 0.203 * (1 - lock)), right = left + R * (0.031 + 0.373 * s(0.06, 0.365, t));
  let bottom = y + R * lock * 0.282;
  let xi = x - R * 0.455, yi = y - R * 0.272, xt = x - R * 0.293, yt = y + 0.01 * R;
  let xe = xi, ye = bottom;
  const k1 = sat(appear * 2), k2 = sat(appear * 2 - 1);
  let p = mix(xi, xt, k1), q = mix(yi, yt, k1), ax = mix(xt, xe, k2);
  let ay = mix(yt, ye, k2);
  let brightness = 1 + 0.19 * pulse(t - 1.18, 0.39) + 0.25 * flash;
  for (let v = floor(y - r * 0.91); v < y + r * 0.91; v++) for (let u = floor(x - r * 1.06); u < x + r * 1.06; u++) {
    let line = dist(u, v, left, bottom, right, bottom), angle = appear ? dist(u, v, xi, yi, p, q) : 300;
    if (k2 > 0) angle = min(angle, dist(u, v, xt, yt, ax, ay));
    let l = min(angle, line), power = (line <= angle ? a : s(0, 0.18, appear)) * brightness;
    let core = power * s(w + 0.8, w - 0.64, l);
    let glow = power * exp(-l * l / (w * w * 6)) * (1 - s(1, 3.45, t));
    let i = (v * W + u) * 3;
    let occ = 0.62 * s(w + 3, w, l) * s(2.25, 3.7, t);
    F[i] = F[i] * (1 - occ) + 0.045 * glow + core * 12;
    F[i + 1] = F[i + 1] * (1 - occ) + 0.16 * glow + core * 16;
    F[i + 2] = F[i + 2] * (1 - occ) + 0.8 * glow + core * 21;
  }
  glint(right, bottom, 1.2 * pulse(t - 0.24, 0.125), 0.88);
  glint(k1 === 1 ? ax : p, k1 === 1 ? ay : q, 0.77 * pulse(t - 0.84, 0.125), 0.93);
}

const type = createCanvas(512, 190);

// 字标的矢量路径。坐标使用设计稿的局部单位，无需安装字体。
const glyphs = [
  [0, 'M92 28L76.2 33C72.6 22.4 64.3 15 51.4 15C32.7 15 20 29.4 20 50.7C20 72 32.4 86 51.4 86C64.3 86 73.7 78.5 77.4 66.7L93 71.1C87.2 89.6 72.3 101 51 101C22.6 101 3 79.9 3 50.7C3 21.2 23 0 51 0C71 0 86 11 92 28Z'],
  [97, 'M36 26C57.7 26 72 42.6 72 63.5S57.7 101 36 101S0 84.4 0 63.5S14.3 26 36 26ZM36 40C23.4 40 16 50.1 16 63.5S23.4 87 36 87S56 76.9 56 63.5S48.6 40 36 40Z'],
  [176, 'M55 0H71V99.6H55.5V90C51 96.6 43.6 101 33.2 101C13.7 101 0 85.5 0 63.5S13.7 26 33.2 26C43.2 26 50.9 30.4 55 36.6ZM36 40C23.3 40 16 50.4 16 63.5S23.3 87 36 87C48.3 87 55.6 77.3 55.6 63.5S48.3 40 36 40Z'],
  [257, 'M69 68H15.6C17.2 80.2 24.9 87.6 36.1 87.6C45.2 87.6 51 83.2 53.7 76.2L68.2 80.7C62.5 94.3 51.9 101 35.9 101C14.2 101 0 85.6 0 63.7C0 42.8 14.7 26 35.3 26C56.8 26 69 41.2 69 61ZM16.2 55.9H53.2C53.1 46.8 46 39.2 35.1 39.2C25.8 39.2 18.8 45.3 16.2 55.9Z'],
  [327, 'M2.3 27.4H21L37.1 51.3L53.6 27.4H71.7L46.5 62.8L73.2 99.6H54.5L36.8 74.2L19.4 99.6H.6L27.4 62.8Z']
].map(([x, path]) => [x, new Path2D(path)]);

// 先绘制字标的光晕，再于曝光处理后合成锐利的笔画。
function lettering(after = false) {
  let t = T;
  if (t < 3.17) return;
  if (! after) {
    let ctx = type.getContext('2d');
    ctx.resetTransform();
    ctx.clearRect(0, 0, 512, 190);
    for (let j = 0; j < 5; j++) {
      let[x, path] = glyphs[j];
      let pr = e(3.17 + 0.067 * j, 4.45 + 0.067 * j, t);
      let sc = 0.772 + 0.043 * (1 - pr) - 0.014 * s(4.1, 7.6, t);
      ctx.save();
      ctx.translate(256 + (x - 201.5) * sc, 30 + 42 * (1 - pr));
      ctx.scale(sc, sc);
      ctx.fillStyle = 'white';
      ctx.globalAlpha = pr;
      ctx.fill(path, 'evenodd');
      ctx.restore();
    }
  }

  let pix = type.data();
  for (let j = 0; j < 190; j++) for (let i = 0; i < 512; i++) {
    let a = pix[(j * 512 + i) * 4 + 3] / 255;
    if (! a) continue;
    let id = ((j + 579) * W + X - 256 + i) * 3;
    let pr = s(3.4, 4.62, t), gloss = pulse(i - 655 * (t - 3.59) + j * 0.31, 67);
    if (after) {
      let opacity = a * (0.88 + 0.12 * pr);
      let top = s(0, 110, j);
      let rr = 247 - 16 * top + gloss * 19, gg = 250 - 11 * top + gloss * 17;
      let bb = 255;
      frame[id] = min(255, mix(frame[id], rr, opacity));
      frame[id + 1] = min(255, mix(frame[id + 1], gg, opacity));
      frame[id + 2] = min(255, mix(frame[id + 2], bb, opacity));
      continue;
    }
    let q = a * (0.042 + 0.01 * pr + gloss * 0.1);
    F[id] += q * (0.82 - 0.2 * j / 180);
    F[id + 1] += q * 0.94;
    F[id + 2] += q * 1.24;
  }
}

// 模拟启动进度，控制光点位置和进度条的淡出时刻。
function loader() {
  let t = T, alpha = s(3.94, 4.67, t) * s(6.86, 6.33, t);
  if (! alpha) return;
  let progress = 0.14 * s(4.04, 4.71, t) + 0.48 * e(4.31, 5.3, t) + 0.11 * s(4.96, 5.71, t) + 0.27 * e(5.38, 6.25, t);
  let w = 130 * s(3.95, 4.59, t), x = X - w, y = 773, x2 = x + w * progress * 2;
  for (let j = y - 4; j <= y + 4; j++) for (let i = floor(x) - 4; i <= X + w + 4; i++) {
    let tr = s(2, 0.8, dist(i, j, x, y, X + w, y)) * alpha;
    let pr = s(2, 0.8, dist(i, j, x, y, x2, y)) * alpha;
    let edge = pulse(i - x2, 27);
    let q = 3 * (i + j * W);
    F[q] += 0.022 * tr + pr * (0.34 + 1.25 * edge);
    F[q + 1] += 0.041 * tr + pr * (0.82 + 1.5 * edge);
    F[q + 2] += 0.084 * tr + pr * (2.8 + 2 * edge);
  }
  glint(x2, y, 0.22 * alpha * s(4.04, 4.78, t) * s(6.39, 6.1, t), 0.67);
}

// 点亮时刻的水平光带和向外飞散的粒子。
function release() {
  let t = T - 3.115;
  let rnd = rng(113);
  if (t < - 0.36 || t > 2.6) return;
  const { x, y, r } = M;
  let a = pulse(t, 0.17);
  light(x, y, 462, 4, 0.052 * a, 0.131 * a, 0.53 * a);
  light(x, y, 670, 49, 0.015 * a, 0.023 * a, 0.086 * a);
  if (t < 0) return;
  for (let i = 0; i < 1104; i++) {
    const phi = TAU * rnd(), speed = rnd() ** 2, seed = rnd(), power = rnd() ** 4;
    const band = rnd();
    let age = t - 0.21 * seed;
    let alpha = s(0, 0.078, age) * s(0.62 + band * 1.74, 0.19, age);
    if (alpha <= 0) continue;
    let end = 1 - exp(-age * 2.18);
    let c = cos(phi), d = sin(phi);
    let rr = r * 0.94 + end * (248 + 690 * speed) * (0.5 + 0.5 * c * c);
    let px = x + c * rr, py = Y + d * rr * (1 - end * 0.37) - M.rise * (63 + 36 * speed);
    let strength = alpha * power * (0.085 + 0.86 * c * c) * (0.4 + 0.6 * pulse(age - 0.45, 0.41));
    let tail = max(1.3, (3 + 21 * speed) * (1 - end));
    let br = strength * (0.23 + 0.77 / tail);
    segment(px, py, px - c * tail, py - d * tail * (1 - end * 0.37), br * 0.32, br * 0.58, br * 1.32);
    if (power > 0.64) spark(px, py, 0.45 * strength, 0.84 * strength, strength * 1.93);
  }
}

// 0–1.15 秒，绘制终端光标。两侧光丝逐渐向中心靠拢。
// 1.14–3.55 秒，光丝绕出云形轮廓，玻璃表面逐渐点亮。
// 3.17 秒起，图标上移，字标和进度条依次显现，进度条最终淡出。
function render(t) {
  T = t;
  M = motion(t);

  background();
  silk();
  spiral();
  release();
  emblem();
  prompt();
  lettering();
  loader();

  bloom();
  develop();
  lettering(true);
  return frame;
}

module.exports = render;
