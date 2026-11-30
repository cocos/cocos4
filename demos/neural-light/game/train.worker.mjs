import { layerSizes, modelFormat, normalizeLight, predictLight, weightCount } from './model-format.mjs';

const reciprocalPi = 1 / Math.PI;
const positionBias = 0.002;
const lightSofteningSquared = 0.18 ** 2;
const patchSize = 1;
const maxSurfaceSubdivisions = 6;
const bounceCount = 3;

const plus = (a, b) => a.map((value, axis) => value + b[axis]);
const minus = (a, b) => a.map((value, axis) => value - b[axis]);
const scaleBy = (a, value) => a.map((number) => number * value);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a) => Math.hypot(...a);

function readVector(value, name) {
    if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) {
        throw new Error(`${name} must have three finite components.`);
    }
    return value;
}

function unitVector(value, name) {
    const input = readVector(value, name);
    const size = length(input);
    if (size < 0.000001) throw new Error(`${name} must be nonzero.`);
    return scaleBy(input, 1 / size);
}

function reflectance(value) {
    const input = readVector(value, 'Diffuse albedo');
    if (input.some((channel) => channel < 0 || channel > 1)) {
        throw new Error('Diffuse albedo must be linear RGB in [0, 1].');
    }
    return input;
}

function contains(box, [x, y, z]) {
    const { min, max } = box;
    return x > min[0] && x < max[0] && y > min[1] && y < max[1] && z > min[2] && z < max[2];
}

/** The geometry proxies are closed AABBs for visibility. Room planes supply
 *  diffuse surfaces, and are sampled from the inside of the convex room. */
function blocked(origin, end, boxes) {
    const dx = end[0] - origin[0];
    const dy = end[1] - origin[1];
    const dz = end[2] - origin[2];
    const ix = Math.abs(dx) > 1e-7 ? 1 / dx : 0;
    const iy = Math.abs(dy) > 1e-7 ? 1 / dy : 0;
    const iz = Math.abs(dz) > 1e-7 ? 1 / dz : 0;
    const [x, y, z] = origin;
    for (const { min, max } of boxes) {
        if ((!ix && (x < min[0] || x > max[0]))
            || (!iy && (y < min[1] || y > max[1]))
            || (!iz && (z < min[2] || z > max[2]))) continue;
        const x0 = ix ? (min[0] - x) * ix : -Infinity;
        const x1 = ix ? (max[0] - x) * ix : Infinity;
        const y0 = iy ? (min[1] - y) * iy : -Infinity;
        const y1 = iy ? (max[1] - y) * iy : Infinity;
        const z0 = iz ? (min[2] - z) * iz : -Infinity;
        const z1 = iz ? (max[2] - z) * iz : Infinity;
        const entry = Math.max(0, Math.min(x0, x1), Math.min(y0, y1), Math.min(z0, z1));
        const exit = Math.min(1, Math.max(x0, x1), Math.max(y0, y1), Math.max(z0, z1));
        if (entry < exit) return true;
    }
    return false;
}

function boxFaces(box) {
    const { min, max, albedo } = box;
    const [width, height, depth] = minus(max, min);
    const x = [width, 0, 0];
    const y = [0, height, 0];
    const z = [0, 0, depth];
    return [
        { origin: min, u: z, v: y, normal: [-1, 0, 0], albedo },
        { origin: plus(min, x), u: z, v: y, normal: [1, 0, 0], albedo },
        { origin: plus(min, y), u: x, v: z, normal: [0, 1, 0], albedo },
        { origin: min, u: x, v: z, normal: [0, -1, 0], albedo },
        { origin: min, u: x, v: y, normal: [0, 0, -1], albedo },
        { origin: plus(min, z), u: x, v: y, normal: [0, 0, 1], albedo },
    ];
}

