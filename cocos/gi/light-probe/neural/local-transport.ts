// Shared by the CPU player and offline trainer. The Worker build emits the ESM copy.
import type { ProbeSpotAperture } from './types';

export const localTransportFormat = 'cocos-probe-local-transport-v1';
export const localStride = 32;

interface LocalModel {
    weights: Float32Array;
    probeCount: number;
    layers: readonly number[];
    training?: { spotQuadrature?: number; planeVisibility?: number };
}

// One sparse hidden unit connects a surface neighbourhood to one probe. Its data
// is [probe, centre.xyz, normal.xyz, throughput.rgb, incomingMoment.xyz,
// footprintSquared, depthUnit, learnedGain, 16 packed hemisphere depth words].
export function validateLocalTransport (weights: Float32Array, probeCount: number, layers: readonly number[]): boolean {
    if (!Number.isInteger(probeCount) || probeCount < 1 || probeCount > 128
        || !Number.isInteger(layers[1]) || layers[1] < 1 || layers[1] > 128 * probeCount
        || layers[2] !== localStride || layers[3] !== probeCount * 27 || weights.length !== layers[1] * localStride
        || !weights.every(Number.isFinite)) return false;
    for (let i = 0; i < weights.length; i += localStride) {
        if (!Number.isInteger(weights[i]) || weights[i] < 0 || weights[i] >= probeCount
            || Math.abs(Math.hypot(weights[i + 4], weights[i + 5], weights[i + 6]) - 1) > 0.001
            || Math.hypot(weights[i + 10], weights[i + 11], weights[i + 12]) > 1.001
            || weights[i + 13] < 0 || !(weights[i + 14] > 0) || weights[i + 15] < 0 || weights[i + 15] > 4) return false;
        for (let j = 7; j < 10; ++j) if (weights[i + j] < 0 || weights[i + j] > 13) return false;
        for (let j = 16; j < localStride; ++j) {
            if (!Number.isInteger(weights[i + j]) || weights[i + j] < 0 || weights[i + j] > 0xffffff) return false;
        }
    }
    return true;
}

function visible (w: Float32Array, start: number, cell: number, dist: number, softness: number): number {
    const code = (w[start + 16 + (cell >> 2)] >> (6 * (cell & 3))) & 63;
    if (code === 63) return 1;
    return Math.max(0, Math.min(1, 0.5 + (code * code * w[start + 14] - dist) / softness));
}

// The 8x8 depth map is packed in the kernel's local hemisphere. Reuse its
// unit directions and fixed-size scratch in this synchronous decoder.
const planeRays = new Float32Array(64 * 3);
const planeSamples = new Float64Array(16 * 6);
for (let i = 0; i < 64; ++i) {
    const u = ((i & 7) - 3.5) * 0.25;
    const v = ((i >> 3) - 3.5) * 0.25;
    const x = (u + v) * 0.5;
    const y = (u - v) * 0.5;
    const z = 1 - Math.max(Math.abs(u), Math.abs(v));
    const inv = 1 / Math.sqrt(x * x + y * y + z * z);
    planeRays[3 * i] = inv * x;
    planeRays[3 * i + 1] = inv * y;
    planeRays[3 * i + 2] = inv * z;
}

function fade (x: number): number {
    return x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
}

