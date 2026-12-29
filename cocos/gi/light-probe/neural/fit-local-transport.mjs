import { cosineBandGain } from '../../math/irradiance.mjs';
import { finishGeometryWork, trainingProbePaths } from '../../transport/geometry-guide.mjs';
import { localBasis, localResponse, localStride, sampleSpotCone } from './local-transport-worker.mjs';

// Each unit is an oriented local scattering kernel. Learn its receptive field
// from paths, not from positions of lights in a game or validation set.
function partition(points, scale) {
    const mean = new Float64Array(9);
    const second = new Float64Array(9);
    let mass = 0;
    for (const p of points) {
        mass += p.mass;
        for (let k = 0; k < 9; ++k) {
            mean[k] += p.mass * p.v[k];
            second[k] += p.mass * p.v[k] ** 2;
        }
    }
    let split = 0;
    let score = 0;
    for (let k = 0; k < 9; ++k) {
        mean[k] /= mass;
        const variance = Math.max(0, second[k] / mass - mean[k] ** 2);
        // Keep opposite faces separate. Log distance avoids dedicating all
        // clusters to a few remote paths in a large open level.
        const cost = k < 3 ? Math.log1p(variance / (scale * scale)) : variance * (k < 6 ? 6 : 1);
        if (cost > score) { split = k; score = cost; }
    }
    return { points, mean, split, score: points.length > 1 ? score * mass : 0 };
}

function clusterPaths(points, count, scale) {
    const clusters = [partition(points, scale)];
    while (clusters.length < count) {
        let best = 0;
        for (let i = 1; i < clusters.length; ++i) if (clusters[i].score > clusters[best].score) best = i;
        const { points: group, mean, split, score } = clusters[best];
        if (score < 1e-10) break;
        const children = [[], []];
        for (const p of group) children[+(p.v[split] > mean[split])].push(p);
        if (children.some(child => !child.length)) { clusters[best].score = 0; continue; }
        clusters[best] = partition(children[0], scale);
        clusters.push(partition(children[1], scale));
    }
    return clusters;
}

function packOcclusion(proxy, centre, normal) {
    // Inverse of the runtime folded hemisphere. Four 6-bit square-root depths
    // are exactly representable by one float. 63 is the unoccluded sentinel.
    const { min, max } = proxy.lightDomain;
    const extent = Math.hypot(...centre.map((v, k) => Math.max(Math.abs(min[k] - v), Math.abs(max[k] - v))));
    const unit = Math.max(extent, 1e-4) / (62 * 62);
    const [nx, ny, nz] = normal;
    const sign = nz < 0 ? -1 : 1;
    const words = new Array(16).fill(0);
    for (let i = 0; i < 64; ++i) {
        const a = ((i & 7) - 3.5) / 4;
        const b = ((i >> 3) - 3.5) / 4;
        const x = (a + b) * 0.5;
        const y = (a - b) * 0.5;
        const z = 1 - Math.abs(x) - Math.abs(y);
        const t = (x * nx + y * ny) / (1 + Math.abs(nz));
        const length = Math.hypot(x, y, z);
        const direction = [(x + nx * (z - t)) / length, (y + ny * (z - t)) / length, (nz * z - sign * (x * nx + y * ny)) / length];
        const distance = proxy.firstHitDistance(centre, direction, Infinity);
        const code = Math.min(63, Math.round(Math.sqrt(distance / unit)));
        words[i >> 2] += code << (6 * (i & 3));
    }
    return [unit, 1, ...words];
}

function encodeCluster(proxy, probe, cluster, projection) {
    const { mean, points } = cluster;
    // Snap to a real surface sample. Using the Euclidean mean can place a
    // kernel inside a wall or in empty space between disconnected meshes.
    let nearest = Infinity;
    let anchor;
    const rgb = [0, 0, 0];
    const moment = [0, 0, 0];
    let energy = 0;
    for (const { v, throughput } of points) {
        let distance = 0;
        // Spatial confidence is not radiance. Keep every bounce's RGB and
        // its true first directional moment even in a mixed-depth cluster.
        const strength = throughput[0] + throughput[1] + throughput[2];
        energy += strength;
        for (let k = 0; k < 3; ++k) {
            rgb[k] += throughput[k] * projection;
            moment[k] += strength * v[k + 6];
            distance += (mean[k] - v[k]) ** 2 + (mean[k + 3] - v[k + 3]) ** 2;
        }
        if (distance < nearest) { anchor = v; nearest = distance; }
    }
    const centre = anchor.slice(0, 3);
    const normal = anchor.slice(3, 6);
    let radius2 = 0;
    let cellSize = 0;
    let mass = 0;
    for (const { v, mass: weight, cell } of points) {
        cellSize += weight * cell;
        mass += weight;
        for (let k = 0; k < 3; ++k) radius2 += weight * (mean[k] - v[k]) ** 2;
    }
    return [probe, ...centre, ...normal, ...rgb, ...moment.map(v => v / energy),
        (radius2 + cellSize) / mass, ...packOcclusion(proxy, centre, normal)];
}

