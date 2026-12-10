import {
    cosineBandGain, directionalModelFormat, evaluateSHBasis, layerSizes, modelFormat, normalizeLight, spotModelFormat,
    predictLight, probeStride, shBasisCount, weightCount,
} from './model-format.mjs';

const reciprocalPi = 1 / Math.PI;
const lightSofteningSquared = 0.18 ** 2;
const bounceCount = 3;
const patchTransport = new WeakMap();

export function workerNow() {
    return typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
        ? performance.now() : Date.now();
}

const plus = (a, b) => a.map((value, axis) => value + b[axis]);
const minus = (a, b) => a.map((value, axis) => value - b[axis]);
const scaleBy = (a, value) => a.map((number) => number * value);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function readVector(value, name) {
    if (value?.length !== 3 || !Array.from(value).every(Number.isFinite)) {
        throw new Error(`${name} must have three finite components.`);
    }
    return Array.from(value);
}

function differentialExchange(receiver, emitter) {
    const delta = minus(emitter.point, receiver.point);
    const receiving = dot(receiver.normal, delta);
    const emitting = -dot(emitter.normal, delta);
    if (receiving <= 0 || emitting <= 0) return 0;
    const distanceSquared = dot(delta, delta);
    // Finite patch areas regularize the near field of point quadrature.
    const softening = Math.max(receiver.area, emitter.area) * reciprocalPi;
    return reciprocalPi * receiving * emitting / (distanceSquared * (distanceSquared + softening));
}

function getPatchTransport(proxy) {
    if (patchTransport.has(proxy)) return patchTransport.get(proxy);
    const { patches, occluded } = proxy;
    const count = patches.length;
    const rows = Array.from({ length: count }, () => []);
    const totals = new Float64Array(count);
    for (let i = 0; i < count; ++i) {
        for (let j = i + 1; j < count; ++j) {
            if (patches[i].surfaceIndex === patches[j].surfaceIndex) continue;
            const transfer = differentialExchange(patches[i], patches[j]);
            const forward = transfer * patches[j].area;
            const backward = transfer * patches[i].area;
            if (Math.max(forward, backward) < 0.0001 || occluded(patches[i].point, patches[j].point)) continue;
            rows[i].push(j, forward);
            rows[j].push(i, backward);
            totals[i] += forward;
            totals[j] += backward;
        }
    }
    // Bound coarse quadrature overestimation while maintaining reciprocity.
    const transport = rows.map((row, i) => {
        const offsets = new Uint32Array(row.length / 2);
        const factors = new Float32Array(offsets.length);
        for (let link = 0; link < offsets.length; ++link) {
            const index = row[link * 2];
            offsets[link] = index * 3;
            factors[link] = row[link * 2 + 1] / Math.max(1, totals[i], totals[index]);
        }
        return { offsets, factors };
    });
    patchTransport.set(proxy, transport);
    return transport;
}

/** Visible oriented surface samples contribute radiance in the direction
 * from the probe to the patch. Estimate solid angle with a finite disk of
 * the projected area. Its far-field limit is area*cos(theta)/distance².
 * Visibility is always a mesh ray to a point on the source triangle. */
export function buildProbeTransport(points, proxy, directional) {
    const { patches, occluded } = proxy;
    const basisCount = directional ? shBasisCount : 1;
    return points.map((point) => {
        const offsets = [];
        const factors = [];
        let totalSolidAngle = 0;
        for (let index = 0; index < patches.length; ++index) {
            const patch = patches[index];
            const ray = minus(patch.point, point);
            const distanceSquared = dot(ray, ray);
            const extent = -dot(patch.normal, ray);
            if (extent <= 0 || distanceSquared <= 1e-12 || (!directional && ray[1] <= 0)) continue;
            const distance = Math.sqrt(distanceSquared);
            const projectedAreaRatio = patch.area * extent / distance * reciprocalPi / distanceSquared;
            const cap = Math.sqrt(1 + projectedAreaRatio);
            const solidAngle = 2 * Math.PI * projectedAreaRatio / (cap * (cap + 1));
            if (solidAngle < 1e-5 || occluded(point, patch.point)) continue;
            totalSolidAngle += solidAngle;
            offsets.push(index * 3);
            if (directional) {
                for (const coefficient of evaluateSHBasis(scaleBy(ray, 1 / distance))) {
                    factors.push(coefficient * solidAngle);
                }
            } else {
                factors.push(solidAngle * ray[1] / distance * reciprocalPi);
            }
        }
        // Coarse samples can overlap in solid angle. Bound total coverage.
        const normalization = Math.max(1, totalSolidAngle / ((directional ? 4 : 2) * Math.PI));
        return {
            offsets: Uint32Array.from(offsets),
            factors: Float32Array.from(factors, (factor) => factor / normalization),
        };
    });
}

function propagateDiffuse(output, incident, transport, patches) {
    for (let i = 0; i < transport.length; ++i) {
        const { offsets, factors } = transport[i];
        let r = 0;
        let g = 0;
        let b = 0;
        for (let link = 0; link < offsets.length; ++link) {
            const offset = offsets[link];
            const factor = factors[link];
            r += incident[offset] * factor;
            g += incident[offset + 1] * factor;
            b += incident[offset + 2] * factor;
        }
        const i3 = i * 3;
        const albedo = patches[i].albedo;
        output[i3] = r * albedo[0];
        output[i3 + 1] = g * albedo[1];
        output[i3 + 2] = b * albedo[2];
    }
}

