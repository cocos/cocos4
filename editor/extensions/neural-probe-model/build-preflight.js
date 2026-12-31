'use strict';

const { promises: fs } = require('fs');
const { extname, isAbsolute, join } = require('path');
const { matchesVolume, validateModelStructure } = require('./validation');

const fileLimit = 16 * 1024 * 1024;
const sceneLimit = 64;
const volumeLimit = 64;
const defaultTimeout = 1000;
const digestPattern = /^[a-f0-9]{64}$/;

// The build process cannot import cc or rely on the current (possibly unsaved) Scene View.
// Follow Node.updateWorldTransform's parent-first SRT order. Only the resulting translation
// offsets the two axis-aligned bounds in NeuralProbeVolume.
function savedVolumeTarget(records, node, volume) {
    if (!node || volume.__prefab || (!node._lpos && !volume.minPosition && !volume.maxPosition)) return null;
    const chain = [];
    for (let current = node; ; current = records[current._parent.__id__]) {
        // A prefab instance can override any ancestor transform at expansion time.
        if (!current || current._prefab || chain.length >= 256 || chain.includes(current)
            || (current.__type__ !== 'cc.Node' && current.__type__ !== 'cc.Scene')) return null;
        chain.push(current);
        if (!current._parent) break;
    }

    let origin = [0, 0, 0];
    let axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const rotateScale = (a, b, c) => axes[0].map((v, i) => a * v + b * axes[1][i] + c * axes[2][i]);
    for (const current of chain.reverse()) {
        const p = current._lpos ?? { x: 0, y: 0, z: 0 };
        origin = rotateScale(p.x, p.y, p.z).map((v, i) => v + origin[i]);
        if (current === node) break;
        if (current._components?.some(ref => records[ref?.__id__]?.__type__ === 'cc.UISkew')) return null;
        const { x, y, z, w } = current._lrot ?? { x: 0, y: 0, z: 0, w: 1 };
        const s = current._lscale ?? { x: 1, y: 1, z: 1 };
        axes = [
            rotateScale((1 - 2 * (y * y + z * z)) * s.x, 2 * (x * y + w * z) * s.x, 2 * (x * z - w * y) * s.x),
            rotateScale(2 * (x * y - w * z) * s.y, (1 - 2 * (x * x + z * z)) * s.y, 2 * (y * z + w * x) * s.y),
            rotateScale(2 * (x * z + w * y) * s.z, 2 * (y * z - w * x) * s.z, (1 - 2 * (x * x + y * y)) * s.z),
        ];
    }
    const offset = (v, fallback) => [v?.x ?? fallback, v?.y ?? fallback, v?.z ?? fallback].map((n, i) => origin[i] + n);
    const bounds = { min: offset(volume.minPosition, -5), max: offset(volume.maxPosition, 5) };
    const lightDomain = volume.useProbeBoundsForLight === false
        ? { min: offset(volume.minLightPosition, -5), max: offset(volume.maxLightPosition, 5) } : bounds;
    if (![...bounds.min, ...bounds.max, ...lightDomain.min, ...lightDomain.max].every(Number.isFinite)) return null;
    return { bounds, lightDomain, probeCount: volume.probeCount ?? 24, maximumBounces: volume.maximumBounces };
}

async function readAsset(file, signal, binary = false) {
    if (typeof file !== 'string' || !isAbsolute(file)) {
        throw new Error('No absolute source file was supplied.');
    }
    const info = await fs.stat(file);
    if (!info.isFile() || info.size > fileLimit) {
        throw new Error('The saved asset exceeds the preflight file limit or is not a file.');
    }
    if (!binary) return JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal }));
    const bytes = await fs.readFile(file, { signal });
    const data = bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return require('./model-binary').decodeProbeBinary(data);
}

async function supportsNeuralProbes(enginePath, signal) {
    const manifest = await readAsset(join(enginePath, 'package.json'), signal);
    if (!/^4\.\d+\.\d+(?:[-+]|$)/.test(manifest?.version)) { return false; }
    try {
        const info = await fs.stat(join(enginePath, 'cocos', 'gi', 'light-probe', 'neural-probe-volume.ts'));
        return info.isFile();
    } catch (error) {
        if (error.code === 'ENOENT') { return false; }
        throw error;
    }
}

async function inspectFingerprint(getAuthoritativeSourceKeys, source, model) {
    if (!getAuthoritativeSourceKeys) { return 'unverified'; }
    const expected = model.models.map((item) => [item.lightKind ?? 'omni', item.sourceKey]);
    const kinds = expected.filter(([, key]) => key !== undefined).map(([kind]) => kind);
    if (!kinds.length) { return 'unverified'; }
    const authoritative = await getAuthoritativeSourceKeys({ ...source, kinds });
    if (!Array.isArray(authoritative)) { return 'unverified'; }
    const keys = new Map(authoritative);
    if (expected.some(([kind, key]) => key !== undefined && digestPattern.test(keys.get(kind)) && key !== keys.get(kind))) {
        return 'stale';
    }
    return expected.every(([kind, key]) => key !== undefined && key === keys.get(kind)) ? 'current' : 'unverified';
}