function buildPatches(surfaces, boxes) {
    const patches = [];
    for (const [surfaceIndex, surface] of surfaces.entries()) {
        const origin = readVector(surface.origin, 'Surface origin');
        const u = readVector(surface.u, 'Surface edge u');
        const v = readVector(surface.v, 'Surface edge v');
        const normal = unitVector(surface.normal, 'Surface normal');
        const albedo = reflectance(surface.albedo);
        const uLength = length(u);
        const vLength = length(v);
        const area = Math.sqrt(Math.max(0, uLength ** 2 * vLength ** 2 - dot(u, v) ** 2));
        if (area < 0.000001) throw new Error('Surface edges must enclose an area.');
        const columns = Math.min(maxSurfaceSubdivisions, Math.ceil(uLength / patchSize));
        const rows = Math.min(maxSurfaceSubdivisions, Math.ceil(vLength / patchSize));
        const offset = scaleBy(normal, positionBias);
        for (let row = 0; row < rows; ++row) {
            for (let column = 0; column < columns; ++column) {
                const point = plus(plus(plus(origin, offset), scaleBy(u, (column + 0.5) / columns)),
                    scaleBy(v, (row + 0.5) / rows));
                if (!boxes.some((box) => contains(box, point))) {
                    patches.push({ point, normal, albedo, surfaceIndex, area: area / (rows * columns) });
                }
            }
        }
    }
    return patches;
}

function differentialExchange(receiver, emitter, boxes) {
    const delta = minus(emitter.point, receiver.point);
    const receiving = dot(receiver.normal, delta);
    const emitting = -dot(emitter.normal, delta);
    if (receiving <= 0 || emitting <= 0 || blocked(receiver.point, emitter.point, boxes)) return 0;
    const distanceSquared = dot(delta, delta);
    return reciprocalPi * receiving * emitting / Math.max(distanceSquared ** 2, 0.0001);
}

function buildTransport(patches, probes, boxes) {
    const count = patches.length;
    const rows = Array.from({ length: count }, () => []);
    const totals = Array(count).fill(0);
    for (let i = 0; i < count; ++i) {
        for (let j = i + 1; j < count; ++j) {
            if (patches[i].surfaceIndex === patches[j].surfaceIndex) continue;
            const transfer = differentialExchange(patches[i], patches[j], boxes);
            if (transfer < 0.0002) continue;
            const forward = transfer * patches[j].area;
            const backward = transfer * patches[i].area;
            rows[i].push([j, forward]);
            rows[j].push([i, backward]);
            totals[i] += forward;
            totals[j] += backward;
        }
    }
    // Bound coarse quadrature overestimation while maintaining reciprocity.
    const patchTransport = rows.map((row, i) => ({
        offsets: Uint32Array.from(row, ([index]) => index * 3),
        factors: Float32Array.from(row, ([index, value]) => value / Math.max(1, totals[i], totals[index])),
    }));
    const probeTransport = probes.map((probe) => {
        const offsets = [];
        const factors = [];
        let total = 0;
        for (let index = 0; index < count; ++index) {
            const patch = patches[index];
            // Bound a near-field point approximation by the receiver's solid angle.
            const factor = Math.min(0.35, differentialExchange(probe, patch, boxes) * patch.area);
            if (factor < 0.0002) continue;
            offsets.push(index * 3);
            factors.push(factor);
            total += factor;
        }
        return {
            offsets: Uint32Array.from(offsets),
            factors: Float32Array.from(factors, (factor) => factor / Math.max(total, 1)),
        };
    });
    return { patchTransport, probeTransport };
}

function gather(output, targetOffset, incident, transport, reflect) {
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
        const i3 = targetOffset + i * 3;
        if (reflect) {
            const albedo = reflect[i].albedo;
            output[i3] = r * albedo[0];
            output[i3 + 1] = g * albedo[1];
            output[i3 + 2] = b * albedo[2];
        } else {
            output[i3] += r;
            output[i3 + 1] += g;
            output[i3 + 2] += b;
        }
    }
}

