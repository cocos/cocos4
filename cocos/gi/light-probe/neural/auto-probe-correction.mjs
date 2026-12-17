import { buildTriangleProxy } from './geometry.mjs';
import { createProbeGeometryGuideFromProxy } from './geometry-guide.mjs';
import { cosineBandGain, evaluateSHBasis, predictLight, probeStride, weightCount } from './model-format.mjs';
import { sampleProbeCorrectionReceivers } from './auto-probe-correction-receivers.mjs';
import { sampleCorrectionPoses, spatialDistance, spotDistance } from './auto-probe-correction-poses.mjs';

const format = 'cocos-neural-probe-local-correction-v1';
const luminance = [0.2126, 0.7152, 0.0722];

function basisFor(normal) {
    return evaluateSHBasis(normal).map((value, i) => value * cosineBandGain[i] / Math.PI);
}

const probeBases = [];
for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
    const length = Math.hypot(x, y, z);
    if (length) probeBases.push(basisFor([x / length, y / length, z / length]));
}

function readOptions(options) {
    const maxPoses = options.maxPoses ?? 144;
    const values = {
        maxPoses,
        seed: options.seed ?? 0,
        holdoutPoses: options.holdoutPoses ?? Math.floor(maxPoses / 3),
        receiverSites: options.receiverSites ?? 48,
        raysPerProbe: options.raysPerProbe ?? 96,
        spotRays: options.spotRays ?? 96,
        planarRays: options.planarRays ?? 64,
        maxDonors: options.maxDonors ?? 8,
        maxRegions: options.maxRegions ?? 4,
        maxSamples: options.maxSamples ?? 32,
        radius: options.radius,
        angularRadius: options.angularRadius ?? 0.81,
        coverage: options.coverage ?? 0.12,
        darkThreshold: options.darkThreshold ?? 1e-6,
        severeThreshold: options.severeThreshold ?? 1e-5,
        brightRegressionLimit: options.brightRegressionLimit ?? 0.2,
    };
    const limits = {
        maxPoses: [16, 256],
        holdoutPoses: [4, maxPoses - 8],
        receiverSites: [8, 192],
        raysPerProbe: [12, 256],
        spotRays: [12, 256],
        maxDonors: [1, 24],
        maxRegions: [1, 6],
        maxSamples: [2, 96],
        seed: [0, 10_000_000],
    };
    for (const [name, [min, max]] of Object.entries(limits)) {
        const value = values[name];
        if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`Invalid probe correction option ${name}.`);
    }
    for (const name of ['radius', 'angularRadius', 'coverage', 'darkThreshold', 'severeThreshold', 'brightRegressionLimit']) {
        const value = values[name];
        if (name === 'radius' && value === undefined) continue;
        if (!Number.isFinite(value) || value <= 0) throw new RangeError(`Invalid probe correction option ${name}.`);
    }
    if (![32, 64, 96].includes(values.planarRays) || values.darkThreshold >= values.severeThreshold || values.brightRegressionLimit >= 1) {
        throw new RangeError('Invalid correction reference or acceptance thresholds.');
    }
    return values;
}

function readLights(lights) {
    if (!Array.isArray(lights) || !lights.length) throw new RangeError('Probe correction requires a configured local light.');
    const configurations = new Map();
    for (const light of lights) {
        const { kind, range, coneCosine = Math.SQRT1_2, softness = 0.5 } = light ?? {};
        if ((kind !== 'omni' && kind !== 'spot') || !Number.isFinite(range) || range <= 0
            || (kind === 'spot' && !(coneCosine >= 0 && coneCosine <= 1 && softness >= 0 && softness <= 1))) {
            throw new RangeError('Probe correction light requires a kind, a positive finite range, and a valid spotlight cone.');
        }
        const descriptor = { kind, range, ...(kind === 'spot' ? { coneCosine, softness } : {}) };
        const previous = configurations.get(kind);
        if (previous && JSON.stringify(previous) !== JSON.stringify(descriptor)) {
            throw new RangeError('One local correction can bake only one range and cone per light kind.');
        }
        configurations.set(kind, descriptor);
    }
    return configurations;
}