/** Host callbacks resolve saved source files. A fingerprint callback must attest to that same saved scene. */
async function runNeuralProbeBuildPreflight(context = {}) {
    context = context ?? {};
    const report = { status: 'checked', checkedVolumes: 0, unverifiedFingerprints: 0, warnings: [] };
    const controller = new AbortController();
    const { signal } = controller;
    const warn = (code, message, source = {}) => {
        if (!signal.aborted) { report.warnings.push({ code, message, ...source }); }
    };
    const timeoutMs = Number.isFinite(context.timeoutMs) ? Math.min(2000, Math.max(1, context.timeoutMs)) : defaultTimeout;
    let timer;
    const watchdog = new Promise((resolve) => {
        timer = setTimeout(() => {
            warn('timeout', 'The neural probe preflight reached its time limit.');
            controller.abort();
            resolve({ ...report, status: 'partial', warnings: [...report.warnings] });
        }, timeoutMs);
    });

    async function check() {
        const enginePath = context.enginePath ?? await context.getEnginePath?.();
        if (typeof enginePath !== 'string' || !isAbsolute(enginePath)) {
            throw new Error('The selected engine source directory is unavailable.');
        }
        if (!await supportsNeuralProbes(enginePath, signal)) {
            report.status = 'skipped';
            return;
        }
        if (signal.aborted) { return; }
        if (typeof context.getScenes !== 'function' || typeof context.resolveModelAsset !== 'function') {
            throw new Error('The build host did not supply access to saved scene and model assets.');
        }
        const scenes = await context.getScenes(sceneLimit);
        if (!Array.isArray(scenes)) { throw new Error('The build host did not return a scene list.'); }
        if (scenes.length > sceneLimit) {
            report.status = 'partial';
            warn('scene-limit', `Only the first ${sceneLimit} saved scenes were checked.`);
        }

        for (const scene of scenes.slice(0, sceneLimit)) {
            if (signal.aborted) { return; }
            const label = scene?.url ?? scene?.uuid ?? 'Unknown scene';
            let records;
            try {
                records = await readAsset(scene?.file, signal);
                if (!Array.isArray(records)) { throw new Error('Unsupported saved scene format.'); }
            } catch (error) {
                report.status = 'partial';
                warn('scene-unavailable', `Could not read the saved scene. ${error?.message ?? String(error)}`, { scene: label });
                continue;
            }
            for (const volume of records) {
                if (signal.aborted) { return; }
                if (volume?.__type__ !== 'cc.NeuralProbeVolume') { continue; }
                if (report.checkedVolumes === volumeLimit) {
                    report.status = 'partial';
                    warn('volume-limit', `Only the first ${volumeLimit} saved neural probe volumes were checked.`);
                    return;
                }
                ++report.checkedVolumes;
                const node = records[volume.node?.__id__ ?? volume._node?.__id__];
                const modelUuid = (volume.modelFile ?? volume.modelAsset)?.__uuid__;
                const details = { scene: label, node: node?._name, componentUuid: volume._id, modelUuid };
                if (typeof modelUuid !== 'string' || !modelUuid) {
                    warn('missing-model', 'No Probe Model Asset is bound.', details);
                    continue;
                }
                try {
                    const asset = await context.resolveModelAsset(modelUuid);
                    if (!asset?.file) {
                        warn('missing-model', 'The bound Probe Model Asset could not be resolved.', details);
                        continue;
                    }
                    const binary = extname(asset.file).toLowerCase() === '.bin';
                    const model = await readAsset(asset.file, signal, binary);
                    if (!validateModelStructure(model, { binary })) {
                        warn('invalid-model', 'The saved Probe Model Asset has an unsupported or invalid format.', details);
                    } else if (Number.isSafeInteger(volume.probeCount) && model.models[0].probeCount !== volume.probeCount) {
                        warn('probe-count-mismatch', 'The saved model and volume have different probe counts.', details);
                    } else if (model.models.some((entry) => (entry.training.bounces ?? 3) !== (volume.maximumBounces ?? 3))) {
                        warn('bounce-count-mismatch', 'The saved model and volume have different bounce counts. Retrain and save the model.', details);
                    } else {
                        const target = savedVolumeTarget(records, node, volume);
                        if (!target) {
                            report.unverifiedBounds = (report.unverifiedBounds ?? 0) + 1;
                        } else if (!matchesVolume(model, target)) {
                            warn('volume-bounds-mismatch', 'The saved probe positions or light domain do not match the volume in world space. Retrain and save the model.', details);
                            continue;
                        }
                        const fingerprint = await inspectFingerprint(context.getAuthoritativeSourceKeys, { scene, volume, modelUuid }, model);
                        if (fingerprint === 'stale') {
                            warn('stale-model', 'The model fingerprint differs from the verified saved scene.', details);
                        } else if (fingerprint === 'unverified' && !signal.aborted) {
                            ++report.unverifiedFingerprints;
                        }
                    }
                } catch (error) {
                    report.status = 'partial';
                    warn('model-unavailable', `Could not check the saved Probe Model Asset. ${error?.message ?? String(error)}`, details);
                }
            }
        }
    }

    const work = check().catch((error) => {
        report.status = 'partial';
        warn('preflight-unavailable', `Neural probe preflight is unavailable. ${error?.message ?? String(error)}`);
    }).then(() => report);
    try {
        return await Promise.race([work, watchdog]);
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { runNeuralProbeBuildPreflight };