function computeDiffuseTargets(samples, patches, boxes, transport, progress) {
    const outputWidth = transport.probeTransport.length * 3;
    const targets = new Float32Array(samples.length * outputWidth);
    let incident = new Float32Array(patches.length * 3);
    let outgoing = new Float32Array(incident.length);
    for (const [sampleIndex, light] of samples.entries()) {
        for (const [patchIndex, patch] of patches.entries()) {
            const ray = minus(light, patch.point);
            const distanceSquared = dot(ray, ray);
            const angle = dot(patch.normal, ray);
            const value = angle > 0 && distanceSquared > 1e-7 && !blocked(patch.point, light, boxes)
                ? reciprocalPi * angle / (Math.sqrt(distanceSquared) * (distanceSquared + lightSofteningSquared))
                : 0;
            for (let channel = 0; channel < 3; ++channel) {
                incident[patchIndex * 3 + channel] = value * patch.albedo[channel];
            }
        }
        const targetOffset = sampleIndex * outputWidth;
        for (let bounce = 0; bounce < bounceCount; ++bounce) {
            // The first probe gather sees light after its first diffuse interaction
            // with a patch. The probe never includes emitter-to-probe direct light.
            gather(targets, targetOffset, incident, transport.probeTransport);
            if (bounce + 1 < bounceCount) {
                gather(outgoing, 0, incident, transport.patchTransport, patches);
                [incident, outgoing] = [outgoing, incident];
            }
        }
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

function sampleLights(domain, boxes, trainingCount, heldoutCount, random) {
    const { min, max } = domain;
    function toDomain(normalized) {
        return normalized.map((value, axis) => min[axis] + (max[axis] - min[axis]) * value);
    }
    const lights = [];
    // Add corner and face center examples to cover interactive bounds.
    for (const x of [0, 0.5, 1]) {
        for (const y of [0, 0.5, 1]) {
            for (const z of [0, 0.5, 1]) {
                const point = toDomain([x, y, z]);
                if (lights.length < trainingCount && !boxes.some((box) => contains(box, point))) lights.push(point);
            }
        }
    }
    for (let index = 1; lights.length < trainingCount && index <= trainingCount * 40; ++index) {
        const point = toDomain([halton(index, 2), halton(index, 3), halton(index, 5)]);
        if (!boxes.some((box) => contains(box, point))) lights.push(point);
    }
    const required = trainingCount + heldoutCount;
    for (let retry = 0; lights.length < required && retry < heldoutCount * 40; ++retry) {
        const point = toDomain([random(), random(), random()]);
        if (!boxes.some((box) => contains(box, point))) lights.push(point);
    }
    if (lights.length !== required) throw new Error('Light training bounds contain too little open space.');
    return lights;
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

function validateTraining(artifact, samples, targets, start) {
    const outputWidth = artifact.probeCount * 3;
    const validation = [];
    let squaredError = 0;
    let squaredTarget = 0;
    for (let sample = start; sample < samples.length; ++sample) {
        const position = samples[sample];
        const result = predictLight(artifact, position);
        for (let i = 0; i < outputWidth; ++i) {
            const target = targets[sample * outputWidth + i];
            const error = target - Math.max(0, result[i]);
            squaredError += error * error;
            squaredTarget += target * target;
        }
        if (validation.length < 3) validation.push({ position, expected: result });
    }
    return {
        validation,
        metrics: {
            heldoutRmse: Math.sqrt(squaredError / ((samples.length - start) * outputWidth)),
            heldoutRelativeL2: squaredTarget > 0 ? Math.sqrt(squaredError / squaredTarget) : null,
        },
    };
}

export function trainSceneModel(scene, options = {}, progress = () => {}) {
    const started = performance.now();
    const settings = {
        trainingCount: options.trainingCount ?? 192,
        heldoutCount: options.heldoutCount ?? 24,
        epochs: options.epochs ?? 220,
        seed: options.seed ?? 4211,
    };
    if (!Number.isSafeInteger(settings.trainingCount) || settings.trainingCount < 1
        || !Number.isSafeInteger(settings.heldoutCount) || settings.heldoutCount < 1
        || !Number.isSafeInteger(settings.epochs) || settings.epochs < 1
        || !Number.isSafeInteger(settings.seed)) {
        throw new Error('Model training sample, epoch, or seed parameters are invalid.');
    }

    const boxes = (scene.boxes ?? []).map(({ min, max, albedo }) => {
        readVector(min, 'Box min');
        readVector(max, 'Box max');
        if (min.some((value, axis) => value >= max[axis])) throw new Error('Box bounds are empty.');
        return { min, max, albedo: reflectance(albedo) };
    });
    const domain = scene.lightDomain;
    readVector(domain.min, 'Light minimum');
    readVector(domain.max, 'Light maximum');
    if (domain.min.some((value, axis) => value >= domain.max[axis])) throw new Error('Light bounds are empty.');
    const inputCenter = scaleBy(plus(domain.min, domain.max), 0.5);
    const inputScale = scaleBy(minus(domain.max, domain.min), 0.5);
    const probes = scene.probes.map(({ position, normal }) => {
        const direction = unitVector(normal, 'Probe normal');
        const point = plus(readVector(position, 'Probe position'), scaleBy(direction, positionBias));
        return { point, normal: direction };
    });
    if (!probes.length) throw new Error('The scene must supply at least one diffuse probe.');
    const patches = buildPatches([...(scene.surfaces ?? []), ...boxes.flatMap(boxFaces)], boxes);
    if (!patches.length) throw new Error('The scene must supply at least one visible diffuse surface.');

    progress('transport', 0);
    const transport = buildTransport(patches, probes, boxes);
    progress('transport', 1);
    const transportEnd = performance.now();

    const random = createRandom(settings.seed);
    const samples = sampleLights(domain, boxes, settings.trainingCount, settings.heldoutCount, random);
    progress('samples', 0);
    const targets = computeDiffuseTargets(samples, patches, boxes, transport, progress);
    const samplesEnd = performance.now();

    const layers = layerSizes(probes.length);
    const inputs = samples.slice(0, settings.trainingCount)
        .map((position) => normalizeLight(position, inputCenter, inputScale));
    progress('training', 0);
    const weights = fitMlp(inputs, targets, layers, random, progress, settings.epochs);
    const trainingEnd = performance.now();
    const artifact = {
        format: modelFormat,
        activation: 'tanh',
        weights,
        layers,
        probeCount: probes.length,
        inputCenter,
        inputScale,
        lightDomain: domain,
        training: {
            samples: settings.trainingCount,
            heldout: settings.heldoutCount,
            epochs: settings.epochs,
            seed: settings.seed,
            patchCount: patches.length,
            bounces: bounceCount,
        },
    };
    progress('verify', 0);
    const { validation, metrics } = validateTraining(artifact, samples, targets, settings.trainingCount);
    const finished = performance.now();
    progress('verify', 1);
    return {
        ...artifact,
        validation,
        metrics,
        timings: {
            transportMs: transportEnd - started,
            teacherMs: samplesEnd - transportEnd,
            fitMs: trainingEnd - samplesEnd,
            verificationMs: finished - trainingEnd,
            totalMs: finished - started,
        },
    };
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
    globalThis.addEventListener('message', ({ data }) => {
        if (data?.type !== 'train') return;
        const { requestId, scene, options } = data;
        try {
            const artifact = trainSceneModel(scene, options, (phase, fraction) => {
                globalThis.postMessage({ type: 'progress', requestId, phase, fraction });
            });
            globalThis.postMessage({ type: 'result', requestId, artifact }, [artifact.weights.buffer]);
        } catch (error) {
            globalThis.postMessage({ type: 'error', requestId, message: error instanceof Error ? error.message : String(error) });
        }
    });
}