function validateModel(model, kind) {
    const positions = model?.placement?.positions;
    const inputSize = kind === 'spot' ? 8 : 3;
    const { layers, inputCenter, inputScale, weights, lightDomain, sourceKey } = model ?? {};
    if (!Array.isArray(positions) || !positions.length || positions.length > 128 || model.probeCount !== positions.length
        || !positions.every(position => position?.length === 3 && Array.from(position).every(Number.isFinite))
        || !Array.isArray(layers) || layers[0] !== inputSize || layers.at(-1) !== positions.length * probeStride
        || layers.some(width => !Number.isInteger(width) || width < 1)
        || !(weights instanceof Float32Array) || weights.length !== weightCount(layers) || !weights.every(Number.isFinite)
        || inputCenter?.length !== inputSize || inputScale?.length !== inputSize || !Array.from(inputCenter).every(Number.isFinite)
        || !Array.from(inputScale).every(value => Number.isFinite(value) && value > 0) || lightDomain?.min?.length !== 3
        || lightDomain?.max?.length !== 3 || typeof sourceKey !== 'string' || !/^[0-9a-f]{64}$/.test(sourceKey)) {
        throw new RangeError(`Automatic correction requires a saved and fingerprinted ${kind} model.`);
    }
    return positions;
}

function weightFingerprint(weights) {
    let hash = 2166136261;
    const words = new Uint32Array(weights.buffer, weights.byteOffset, weights.length);
    for (const word of words) hash = Math.imul(hash ^ word, 16777619) >>> 0;
    return hash.toString(16).padStart(8, '0');
}

function support(value) {
    return value < 1 ? (1 - value) ** 4 * (1 + 4 * value) : 0;
}

function angleBetweenInputs(a, b) {
    return a.length === 8 ? spotDistance(a, b) : 0;
}

function diffuse(rgb) {
    return Math.max(0, rgb[0]) * luminance[0] + Math.max(0, rgb[1]) * luminance[1] + Math.max(0, rgb[2]) * luminance[2];
}

function project(sh, probe, basis) {
    const offset = probe * probeStride;
    const color = [0, 0, 0];
    for (let band = 0; band < basis.length; ++band) {
        for (let channel = 0; channel < color.length; ++channel) {
            color[channel] += sh[offset + 3 * band + channel] * basis[band];
        }
    }
    return color;
}

function atReceiver(sh, site) {
    const color = [0, 0, 0];
    for (const [index, probe] of site.indices.entries()) {
        const rgb = project(sh, probe, site.basis);
        for (let channel = 0; channel < 3; ++channel) color[channel] += rgb[channel] * site.weights[index];
    }
    return diffuse(color);
}

function collectEvidence(label, sites, count, options) {
    const probeErrors = new Float64Array(count);
    const receiverErrors = new Float64Array(count);
    const { darkThreshold, severeThreshold } = options;
    for (let probe = 0; probe < count; ++probe) {
        for (const basis of probeBases) {
            const reference = diffuse(project(label.physical, probe, basis));
            if (reference > darkThreshold) continue;
            const falseLight = diffuse(project(label.predicted, probe, basis)) - reference;
            if (falseLight >= severeThreshold) probeErrors[probe] = Math.max(probeErrors[probe], falseLight);
        }
    }
    let receiverScore = 0;
    for (const [index, site] of sites.entries()) {
        if (!site.indices.length || label.receivers[index] > darkThreshold) continue;
        const falseLight = atReceiver(label.predicted, site) - label.receivers[index];
        if (falseLight < severeThreshold) continue;
        receiverScore += falseLight * site.areaWeight;
        for (const [i, probe] of site.indices.entries()) {
            const reference = diffuse(project(label.physical, probe, site.basis));
            if (reference > darkThreshold) continue;
            const excess = diffuse(project(label.predicted, probe, site.basis)) - reference;
            if (excess > 0) receiverErrors[probe] += site.areaWeight * site.weights[i] * Math.min(excess, falseLight);
        }
    }
    return { probeErrors, receiverErrors, receiverScore };
}

function labelPose(model, guide, kind, range, input) {
    const predicted = predictLight(model, input);
    const physical = guide.evaluate(input, kind, range);
    const rgb = guide.planarGuide.evaluate(input, kind, range);
    if (!predicted.every(Number.isFinite) || !physical.every(Number.isFinite) || !rgb.every(Number.isFinite)) {
        throw new RangeError('Non-finite local correction reference or prediction.');
    }
    const receivers = new Float64Array(rgb.length / 3);
    for (let i = 0; i < receivers.length; ++i) receivers[i] = diffuse(rgb.subarray(i * 3, i * 3 + 3));
    return { input, predicted, physical, receivers };
}