function gatherProbeTargets(targets, targetOffset, incident, transport, basisCount) {
    for (let probe = 0; probe < transport.length; ++probe) {
        const { offsets, factors } = transport[probe];
        for (let coefficient = 0; coefficient < basisCount; ++coefficient) {
            let r = 0;
            let g = 0;
            let b = 0;
            for (let link = 0; link < offsets.length; ++link) {
                const address = offsets[link];
                const factor = factors[link * basisCount + coefficient];
                r += incident[address] * factor;
                g += incident[address + 1] * factor;
                b += incident[address + 2] * factor;
            }
            const sample = targetOffset + (probe * basisCount + coefficient) * 3;
            targets[sample] = r;
            targets[sample + 1] = g;
            targets[sample + 2] = b;
        }
    }
}

function spotAttenuation(light, ray, distance) {
    const cosine = -(light[3] * ray[0] + light[4] * ray[1] + light[5] * ray[2]) / distance;
    const outer = light[6];
    const softness = light[7];
    // Same squared angular attenuation as the Cocos local light shader.
    const inner = (1 - softness) * Math.max(0.01, cosine) + softness;
    const falloff = Math.max(0, Math.min(1, (cosine - outer) / Math.max(0.001, inner - outer)));
    return falloff * falloff;
}

export function computeDiffuseTargets(samples, proxy, probeTransport, basisCount, progress, lightKind = 'omni') {
    const { patches, occluded } = proxy;
    const patchTransport = getPatchTransport(proxy);
    const outputWidth = probeTransport.length * basisCount * 3;
    const targets = new Float32Array(samples.length * outputWidth);
    let incident = new Float32Array(patches.length * 3);
    let outgoing = new Float32Array(incident.length);
    const reflected = new Float32Array(incident.length);
    for (const [sampleIndex, light] of samples.entries()) {
        const incoming = lightKind === 'directional' ? scaleBy(light, -1) : null;
        const origin = lightKind === 'spot' ? light.slice(0, 3) : light;
        for (const [patchIndex, patch] of patches.entries()) {
            let value = 0;
            if (incoming) {
                const cosine = dot(patch.normal, incoming);
                if (cosine > 0 && !proxy.occludedDirection(patch.point, incoming)) value = reciprocalPi * cosine;
            } else {
                const ray = minus(origin, patch.point);
                const distanceSquared = dot(ray, ray);
                const angle = dot(patch.normal, ray);
                if (angle > 0 && distanceSquared > 1e-7) {
                    const distance = Math.sqrt(distanceSquared);
                    const angular = lightKind === 'spot' ? spotAttenuation(light, ray, distance) : 1;
                    if (angular > 0 && !occluded(patch.point, origin)) {
                        value = reciprocalPi * angle / (distance * (distanceSquared + lightSofteningSquared)) * angular;
                    }
                }
            }
            for (let channel = 0; channel < 3; ++channel) {
                const address = patchIndex * 3 + channel;
                reflected[address] = incident[address] = value * patch.albedo[channel];
            }
        }
        for (let bounce = 1; bounce < bounceCount; ++bounce) {
            propagateDiffuse(outgoing, incident, patchTransport, patches);
            for (let i = 0; i < reflected.length; ++i) reflected[i] += outgoing[i];
            [incident, outgoing] = [outgoing, incident];
        }
        // All contributions here have interacted with at least one diffuse
        // surface. A single projection gathers all reflected bounce orders.
        gatherProbeTargets(targets, sampleIndex * outputWidth, reflected, probeTransport, basisCount);
        if ((sampleIndex + 1) % 16 === 0 || sampleIndex + 1 === samples.length) {
            progress('samples', (sampleIndex + 1) / samples.length);
        }
    }
    return targets;
}

function createRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

function halton(index, base) {
    let scale = 1;
    let value = 0;
    while (index > 0) {
        scale /= base;
        value += (index % base) * scale;
        index = Math.floor(index / base);
    }
    return value;
}

function sampleLights(proxy, trainingCount, heldoutCount, random) {
    const { min, max } = proxy.lightDomain;
    const clearance = proxy.surfaceBias * 16;
    function toDomain(normalized) {
        return normalized.map((value, axis) => min[axis] + (max[axis] - min[axis]) * value);
    }
    const lights = [];
    // Add corner and face center examples to cover interactive bounds.
    for (const x of [0, 0.5, 1]) {
        for (const y of [0, 0.5, 1]) {
            for (const z of [0, 0.5, 1]) {
                const point = toDomain([x, y, z]);
                if (lights.length < trainingCount && !proxy.nearSurface(point, clearance)) lights.push(point);
            }
        }
    }
    for (let index = 1; lights.length < trainingCount && index <= trainingCount * 40; ++index) {
        const point = toDomain([halton(index, 2), halton(index, 3), halton(index, 5)]);
        if (!proxy.nearSurface(point, clearance)) lights.push(point);
    }
    const required = trainingCount + heldoutCount;
    for (let retry = 0; lights.length < required && retry < heldoutCount * 40; ++retry) {
        const point = toDomain([random(), random(), random()]);
        if (!proxy.nearSurface(point, clearance)) lights.push(point);
    }
    if (lights.length !== required) throw new Error('Light training bounds contain too little open space.');
    return lights;
}

const axisDirections = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

function sphereDirection(latitude, azimuth) {
    const y = 2 * latitude - 1;
    const angle = 2 * Math.PI * azimuth;
    const radius = Math.sqrt(Math.max(0, 1 - y * y));
    return [radius * Math.cos(angle), y, radius * Math.sin(angle)];
}

function sampleEmitterPoses(proxy, { lightKind, trainingCount, heldoutCount }, random) {
    if (lightKind === 'directional') {
        return Array.from({ length: trainingCount + heldoutCount }, (_, index) => {
            if (index >= trainingCount) return sphereDirection(random(), random());
            return axisDirections[index] ?? sphereDirection(halton(index + 1, 2), halton(index + 1, 3));
        });
    }

    const positions = sampleLights(proxy, trainingCount, heldoutCount, random);
    if (lightKind !== 'spot') return positions;

    const narrowest = Math.cos(Math.PI / 180);
    return positions.map((point, index) => {
        if (index >= trainingCount) {
            return [...point, ...sphereDirection(random(), random()), narrowest * random(), random()];
        }
        const sequenceIndex = index + 1;
        const forward = axisDirections[index] ?? sphereDirection(halton(sequenceIndex, 7), halton(sequenceIndex, 11));
        return [...point, ...forward, narrowest * halton(sequenceIndex, 13), halton(sequenceIndex, 17)];
    });
}