// Estimate the spatial detail a unit light can produce at this hit. Its
// closest approach is bounded by the training domain. Use the square root
// of the maximum softened falloff, with the same radius as the teacher.
// Apply only a weak distance preference to the probe: tracing from it has
// already sampled the surface by solid angle. Neither term scales energy.
function spatialPriority(paths, offset, probe, domain, scale) {
    let lightDistance2 = 0;
    let probeDistance2 = 0;
    for (let k = 0; k < 3; ++k) {
        const x = paths[offset + k];
        lightDistance2 += Math.max(0, x - domain.max[k], domain.min[k] - x) ** 2;
        probeDistance2 += (x - probe[k]) ** 2;
    }
    return 1 / Math.sqrt(1 + lightDistance2 / (0.18 ** 2)) / (1 + probeDistance2 / (scale * scale)) ** 0.25;
}

export function learnLocalKernels(...args) {
    return finishGeometryWork(learnLocalKernelsSteps(...args));
}

export function* learnLocalKernelsSteps(proxy, probes, settings, progress) {
    const budget = Math.min(128, Math.max(48, Math.round(6.5 * Math.sqrt(settings.trainingCount))));
    // Use the per-axis standard deviation of a probe footprint when comparing
    // spatial variance to direction/normal variance. For a uniform disk this
    // is half its radius (radius ~0.4 * diagonal / sqrt(count) on a flat map).
    const scale = Math.hypot(...proxy.lightDomain.max.map((v, k) => v - proxy.lightDomain.min[k])) / Math.sqrt(probes.length) * 0.2;
    const weights = [];
    let p = 0;
    for (const { paths, stride, directions, footprints } of trainingProbePaths(proxy, probes, settings.maximumBounces)) {
        yield;
        const raysPerProbe = directions.length;
        const points = [];
        for (let i = 0; i < paths.length; i += stride) {
            const rgb = paths.subarray(i + 6, i + 9);
            const direction = directions[paths[i + 9] / 9];
            // The path carries accumulated per-axis surface variance.
            // Use both tangent axes to obtain the radial second moment.
            const cell = 2 * footprints[i / stride];
            // traceProbePaths uses a unit variance for the first segment
            // and four units per diffuse continuation. Weight the spatial
            // fit by inverse relative variance, so wide secondary samples
            // do not smear a concentrated near-field spot across the wall.
            const bounce = paths[i + 10];
            const priority = spatialPriority(paths, i, probes[p], proxy.lightDomain, scale);
            const mass = priority * (rgb[0] + rgb[1] + rgb[2]) / (1 + 4 * bounce);
            points.push({ cell, v: [...paths.subarray(i, i + 6), ...direction], throughput: rgb, mass });
        }
        if (points.length) {
            for (const c of clusterPaths(points, budget, scale)) {
                weights.push(...encodeCluster(proxy, p, c, 4 * Math.PI / raysPerProbe));
            }
        }
        progress('transport', ++p / probes.length);
    }
    // For an entirely absorbing scene the physically valid solution is zero.
    if (!weights.length) weights.push(0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, ...new Array(16).fill(0));
    return Float32Array.from(weights);
}

// Non-negative, regularized least squares for the sparse output layer. The prior
// is the Monte Carlo transport estimate. No free bias: an unlit kernel can never
// inject a constant glow. Solve one probe at a time to bound scratch memory.
export function fitLocalReadout(...args) {
    return finishGeometryWork(fitLocalReadoutSteps(...args));
}