// A slanted wall can span several depth bins. Back-project a 4x4 window
// and solve normal dot hit = 1. This interpolates inverse depth only when
// the neighbourhood agrees with a single plane to within quantization.
function planeVisibility (w: Float32Array, i: number, u: number, v: number, distance: number, base: number): number {
    // Limit this solve to uncertain, potentially significant contributors.
    // The projected flux threshold fades over a factor of two in distance.
    const flux = w[i + 7] + w[i + 8] + w[i + 9];
    const weight = fade(2 - distance / (1.2 * Math.max(0.2, Math.sqrt(500 * flux))));
    if (!weight) return base;
    const rows = planeSamples;
    const unit = w[i + 14];
    let end = 0;
    let limit = distance * 6;
    for (let y = Math.max(0, Math.floor(v) - 1); y <= Math.min(7, Math.floor(v) + 2); ++y) {
        const wy = fade((2 - Math.abs(y - v)) * 4);
        for (let x = Math.max(0, Math.floor(u) - 1); x <= Math.min(7, Math.floor(u) + 2); ++x) {
            const j = y * 8 + x;
            const code = (w[i + 16 + (j >> 2)] >> (6 * (j & 3))) & 63;
            if (code === 0 || code === 63) continue;
            const window = wy * fade((2 - Math.abs(x - u)) * 4);
            if (!window) continue;
            const d = code * code * unit;
            // Do not mix the nearest surface with distant geometry. Fade
            // both its influence on this cut and its own weight at the rim.
            limit = Math.min(limit, d * 12 / window);
            rows[end++] = d * planeRays[j * 3];
            rows[end++] = d * planeRays[j * 3 + 1];
            rows[end++] = d * planeRays[j * 3 + 2];
            rows[end++] = window;
            rows[end++] = code;
            rows[end++] = j;
        }
    }
    if (end < 5 * 6) return base;
    let xx = 0; let xy = 0; let xz = 0; let yy = 0; let yz = 0; let zz = 0;
    let sx = 0; let sy = 0; let sz = 0; let count = 0; let coverage = 0;
    for (let j = 0; j < end; j += 6) {
        const x = rows[j]; const y = rows[j + 1]; const z = rows[j + 2];
        const k = rows[j + 3] * fade((1 - rows[j + 4] ** 2 * unit / limit) * 3);
        rows[j + 3] = k;
        xx += k * x * x; xy += k * x * y; xz += k * x * z;
        yy += k * y * y; yz += k * y * z; zz += k * z * z;
        sx += k * x; sy += k * y; sz += k * z;
        count += k;
        const cell = rows[j + 5];
        coverage += k * Math.max(0, 1 - Math.abs((cell & 7) - u)) * Math.max(0, 1 - Math.abs((cell >> 3) - v));
    }
    if (count <= 4) return base;
    const a = yy * zz - yz * yz; const b = xz * yz - xy * zz; const c = xy * yz - xz * yy;
    const det = xx * a + xy * b + xz * c;
    // Reject singular and ill-conditioned fits independent of scene scale.
    const condition = det / ((xx + yy + zz) ** 3);
    if (!(condition > 1e-9)) return base;
    const nx = (a * sx + b * sy + c * sz) / det;
    const ny = (b * sx + (xx * zz - xz * xz) * sy + (xy * xz - xx * yz) * sz) / det;
    const nz = (c * sx + (xy * xz - xx * yz) * sy + (xx * yy - xy * xy) * sz) / det;
    let error = 0;
    for (let j = 0; j < end; j += 6) {
        const dot = nx * rows[j] + ny * rows[j + 1] + nz * rows[j + 2];
        const residual = rows[j + 4] * (Math.sqrt(Math.max(0, dot)) - 1);
        error += rows[j + 3] * residual * residual;
        if (!(error < 0.25 * count)) return base;
    }
    const x = (u + v - 7) * 0.125;
    const y = (u - v) * 0.125;
    const z = 1 - Math.abs(x) - Math.abs(y);
    const inverse = nx * x + ny * y + nz * z;
    const depth = inverse > 0 ? Math.sqrt(x * x + y * y + z * z) / inverse : Infinity;
    const result = Math.max(0, Math.min(1, 0.5 + (depth - distance) / Math.max(0.03, distance * 0.16)));
    // No extrapolated shadow past an opening. Darkening needs coverage
    // from the four central taps, not merely a plane beside the query.
    const edge = result >= base ? 1 : fade((coverage - 0.7) * 4);
    const confidence = edge * fade(count - 4) * fade(2 - error / (count * 0.125))
        * fade(Math.min((base - 0.01) * 4, (0.99 - base) * 4)) * fade((condition - 1e-9) * 1e8);
    return base + (result - base) * confidence * weight;
}