const sampleCacheVersion = 1;
const maximumCachedPoses = 2048;

function isEmitterPose(pose, lightKind, { min, max }) {
    if (!Array.isArray(pose) || pose.length !== (lightKind === 'spot' ? 8 : 3)
        || !pose.every(Number.isFinite)) return false;
    if (lightKind === 'directional') return Math.abs(Math.hypot(...pose) - 1) < 1e-4;
    if (!min.every((value, axis) => value <= pose[axis] && pose[axis] <= max[axis])) return false;
    return lightKind !== 'spot' || (
        Math.abs(Math.hypot(pose[3], pose[4], pose[5]) - 1) < 1e-4
        && pose[6] >= 0 && pose[6] <= 1
        && pose[7] >= 0 && pose[7] <= 1
    );
}

function sameRows(values, expected) {
    return Array.isArray(values) && values.length === expected.length
        && values.every((row, i) => Array.isArray(row) && row.length === expected[i].length
            && row.every((value, j) => value === expected[i][j]));
}

function makeSampleRecipe(settings, proxy) {
    return {
        seed: settings.seed,
        baselineCount: settings.trainingCount,
        adaptiveSampling: settings.adaptiveSampling,
        patchCount: proxy.patches.length,
    };
}

function reuseSamples(cache, probes, settings, proxy, planned, limit) {
    if (!cache || cache.version !== sampleCacheVersion || cache.lightKind !== settings.lightKind
        || !sameRows(cache.positions, probes) || !Array.isArray(cache.poses)
        || !cache.poses.length || cache.poses.length > limit) return null;

    const recipe = makeSampleRecipe(settings, proxy);
    if (!Object.entries(recipe).every(([key, value]) => cache.recipe?.[key] === value)
        || !sameRows(cache.heldoutPoses, planned.slice(settings.trainingCount))) return null;

    const width = probes.length * probeStride;
    const validTargets = (targets, samples) => targets instanceof Float32Array
        && targets.length === samples * width && targets.every(Number.isFinite);
    const keys = new Set(cache.heldoutPoses.map(pose => pose.join(',')));
    if (!validTargets(cache.targets, cache.poses.length) || !validTargets(cache.heldoutTargets, cache.heldoutPoses.length)) return null;
    for (const pose of cache.poses) {
        if (!isEmitterPose(pose, settings.lightKind, proxy.lightDomain)) return null;
        const key = pose.join(',');
        if (keys.has(key)) return null;
        keys.add(key);
    }

    const targets = new Float32Array(cache.targets.length + cache.heldoutTargets.length);
    targets.set(cache.targets);
    targets.set(cache.heldoutTargets, cache.targets.length);
    const sampling = (settings.lightKind === 'omni' && settings.adaptiveSampling)
        ? { adaptiveSampling: true, sampleBudget: settings.trainingCount } : undefined;
    return { samples: [...cache.poses, ...cache.heldoutPoses], targets, trainingCount: cache.poses.length, sampling };
}

function appendFocusSamples(sampled, focusPoses, limit, probeCount, proxy, settings, getTransport, progress) {
    const available = limit - sampled.trainingCount;
    if (!available || !Array.isArray(focusPoses) || !focusPoses.length) return sampled;

    const { lightKind } = settings;
    // Exclude the reserved validation poses even when the authored path crosses one.
    const keys = new Set(sampled.samples.map(pose => pose.join(',')));
    const candidates = [];
    for (const pose of focusPoses) {
        if (!isEmitterPose(pose, lightKind, proxy.lightDomain)
            || (lightKind !== 'directional' && proxy.nearSurface(pose, proxy.surfaceBias * 16))) continue;
        const key = pose.join(',');
        if (keys.has(key)) continue;
        keys.add(key);
        candidates.push(pose);
    }
    if (!candidates.length) return sampled;
    const focus = candidates.length <= available ? candidates
        : Array.from({ length: available }, (_, i) => candidates[Math.floor((i + 0.5) * candidates.length / available)]);
    const reference = computeDiffuseTargets(focus, proxy, getTransport(), shBasisCount, (phase, fraction) => {
        progress(phase, 0.75 + fraction * 0.25);
    }, lightKind);

    const { samples, targets, trainingCount } = sampled;
    const split = trainingCount * probeCount * probeStride;
    const merged = new Float32Array(targets.length + reference.length);
    merged.set(targets.subarray(0, split));
    merged.set(reference, split);
    merged.set(targets.subarray(split), split + reference.length);
    return {
        ...sampled,
        samples: [...samples.slice(0, trainingCount), ...focus, ...samples.slice(trainingCount)],
        targets: merged,
        trainingCount: trainingCount + focus.length,
    };
}