function fitRegion(center, evidence, sites, model, light, radius, options) {
    const centerInput = center.label.input;
    const local = evidence.filter(({ label }) => spatialDistance(label.input, centerInput) <= radius * 2
        && angleBetweenInputs(label.input, centerInput) <= options.angularRadius * 1.5);
    const donorScores = Array.from({ length: model.probeCount }, (_, probe) => ({ index: probe, score: 0, occurrences: 0 }));
    for (const row of local) {
        for (const donor of donorScores) {
            if (row.receiverErrors[donor.index] <= 0) continue;
            donor.score += row.receiverErrors[donor.index] + 0.05 * row.probeErrors[donor.index];
            ++donor.occurrences;
        }
    }
    const ranked = donorScores.filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
    // Keep sound nearby labels too, so correction can interpolate through physically bright poses.
    const anchors = [center, ...local.filter(item => item !== center)
        .sort((a, b) => spatialDistance(a.label.input, centerInput) - spatialDistance(b.label.input, centerInput))]
        .slice(0, options.maxSamples).map(({ label }) => label);
    const metadata = {
        lightKind: light.kind,
        sourceKey: model.sourceKey,
        weightFingerprint: weightFingerprint(model.weights),
        probeCount: model.probeCount,
        probePositions: model.placement.positions.map(point => Array.from(point)),
        radius,
        angularRadius: options.angularRadius,
        coverage: options.coverage,
        range: light.range,
    };
    const nearbyLabels = local.map(({ label }) => label);
    const rows = [];
    let candidate = null;
    let check = null;
    // A donor can darken a real bright receiver even when it helps a shadowed receiver.
    // Screen trial rows on discovery labels, before accessing unseen inputs.
    for (const { index } of ranked.slice(0, 2 * options.maxDonors)) {
        const probeIndices = [...rows, index].sort((a, b) => a - b);
        const samples = anchors.map(({ input, physical }) => ({
            input,
            coefficients: probeIndices.flatMap(probe => Array.from(physical.subarray(probe * probeStride, (probe + 1) * probeStride))),
        }));
        const trial = { ...metadata, probeIndices, samples };
        const metrics = measureCandidate(trial, nearbyLabels, sites, options);
        if (metrics.brightRegressions || metrics.brightProbeRegressions || !hasBrightControl(metrics)) continue;
        if (metrics.darkExcessAfter >= (check?.darkExcessAfter ?? metrics.darkExcessBefore)
            || metrics.severeAfter > (check?.severeAfter ?? metrics.severeBefore)) continue;
        rows.push(index);
        candidate = trial;
        check = metrics;
        if (rows.length >= options.maxDonors) break;
    }
    if (!candidate || !meaningfulImprovement(check)) return null;
    return {
        candidate,
        discoveryCheck: check,
        centerEvidence: { input: centerInput, receiverScore: center.receiverScore },
        rankedDonors: ranked.slice(0, options.maxDonors),
    };
}

function selectRegions(discovery, centers, sites, model, light, radius, options) {
    const evidence = discovery.map(label => ({ label, ...collectEvidence(label, sites, model.probeCount, options) }))
        .sort((a, b) => b.receiverScore - a.receiverScore);
    const eligible = new Set(centers);
    const regions = [];
    const candidates = [];
    // Keep distinct neighborhoods, each with a separate donor set and still-unseen validation inputs.
    for (const center of evidence) {
        const input = center.label.input;
        if (!eligible.has(input) || center.receiverScore <= 0 || !center.receiverErrors.some(value => value > 0)
            || regions.some(other => spatialDistance(input, other) < radius && angleBetweenInputs(input, other) < options.angularRadius)) continue;
        regions.push(input);
        const result = fitRegion(center, evidence, sites, model, light, radius, options);
        if (result) candidates.push(result);
        if (regions.length === 6 + 3 * options.maxRegions) break;
    }
    const candidatesWithLeak = evidence.filter(item => item.receiverScore > 0).length;
    const improvement = ({ discoveryCheck }) => discoveryCheck.darkExcessBefore - discoveryCheck.darkExcessAfter;
    candidates.sort((a, b) => improvement(b) - improvement(a));
    return {
        candidates,
        reason: regions.length ? 'no-suitable-discovery-correction' : 'no-attributable-receiver-leak',
        candidatesWithLeak,
        regionsScreened: regions.length,
    };
}