// Fold the positive hemisphere onto a square. Compare depths before interpolation
// so a distant opening cannot push the adjacent wall backwards.
function visibility (w: Float32Array, i: number, x: number, y: number, z: number, height: number, distance: number, refine: boolean): number {
    const nx = w[i + 4]; const ny = w[i + 5]; const nz = w[i + 6];
    const scale = 1 / (1 + Math.abs(nz));
    const sign = nz < 0 ? -1 : 1;
    const tmp = (x * nx + y * ny) * scale + z * sign;
    const a = x - nx * tmp;
    const b = y - ny * tmp;
    const factor = 4 / (Math.abs(a) + Math.abs(b) + height);
    const u = Math.max(0, Math.min(7, 3.5 + (a + b) * factor));
    const v = Math.max(0, Math.min(7, 3.5 + (a - b) * factor));
    const iu = Math.min(6, Math.floor(u));
    const iv = Math.min(6, Math.floor(v));
    const cell = iv * 8 + iu;
    const fx = u - iu; const fy = v - iv;
    const softness = Math.max(distance * 0.16, 0.03);
    const base = (1 - fy) * ((1 - fx) * visible(w, i, cell, distance, softness) + fx * visible(w, i, cell + 1, distance, softness))
        + fy * ((1 - fx) * visible(w, i, cell + 8, distance, softness) + fx * visible(w, i, cell + 9, distance, softness));
    return refine && base > 0.01 && base < 0.99 ? planeVisibility(w, i, u, v, distance, base) : base;
}

// Integrate a near-field spot in the light's solid angle instead of assuming
// that irradiance at the kernel centre represents the entire footprint.
// The same deterministic cone is reused by every probe, without tracing rays.
export function sampleSpotCone (light: readonly number[]): Float64Array {
    const count = 12;
    const result = new Float64Array(count * 4);
    const [, , , x, y, z, outer, softness] = light;
    const scale = y <= 0 ? 1 / (1 - y) : (1 + y) / (x * x + z * z || 1);
    const tx = scale * x * x - 1; const ty = -x; const tz = scale * x * z;
    for (let k = 0; k < count; ++k) {
        const axial = 1 - (k + 0.5) * (1 - outer) / count;
        const radius = Math.sqrt(Math.max(0, 1 - axial * axial));
        const angle = k * 2.399963229728653; // golden angle
        const u = radius * Math.cos(angle); const v = radius * Math.sin(angle);
        result[4 * k] = x * axial + tx * u + (y * tz - z * ty) * v;
        result[4 * k + 1] = y * axial + ty * u + (z * tx - x * tz) * v;
        result[4 * k + 2] = z * axial + tz * u + (x * ty - y * tx) * v;
        const inner = (1 - softness) * Math.max(axial, 0.01) + softness;
        const cone = Math.min(1, (axial - outer) / Math.max(0.001, inner - outer));
        result[4 * k + 3] = cone * cone * 2 * (1 - outer) / (Math.PI * count);
    }
    return result;
}