function emitterDistanceSquared(a, b) {
    return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

function calibrationError(points, sampled, targets, width, calibration, calibrationTargets) {
    const totalReference = calibrationTargets.reduce((sum, value) => sum + value ** 2, 0);
    const energyFloor = totalReference * 0.05 / calibration.length;
    let totalError = 0;
    let worstRatio = 0;
    for (const [sample, pose] of calibration.entries()) {
        const nearest = sampled.map(index => ({ index, distance: emitterDistanceSquared(pose, points[index]) }))
            .sort((a, b) => a.distance - b.distance).slice(0, 4);
        const weights = nearest.map(({ distance }) => 1 / Math.max(distance, 1e-8));
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        let squaredError = 0;
        let squaredReference = 0;
        for (let channel = 0; channel < width; ++channel) {
            let prediction = 0;
            for (const [index, neighbor] of nearest.entries()) {
                prediction += targets[neighbor.index * width + channel] * (weights[index] / total);
            }
            const reference = calibrationTargets[sample * width + channel];
            squaredError += (reference - prediction) ** 2;
            squaredReference += reference ** 2;
        }
        totalError += squaredError;
        worstRatio = Math.max(worstRatio, squaredError / Math.max(energyFloor + squaredReference, 1e-24));
    }
    return {
        relativeL2: Math.sqrt(totalError / Math.max(totalReference, 1e-24)),
        worstRelativeL2: Math.sqrt(worstRatio),
    };
}

function prioritizeEmitterPoses(inputs, sampled, targets, width, pending, limit) {
    if (!limit) return [];
    const energy = sampled.map((sample) => {
        let total = 0;
        for (let channel = 0; channel < width; ++channel) total += targets[sample * width + channel] ** 2;
        return total;
    });
    const energyFloor = energy.reduce((sum, value) => sum + value, 0) * 0.05 / energy.length;
    const scores = [];
    for (const index of pending) {
        const input = inputs[index];
        let first = -1;
        let second = -1;
        let firstDistance = Infinity;
        let secondDistance = Infinity;
        for (const [known, sample] of sampled.entries()) {
            const distance = emitterDistanceSquared(input, inputs[sample]);
            if (distance < firstDistance) {
                second = first;
                secondDistance = firstDistance;
                first = known;
                firstDistance = distance;
            } else if (distance < secondDistance) {
                second = known;
                secondDistance = distance;
            }
        }
        let change = 0;
        const one = sampled[first] * width;
        const two = sampled[second] * width;
        for (let channel = 0; channel < width; ++channel) {
            change += (targets[one + channel] - targets[two + channel]) ** 2;
        }
        if (change > 0) {
            // Trace uncertain regions between known poses whose teacher responses differ.
            const score = Math.sqrt(firstDistance) * change / (energyFloor + energy[first] + energy[second]);
            scores.push({ index, score });
        }
    }
    scores.sort((a, b) => b.score - a.score);
    return scores.slice(0, limit).map(({ index }) => index);
}

function sampleAdaptiveOmni(proxy, probeTransport, settings, random, inputCenter, inputScale, progress) {
    const { trainingCount: budget, heldoutCount, seed } = settings;
    const planned = sampleEmitterPoses(proxy, settings, random);
    const heldout = planned.slice(budget);
    const calibrationCount = 16;
    // Calibration determines when more tracing is useful. Final held-out poses
    // are reserved for post-fit quality reporting and CPU/GPU parity.
    const calibration = sampleLights(proxy, 0, calibrationCount, createRandom(seed ^ 0x7f4a7c15));
    const normalize = position => normalizeLight(position, inputCenter, inputScale);
    const inputs = planned.slice(0, budget).map(normalize);
    const calibrationInputs = calibration.map(normalize);
    const width = probeTransport.length * probeStride;
    const targets = new Float32Array((budget + heldoutCount) * width);
    const sampled = [];
    const pending = new Set(inputs.map((_, index) => index));
    let traceCount = 0;
    const total = budget + calibrationCount + heldoutCount;
    const trace = (points) => {
        const result = computeDiffuseTargets(points, proxy, probeTransport, shBasisCount, (phase, fraction) => {
            progress(phase, (traceCount + fraction * points.length) / total);
        });
        traceCount += points.length;
        return result;
    };
    const calibrationTargets = trace(calibration);
    const traceTraining = (indices) => {
        const values = trace(indices.map(index => planned[index]));
        for (const [i, index] of indices.entries()) {
            targets.set(values.subarray(i * width, (i + 1) * width), index * width);
            pending.delete(index);
        }
        sampled.push(...indices);
    };
    const first = Math.min(budget, Math.max(32, Math.ceil(budget * 0.6)));
    traceTraining(Array.from(pending).slice(0, first));
    let refinedSamples = 0;
    let error = calibrationError(inputs, sampled, targets, width, calibrationInputs, calibrationTargets);
    const batchSize = Math.ceil(budget * 0.125);
    while (pending.size) {
        // Leave the last short batch intact unless another full batch can be saved.
        if (pending.size > batchSize && error.relativeL2 <= 0.10 && error.worstRelativeL2 <= 0.25) break;
        const available = Math.min(batchSize, pending.size);
        // Keep broad spatial coverage while scheduling some difficult regions first.
        const refined = prioritizeEmitterPoses(inputs, sampled, targets, width, pending, Math.floor(available / 4));
        const priority = new Set(refined);
        const uniform = Array.from(pending).filter(index => !priority.has(index)).slice(0, available - refined.length);
        traceTraining([...uniform, ...refined]);
        refinedSamples += refined.length;
        error = calibrationError(inputs, sampled, targets, width, calibrationInputs, calibrationTargets);
    }

    // Recover the fixed sample order when every pose is needed. This keeps
    // the same inputs and random state for model fitting at the full budget.
    sampled.sort((a, b) => a - b);
    const trainingCount = sampled.length;
    const sampledTargets = trainingCount === budget ? targets : new Float32Array((trainingCount + heldoutCount) * width);
    if (trainingCount !== budget) {
        for (const [i, sample] of sampled.entries()) {
            sampledTargets.set(targets.subarray(sample * width, (sample + 1) * width), i * width);
        }
    }
    sampledTargets.set(trace(heldout), trainingCount * width);
    progress('samples', 1);
    return {
        samples: [...sampled.map(index => planned[index]), ...heldout],
        targets: sampledTargets,
        trainingCount,
        sampling: {
            adaptiveSampling: true,
            sampleBudget: budget,
            calibrationSamples: calibrationCount,
            refinedSamples,
            calibrationRelativeL2: error.relativeL2,
        },
    };
}

function standardizeTargets(targets, trainingCount, outputWidth) {
    const mean = new Float32Array(outputWidth);
    const scale = new Float32Array(outputWidth);
    for (let channel = 0; channel < outputWidth; ++channel) {
        let sum = 0;
        let squares = 0;
        for (let sample = 0; sample < trainingCount; ++sample) {
            const value = targets[sample * outputWidth + channel];
            sum += value;
            squares += value * value;
        }
        mean[channel] = sum / trainingCount;
        scale[channel] = Math.sqrt(Math.max(0.00000025, squares / trainingCount - mean[channel] ** 2));
    }
    const normalized = new Float32Array(trainingCount * outputWidth);
    for (let i = 0; i < normalized.length; ++i) {
        const channel = i % outputWidth;
        normalized[i] = (targets[i] - mean[channel]) / scale[channel];
    }
    return { mean, scale, normalized };
}

function fitMlp(inputs, targets, layers, random, progress, epochCount) {
    const sampleCount = inputs.length;
    const lastLayer = layers.length - 1;
    const outputWidth = layers[lastLayer];
    const { normalized, mean, scale } = standardizeTargets(targets, sampleCount, outputWidth);
    const weights = new Float32Array(weightCount(layers));
    const grad = new Float32Array(weights.length);
    const moment = new Float32Array(weights.length);
    const variance = new Float32Array(weights.length);
    const activations = layers.map((width) => new Float32Array(width));
    const delta = layers.map((width) => new Float32Array(width));
    const config = [];
    let base = 0;
    for (let layer = 1; layer <= lastLayer; ++layer) {
        const input = layers[layer - 1];
        const output = layers[layer];
        const bias = base + input * output;
        config.push({ base, bias, input, output });
        const bound = Math.sqrt(6 / (input + output));
        for (let i = base; i < bias; ++i) weights[i] = (2 * random() - 1) * bound;
        base = bias + output;
    }

    const sampleOrder = Uint32Array.from({ length: sampleCount }, (_, index) => index);
    const batchSize = 16;
    let beta1Power = 1;
    let beta2Power = 1;
    for (let epoch = 0; epoch < epochCount; ++epoch) {
        for (let i = sampleCount - 1; i > 0; --i) {
            const j = Math.floor(random() * (i + 1));
            [sampleOrder[i], sampleOrder[j]] = [sampleOrder[j], sampleOrder[i]];
        }
        const learningRate = 0.00035 + 0.00365 * (1 + Math.cos(Math.PI * epoch / epochCount)) / 2;
        for (let batch = 0; batch < sampleCount; batch += batchSize) {
            grad.fill(0);
            const end = Math.min(sampleCount, batch + batchSize);
            for (let position = batch; position < end; ++position) {
                const sample = sampleOrder[position];
                activations[0].set(inputs[sample]);
                for (let layer = 1; layer <= lastLayer; ++layer) {
                    const { base: weightBase, bias, input, output } = config[layer - 1];
                    const previous = activations[layer - 1];
                    const current = activations[layer];
                    for (let row = 0; row < output; ++row) {
                        let value = weights[bias + row];
                        const rowBase = weightBase + row * input;
                        for (let column = 0; column < input; ++column) {
                            value += weights[rowBase + column] * previous[column];
                        }
                        current[row] = layer < lastLayer ? Math.tanh(value) : value;
                    }
                }
                for (let output = 0; output < outputWidth; ++output) {
                    delta[lastLayer][output] = (activations[lastLayer][output]
                        - normalized[sample * outputWidth + output]) / outputWidth;
                }
                for (let layer = lastLayer; layer > 0; --layer) {
                    const { base: weightBase, bias, input, output } = config[layer - 1];
                    const previous = activations[layer - 1];
                    const current = activations[layer];
                    const previousDelta = delta[layer - 1];
                    const currentDelta = delta[layer];
                    previousDelta.fill(0);
                    for (let row = 0; row < output; ++row) {
                        const derivative = layer < lastLayer ? 1 - current[row] * current[row] : 1;
                        const error = derivative * currentDelta[row];
                        grad[bias + row] += error;
                        const rowBase = weightBase + row * input;
                        for (let column = 0; column < input; ++column) {
                            grad[rowBase + column] += error * previous[column];
                            previousDelta[column] += error * weights[rowBase + column];
                        }
                    }
                }
            }
            beta1Power *= 0.9;
            beta2Power *= 0.999;
            const correctedFirst = 1 / (1 - beta1Power);
            const correctedSecond = 1 / (1 - beta2Power);
            for (let i = 0; i < weights.length; ++i) {
                const gradient = grad[i] / (end - batch);
                moment[i] = 0.9 * moment[i] + 0.1 * gradient;
                variance[i] = 0.999 * variance[i] + 0.001 * gradient * gradient;
                weights[i] -= learningRate * moment[i] * correctedFirst
                    / (Math.sqrt(variance[i] * correctedSecond) + 1e-8);
            }
        }
        if ((epoch + 1) % 8 === 0 || epoch + 1 === epochCount) {
            progress('training', (epoch + 1) / epochCount);
        }
    }

    // Export the linear layer in unnormalized physical units for GPU inference.
    const final = config[lastLayer - 1];
    for (let row = 0; row < outputWidth; ++row) {
        for (let column = 0; column < final.input; ++column) {
            weights[final.base + row * final.input + column] *= scale[row];
        }
        weights[final.bias + row] = weights[final.bias + row] * scale[row] + mean[row];
    }
    if (!weights.every(Number.isFinite)) throw new Error('Training produced invalid model weights.');
    return weights;
}

// Train a shared nonlinear representation before solving all SH readouts.
// Greedily orthogonalizing the sampled fields retains directional modes
// without backpropagating through thousands of mostly correlated outputs.
function makeLatentTargets(targets, sampleCount, outputWidth, rank) {
    const residual = standardizeTargets(targets, sampleCount, outputWidth).normalized;
    const latent = new Float32Array(sampleCount * rank);
    for (let component = 0; component < rank; ++component) {
        let pivot = 0;
        let maxNormSquared = 0;
        for (let sample = 0; sample < sampleCount; ++sample) {
            let normSquared = 0;
            const start = sample * outputWidth;
            for (let i = 0; i < outputWidth; ++i) normSquared += residual[start + i] ** 2;
            if (normSquared > maxNormSquared) {
                maxNormSquared = normSquared;
                pivot = start;
            }
        }
        if (maxNormSquared < 1e-9) break;
        const inverseNorm = 1 / Math.sqrt(maxNormSquared);
        const axis = residual.slice(pivot, pivot + outputWidth);
        for (let i = 0; i < outputWidth; ++i) axis[i] *= inverseNorm;
        for (let sample = 0; sample < sampleCount; ++sample) {
            const start = sample * outputWidth;
            let score = 0;
            for (let i = 0; i < outputWidth; ++i) score += residual[start + i] * axis[i];
            latent[sample * rank + component] = score;
            for (let i = 0; i < outputWidth; ++i) residual[start + i] -= score * axis[i];
        }
    }
    return latent;
}

function setProbeReadoutWeights(weights, targets, outputWidth, probeOffset) {
    // The first SH coefficient is proportional to the probe's average incoming radiance.
    let meanLuminance = 0;
    for (let sample = 0; sample < weights.length; ++sample) {
        const offset = sample * outputWidth + probeOffset;
        const luminance = 0.2126 * targets[offset] + 0.7152 * targets[offset + 1] + 0.0722 * targets[offset + 2];
        weights[sample] = luminance;
        meanLuminance += luminance;
    }
    meanLuminance = Math.max(1e-14, meanLuminance / weights.length);

    // Balance dim and bright emitter poses without making nearly black samples dominate.
    const relativeLuminanceFloor = 0.30;
    for (let sample = 0; sample < weights.length; ++sample) {
        const relativeLuminance = weights[sample] / meanLuminance;
        weights[sample] = ((1 + relativeLuminanceFloor) / (relativeLuminanceFloor + relativeLuminance)) ** 0.35;
    }
}

function solveReadoutSystem(augmented, featureCount, matrixWidth, sampleWeightSum) {
    // Ridge regularization keeps the small normal system well conditioned. Leave the bias unregularized.
    for (let i = 0; i < featureCount - 1; ++i) {
        augmented[i * matrixWidth + i] += sampleWeightSum * 0.00005;
    }
    for (let pivot = 0; pivot < featureCount; ++pivot) {
        const start = pivot * matrixWidth;
        const inverse = 1 / augmented[start + pivot];
        for (let i = pivot; i < matrixWidth; ++i) augmented[start + i] *= inverse;
        for (let row = 0; row < featureCount; ++row) {
            if (row === pivot) continue;
            const address = row * matrixWidth;
            const factor = augmented[address + pivot];
            for (let i = pivot; i < matrixWidth; ++i) {
                augmented[address + i] -= factor * augmented[start + i];
            }
        }
    }
}

function fitRadianceReadout(inputs, targets, layers, latentWeights, lightKind) {
    const [inputWidth, firstWidth, secondWidth, outputWidth] = layers;
    const firstBias = firstWidth * inputWidth;
    const secondWeights = firstBias + firstWidth;
    const secondBias = secondWeights + secondWidth * firstWidth;
    const outputWeights = secondBias + secondWidth;
    const featureCount = secondWidth + 1; // Last feature is the readout bias.
    const first = new Float32Array(firstWidth);
    const features = new Float32Array(inputs.length * featureCount);
    for (const [sample, input] of inputs.entries()) {
        for (let i = 0; i < firstWidth; ++i) {
            const start = i * inputWidth;
            let value = latentWeights[firstBias + i];
            for (let j = 0; j < inputWidth; ++j) value += latentWeights[start + j] * input[j];
            first[i] = Math.tanh(value);
        }
        const offset = sample * featureCount;
        for (let i = 0; i < secondWidth; ++i) {
            let value = latentWeights[secondBias + i];
            const start = secondWeights + i * firstWidth;
            for (let j = 0; j < firstWidth; ++j) value += latentWeights[start + j] * first[j];
            features[offset + i] = Math.tanh(value);
        }
        features[offset + secondWidth] = 1;
    }

    // Omni poses can produce bright hotspots near a subset of probes. Fit each probe with its own
    // pose weights so its other illumination changes still influence the same 27 raw SH outputs.
    const balanceProbeLuminance = lightKind === 'omni';
    const blockWidth = balanceProbeLuminance ? probeStride : outputWidth;
    const matrixWidth = featureCount + blockWidth;
    const augmented = new Float64Array(featureCount * matrixWidth);
    const sampleWeights = new Float64Array(inputs.length).fill(1);
    const weights = new Float32Array(weightCount(layers));
    weights.set(latentWeights.subarray(0, outputWeights));
    const outputBias = outputWeights + secondWidth * outputWidth;
    for (let outputOffset = 0; outputOffset < outputWidth; outputOffset += blockWidth) {
        if (balanceProbeLuminance) setProbeReadoutWeights(sampleWeights, targets, outputWidth, outputOffset);
        augmented.fill(0);
        let sampleWeightSum = 0;
        for (let sample = 0; sample < inputs.length; ++sample) {
            const featureOffset = sample * featureCount;
            const target = sample * outputWidth + outputOffset;
            const sampleWeight = sampleWeights[sample];
            sampleWeightSum += sampleWeight;
            for (let row = 0; row < featureCount; ++row) {
                const address = row * matrixWidth;
                const feature = features[featureOffset + row] * sampleWeight;
                for (let i = 0; i < featureCount; ++i) augmented[address + i] += feature * features[featureOffset + i];
                for (let i = 0; i < blockWidth; ++i) augmented[address + featureCount + i] += feature * targets[target + i];
            }
        }
        solveReadoutSystem(augmented, featureCount, matrixWidth, sampleWeightSum);
        for (let i = 0; i < blockWidth; ++i) {
            const output = outputOffset + i;
            for (let j = 0; j < secondWidth; ++j) {
                weights[outputWeights + output * secondWidth + j] = augmented[j * matrixWidth + featureCount + i];
            }
            weights[outputBias + output] = augmented[secondWidth * matrixWidth + featureCount + i];
        }
    }
    if (!weights.every(Number.isFinite)) throw new Error('Radiance readout produced invalid model weights.');
    return weights;
}

function validateTraining(artifact, samples, targets, start) {
    const outputWidth = artifact.probeCount * probeStride;
    const validation = [];
    let squaredError = 0;
    let squaredTarget = 0;
    let diffuseSquaredError = 0;
    let diffuseSquaredTarget = 0;
    const diffuseDirections = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    const diffuseBasis = diffuseDirections.map((direction) => evaluateSHBasis(direction)
        .map((basis, coefficient) => basis * cosineBandGain[coefficient] * reciprocalPi));
    for (let sample = start; sample < samples.length; ++sample) {
        const position = samples[sample];
        const result = predictLight(artifact, position);
        for (let i = 0; i < outputWidth; ++i) {
            const target = targets[sample * outputWidth + i];
            const error = target - result[i];
            squaredError += error * error;
            squaredTarget += target * target;
        }
        for (let probe = 0; probe < artifact.probeCount; ++probe) {
            for (const basis of diffuseBasis) {
                for (let channel = 0; channel < 3; ++channel) {
                    let predicted = 0;
                    let reference = 0;
                    for (let coefficient = 0; coefficient < shBasisCount; ++coefficient) {
                        const address = probe * probeStride + coefficient * 3 + channel;
                        predicted += result[address] * basis[coefficient];
                        reference += targets[sample * outputWidth + address] * basis[coefficient];
                    }
                    const error = Math.max(0, reference) - Math.max(0, predicted);
                    diffuseSquaredError += error * error;
                    diffuseSquaredTarget += Math.max(0, reference) ** 2;
                }
            }
        }
        if (validation.length < 3) validation.push({ position, expected: result });
    }
    return {
        validation,
        metrics: {
            heldoutRmse: Math.sqrt(squaredError / ((samples.length - start) * outputWidth)),
            heldoutRelativeL2: squaredTarget > 0 ? Math.sqrt(squaredError / squaredTarget) : null,
            heldoutDiffuseRmse: Math.sqrt(diffuseSquaredError
                / ((samples.length - start) * artifact.probeCount * diffuseDirections.length * 3)),
            heldoutDiffuseRelativeL2: diffuseSquaredTarget > 0
                ? Math.sqrt(diffuseSquaredError / diffuseSquaredTarget) : null,
        },
    };
}

/**
 * Same physical teacher as training. Output rows are candidate-major, then
 * deterministic pilot lamp, then linear RGB. Values represent upward-facing
 * diffuse irradiance divided by pi, before multiplying a receiver's albedo.
 */
export function samplePilotField(proxy, positions, count = 12) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid pilot lamp count.');
    if (!positions.length) return new Float32Array();
    const points = positions.map((point) => readVector(point, 'Pilot probe position'));
    const domain = proxy.lightDomain;
    const samples = [];
    for (let i = 1; samples.length < count && i <= count * 40; ++i) {
        const unit = [halton(i, 2), halton(i, 3), halton(i, 5)];
        const world = unit.map((value, axis) => domain.min[axis] + value * (domain.max[axis] - domain.min[axis]));
        if (!proxy.nearSurface(world, proxy.surfaceBias * 16)) samples.push(world);
    }
    if (samples.length < count) throw new Error('Pilot bounds contain too little open space.');
    const targets = computeDiffuseTargets(samples, proxy, buildProbeTransport(points, proxy, false), 1, () => {});
    const candidateMajor = new Float32Array(targets.length);
    for (let candidate = 0; candidate < points.length; ++candidate) {
        for (let light = 0; light < count; ++light) {
            const from = (light * points.length + candidate) * 3;
            candidateMajor.set(targets.subarray(from, from + 3), (candidate * count + light) * 3);
        }
    }
    return candidateMajor;
}