function applyCandidate(candidate, { input, predicted }) {
    const { probeIndices, radius, angularRadius, coverage } = candidate;
    const accumulated = new Float64Array(probeIndices.length * probeStride);
    let sum = 0;
    for (const sample of candidate.samples) {
        const radial = support(spatialDistance(input, sample.input) / radius);
        if (!radial) continue;
        const weight = radial * support(angleBetweenInputs(input, sample.input) / angularRadius);
        if (!weight) continue;
        sum += weight;
        for (let i = 0; i < accumulated.length; ++i) accumulated[i] += weight * sample.coefficients[i];
    }
    if (!sum) return null;
    const alpha = Math.min(1, sum / coverage);
    const output = predicted.slice();
    for (const [i, probe] of probeIndices.entries()) {
        for (let band = 0; band < probeStride; ++band) {
            const offset = probe * probeStride + band;
            output[offset] = predicted[offset] * (1 - alpha) + accumulated[i * probeStride + band] * alpha / sum;
        }
    }
    return { output, sum, probeIndices };
}

function measureCandidate(candidate, holdout, sites, options, retainExamples = false) {
    return measureRegions([candidate], holdout, sites, options, retainExamples);
}

function addExample(list, sample, importance) {
    const sameReceiver = list.findIndex(item => item.position === sample.position);
    if (sameReceiver >= 0) {
        if (list[sameReceiver].importance >= importance) return;
        list.splice(sameReceiver, 1);
    }
    list.push({ ...sample, importance });
    list.sort((a, b) => b.importance - a.importance);
    if (list.length > 5) list.pop();
}

function measureRegions(candidates, holdout, sites, options, retainExamples = false) {
    const result = {
        coveredPoses: 0,
        coveredHoldoutInputs: [],
        overlapPoses: 0,
        overlapInstabilities: 0,
        worstOverlap: null,
        darkSites: 0,
        severeBefore: 0,
        severeAfter: 0,
        darkExcessBefore: 0,
        darkExcessAfter: 0,
        brightSites: 0,
        positiveBrightSites: 0,
        brightRegressions: 0,
        brightProbeCases: 0,
        brightProbeRegressions: 0,
        brightErrorBefore: 0,
        brightErrorAfter: 0,
        worstDark: null,
        brightControl: null,
        darkExamples: [],
        brightExamples: [],
        worstBrightRegression: null,
    };
    const { darkThreshold, severeThreshold, brightRegressionLimit } = options;
    const bright = severeThreshold * 2;
    const worsens = (ref, before, after) => {
        // A pre-existing underestimate is still visible. A large reference must not hide destroying that signal.
        const protectedLight = Math.min(ref, before);
        const losesLight = protectedLight >= severeThreshold && after < protectedLight * (1 - brightRegressionLimit);
        return losesLight || Math.abs(after - ref) > Math.abs(before - ref) + brightRegressionLimit * Math.max(ref, before);
    };
    for (const label of holdout) {
        const patches = candidates.map(candidate => applyCandidate(candidate, label)).filter(Boolean);
        if (!patches.length) continue;
        // Sorting is stable. Equal raw compact-weight sums select the first region, as at runtime.
        patches.sort((a, b) => b.sum - a.sum);
        const { output: corrected, sum, probeIndices } = patches[0];
        const competing = patches.slice(1).filter(patch => patch.sum >= sum * 0.8);
        ++result.coveredPoses;
        result.coveredHoldoutInputs.push(label.input);
        if (competing.length) ++result.overlapPoses;
        for (const [index, site] of sites.entries()) {
            if (!site.indices.length) continue;
            const reference = label.receivers[index];
            const before = atReceiver(label.predicted, site);
            const after = atReceiver(corrected, site);
            for (const patch of competing) {
                const alternate = atReceiver(patch.output, site);
                const jump = Math.abs(after - alternate);
                const limit = Math.max(severeThreshold, brightRegressionLimit * Math.max(reference, before));
                if (jump <= limit) continue;
                ++result.overlapInstabilities;
                if (jump > (result.worstOverlap?.jump ?? 0)) {
                    result.worstOverlap = {
                        input: label.input, position: site.position, normal: site.normal, reference,
                        selected: after, alternate, support: sum, alternateSupport: patch.sum, jump,
                    };
                }
            }
            if (reference <= darkThreshold) {
                ++result.darkSites;
                const oldExcess = Math.max(0, before - reference);
                const newExcess = Math.max(0, after - reference);
                result.severeBefore += Number(oldExcess >= severeThreshold);
                result.severeAfter += Number(newExcess >= severeThreshold);
                result.darkExcessBefore += oldExcess * site.areaWeight;
                result.darkExcessAfter += newExcess * site.areaWeight;
                if (oldExcess > (result.worstDark?.beforeExcess ?? 0)) {
                    result.worstDark = { input: label.input, position: site.position, normal: site.normal, reference, before, after, beforeExcess: oldExcess };
                }
                if (retainExamples && oldExcess >= severeThreshold && newExcess < oldExcess) {
                    addExample(result.darkExamples,
                        { input: label.input, position: site.position, normal: site.normal, reference, before, after }, oldExcess - newExcess);
                }
            } else if (reference >= bright) {
                ++result.brightSites;
                result.positiveBrightSites += Number(before > darkThreshold && after > darkThreshold);
                result.brightErrorBefore += Math.abs(before - reference) * site.areaWeight;
                result.brightErrorAfter += Math.abs(after - reference) * site.areaWeight;
                if (reference > (result.brightControl?.reference ?? 0)) {
                    result.brightControl = { input: label.input, position: site.position, normal: site.normal, reference, before, after };
                }
                if (retainExamples && before > darkThreshold && after > darkThreshold && !worsens(reference, before, after)) {
                    addExample(result.brightExamples,
                        { input: label.input, position: site.position, normal: site.normal, reference, before, after }, Math.min(before, after, reference));
                }
                if (worsens(reference, before, after)) {
                    ++result.brightRegressions;
                    const errorIncrease = Math.abs(after - reference) - Math.abs(before - reference);
                    if (errorIncrease > (result.worstBrightRegression?.errorIncrease ?? 0)) {
                        result.worstBrightRegression = { input: label.input, position: site.position, normal: site.normal, reference, before, after, errorIncrease };
                    }
                }
            }
        }
        for (const probe of probeIndices) {
            for (const basis of probeBases) {
                const reference = diffuse(project(label.physical, probe, basis));
                if (reference < bright) continue;
                ++result.brightProbeCases;
                const before = diffuse(project(label.predicted, probe, basis));
                const after = diffuse(project(corrected, probe, basis));
                if (worsens(reference, before, after)) ++result.brightProbeRegressions;
            }
        }
    }
    return result;
}

