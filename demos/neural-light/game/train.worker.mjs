import {
    cosineBandGain, evaluateSHBasis, layerSizes, modelFormat, normalizeLight,
    predictLight, probeStride, shBasisCount, weightCount,
} from './model-format.mjs';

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
const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
];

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
        const quarterU = scaleBy(u, 0.25 / columns);
        const quarterV = scaleBy(v, 0.25 / rows);
        const cornerOffsets = [
            plus(scaleBy(quarterU, -1), scaleBy(quarterV, -1)),
            minus(quarterU, quarterV),
            plus(quarterU, quarterV),
            minus(quarterV, quarterU),
        ];
        for (let row = 0; row < rows; ++row) {
            for (let column = 0; column < columns; ++column) {
                const point = plus(plus(plus(origin, offset), scaleBy(u, (column + 0.5) / columns)),
                    scaleBy(v, (row + 0.5) / rows));
                if (!boxes.some((box) => contains(box, point))) {
                    const projectionSamples = cornerOffsets.map((sampleOffset) => {
                        const center = plus(point, sampleOffset);
                        return { center, corners: cornerOffsets.map((cornerOffset) => plus(center, cornerOffset)) };
                    }).filter(({ center }) => !boxes.some((box) => contains(box, center)));
                    patches.push({ point, normal, albedo, surfaceIndex, area: area / (rows * columns), projectionSamples });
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

function buildPatchTransport(patches, boxes) {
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
    return rows.map((row, i) => ({
        offsets: Uint32Array.from(row, ([index]) => index * 3),
        factors: Float32Array.from(row, ([index, value]) => value / Math.max(1, totals[i], totals[index])),
    }));
}

function triangleSolidAngle(a, b, c) {
    const al = length(a);
    const bl = length(b);
    const cl = length(c);
    const numerator = Math.abs(dot(a, cross(b, c)));
    const denominator = al * bl * cl + dot(a, b) * cl + dot(b, c) * al + dot(c, a) * bl;
    return 2 * Math.atan2(numerator, denominator);
}

/** Project incident radiance, not irradiance. Each visible patch subtends a
 * solid angle. Integrate its four sub-quads at their center directions using
 * the exact quadrilateral solid angle rather than a singular area/r² estimate.
 * The pilot instead projects the same solid angles onto diffuse irradiance/π. */
function buildProbeTransport(points, patches, boxes, directional) {
    const basisCount = directional ? shBasisCount : 1;
    return points.map((point) => {
        const offsets = [];
        const factors = [];
        let totalSolidAngle = 0;
        for (let index = 0; index < patches.length; ++index) {
            const patch = patches[index];
            if (dot(patch.normal, minus(point, patch.point)) <= 1e-5) continue;
            const coefficients = Array(basisCount).fill(0);
            let visible = false;
            for (const { center, corners } of patch.projectionSamples) {
                const ray = minus(center, point);
                const distance = length(ray);
                if (distance < 1e-5 || (!directional && ray[1] <= 0) || blocked(point, center, boxes)) continue;
                const [a, b, c, d] = corners.map((corner) => minus(corner, point));
                const solidAngle = triangleSolidAngle(a, b, c) + triangleSolidAngle(a, c, d);
                if (!(solidAngle > 1e-5)) continue;
                totalSolidAngle += solidAngle;
                visible = true;
                if (directional) {
                    const basis = evaluateSHBasis(scaleBy(ray, 1 / distance));
                    for (let i = 0; i < basisCount; ++i) coefficients[i] += basis[i] * solidAngle;
                } else {
                    coefficients[0] += solidAngle * ray[1] / distance * reciprocalPi;
                }
            }
            if (visible) {
                offsets.push(index * 3);
                factors.push(...coefficients);
            }
        }
        // Proxy planes can overlap. Bound their approximate total coverage.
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

function computeDiffuseTargets(samples, patches, boxes, patchTransport, probeTransport, basisCount, progress) {
    const outputWidth = probeTransport.length * basisCount * 3;
    const targets = new Float32Array(samples.length * outputWidth);
    let incident = new Float32Array(patches.length * 3);
    let outgoing = new Float32Array(incident.length);
    const reflected = new Float32Array(incident.length);
    for (const [sampleIndex, light] of samples.entries()) {
        for (const [patchIndex, patch] of patches.entries()) {
            const ray = minus(light, patch.point);
            const distanceSquared = dot(ray, ray);
            const angle = dot(patch.normal, ray);
            const value = angle > 0 && distanceSquared > 1e-7 && !blocked(patch.point, light, boxes)
                ? reciprocalPi * angle / (Math.sqrt(distanceSquared) * (distanceSquared + lightSofteningSquared))
                : 0;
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

function fitRadianceReadout(inputs, targets, layers, latentWeights) {
    const [, firstWidth, secondWidth, outputWidth] = layers;
    const firstBias = firstWidth * 3;
    const secondWeights = firstBias + firstWidth;
    const secondBias = secondWeights + secondWidth * firstWidth;
    const outputWeights = secondBias + secondWidth;
    const featureCount = secondWidth + 1; // Last feature is the readout bias.
    const first = new Float32Array(firstWidth);
    const features = new Float32Array(featureCount);
    features[secondWidth] = 1;
    const matrixWidth = featureCount + outputWidth;
    const augmented = new Float64Array(featureCount * matrixWidth);
    for (const [sample, input] of inputs.entries()) {
        for (let i = 0; i < firstWidth; ++i) {
            const start = i * 3;
            first[i] = Math.tanh(latentWeights[firstBias + i] + latentWeights[start] * input[0]
                + latentWeights[start + 1] * input[1] + latentWeights[start + 2] * input[2]);
        }
        for (let i = 0; i < secondWidth; ++i) {
            let value = latentWeights[secondBias + i];
            const start = secondWeights + i * firstWidth;
            for (let j = 0; j < firstWidth; ++j) value += latentWeights[start + j] * first[j];
            features[i] = Math.tanh(value);
        }
        const target = sample * outputWidth;
        for (let row = 0; row < featureCount; ++row) {
            const address = row * matrixWidth;
            const feature = features[row];
            for (let i = 0; i < featureCount; ++i) augmented[address + i] += feature * features[i];
            for (let i = 0; i < outputWidth; ++i) {
                augmented[address + featureCount + i] += feature * targets[target + i];
            }
        }
    }

    // Ridge regularization keeps the small normal system well conditioned.
    for (let i = 0; i < secondWidth; ++i) {
        augmented[i * matrixWidth + i] += inputs.length * 0.00005;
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
    const weights = new Float32Array(weightCount(layers));
    weights.set(latentWeights.subarray(0, outputWeights));
    const outputBias = outputWeights + secondWidth * outputWidth;
    for (let i = 0; i < outputWidth; ++i) {
        for (let j = 0; j < secondWidth; ++j) {
            weights[outputWeights + i * secondWidth + j] = augmented[j * matrixWidth + featureCount + i];
        }
        weights[outputBias + i] = augmented[secondWidth * matrixWidth + featureCount + i];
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

function readScene(scene) {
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
    const patches = buildPatches([...(scene.surfaces ?? []), ...boxes.flatMap(boxFaces)], boxes);
    if (!patches.length) throw new Error('The scene must supply at least one visible diffuse surface.');
    return { boxes, domain, patches };
}

/**
 * Same physical teacher as training. Output rows are candidate-major, then
 * deterministic pilot lamp, then linear RGB. Values represent upward-facing
 * diffuse irradiance divided by pi, before multiplying a receiver's albedo.
 */
export function samplePilotField(scene, positions, count = 12) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid pilot lamp count.');
    if (!positions.length) return new Float32Array();
    const points = positions.map((point) => readVector(point, 'Pilot probe position'));
    const { boxes, domain, patches } = readScene(scene);
    const samples = [];
    for (let i = 1; samples.length < count && i <= count * 40; ++i) {
        const unit = [halton(i, 2), halton(i, 3), halton(i, 5)];
        const world = unit.map((value, axis) => domain.min[axis] + value * (domain.max[axis] - domain.min[axis]));
        if (!boxes.some((box) => contains(box, world))) samples.push(world);
    }
    if (samples.length < count) throw new Error('Pilot bounds contain too little open space.');
    const targets = computeDiffuseTargets(samples, patches, boxes, buildPatchTransport(patches, boxes),
        buildProbeTransport(points, patches, boxes, false), 1, () => {});
    const candidateMajor = new Float32Array(targets.length);
    for (let candidate = 0; candidate < points.length; ++candidate) {
        for (let light = 0; light < count; ++light) {
            const from = (light * points.length + candidate) * 3;
            candidateMajor.set(targets.subarray(from, from + 3), (candidate * count + light) * 3);
        }
    }
    return candidateMajor;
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

    const { boxes, domain, patches } = readScene(scene);
    const inputCenter = scaleBy(plus(domain.min, domain.max), 0.5);
    const inputScale = scaleBy(minus(domain.max, domain.min), 0.5);
    const probes = scene.probes.map(({ position }) => readVector(position, 'Probe position'));
    if (!probes.length) throw new Error('The scene must supply at least one diffuse probe.');

    progress('transport', 0);
    const patchTransport = buildPatchTransport(patches, boxes);
    const probeTransport = buildProbeTransport(probes, patches, boxes, true);
    progress('transport', 1);
    const transportEnd = performance.now();

    const random = createRandom(settings.seed);
    const samples = sampleLights(domain, boxes, settings.trainingCount, settings.heldoutCount, random);
    progress('samples', 0);
    const targets = computeDiffuseTargets(samples, patches, boxes, patchTransport, probeTransport, shBasisCount, progress);
    const samplesEnd = performance.now();

    const layers = layerSizes(probes.length);
    const inputs = samples.slice(0, settings.trainingCount)
        .map((position) => normalizeLight(position, inputCenter, inputScale));
    progress('training', 0);
    const outputWidth = probes.length * probeStride;
    const rank = Math.min(24, settings.trainingCount, outputWidth);
    const latent = makeLatentTargets(targets, inputs.length, outputWidth, rank);
    const latentLayers = [...layers.slice(0, -1), rank];
    const latentWeights = fitMlp(inputs, latent, latentLayers, random, (phase, fraction) => {
        progress(phase, 0.1 + 0.85 * fraction);
    }, settings.epochs);
    const weights = fitRadianceReadout(inputs, targets, layers, latentWeights);
    progress('training', 1);
    const trainingEnd = performance.now();
    const artifact = {
        format: modelFormat,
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
            samples: settings.trainingCount,
            heldout: settings.heldoutCount,
            epochs: settings.epochs,
            seed: settings.seed,
            patchCount: patches.length,
            bounces: bounceCount,
            latentRank: rank,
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