export function trainSceneModel(proxy, options = {}, progress = () => {}, exportSamples) {
    const started = workerNow();
    const settings = {
        trainingCount: options.trainingCount ?? 192,
        heldoutCount: options.heldoutCount ?? 24,
        epochs: options.epochs ?? 220,
        seed: options.seed ?? 4211,
        lightKind: options.lightKind ?? 'omni',
        adaptiveSampling: options.adaptiveSampling ?? false,
    };
    if (!Number.isSafeInteger(settings.trainingCount) || settings.trainingCount < 1
        || !Number.isSafeInteger(settings.heldoutCount) || settings.heldoutCount < 1
        || !Number.isSafeInteger(settings.epochs) || settings.epochs < 1
        || !Number.isSafeInteger(settings.seed)
        || typeof settings.adaptiveSampling !== 'boolean'
        || !['omni', 'spot', 'directional'].includes(settings.lightKind)) {
        throw new Error('Model training sample, epoch, seed, or light kind is invalid.');
    }

    const { lightKind } = settings;
    const domain = proxy.lightDomain;
    const inputCenter = lightKind === 'directional' ? [0, 0, 0] : scaleBy(plus(domain.min, domain.max), 0.5);
    const inputScale = lightKind === 'directional' ? [1, 1, 1] : scaleBy(minus(domain.max, domain.min), 0.5);
    if (lightKind === 'spot') {
        inputCenter.push(0, 0, 0, 0.5, 0.5);
        inputScale.push(1, 1, 1, 0.5, 0.5);
    }
    const probes = (options.probes ?? []).map((probe) => readVector(probe.position ?? probe, 'Probe position'));
    if (!probes.length) throw new Error('The scene must supply at least one diffuse probe.');

    const requestedLimit = Number.isSafeInteger(options.maxCachedPoses) ? options.maxCachedPoses : maximumCachedPoses;
    const sampleLimit = Math.max(settings.trainingCount, Math.min(requestedLimit, maximumCachedPoses));
    const requestedFocus = Array.isArray(options.focusPoses) && options.focusPoses.length > 0;
    const baselineProgress = requestedFocus
        ? (phase, fraction) => progress(phase, phase === 'samples' ? fraction * 0.75 : fraction)
        : progress;

    let probeTransport;
    let transportMs = 0;
    const getTransport = () => {
        if (!probeTransport) {
            const start = workerNow();
            progress('transport', 0);
            getPatchTransport(proxy);
            probeTransport = buildProbeTransport(probes, proxy, true);
            progress('transport', 1);
            transportMs = workerNow() - start;
        }
        return probeTransport;
    };

    let random = createRandom(settings.seed);
    const samplesStart = workerNow();
    let sampled;
    if (options.sampleCache) {
        const planned = sampleEmitterPoses(proxy, settings, random);
        sampled = reuseSamples(options.sampleCache, probes, settings, proxy, planned, sampleLimit);
        if (!sampled) random = createRandom(settings.seed);
    }
    const reusedSamples = sampled?.trainingCount ?? 0;
    if (!sampled) {
        const transport = getTransport();
        if (settings.adaptiveSampling && lightKind === 'omni') {
            baselineProgress('samples', 0);
            sampled = sampleAdaptiveOmni(proxy, transport, settings, random, inputCenter, inputScale, baselineProgress);
        } else {
            const samples = sampleEmitterPoses(proxy, settings, random);
            baselineProgress('samples', 0);
            const targets = computeDiffuseTargets(samples, proxy, transport, shBasisCount, baselineProgress, lightKind);
            sampled = { samples, targets, trainingCount: settings.trainingCount };
        }
    } else {
        baselineProgress('samples', 1);
    }
    const baselineCount = sampled.trainingCount;
    if (requestedFocus) {
        sampled = appendFocusSamples(sampled, options.focusPoses, sampleLimit, probes.length, proxy, settings, getTransport, progress);
        progress('samples', 1);
    }
    const { samples, targets, trainingCount, sampling } = sampled;
    const samplesEnd = workerNow();

    const layers = layerSizes(probes.length, lightKind);
    const inputs = samples.slice(0, trainingCount)
        .map((position) => normalizeLight(position, inputCenter, inputScale));
    progress('training', 0);
    const outputWidth = probes.length * probeStride;
    const rank = Math.min(24, trainingCount, outputWidth);
    const latent = makeLatentTargets(targets, inputs.length, outputWidth, rank);
    const latentLayers = [...layers.slice(0, -1), rank];
    const latentWeights = fitMlp(inputs, latent, latentLayers, random, (phase, fraction) => {
        progress(phase, 0.1 + 0.85 * fraction);
    }, settings.epochs);
    const weights = fitRadianceReadout(inputs, targets, layers, latentWeights, lightKind);
    progress('training', 1);
    const trainingEnd = workerNow();
    const format = lightKind === 'omni' ? modelFormat : lightKind === 'spot' ? spotModelFormat : directionalModelFormat;
    const artifact = {
        format,
        ...(lightKind === 'omni' ? {} : { lightKind }),
        activation: 'tanh',
        output: 'incident-radiance-sh-rgb',
        weights,
        layers,
        probeCount: probes.length,
        probeStride,
        inputCenter,
        inputScale,
        lightDomain: domain,
        training: {
            samples: trainingCount,
            ...sampling,
            reusedSamples,
            newSamples: trainingCount - reusedSamples,
            focusSamples: trainingCount - baselineCount,
            heldout: settings.heldoutCount,
            epochs: settings.epochs,
            seed: settings.seed,
            triangleCount: proxy.triangleCount,
            patchCount: proxy.patches.length,
            bounces: bounceCount,
            latentRank: rank,
        },
    };
    progress('verify', 0);
    const { validation, metrics } = validateTraining(artifact, samples, targets, trainingCount);
    const previousWeights = options.previousWeights;
    if (previousWeights instanceof Float32Array && previousWeights.length === weights.length && previousWeights.every(Number.isFinite)) {
        const { metrics: previous } = validateTraining({ ...artifact, weights: previousWeights }, samples, targets, trainingCount);
        artifact.training.previousHeldoutDiffuseRelativeL2 = previous.heldoutDiffuseRelativeL2;
        artifact.training.previousHeldoutDiffuseRmse = previous.heldoutDiffuseRmse;
    }
    if (exportSamples) {
        const split = trainingCount * outputWidth;
        exportSamples({
            version: sampleCacheVersion,
            lightKind,
            recipe: makeSampleRecipe(settings, proxy),
            positions: probes,
            poses: samples.slice(0, trainingCount),
            targets: targets.slice(0, split),
            heldoutPoses: samples.slice(trainingCount),
            heldoutTargets: targets.slice(split),
        });
    }
    const finished = workerNow();
    progress('verify', 1);
    return {
        ...artifact,
        validation,
        metrics,
        timings: {
            transportMs,
            teacherMs: Math.max(0, samplesEnd - samplesStart - transportMs),
            fitMs: trainingEnd - samplesEnd,
            verificationMs: finished - trainingEnd,
            totalMs: finished - started,
        },
    };
}