function meaningfulImprovement(result) {
    return result.severeBefore > result.severeAfter && result.darkExcessAfter <= 0.8 * result.darkExcessBefore;
}

function hasBrightControl(result) {
    return result.brightSites > 0 || result.brightProbeCases > 0;
}

function acceptanceStatus(result) {
    if (result.coveredPoses < 2) return 'insufficient-heldout-coverage';
    if (!meaningfulImprovement(result)) return 'no-heldout-dark-improvement';
    if (result.brightRegressions || result.brightProbeRegressions) return 'heldout-brightness-regression';
    if (!hasBrightControl(result)) return 'no-heldout-bright-controls';
    if (result.overlapInstabilities) return 'unstable-overlapping-regions';
    return 'accepted';
}

function packRegions(regions) {
    const [first] = regions;
    if (regions.length === 1) return first;
    const { lightKind, sourceKey, weightFingerprint, probeCount, probePositions, range } = first;
    return { lightKind, sourceKey, weightFingerprint, probeCount, probePositions, range, regions };
}

/** Bake a bounded local correction using geometry and signed incident-radiance SH on the Worker. */
export function bakeAutomaticProbeCorrection(snapshot, models, lights, options = {}, progress = () => {}) {
    const settings = readOptions(options);
    const configurations = readLights(lights);
    if (!Array.isArray(models)) throw new TypeError('Expected saved neural probe models.');
    const modelReport = [];
    const asset = { format, models: [] };
    const report = {
        reference: 'finite-range static triangle diffuse transport, two bounces',
        receiverWeights: 'visibility-filtered nearby probe approximation',
        luminance: 'normalized linear diffuse, before light tint and material',
        seed: settings.seed,
        thresholds: {
            darkReference: settings.darkThreshold,
            severeExcess: settings.severeThreshold,
            brightRegressionLimit: settings.brightRegressionLimit,
        },
        models: modelReport,
    };
    progress('geometry', 0);
    const proxy = buildTriangleProxy(snapshot);
    let kindIndex = 0;
    for (const [kind, light] of configurations) {
        const progressFraction = fraction => (kindIndex + fraction) / configurations.size;
        const model = models.find(({ lightKind = 'omni' }) => lightKind === kind);
        const positions = validateModel(model, kind);
        const sites = sampleProbeCorrectionReceivers(snapshot, proxy, positions, settings.receiverSites)
            .map(site => ({ ...site, basis: basisFor(site.normal) }));
        const poses = sampleCorrectionPoses(snapshot, proxy, model.lightDomain, sites, light, settings);
        const caseReport = {
            lightKind: kind,
            range: light.range,
            receiverCount: sites.length,
            discoveryPoses: poses.discovery,
            holdoutPoses: poses.holdout,
            anchorInputs: [],
        };
        modelReport.push(caseReport);
        if (!sites.length || !poses.discovery.length || poses.holdout.length < 4) {
            caseReport.status = 'insufficient-geometry-or-poses';
            progress('geometry', progressFraction(1));
            ++kindIndex;
            continue;
        }

        const guide = createProbeGeometryGuideFromProxy(proxy, positions, {
            raysPerProbe: settings.raysPerProbe, maximumBounces: 2, spotRays: settings.spotRays,
        });
        guide.planarGuide.prepare(sites.map(({ position, normal }) => [...position, ...normal]), settings.planarRays);
        progress('geometry', progressFraction(1));
        progress('labels', progressFraction(0));
        const count = poses.discovery.length + poses.holdout.length;
        const label = (input, index) => {
            const result = labelPose(model, guide, kind, light.range, input);
            if ((index + 1) % 8 === 0 || index + 1 === count) progress('labels', progressFraction((index + 1) / count));
            return result;
        };
        const discovery = poses.discovery.map(label);
        const { candidates, ...selection } = selectRegions(discovery, poses.centers, sites, model, light, poses.radius, settings);
        Object.assign(caseReport, selection);
        caseReport.regions = [];
        if (!candidates.length) {
            caseReport.status = selection.reason;
            progress('labels', progressFraction(1));
            ++kindIndex;
            continue;
        }
        // Every trial region was fit and ranked before the frozen validation inputs were evaluated.
        const holdout = poses.holdout.map((input, index) => label(input, discovery.length + index));
        progress('verify', progressFraction(0));
        const accepted = [];
        for (const { candidate, centerEvidence, discoveryCheck, rankedDonors } of candidates) {
            const result = measureCandidate(candidate, holdout, sites, settings, true);
            const status = acceptanceStatus(result);
            const regionReport = {
                centerEvidence, discoveryCheck, rankedDonors, holdout: result, status, exported: false,
                anchorInputs: candidate.samples.map(({ input }) => input), donors: candidate.probeIndices,
            };
            caseReport.regions.push(regionReport);
            if (status === 'accepted') accepted.push({ candidate, regionReport, result });
            if (accepted.length >= settings.maxRegions) break;
        }
        if (!accepted.length) {
            const first = caseReport.regions[0];
            caseReport.status = first.status;
            caseReport.holdout = first.holdout;
            caseReport.centerEvidence = first.centerEvidence;
        } else {
            const combined = accepted.length === 1 ? accepted[0].result
                : measureRegions(accepted.map(({ candidate }) => candidate), holdout, sites, settings, true);
            const combinedStatus = acceptanceStatus(combined);
            const exported = combinedStatus === 'accepted' ? accepted : accepted.slice(0, 1);
            if (combinedStatus !== 'accepted') caseReport.combinedRejection = { status: combinedStatus, holdout: combined };
            for (const { regionReport } of exported) regionReport.exported = true;
            const regions = exported.map(({ candidate }) => candidate);
            caseReport.status = 'accepted';
            caseReport.centerEvidence = exported[0].regionReport.centerEvidence;
            caseReport.regionCount = regions.length;
            caseReport.holdout = combinedStatus === 'accepted' ? combined : exported[0].result;
            caseReport.anchorInputs = Array.from(new Set(regions.flatMap(({ samples }) => samples.map(({ input }) => input))));
            caseReport.donors = Array.from(new Set(regions.flatMap(({ probeIndices }) => probeIndices))).sort((a, b) => a - b);
            asset.models.push(packRegions(regions));
        }
        progress('verify', progressFraction(1));
        ++kindIndex;
    }
    return { asset, report };
}
