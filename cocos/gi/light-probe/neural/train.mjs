import { radicalInverse } from '../../sampling/low-discrepancy.mjs';
import { learnLocalKernelsSteps, fitLocalReadoutSteps } from './fit-local-transport.mjs';
import { sampleLocalTransportSteps } from './local-refinement.mjs';
import { localTransportFormat, localStride, validateLocalTransport } from './local-transport-worker.mjs';
import { createProbeGeometryGuideSteps, finishGeometryWork } from '../../transport/geometry-guide.mjs';
import { checkedProbeBounceCount, lightSofteningSquared, defaultProbeBounceCount } from '../../transport/settings.mjs';
import {
    cosineBandGain, directionalModelFormat, evaluateSHBasis, layerSizes, modelFormat, normalizeLight, spotModelFormat,
    predictLight, probeStride, shBasisCount, weightCount,
} from './model-format.mjs';

const reciprocalPi = 1 / Math.PI;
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

function* getPatchTransport(proxy) {
    if (patchTransport.has(proxy)) return patchTransport.get(proxy);
    const { patches, occluded } = proxy;
    const count = patches.length;
    const rows = Array.from({ length: count }, () => []);
    const totals = new Float64Array(count);
    for (let i = 0; i < count; ++i) {
        yield;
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
    const transport = [];
    for (const [i, row] of rows.entries()) {
        if (i % 64 === 0) yield;
        const offsets = new Uint32Array(row.length / 2);
        const factors = new Float32Array(offsets.length);
        for (let link = 0; link < offsets.length; ++link) {
            const index = row[link * 2];
            offsets[link] = index * 3;
            factors[link] = row[link * 2 + 1] / Math.max(1, totals[i], totals[index]);
        }
        transport.push({ offsets, factors });
    }
    patchTransport.set(proxy, transport);
    return transport;
}

/** Visible oriented surface samples contribute radiance in the direction
 * from the probe to the patch. Estimate solid angle with a finite disk of
 * the projected area. Its far-field limit is area*cos(theta)/distance².
 * Visibility is always a mesh ray to a point on the source triangle. */
export function buildProbeTransport(...args) {
    return finishGeometryWork(buildProbeTransportSteps(...args));
}

export function* buildProbeTransportSteps(points, proxy, directional) {
    const { patches, occluded } = proxy;
    const transport = [];
    for (const point of points) {
        yield;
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
        transport.push({
            offsets: Uint32Array.from(offsets),
            factors: Float32Array.from(factors, (factor) => factor / normalization),
        });
    }
    return transport;
}

function propagateDiffuse(output, incident, transport, patches, start, end) {
    for (let i = start; i < end; ++i) {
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

export function computeDiffuseTargets(...args) {
    return finishGeometryWork(computeDiffuseTargetsSteps(...args));
}

export function* computeDiffuseTargetsSteps(samples, proxy, probeTransport, basisCount, progress, lightKind = 'omni', maximumBounces = defaultProbeBounceCount) {
    const { patches, occluded } = proxy;
    const transport = checkedProbeBounceCount(maximumBounces) > 1 ? yield* getPatchTransport(proxy) : undefined;
    const outputWidth = probeTransport.length * basisCount * 3;
    const targets = new Float32Array(samples.length * outputWidth);
    let incident = new Float32Array(patches.length * 3);
    let outgoing = new Float32Array(incident.length);
    const reflected = new Float32Array(incident.length);
    for (const [sampleIndex, light] of samples.entries()) {
        yield;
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
        for (let bounce = 1; bounce < maximumBounces; ++bounce) {
            // Bound dense patch-to-patch work even for a single large spotlight sample.
            for (let row = 0; row < transport.length; row += 256) {
                yield;
                propagateDiffuse(outgoing, incident, transport, patches, row, Math.min(row + 256, transport.length));
            }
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
        const point = toDomain([radicalInverse(index, 2), radicalInverse(index, 3), radicalInverse(index, 5)]);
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
            return axisDirections[index] ?? sphereDirection(radicalInverse(index + 1, 2), radicalInverse(index + 1, 3));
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
        const forward = axisDirections[index] ?? sphereDirection(radicalInverse(sequenceIndex, 7), radicalInverse(sequenceIndex, 11));
        return [...point, ...forward, narrowest * radicalInverse(sequenceIndex, 13), radicalInverse(sequenceIndex, 17)];
    });
}

// Version 1 sampled only half of two-sided triangles when generating labels.
const sampleCacheVersion = 2;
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
        ...(settings.localTransport ? { localTransport: true } : {}),
        ...(settings.refineLocal ? { localSamplingRevision: 2 } : {}),
        ...(settings.maximumBounces === defaultProbeBounceCount ? {} : { maximumBounces: settings.maximumBounces }),
    };
}

function reuseSamples(cache, probes, settings, proxy, planned, limit) {
    if (!cache || cache.version !== sampleCacheVersion || cache.lightKind !== settings.lightKind
        || !sameRows(cache.positions, probes) || !Array.isArray(cache.poses)
        || !cache.poses.length || cache.poses.length > limit) return null;

    const recipe = makeSampleRecipe(settings, proxy);
    if ((cache.recipe?.maximumBounces ?? defaultProbeBounceCount) !== settings.maximumBounces
        || !!cache.recipe?.localTransport !== !!settings.localTransport || !Object.entries(recipe).every(([key, value]) => cache.recipe?.[key] === value)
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
    let sampling;
    if (settings.refineLocal) {
        const { surfaceSamples, refinedSamples, highErrorPoses } = cache.localSampling ?? {};
        const limit = Math.min(96, Math.floor(settings.trainingCount / 8));
        if (cache.poses.length < settings.trainingCount || !sameRows(cache.poses.slice(0, 56), planned.slice(0, 56))
            || ![surfaceSamples, refinedSamples, highErrorPoses].every(n => Number.isSafeInteger(n) && n >= 0)
            || surfaceSamples > limit || refinedSamples > limit || highErrorPoses > settings.trainingCount) return null;
        sampling = { adaptiveSampling: true, sampleBudget: settings.trainingCount, surfaceSamples, refinedSamples, highErrorPoses };
    } else if (settings.lightKind === 'omni' && settings.adaptiveSampling) {
        sampling = { adaptiveSampling: true, sampleBudget: settings.trainingCount };
    }
    return { samples: [...cache.poses, ...cache.heldoutPoses], targets, trainingCount: cache.poses.length, sampling };
}

function* appendFocusSamples(sampled, focusPoses, limit, probeCount, proxy, settings, getTransport, progress) {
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
    const reference = yield* sampleTargets(focus, proxy, yield* getTransport(), (phase, fraction) => {
        progress(phase, 0.75 + fraction * 0.25);
    }, settings);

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

function* sampleAdaptiveOmni(proxy, probeTransport, settings, random, inputCenter, inputScale, progress) {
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
    function* trace(points) {
        const result = yield* computeDiffuseTargetsSteps(points, proxy, probeTransport, shBasisCount, (phase, fraction) => {
            progress(phase, (traceCount + fraction * points.length) / total);
        }, 'omni', settings.maximumBounces);
        traceCount += points.length;
        return result;
    }
    const calibrationTargets = yield* trace(calibration);
    function* traceTraining(indices) {
        const values = yield* trace(indices.map(index => planned[index]));
        for (const [i, index] of indices.entries()) {
            targets.set(values.subarray(i * width, (i + 1) * width), index * width);
            pending.delete(index);
        }
        sampled.push(...indices);
    }
    const first = Math.min(budget, Math.max(32, Math.ceil(budget * 0.6)));
    yield* traceTraining(Array.from(pending).slice(0, first));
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
        yield* traceTraining([...uniform, ...refined]);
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
    sampledTargets.set(yield* trace(heldout), trainingCount * width);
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

function standardizeTargets(targets, trainingCount, outputWidth, rows) {
    const mean = new Float32Array(outputWidth);
    const scale = new Float32Array(outputWidth);
    for (let channel = 0; channel < outputWidth; ++channel) {
        let sum = 0;
        let squares = 0;
        for (let sample = 0; sample < trainingCount; ++sample) {
            const value = targets[rows[sample] * outputWidth + channel];
            sum += value;
            squares += value * value;
        }
        mean[channel] = sum / trainingCount;
        scale[channel] = Math.sqrt(Math.max(0.00000025, squares / trainingCount - mean[channel] ** 2));
    }
    const normalized = new Float32Array(rows.length * outputWidth);
    for (let row = 0; row < rows.length; ++row) {
        const start = rows[row] * outputWidth;
        for (let channel = 0; channel < outputWidth; ++channel) {
            normalized[row * outputWidth + channel] = (targets[start + channel] - mean[channel]) / scale[channel];
        }
    }
    return normalized;
}

function* fitMlp(inputs, targets, layers, random, progress, epochCount, calibrationPoses) {
    const sampleCount = inputs.length - calibrationPoses;
    const lastLayer = layers.length - 1;
    const outputWidth = layers[lastLayer];
    const normalized = standardizeTargets(targets, sampleCount, outputWidth, inputs.map((_, i) => i));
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

    function forward(sample) {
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
    }

    const sampleOrder = Uint32Array.from({ length: sampleCount }, (_, index) => index);
    const interval = Math.max(8, Math.ceil(epochCount / 16));
    const best = new Float32Array(weights.length);
    let bestLoss = Infinity;
    let bestEpoch = 0;
    let fitEpochs = 0;
    const batchSize = 16;
    let beta1Power = 1;
    let beta2Power = 1;
    for (let epoch = 0; epoch < epochCount; ++epoch) {
        yield;
        for (let i = sampleCount - 1; i > 0; --i) {
            const j = Math.floor(random() * (i + 1));
            [sampleOrder[i], sampleOrder[j]] = [sampleOrder[j], sampleOrder[i]];
        }
        const learningRate = 0.00035 + 0.00365 * (1 + Math.cos(Math.PI * epoch / epochCount)) / 2;
        for (let batch = 0; batch < sampleCount; batch += batchSize) {
            if (batch > 0 && batch % 64 === 0) yield;
            grad.fill(0);
            const end = Math.min(sampleCount, batch + batchSize);
            for (let position = batch; position < end; ++position) {
                const sample = sampleOrder[position];
                forward(sample);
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
        fitEpochs = epoch + 1;
        if (fitEpochs % 8 === 0 || fitEpochs === epochCount) progress('training', fitEpochs / epochCount);
        if (!calibrationPoses || (fitEpochs % interval && fitEpochs !== epochCount)) continue;

        // Monitor the latent field on separate poses, never the final test set.
        // Leave the initial quarter of the budget as warm-up for Adam.
        if (fitEpochs < epochCount / 4) continue;
        let loss = 0;
        for (let s = sampleCount; s < inputs.length; ++s) {
            forward(s);
            for (let j = 0; j < outputWidth; ++j) {
                loss += (activations[lastLayer][j] - normalized[s * outputWidth + j]) ** 2;
            }
        }
        if (loss < bestLoss) {
            bestLoss = loss;
            bestEpoch = fitEpochs;
            best.set(weights);
        }
        if (fitEpochs - bestEpoch >= interval * 3) break;
    }
    if (!weights.every(Number.isFinite)) throw new Error('Training produced invalid model weights.');
    // Only the hidden layers are exported. The final physical SH readout is
    // solved once, on all training poses, after selecting the representation.
    return { weights: bestEpoch ? best : weights, fitEpochs, bestEpoch: bestEpoch || fitEpochs };
}

// Train a shared nonlinear representation before solving all SH readouts.
// Greedily orthogonalizing the sampled fields retains directional modes
// without backpropagating through thousands of mostly correlated outputs.
function* makeLatentTargets(targets, sampleCount, outputWidth, rank, rows) {
    const residual = standardizeTargets(targets, sampleCount, outputWidth, rows);
    const latent = new Float32Array(rows.length * rank);
    for (let component = 0; component < rank; ++component) {
        yield;
        let pivot = 0;
        let maxNormSquared = 0;
        for (let sample = 0; sample < sampleCount; ++sample) {
            if (sample > 0 && sample % 64 === 0) yield;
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
        // Project calibration rows using only axes fitted on the training rows.
        for (let sample = 0; sample < rows.length; ++sample) {
            if (sample % 64 === 0) yield;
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

function* fitRadianceReadout(inputs, targets, layers, latentWeights, lightKind) {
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
        yield;
        if (balanceProbeLuminance) setProbeReadoutWeights(sampleWeights, targets, outputWidth, outputOffset);
        augmented.fill(0);
        let sampleWeightSum = 0;
        for (let sample = 0; sample < inputs.length; ++sample) {
            // For a spotlight a single block spans every probe's SH readout.
            if (!balanceProbeLuminance && sample % 8 === 0) yield;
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

function* validateTraining(artifact, samples, targets, start) {
    const outputWidth = artifact.probeCount * probeStride;
    const validation = [];
    let squaredError = 0;
    let squaredTarget = 0;
    let diffuseSquaredError = 0;
    let diffuseSquaredTarget = 0;
    let excessSquaredError = 0;
    let worstError = 0;
    let worstPose = null;
    const diffuseDirections = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    const diffuseBasis = diffuseDirections.map((direction) => evaluateSHBasis(direction)
        .map((basis, coefficient) => basis * cosineBandGain[coefficient] * reciprocalPi));
    for (let sample = start; sample < samples.length; ++sample) {
        yield;
        const position = samples[sample];
        const result = predictLight(artifact, position);
        const before = diffuseSquaredError;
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
                    if (error < 0) excessSquaredError += error * error;
                    diffuseSquaredTarget += Math.max(0, reference) ** 2;
                }
            }
        }
        // A single bright pose can dominate relative L2. Report its location
        // and the share due to excess light without using test poses to fit.
        const poseError = diffuseSquaredError - before;
        if (poseError > worstError) {
            worstError = poseError;
            worstPose = Array.from(position);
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
            heldoutWorstDiffusePose: worstPose,
            heldoutWorstDiffuseErrorShare: diffuseSquaredError > 0 ? worstError / diffuseSquaredError : 0,
            heldoutExcessDiffuseErrorShare: diffuseSquaredError > 0 ? excessSquaredError / diffuseSquaredError : 0,
        },
    };
}

/**
 * Same physical teacher as training. Output rows are candidate-major, then
 * deterministic pilot lamp, then linear RGB. Values represent upward-facing
 * diffuse irradiance divided by pi, before multiplying a receiver's albedo.
 */
export function samplePilotField(...args) {
    return finishGeometryWork(samplePilotFieldSteps(...args));
}

export function* samplePilotFieldSteps(proxy, positions, count = 12, maximumBounces = defaultProbeBounceCount) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid pilot lamp count.');
    if (!positions.length) return new Float32Array();
    const points = positions.map((point) => readVector(point, 'Pilot probe position'));
    const domain = proxy.lightDomain;
    const samples = [];
    for (let i = 1; samples.length < count && i <= count * 40; ++i) {
        const unit = [radicalInverse(i, 2), radicalInverse(i, 3), radicalInverse(i, 5)];
        const world = unit.map((value, axis) => domain.min[axis] + value * (domain.max[axis] - domain.min[axis]));
        if (!proxy.nearSurface(world, proxy.surfaceBias * 16)) samples.push(world);
    }
    if (samples.length < count) throw new Error('Pilot bounds contain too little open space.');
    const targets = yield* computeDiffuseTargetsSteps(samples, proxy, yield* buildProbeTransportSteps(points, proxy, false), 1, () => {}, 'omni', maximumBounces);
    const candidateMajor = new Float32Array(targets.length);
    for (let candidate = 0; candidate < points.length; ++candidate) {
        for (let light = 0; light < count; ++light) {
            const from = (light * points.length + candidate) * 3;
            candidateMajor.set(targets.subarray(from, from + 3), (candidate * count + light) * 3);
        }
    }
    return candidateMajor;
}

function* sampleTargets(poses, proxy, transport, progress, { lightKind: kind, maximumBounces }) {
    if (!transport.evaluate) return yield* computeDiffuseTargetsSteps(poses, proxy, transport, shBasisCount, progress, kind, maximumBounces);
    const width = transport.statistics.probeCount * probeStride;
    const targets = new Float32Array(poses.length * width);
    for (let i = 0; i < poses.length; ++i) {
        targets.set(yield* transport.evaluateSteps(poses[i], kind), i * width);
        progress('samples', (i + 1) / poses.length);
    }
    return targets;
}

export function trainSceneModel(...args) {
    return finishGeometryWork(trainSceneModelSteps(...args));
}

export function* trainSceneModelSteps(proxy, options = {}, progress = () => {}, exportSamples) {
    const started = workerNow();
    const settings = {
        trainingCount: options.trainingCount ?? 192,
        heldoutCount: options.heldoutCount ?? 24,
        epochs: options.epochs ?? 220,
        maximumBounces: checkedProbeBounceCount(options.maximumBounces),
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
    const local = options.localTransport === true && lightKind !== 'directional';
    if (local) {
        settings.localTransport = true;
        // The global interpolator samples only omni lights. Local kernels use
        // a separate pass over real transport residuals for both lamp types.
        settings.refineLocal = settings.trainingCount >= 96;
        settings.adaptiveSampling = false;
    }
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
    function* getTransport() {
        if (!probeTransport) {
            const start = workerNow();
            progress('transport', 0);
            if (local) {
                probeTransport = yield* createProbeGeometryGuideSteps(proxy, probes, {
                    raysPerProbe: 96, spotRays: 96, maximumBounces: settings.maximumBounces,
                });
            } else {
                if (settings.maximumBounces > 1) yield* getPatchTransport(proxy);
                probeTransport = yield* buildProbeTransportSteps(probes, proxy, true);
            }
            progress('transport', 1);
            transportMs = workerNow() - start;
        }
        return probeTransport;
    }

    const calibrationCount = settings.trainingCount >= 96 ? Math.min(24, Math.floor(settings.trainingCount / 8)) : 0;
    const kernelStart = workerNow();
    const kernels = local && (yield* learnLocalKernelsSteps(proxy, probes, settings, progress));
    const kernelMs = local ? workerNow() - kernelStart : 0;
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
        const transport = yield* getTransport();
        if (settings.refineLocal) {
            const poses = sampleEmitterPoses(proxy, settings, random);
            baselineProgress('samples', 0);
            sampled = yield* sampleLocalTransportSteps(proxy, kernels, probes.length, poses, settings.trainingCount, calibrationCount,
                createRandom(settings.seed ^ 0x3e51221d), (batch, start) => sampleTargets(batch, proxy, transport,
                    (phase, fraction) => baselineProgress(phase, (start + batch.length * fraction) / poses.length), settings));
        } else if (settings.adaptiveSampling && lightKind === 'omni') {
            baselineProgress('samples', 0);
            sampled = yield* sampleAdaptiveOmni(proxy, transport, settings, random, inputCenter, inputScale, baselineProgress);
        } else {
            const samples = sampleEmitterPoses(proxy, settings, random);
            baselineProgress('samples', 0);
            const targets = yield* sampleTargets(samples, proxy, transport, baselineProgress, settings);
            sampled = { samples, targets, trainingCount: settings.trainingCount };
        }
    } else {
        baselineProgress('samples', 1);
    }
    const baselineCount = sampled.trainingCount;
    if (requestedFocus) {
        sampled = yield* appendFocusSamples(sampled, options.focusPoses, sampleLimit, probes.length, proxy, settings, getTransport, progress);
        progress('samples', 1);
    }
    const { samples, targets, trainingCount, sampling } = sampled;
    const samplesEnd = workerNow();

    const outputWidth = probes.length * probeStride;
    // Keep boundary examples, incremental focus poses and final test labels
    // out of the calibration split. The first 60% of the planned Halton rows
    // are always sampled, even if adaptive sampling stops early.
    const calibrationPoses = trainingCount >= 56 ? calibrationCount : 0;
    const rows = Array.from({ length: trainingCount }, (_, i) => i);
    rows.push(...rows.splice(32, calibrationPoses));
    const fitCount = trainingCount - calibrationPoses;
    let layers, weights, rank, fit;
    if (local) {
        weights = kernels;
        layers = [inputCenter.length, weights.length / localStride, localStride, outputWidth];
        // One coordinate sweep visits every sparse unit. Keep this budget
        // separate from the dense Adam schedule, even for expensive scenes.
        fit = yield* fitLocalReadoutSteps(weights, samples, targets, rows, probes.length, Math.min(12, settings.epochs), progress,
            calibrationPoses, settings.refineLocal ? settings.trainingCount - sampling.refinedSamples : settings.trainingCount);
    } else {
        layers = layerSizes(probes.length, lightKind);
        const inputs = samples.slice(0, trainingCount)
            .map((position) => normalizeLight(position, inputCenter, inputScale));
        progress('training', 0);
        rank = Math.min(24, fitCount, outputWidth);
        const latent = yield* makeLatentTargets(targets, fitCount, outputWidth, rank, rows);
        const latentLayers = [...layers.slice(0, -1), rank];
        fit = yield* fitMlp(rows.map(i => inputs[i]), latent, latentLayers, random, (phase, fraction) => {
            progress(phase, 0.1 + 0.85 * fraction);
        }, settings.epochs, calibrationPoses);
        weights = yield* fitRadianceReadout(inputs, targets, layers, fit.weights, lightKind);
    }
    progress('training', 1);
    const trainingEnd = workerNow();
    const format = local ? localTransportFormat : lightKind === 'omni' ? modelFormat : lightKind === 'spot' ? spotModelFormat : directionalModelFormat;
    const artifact = {
        format,
        ...(lightKind === 'omni' ? {} : { lightKind }),
        activation: local ? 'local-transport' : 'tanh',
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
            ...(local && lightKind === 'spot' ? { spotQuadrature: 1 } : {}),
            ...sampling,
            reusedSamples,
            newSamples: trainingCount - reusedSamples,
            focusSamples: trainingCount - baselineCount,
            heldout: settings.heldoutCount,
            epochs: settings.epochs,
            fitEpochs: fit.fitEpochs,
            bestEpoch: fit.bestEpoch,
            calibrationPoses,
            seed: settings.seed,
            triangleCount: proxy.triangleCount,
            patchCount: proxy.patches.length,
            bounces: settings.maximumBounces,
            ...(local ? { kernels: layers[1], planeVisibility: 1 } : { latentRank: rank }),
        },
    };
    progress('verify', 0);
    const { validation, metrics } = yield* validateTraining(artifact, samples, targets, trainingCount);
    const previousWeights = options.previousWeights;
    if (previousWeights instanceof Float32Array && previousWeights.length === weights.length
        && (local ? validateLocalTransport(previousWeights, probes.length, layers) : previousWeights.every(Number.isFinite))) {
        // Compare an older bound model with its own decoder, never silently
        // reinterpret the saved gains using the new near-field integrator.
        const previousTraining = {
            spotQuadrature: options.previousSpotQuadrature ?? artifact.training.spotQuadrature,
            planeVisibility: options.previousPlaneVisibility ?? artifact.training.planeVisibility,
        };
        const { metrics: previous } = yield* validateTraining({ ...artifact, training: previousTraining, weights: previousWeights },
            samples, targets, trainingCount);
        artifact.training.previousHeldoutDiffuseRelativeL2 = previous.heldoutDiffuseRelativeL2;
        artifact.training.previousHeldoutDiffuseRmse = previous.heldoutDiffuseRmse;
    }
    if (exportSamples) {
        const split = trainingCount * outputWidth;
        exportSamples({
            version: sampleCacheVersion,
            lightKind,
            recipe: makeSampleRecipe(settings, proxy),
            ...(settings.refineLocal ? { localSampling: sampling } : {}),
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
            fitMs: trainingEnd - samplesEnd + kernelMs,
            verificationMs: finished - trainingEnd,
            totalMs: finished - started,
        },
    };
}