export function* fitLocalReadoutSteps(weights, samples, targets, rows, probeCount, epochs, progress, calibrationPoses, baselineCount = rows.length) {
    const count = rows.length;
    const trainCount = count - calibrationPoses;
    // Sampled spot cones have a uniform outer cosine in [0, 1], covering
    // a quarter of the sphere on average. Keep sparse observations closer
    // to the path estimate instead of learning a large gain from one hit.
    const sparsePenalty = samples[rows[0]].length === 8 ? 4 * 48 : 48;
    const cones = samples[rows[0]].length === 8 ? rows.map(i => sampleSpotCone(samples[i])) : null;
    let fitEpochs = 0;
    let bestEpoch = 0;
    const width = probeCount * 27;
    const residual = new Float32Array(count * 27);
    const basis = new Float64Array(9);
    const flux = count > baselineCount ? new Float64Array(trainCount) : null;
    let offset = 0;
    for (let probe = 0; probe < probeCount; ++probe) {
        for (let s = 0; s < count; ++s) {
            const start = rows[s] * width + probe * 27;
            residual.set(targets.subarray(start, start + 27), s * 27);
        }
        const units = [];
        flux?.fill(0);
        for (; offset < weights.length && weights[offset] === probe; offset += localStride) {
            if (offset % (localStride * 8) === 0) yield;
            const readout = new Float32Array(27);
            localBasis(weights, offset, basis);
            for (let j = 0; j < 27; ++j) readout[j] = basis[Math.floor(j / 3)] * weights[offset + 7 + j % 3];
            const active = [];
            let norm = 0;
            let peak = 0;
            let trainingEnd = 0;
            for (let s = 0; s < count; ++s) {
                const value = localResponse(weights, offset, samples[rows[s]], 0, undefined, cones?.[s], true);
                if (!value) continue;
                active.push(s * 27, value);
                for (let j = 0; j < 27; ++j) residual[s * 27 + j] -= value * readout[j];
                if (s >= trainCount) continue;
                if (flux && rows[s] >= baselineCount) flux[s] += value * (readout[0] + readout[1] + readout[2]);
                trainingEnd = active.length;
                norm += value * value;
                peak = Math.max(peak, value * value);
            }
            if (!norm) continue;
            const size = readout.reduce((sum, v) => sum + v * v, 0);
            // A single accidental direct hit should carry very little confidence.
            // Increase shrinkage as the energy concentrates into fewer poses.
            const support = norm / peak;
            const penalty = size * (0.5 * norm + sparsePenalty * peak / support);
            if (size > 0) units.push({ index: offset + 15, active, trainingEnd, readout, penalty, norm: size * norm });
        }
        // Nearby refinement poses often activate many overlapping kernels.
        // A weak kernel must not absorb a bright neighbour's residual. Use
        // the DC band to measure overlap, relative to this unit's own power
        // across the training set. A lone contributor keeps its full leverage.
        if (flux) {
            for (const unit of units) {
                const { active, trainingEnd, readout } = unit;
                const dc = readout[0] + readout[1] + readout[2];
                let overlap = 0;
                let power = 0;
                for (let i = 0; i < trainingEnd; i += 2) {
                    const value = active[i + 1] * dc;
                    power += value * value;
                    overlap += value * Math.max(0, flux[active[i] / 27] - value);
                }
                if (power > 0) unit.penalty *= Math.sqrt(1 + overlap / power);
            }
        }
        // Score diffuse irradiance by the squared SH norm after cosine convolution.
        // Validation rows follow training rows and never enter a gradient or penalty.
        function diffuseError() {
            let sum = 0;
            for (let i = trainCount * 27; i < residual.length; ++i) {
                const value = residual[i] * cosineBandGain[Math.floor((i % 27) / 3)];
                sum += value * value;
            }
            return sum;
        }
        // A sparse cone may miss every active unit during calibration. In
        // that case stop by gain convergence, not by an unchanging score.
        const hasSignal = units.some(unit => unit.active.length > unit.trainingEnd);
        // The unadjusted path estimate is itself a valid checkpoint.
        let bestLoss = hasSignal ? diffuseError() : Infinity;
        let selected = 0;
        const best = new Float32Array(units.length).fill(1);
        for (let step = 1; units.length && step <= epochs; ++step) {
            yield;
            let change = 0;
            for (const { index, active, trainingEnd, readout, penalty, norm } of units) {
                const old = weights[index];
                let gradient = penalty * (1 - old);
                for (let i = 0; i < trainingEnd; i += 2) {
                    let dot = 0;
                    for (let j = 0; j < 27; ++j) dot += readout[j] * residual[active[i] + j];
                    gradient += dot * active[i + 1];
                }
                weights[index] = Math.max(0.65, Math.min(1.35, old + gradient / (norm + penalty)));
                const delta = old - weights[index];
                if (!delta) continue;
                change = Math.max(change, Math.abs(delta));
                for (let i = 0; i < active.length; i += 2) {
                    const value = delta * active[i + 1];
                    for (let j = 0; j < 27; ++j) residual[active[i] + j] += value * readout[j];
                }
            }
            fitEpochs = Math.max(fitEpochs, step);
            const loss = hasSignal ? diffuseError() : 0;
            if (!hasSignal || loss < bestLoss) {
                bestLoss = loss;
                selected = step;
                for (let i = 0; i < units.length; ++i) best[i] = weights[units[i].index];
            }
            if (change < 1e-3 || step - selected >= 2) break;
        }
        for (let i = 0; i < units.length; ++i) weights[units[i].index] = best[i];
        bestEpoch = Math.max(bestEpoch, selected);
        progress('training', (probe + 1) / probeCount);
    }
    // Probes converge independently. Report the maximum work and selected pass.
    return { fitEpochs, bestEpoch };
}