// Saturating, range-limited nonlinear feature. Broaden small cones by the
// footprint of the fitted surface cell, conserving the cone's solid angle.
export function localResponse (
    w: Float32Array,
    i: number,
    light: readonly number[],
    inverseRangeSquared: number,
    aperture?: ProbeSpotAperture,
    samples?: Float64Array,
    refine = false,
): number {
    const x = light[0] - w[i + 1]; const y = light[1] - w[i + 2]; const z = light[2] - w[i + 3];
    const d2 = x * x + y * y + z * z;
    const f = d2 * inverseRangeSquared;
    const h = x * w[i + 4] + y * w[i + 5] + z * w[i + 6];
    if (h <= 0 || f >= 1 || d2 < 1e-12) return 0;
    const radius2 = w[i + 13];
    const distance = Math.sqrt(d2);
    // Blend over the outer half of the support. Fade at the range boundary
    // even if the cone intersects the near edge of a cell outside the light.
    const blend = samples && radius2 > 1e-8
        ? Math.min(1, 2 - d2 / (8 * radius2), 2 - h * h / (4 * radius2), 4 * (1 - f)) : 0;
    let angular = 1;
    if (light.length === 8) {
        const cosine = -(light[3] * x + light[4] * y + light[5] * z) / distance;
        const width = 1 - light[6];
        const spread = Math.min(0.75, 0.5 * radius2 / d2);
        const area = width + spread;
        if (width <= 0 || (cosine <= 1 - area && blend <= 0)) return 0;
        const gain = width / area;
        const blurred = 1 - (1 - cosine) * gain;
        const inner = (1 - light[7]) * Math.max(blurred, 0.01) + light[7];
        const cone = Math.max(0, Math.min(1, (blurred - light[6]) / Math.max(0.001, inner - light[6])));
        angular = gain * cone * cone * (aperture?.normalization ?? 1);
    }
    const fade = 1 - f * f;
    // A uniform disk of radius R has second moment R^2 / 2. Integrate
    // the softened on-axis response rather than letting a kernel collapse
    // into an arbitrarily bright point when a moving lamp grazes it.
    // Only the source-to-surface denominator uses the emitter aperture.
    // The projected cell footprint below belongs to the unit-trained kernel.
    const soft = d2 + (light.length === 8 && aperture ? aperture.radiusSquared : 0.18 * 0.18);
    const disk = 0.5 * (soft + 2 * radius2 + Math.sqrt(soft * (soft + 2 * radius2)));
    const far = soft + 0.35 * radius2;
    const near = radius2 / (radius2 + soft);
    const denominator = far + (disk - far) * near;
    const projectedDistance = Math.sqrt(d2 + near * (0.18 * 0.18 - (d2 - h * h) * near));
    const support = visibility(w, i, x, y, z, h, distance, refine);
    const centre = angular * fade * fade * h / (Math.PI * projectedDistance * denominator);
    if (!support || !samples || blend <= 0) return centre * support;
    // Project the cone onto the learned tangent plane. The projected-area
    // Jacobian cancels the incident cosine and inverse-square attenuation.
    // Normalize the Gaussian by area and apply finite source size only once.
    const spread = 2 * radius2;
    const emitter = aperture?.radiusSquared ?? 0.18 * 0.18;
    let sum = 0;
    for (let j = 0; j < samples.length; j += 4) {
        const u = samples[j]; const v = samples[j + 1]; const t = samples[j + 2];
        const dot = -u * w[i + 4] - v * w[i + 5] - t * w[i + 6];
        if (dot <= 0) continue;
        const length = h / dot;
        const squared = length * length;
        const fraction = squared * inverseRangeSquared;
        if (fraction >= 1) continue;
        const offset = (x + length * u) ** 2 + (y + length * v) ** 2 + (z + length * t) ** 2;
        const falloff = 1 - fraction * fraction;
        sum += Math.exp(-offset / spread) * samples[j + 3] * (squared / (squared + emitter)) * falloff * falloff;
    }
    const integrated = sum * (aperture?.normalization ?? 1) / spread;
    return (centre + (integrated - centre) * blend * blend * (3 - 2 * blend)) * support;
}

// SH of the mean arriving direction, attenuating higher bands for broad cells.
export function localBasis (w: Float32Array, i: number, out: Float64Array): void {
    const x = w[i + 10]; const y = w[i + 11]; const z = w[i + 12];
    out[0] = 0.282095;
    out[1] = 0.488603 * y;
    out[2] = 0.488603 * z;
    out[3] = 0.488603 * x;
    out[4] = 1.09255 * y * x;
    out[5] = 1.09255 * y * z;
    out[6] = 0.946175 * (z * z - (x * x + y * y + z * z) / 3);
    out[7] = 1.09255 * z * x;
    out[8] = 0.546274 * (x * x - y * y);
}

export function predictLocalTransport (
    model: LocalModel,
    input: readonly number[],
    range = Infinity,
    aperture: ProbeSpotAperture | undefined = undefined,
): Float32Array {
    const w = model.weights;
    const result = new Float32Array(model.probeCount * 27);
    if (!(range > 0)) return result;
    const basis = new Float64Array(9);
    const inv = 1 / (range * range);
    const refine = model.training?.planeVisibility === 1;
    const samples = input.length === 8 && model.training?.spotQuadrature === 1 ? sampleSpotCone(input) : undefined;
    for (let i = 0; i < w.length; i += localStride) {
        const energy = localResponse(w, i, input, inv, aperture, samples, refine) * w[i + 15];
        if (!energy) continue;
        localBasis(w, i, basis);
        let index = w[i] * 27;
        for (let j = 0; j < 9; ++j) {
            const value = energy * basis[j];
            result[index++] += value * w[i + 7];
            result[index++] += value * w[i + 8];
            result[index++] += value * w[i + 9];
        }
    }
    return result;
}
