const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { runNeuralProbeBuildPreflight } = require('../../editor/extensions/neural-probe-model/build-preflight');
const { validateModelStructure } = require('../../editor/extensions/neural-probe-model/validation');
const neuralProbeVolumeFooter = require('../../editor/inspector/components/neural-probe-volume-footer');

const stageScript = path.resolve(__dirname, '../../scripts/stage-creator-neural-probe-extension.cjs');

const origin = 'http://127.0.0.1:7457';
const sceneUuid = 'fixture-scene';
const sourceKey = 'a0'.repeat(32);
const changedSourceKey = 'b1'.repeat(32);
const lightDomain = { min: [-1, -1, -1], max: [1, 1, 1] };
const positions = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]];

function modelAsset(weight) {
    const layers = [3, 18, 18, positions.length * 27];
    const weightCount = layers.slice(1).reduce((count, width, index) => count + width * (layers[index] + 1), 0);
    return {
        format: 'cocos-neural-probe-models-v1',
        models: [{
            format: 'cocos-neural-probe-radiance-sh-mlp-f32-v2',
            output: 'incident-radiance-sh-rgb',
            activation: 'tanh',
            lightKind: 'omni',
            probeStride: 27,
            probeCount: positions.length,
            layers,
            weights: Array(weightCount).fill(weight),
            inputCenter: [0, 0, 0],
            inputScale: [1, 1, 1],
            validation: [{ position: [0, 0, 0], expected: Array(layers[3]).fill(0) }],
            placement: {
                positions,
                placementMs: 0,
                stats: { candidates: 4, pilotCount: 1, validation: 1, learnedError: 0, baselineError: 0 },
            },
            lightDomain,
            training: { samples: 1, heldout: 1, epochs: 1, patchCount: 1 },
            geometry: { triangles: 1, patches: 1 },
            timings: { proxyMs: 0, transportMs: 0, teacherMs: 0, fitMs: 0, totalMs: 0 },
            metrics: { heldoutRelativeL2: null, heldoutDiffuseRelativeL2: null },
        }],
    };
}

async function callRoute(route, body, token) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.headers = { host: new URL(origin).host, origin, 'x-neural-probe-token': token };
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = {
        setHeader() {},
        end(value) { this.body = JSON.parse(value); },
    };
    await route.handle(req, res);
    return res;
}

test('build validation accepts stored Float32 models and rejects invalid weights', () => {
    const asset = modelAsset(1);
    const model = asset.models[0];
    const pack = (values) => {
        const bytes = Buffer.alloc(values.length * 4);
        for (const [index, value] of values.entries()) bytes.writeFloatLE(value, index * 4);
        return bytes.toString('base64');
    };
    assert.ok(validateModelStructure(asset));
    asset.format = 'cocos-neural-probe-models-v2';
    model.weights = pack(model.weights);
    model.validation[0].expected = pack(model.validation[0].expected);
    assert.ok(validateModelStructure(asset));
    const weights = Buffer.from(model.weights, 'base64');
    weights.writeFloatLE(Infinity, 0);
    model.weights = weights.toString('base64');
    assert.equal(validateModelStructure(asset), false);
});

test('Scene View preview button edits the numeric property while the model check is pending', async (t) => {
    t.mock.timers.enable();
    const previousEditor = global.Editor;
    t.after(() => {
        if (previousEditor) global.Editor = previousEditor;
        else delete global.Editor;
    });
    const events = [];
    const listeners = new Map();
    const attributes = new Map();
    let checks = 0;
    let completeCheck;
    const pendingCheck = new Promise((resolve) => { completeCheck = resolve; });
    global.Editor = {
        I18n: { t: (key) => key },
        Message: {
            addBroadcastListener() {},
            removeBroadcastListener() {},
            request() { ++checks; return pendingCheck; },
        },
    };
    const preview = {
        addEventListener(name, callback) { listeners.set(name, callback); },
        removeEventListener(name) { listeners.delete(name); },
        setAttribute(name, value) { attributes.set(name, value); },
        removeAttribute(name) { attributes.delete(name); },
        dispatch(name) { events.push([name, this.dump.path, this.dump.value]); },
    };
    const panel = { $: { preview, status: {} } };
    const prop = { path: '__comps__.0.editorPreview', type: 'Number', value: 0 };
    const dump = { value: { uuid: { value: 'volume' }, editorPreview: prop } };
    neuralProbeVolumeFooter.ready.call(panel);
    try {
        neuralProbeVolumeFooter.update.call(panel, dump);
        t.mock.timers.tick(400);
        assert.equal(checks, 1);
        assert.equal(panel.modelCheckRunning, true);

        listeners.get('confirm')();
        assert.equal(prop.value, 1);
        assert.equal(attributes.get('aria-pressed'), 'true');
        completeCheck('current');
        await pendingCheck;
        t.mock.timers.tick(1000);
        assert.equal(checks, 1);
        assert.equal(panel.$.status.textContent, 'ENGINE.components.neuralProbeVolume.preview');

        listeners.get('confirm')();
        assert.equal(prop.value, 0);
        assert.equal(attributes.get('aria-pressed'), 'false');
        t.mock.timers.tick(1000);
        assert.equal(checks, 1);
        assert.deepEqual(events, [
            ['change-dump', prop.path, 1], ['confirm-dump', prop.path, 1],
            ['change-dump', prop.path, 0], ['confirm-dump', prop.path, 0],
        ]);
        dump.value.modelAsset = { value: 'legacy-json' };
        neuralProbeVolumeFooter.update.call(panel, dump);
        assert.equal(panel.modelAssetUuid, 'legacy-json');
        dump.value.modelFile = { value: { uuid: 'binary-model' } };
        neuralProbeVolumeFooter.update.call(panel, dump);
        assert.equal(panel.modelAssetUuid, 'binary-model');
        dump.value.modelFile.value = 'new-json';
        neuralProbeVolumeFooter.update.call(panel, dump);
        assert.equal(panel.modelAssetUuid, 'new-json');
    } finally {
        completeCheck('current');
        neuralProbeVolumeFooter.close.call(panel);
    }
});

test('probe outputs follow a saved scene or an explicit project asset location', () => {
    const { probeAssetFolder } = require('../../editor/extensions/neural-probe-model/probe-asset-folder');
    const scene = 'db://assets/Dungeon/地牢 1.scene';
    const managed = 'db://assets/Dungeon/NeuralProbeModels';
    assert.equal(probeAssetFolder('db://assets/Preview.scene'), 'db://assets/NeuralProbeModels');
    assert.equal(probeAssetFolder(scene), managed);
    assert.equal(probeAssetFolder(scene, 'db://assets/NeuralProbeModels/legacy.json'), managed);
    assert.equal(probeAssetFolder(scene, 'db://assets/Old/NeuralProbeModels/model.bin'), managed);
    assert.equal(probeAssetFolder(scene, 'db://assets/Art/GI/custom.bin'), 'db://assets/Art/GI');
    assert.equal(probeAssetFolder(scene, 'db://assets/GI.json'), 'db://assets');
    assert.equal(probeAssetFolder(scene, 'db://internal/example.bin'), managed);
    assert.equal(probeAssetFolder(scene, 'db://assets/../escape/model.bin'), managed);
    for (const invalid of [undefined, 'db://internal/a.scene', 'db://assets/a.prefab', 'db://assets/../a.scene']) {
        assert.equal(probeAssetFolder(invalid, 'db://assets/old.bin'), null);
    }
});

test('concurrent Creator saves persist and bind each trained volume independently', { timeout: 5000 }, async (t) => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'neural-probe-creator-save-'));
    const previousEditor = global.Editor;
    t.after(async () => {
        if (previousEditor) global.Editor = previousEditor;
        else delete global.Editor;
        await fs.rm(project, { recursive: true, force: true });
    });
    await fs.mkdir(path.join(project, 'assets'));
    const staging = path.join(project, 'app');
    const extensions = path.join(staging, 'modules', 'engine-extensions', 'extensions');
    await fs.mkdir(extensions, { recursive: true });
    execFileSync(process.execPath, [stageScript, staging]);
    const extension = path.join(extensions, 'neural-probe-model');
    const { contributions } = JSON.parse(await fs.readFile(path.join(extension, 'package.json'), 'utf8'));
    assert.ok((await fs.stat(path.join(extension, contributions.scene.script))).isFile());
    const routes = require(path.join(extension, contributions.server));
    const { configs } = require(path.join(extension, contributions.builder));
    const buildHooks = require(path.join(extension, configs['*'].hooks));
    assert.equal(typeof buildHooks.onBeforeBuild, 'function');
    assert.equal(buildHooks.throwError, false);

    const nodeUuid = 'fixture-shared-node';
    const volumes = [0, 1].map((index) => ({
        componentUuid: `fixture-volume-${index}`,
        index,
        boundUuid: null,
        supportsBinary: index === 0,
        bounds: lightDomain,
        lightDomain,
        probeCount: positions.length,
    }));
    const assets = new Map();
    let sceneUrl = 'db://assets/Bundles/Ruins/Game.scene';
    await fs.mkdir(path.join(project, 'assets', 'Bundles', 'Ruins'), { recursive: true });
    const snapshots = [];
    let remainingMatchingKeyChecks = Infinity;
    let dirty = false;
    let failSave;
    let recording = false;
    let cancelled = 0;
    let unrelatedEdit = false;
    let releaseFirstSave;
    let enterFirstSave;
    const firstSaveStarted = new Promise((resolve) => { enterFirstSave = resolve; });
    const firstSaveGate = new Promise((resolve) => { releaseFirstSave = resolve; });
    t.after(releaseFirstSave);

    function assetPath(url) {
        return path.join(project, 'assets', url.slice('db://assets/'.length));
    }

    global.Editor = { Project: { path: project }, Message: {
        async request(module, method, ...args) {
            if (module === 'asset-db') {
                const [url, content] = args;
                switch (method) {
                    case 'query-asset-info':
                        if (url === sceneUuid) return { url: sceneUrl };
                        return assets.get(url) || [...assets.values()].find((info) => info.uuid === url);
                    case 'query-path': return assetPath(url);
                    case 'create-asset': {
                        const info = { uuid: `asset-${assets.size}`, url };
                        if (content === null) await fs.mkdir(assetPath(url));
                        else await fs.writeFile(assetPath(url), content);
                        assets.set(url, info);
                        return info;
                    }
                    default: assert.fail(`Unexpected asset call: ${method}`);
                }
            }
            assert.equal(module, 'scene');
            switch (method) {
                case 'execute-scene-script': {
                    const [receiver] = args[0].args;
                    assert.equal(receiver.sceneUuid, sceneUuid);
                    assert.equal(receiver.nodeUuid, nodeUuid);
                    if (args[0].method === 'inspectSourceKeys') {
                        assert.deepEqual(receiver.kinds, ['omni']);
                        return [['omni', remainingMatchingKeyChecks-- > 0 ? sourceKey : changedSourceKey]];
                    }
                    assert.equal(args[0].method, 'inspectVolume');
                    // The scene process returns a snapshot, not a reference to the live component.
                    return { ...volumes.find(({ componentUuid }) => componentUuid === receiver.componentUuid) };
                }
                case 'query-dirty': return dirty || unrelatedEdit;
                case 'begin-recording':
                    assert.equal(recording, false);
                    assert.equal(args[1].auto, false);
                    recording = true;
                    return 'undo-record';
                case 'reset-property':
                case 'set-property': {
                    const [property] = args;
                    assert.equal(property.uuid, nodeUuid);
                    assert.equal(property.record, false);
                    const volume = volumes.find(({ index, supportsBinary }) => property.path ===
                        `__comps__.${index}.${supportsBinary ? 'modelFile' : 'modelAsset'}`);
                    assert.ok(volume, 'the save must bind a specific component on the shared node');
                    if (method === 'reset-property') {
                        volume.boundUuid = null;
                        volume.boundType = null;
                    } else {
                        const asset = [...assets.values()].find((item) => item.uuid === property.dump.value.uuid);
                        assert.equal(property.dump.type, asset.url.endsWith('.bin') ? 'cc.BufferAsset' : 'cc.JsonAsset');
                        volume.boundUuid = property.dump.value.uuid;
                        volume.boundType = property.dump.type;
                    }
                    dirty = true;
                    return true;
                }
                case 'cancel-recording':
                case 'end-recording':
                    assert.ok(recording);
                    assert.equal(args[0], 'undo-record');
                    recording = false;
                    if (method === 'cancel-recording') {
                        ++cancelled;
                        // Cancelling history alone must not undo the actual binding or clear other edits.
                        dirty = volumes.some(({ boundUuid }, i) => boundUuid !== (snapshots.at(-1)?.[i] ?? null));
                    }
                    return true;
                case 'save-scene':
                    assert.ok(recording, 'do not commit an undo entry until the save succeeds');
                    if (failSave) return failSave();
                    if (!snapshots.length) {
                        enterFirstSave();
                        await firstSaveGate;
                    }
                    snapshots.push(volumes.map(({ boundUuid }) => boundUuid));
                    dirty = false;
                    return true;
                default: assert.fail(`Unexpected scene call: ${method}`);
            }
        },
    } };

    const { body: { token, sourceKeyVersion } } = await callRoute(routes.get[0]);
    assert.equal(sourceKeyVersion, 1);
    const requests = volumes.map(({ componentUuid }, index) => ({ sceneUuid, nodeUuid, componentUuid, model: modelAsset(index + 1) }));
    requests[0].model.models[0].sourceKey = sourceKey;
    const invalidModel = modelAsset(1);
    invalidModel.models[0].sourceKey = 'g'.repeat(64);
    const first = callRoute(routes.post[0], requests[0], token);
    await firstSaveStarted;
    const invalid = callRoute(routes.post[0], { ...requests[1], model: invalidModel }, token);
    const second = callRoute(routes.post[0], requests[1], token);
    releaseFirstSave();

    const [firstSave, invalidSave, secondSave] = await Promise.all([first, invalid, second]);
    assert.deepEqual([firstSave.statusCode, invalidSave.statusCode, secondSave.statusCode], [200, 400, 200]);
    const responses = [firstSave.body, secondSave.body];
    assert.notEqual(responses[0].uuid, responses[1].uuid);
    assert.notEqual(responses[0].url, responses[1].url);
    assert.deepEqual(snapshots, [[responses[0].uuid, null], responses.map(({ uuid }) => uuid)]);
    for (const [index, response] of responses.entries()) {
        const owner = { sceneUuid, componentUuid: volumes[index].componentUuid };
        assert.ok(response.url.startsWith('db://assets/Bundles/Ruins/NeuralProbeModels/'));
        const file = await fs.readFile(assetPath(response.url));
        if (volumes[index].supportsBinary) {
            assert.match(response.url, /\.bin$/);
            const { decodeProbeBinary } = require(path.join(extension, 'model-binary'));
            const saved = decodeProbeBinary(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
            assert.equal(validateModelStructure(saved, { binary: true }), true);
            assert.deepEqual(saved.owner, owner);
            assert.deepEqual([...saved.models[0].weights], requests[index].model.models[0].weights);
        } else {
            assert.match(response.url, /\.json$/);
            assert.deepEqual(JSON.parse(file), { ...requests[index].model, owner });
        }
    }

    const before = await fs.readFile(assetPath(responses[0].url));
    const update = modelAsset(3);
    update.models[0].sourceKey = sourceKey;
    remainingMatchingKeyChecks = 0;
    const beforePublish = await callRoute(routes.post[0], { ...requests[0], model: update }, token);
    assert.equal(beforePublish.statusCode, 409);
    assert.equal(assets.size, 3, 'a mismatched source must not publish the model');

    remainingMatchingKeyChecks = 1;
    const beforeBind = await callRoute(routes.post[0], { ...requests[0], model: update }, token);
    assert.equal(beforeBind.statusCode, 409);
    assert.equal(assets.size, 4, 'the staged result may remain available without changing the existing binding');
    assert.equal(volumes[0].boundUuid, responses[0].uuid);
    assert.deepEqual(await fs.readFile(assetPath(responses[0].url)), before);

    remainingMatchingKeyChecks = Infinity;
    const repeated = await callRoute(routes.post[0], requests[0], token);
    assert.equal(repeated.body.uuid, responses[0].uuid, 'an unchanged save reuses the same model');
    sceneUrl = 'db://assets/New/Game.scene';
    await fs.mkdir(assetPath('db://assets/New'));
    const moved = await callRoute(routes.post[0], { ...requests[0], model: update }, token);
    assert.equal(moved.statusCode, 200);
    assert.ok(moved.body.url.startsWith('db://assets/New/NeuralProbeModels/'));
    assert.deepEqual(await fs.readFile(assetPath(responses[0].url)), before);

    const custom = 'db://assets/Art';
    await fs.mkdir(assetPath(custom));
    assets.set(custom, { uuid: 'custom-dir', url: custom });
    const legacy = assets.get(responses[1].url);
    assets.delete(legacy.url);
    await fs.rename(assetPath(legacy.url), assetPath(custom + '/old.json'));
    legacy.url = custom + '/old.json';
    assets.set(legacy.url, legacy);
    const changed = await callRoute(routes.post[0], { ...requests[1], model: modelAsset(4) }, token);
    assert.equal(changed.statusCode, 200);
    assert.ok(changed.body.url.startsWith(custom + '/'));
    assert.notEqual(changed.body.uuid, legacy.uuid);
    assert.equal(JSON.parse(await fs.readFile(assetPath(legacy.url))).models[0].weights[0], 2);

    sceneUrl = 'db://internal/readonly.scene';
    const invalidScene = await callRoute(routes.post[0], requests[0], token);
    assert.equal(invalidScene.statusCode, 409);
    assert.equal(volumes[0].boundUuid, moved.body.uuid);

    sceneUrl = 'db://assets/New/Game.scene';
    const save = (index, weight) => callRoute(routes.post[0], { ...requests[index], model: modelAsset(weight) }, token);
    await t.test('a failed scene save restores the previous asset and the retry reuses the staged file', async () => {
        const previous = snapshots.at(-1);
        failSave = () => false;
        const failure = await save(0, 9);
        assert.equal(failure.statusCode, 409);
        assert.deepEqual(volumes.map(({ boundUuid }) => boundUuid), previous);
        assert.equal(snapshots.at(-1), previous);
        assert.equal(dirty, false);
        assert.equal(cancelled, 1);
        const imported = assets.size;
        failSave = undefined;
        const retry = await save(0, 9);
        assert.equal(retry.statusCode, 200);
        assert.equal(assets.size, imported);
        assert.deepEqual(snapshots.at(-1), [retry.body.uuid, previous[1]]);
        assert.equal(recording, false);
    });

    await t.test('a rejected save restores a legacy JSON binding and then an initially empty slot', async (t) => {
        const legacyUuid = volumes[1].boundUuid;
        const log = t.mock.method(console, 'error', () => {});
        failSave = () => { throw new Error('test scene save failure'); };
        assert.equal((await save(1, 10)).statusCode, 500);
        assert.match(log.mock.calls[0].arguments[1].message, /test scene save failure/);
        assert.equal(volumes[1].boundUuid, legacyUuid);
        assert.equal(dirty, false);
        assert.equal(recording, false);
        volumes[1].boundUuid = null;
        snapshots.push(volumes.map(({ boundUuid }) => boundUuid));
        failSave = () => undefined;
        assert.equal((await save(1, 10)).statusCode, 409);
        assert.equal(volumes[1].boundUuid, null);
        assert.equal(dirty, false);
        assert.equal(recording, false);
    });

    await t.test('a reordered modelFile slot restores a legacy JsonAsset with its original type', async () => {
        Object.assign(volumes[0], { boundUuid: legacy.uuid, boundType: 'cc.JsonAsset' });
        snapshots.push(volumes.map(({ boundUuid }) => boundUuid));
        failSave = () => { volumes[0].index = 2; return false; };
        assert.equal((await save(0, 10)).statusCode, 409);
        assert.equal(volumes[0].boundUuid, legacy.uuid);
        assert.equal(volumes[0].boundType, 'cc.JsonAsset');
        assert.equal(dirty, false);
    });

    await t.test('save failure keeps edits made concurrently in the scene', async () => {
        const previous = volumes[0].boundUuid;
        failSave = () => { unrelatedEdit = true; return false; };
        assert.equal((await save(0, 11)).statusCode, 409);
        assert.equal(volumes[0].boundUuid, previous);
        assert.match((await save(0, 11)).body.error, /unsaved scene edits/);
        unrelatedEdit = false;
        failSave = () => { volumes[0].boundUuid = 'user-selected'; return false; };
        assert.equal((await save(0, 12)).statusCode, 409);
        assert.equal(volumes[0].boundUuid, 'user-selected');
        assert.equal(dirty, true);
        assert.equal(recording, false);
    });
});

test('runtime probes are opt-in for builds and include the baked probe feature unit', async () => {
    const { StatsQuery } = require('@cocos/ccbuild');
    const query = await StatsQuery.create(path.resolve(__dirname, '../..'));
    const { features } = require('../../editor/engine-features/render-config.json');
    assert.equal(features['light-probe'].default, true);
    const shadow = 'point-light-shadow';
    assert.equal(features[shadow].default, false);
    assert.deepEqual(features[shadow].dependencies, ['3d']);
    assert.deepEqual(query.getUnitsOfFeatures([shadow]), [shadow]);
    const solvers = ['geometry-probes', 'neural-probes'];
    assert.deepEqual(query.getUnitsOfFeatures(['light-probe']), ['light-probe']);
    for (const solver of solvers) {
        assert.equal(features[solver].default, false);
        assert.ok(features[solver].dependencies.includes('light-probe'));
        assert.deepEqual(query.getUnitsOfFeatures([solver]), ['light-probe', solver]);
    }
    const training = 'neural-probe-training';
    assert.equal(features[training].default, false);
    assert.deepEqual(features[training].dependencies, ['neural-probes']);
    assert.deepEqual(query.getUnitsOfFeatures([training]), ['light-probe', 'neural-probes']);
    const inferenceOnly = 'neural-probe-inference-only';
    assert.equal(features[inferenceOnly].default, false);
    assert.deepEqual(features[inferenceOnly].dependencies, ['neural-probes']);
    assert.deepEqual(query.getUnitsOfFeatures([inferenceOnly]), ['light-probe', 'neural-probes']);
    assert.deepEqual(query.getUnitsOfFeatures(['neural-probes', inferenceOnly]), ['light-probe', 'neural-probes']);
    const both = ['light-probe', ...solvers];
    assert.deepEqual(query.getUnitsOfFeatures(both), both);
    const receivers = ['render-scene/scene/runtime-probe-receiver', 'gi/light-probe/receivers/probe-receivers'];
    for (const platform of ['HTML5', 'ANDROID', 'WECHAT', 'OPEN_HARMONY']) {
        function enabled(mode, selected, webgpu = false) {
            const flags = query.getOverriddenConstantsOfFeatures(selected);
            if (webgpu) flags.WEBGPU = true;
            const buildTimeConstants = query.constantManager.genBuildTimeConstants({ mode, platform, flags });
            const context = [platform, mode, ...selected, webgpu && 'WEBGPU'].filter(Boolean).join(' ');
            assert.equal(buildTimeConstants.USE_POINT_LIGHT_SHADOW, mode !== 'BUILD' || selected.includes(shadow), context);
            assert.equal(buildTimeConstants.ENABLE_PROBE_TRAINER, mode !== 'BUILD' || selected.includes(training));
            assert.equal(buildTimeConstants.PROBE_INFERENCE_ONLY, mode === 'BUILD' && selected.includes(inferenceOnly)
                && !selected.includes('geometry-probes') && !selected.includes(training), context);
            assert.equal(buildTimeConstants.HAS_WEBGPU_PROBE_INFERENCE,
                mode !== 'BUILD' || selected.includes('gfx-webgpu') || webgpu, context);
            const overrides = query.evaluateModuleOverrides({ mode, platform, buildTimeConstants });
            // The OpenHarmony preserveType build still needs the original class and interface declarations.
            const solverOverrides = Object.values(overrides).filter(file => path.basename(file) === 'inference-only.ts');
            assert.equal(solverOverrides.length, buildTimeConstants.PROBE_INFERENCE_ONLY && platform !== 'OPEN_HARMONY' ? 3 : 0, context);
            for (const receiver of receivers) {
                const file = path.resolve(__dirname, '../../cocos', receiver + '.ts').replace(/\\/g, '/');
                const stub = Object.entries(overrides).find(([name]) => name.replace(/\\/g, '/') === file);
                if (mode === 'BUILD' && platform === 'OPEN_HARMONY' && receiver === receivers[0]) {
                    assert.equal(path.basename(stub[1]), 'model-receivers.jsb.ts', context);
                } else if (mode === 'BUILD' && (!buildTimeConstants.NATIVE || platform === 'OPEN_HARMONY')
                    && !buildTimeConstants.USE_RUNTIME_PROBES) {
                    assert.equal(path.basename(stub[1]), path.basename(receiver) + '-empty.ts');
                } else {
                    assert.equal(stub, undefined);
                }
            }
            return buildTimeConstants.USE_RUNTIME_PROBES;
        }
        assert.equal(enabled('BUILD', ['base']), false);
        assert.equal(enabled('BUILD', ['light-probe']), false);
        assert.equal(enabled('BUILD', ['3d', shadow]), false);
        assert.equal(enabled('BUILD', [inferenceOnly, shadow]), true);
        assert.equal(enabled('BUILD', ['geometry-probes', shadow]), true);
        for (const solver of solvers) assert.equal(enabled('BUILD', [solver]), true);
        assert.equal(enabled('BUILD', both), true);
        assert.equal(enabled('BUILD', [training]), true);
        assert.equal(enabled('BUILD', [...both, training]), true);
        assert.equal(enabled('BUILD', [inferenceOnly]), true);
        assert.equal(enabled('BUILD', ['neural-probes', inferenceOnly]), true);
        for (const full of ['geometry-probes', training]) {
            assert.equal(enabled('BUILD', [inferenceOnly, full]), true);
            assert.equal(enabled('BUILD', [full, inferenceOnly]), true);
        }
        assert.equal(enabled('BUILD', [...both, inferenceOnly, training]), true);
        assert.equal(enabled('BUILD', [inferenceOnly, 'gfx-webgpu']), true);
        assert.equal(enabled('BUILD', [inferenceOnly], true), true);
        assert.equal(enabled('EDITOR', [inferenceOnly]), true);
        assert.equal(enabled('PREVIEW', [inferenceOnly]), true);
        assert.equal(enabled('EDITOR', ['light-probe']), true);
        assert.equal(enabled('PREVIEW', ['light-probe']), true);
    }
    assert.doesNotMatch(query.constantManager.genCCEnv(), /\b(?:USE_RUNTIME_PROBES|USE_POINT_LIGHT_SHADOW|ENABLE_PROBE_TRAINER)\b/);
    assert.doesNotMatch(query.constantManager.genCCEnv(),
        /\b(?:HAS_GEOMETRY_PROBES|STRIP_PROBE_SOLVER|PROBE_INFERENCE_ONLY|HAS_WEBGPU_PROBE_INFERENCE)\b/);
});

test('Creator skips model preflight in baked-only builds', async (t) => {
    const { onBeforeBuild } = require('../../editor/extensions/neural-probe-model/build-hooks');
    const previousEditor = global.Editor;
    t.after(() => {
        if (previousEditor) global.Editor = previousEditor;
        else delete global.Editor;
    });
    const requests = [];
    global.Editor = { Message: {
        async request(module, method) {
            requests.push([module, method]);
            return module === 'engine' ? { path: path.resolve(__dirname, '../..') } : [];
        },
    } };
    await onBeforeBuild({ includeModules: ['3d', 'light-probe'] });
    await onBeforeBuild({ includeModules: ['3d', 'geometry-probes'] });
    assert.deepEqual(requests, []);
    await onBeforeBuild({ includeModules: ['3d', 'neural-probes'] });
    assert.deepEqual(requests, [['engine', 'query-info'], ['asset-db', 'query-assets']]);
    requests.length = 0;
    await onBeforeBuild({ includeModules: ['3d', 'neural-probe-training'] });
    assert.deepEqual(requests, [['engine', 'query-info'], ['asset-db', 'query-assets']]);
    for (const selected of [['neural-probe-inference-only'], ['neural-probes', 'neural-probe-inference-only']]) {
        requests.length = 0;
        await onBeforeBuild({ includeModules: ['3d', ...selected] });
        assert.deepEqual(requests, [['engine', 'query-info'], ['asset-db', 'query-assets']]);
    }
});

function preflightBinaryFixture() {
    const asset = modelAsset(1);
    asset.format = 'cocos-neural-probe-models-v2';
    const model = asset.models[0];
    model.sourceKey = sourceKey;
    model.weights = Float32Array.from(model.weights);
    model.validation[0].expected = Float32Array.from(model.validation[0].expected);
    return asset;
}

test('build validation only accepts decoded Float32 arrays for binary v2 assets', () => {
    const asset = preflightBinaryFixture();
    const model = asset.models[0];
    const check = () => validateModelStructure(asset, { binary: true });
    assert.ok(check());
    assert.equal(validateModelStructure(asset), false);
    assert.equal(validateModelStructure(modelAsset(1), { binary: true }), false);
    model.weights[0] = Infinity;
    assert.equal(check(), false);
    model.weights[0] = 1;
    const sample = model.validation[0];
    sample.expected[0] = NaN;
    assert.equal(check(), false);
    sample.expected[0] = 0;
    sample.expected = new Uint32Array(sample.expected.buffer);
    assert.equal(check(), false);
    sample.expected = new Float32Array(sample.expected.buffer);
    model.weights = model.weights.subarray(1);
    assert.equal(check(), false);
});

test('build preflight checks binary and JSON modelFile bindings and continues after a damaged binary', async (t) => {
    const { encodeProbeBinary } = require('../../editor/extensions/neural-probe-model/model-binary');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neural-probe-binary-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const scene = { file: path.join(root, 'test.scene') };
    const volume = (id, file) => ({
        __type__: 'cc.NeuralProbeVolume', _id: id, probeCount: positions.length,
        modelFile: file ? { __uuid__: file } : null,
        modelAsset: { __uuid__: 'legacy.json' },
    });
    const bytes = Buffer.from(encodeProbeBinary(preflightBinaryFixture()));
    const invalid = preflightBinaryFixture();
    invalid.models[0].weights = invalid.models[0].weights.subarray(1);
    await Promise.all([
        fs.writeFile(scene.file, JSON.stringify([
            volume('broken', 'damaged.bin'),
            volume('wrong-layout', 'invalid.bin'),
            volume('both', 'model.bin'),
            { ...volume('mismatch', 'model.bin'), maximumBounces: 1 },
            volume('rebound', 'rebound.json'),
            volume('legacy', null),
        ])),
        fs.writeFile(path.join(root, 'damaged.bin'), bytes.subarray(0, 4)),
        fs.writeFile(path.join(root, 'invalid.bin'), Buffer.from(encodeProbeBinary(invalid))),
        fs.writeFile(path.join(root, 'model.bin'), bytes),
        fs.writeFile(path.join(root, 'rebound.json'), JSON.stringify(modelAsset(1))),
        fs.writeFile(path.join(root, 'legacy.json'), JSON.stringify(modelAsset(1))),
    ]);
    const resolved = [];
    const report = await runNeuralProbeBuildPreflight({
        enginePath: path.resolve(__dirname, '../..'),
        getScenes: async () => [scene],
        resolveModelAsset: async (id) => {
            resolved.push(id);
            return { file: path.join(root, id) };
        },
        getAuthoritativeSourceKeys: () => [['omni', changedSourceKey]],
    });
    assert.deepEqual(resolved, ['damaged.bin', 'invalid.bin', 'model.bin', 'model.bin', 'rebound.json', 'legacy.json']);
    assert.equal(report.status, 'partial');
    assert.equal(report.checkedVolumes, 6);
    assert.equal(report.unverifiedFingerprints, 2);
    assert.deepEqual(report.warnings.map(({ componentUuid, code }) => [componentUuid, code]), [
        ['broken', 'model-unavailable'], ['wrong-layout', 'invalid-model'],
        ['both', 'stale-model'], ['mismatch', 'bounce-count-mismatch'],
    ]);
});

test('preflight checks world-space positions and light domains without guessing prefab overrides', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neural-probe-bounds-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const scene = { file: path.join(root, 'bounds.scene') };
    const file = path.join(root, 'model.json');
    const xyz = (x, y = x, z = x) => ({ x, y, z });
    const records = [
        { __type__: 'cc.Scene' },
        { __type__: 'cc.Node', _parent: { __id__: 0 }, _lpos: xyz(10, 0, -12),
            _lscale: xyz(2, 3, 4), _lrot: { x: 0, y: 0, z: 1, w: 0 } },
        // The parent rotates the scaled local translation back to world origin.
        // The volume's own scale and rotation must not alter its axis-aligned bounds.
        { __type__: 'cc.Node', _parent: { __id__: 1 }, _lpos: xyz(5, 0, 3),
            _lscale: xyz(7), _lrot: { x: 1, y: 0, z: 0, w: 0 } },
        { __type__: 'cc.Node', _lpos: xyz(3, 0, 0) },
        { __type__: 'cc.Node', _lpos: xyz(10), _prefab: { __id__: 5 } },
        { __type__: 'cc.PrefabInfo', instance: { __id__: 99 } },
        { __type__: 'cc.Node', _parent: { __id__: 4 }, _lpos: xyz(10) },
        { __type__: 'cc.Node', _parent: { __id__: 7 }, _lpos: xyz(10) },
    ];
    const volume = (id, node, overrides) => ({
        __type__: 'cc.NeuralProbeVolume', _id: id, node: { __id__: node }, probeCount: positions.length,
        modelFile: { __uuid__: 'model' }, minPosition: xyz(-1), maxPosition: xyz(1), ...overrides,
    });
    const custom = { useProbeBoundsForLight: false, minLightPosition: xyz(-1), maxLightPosition: xyz(1) };
    records.push(
        volume('parented', 2),
        volume('translated', 3),
        volume('custom', 2, { ...custom, minPosition: xyz(-2), maxPosition: xyz(2) }),
        volume('probe-outside', 2, { ...custom, maxPosition: xyz(0.75) }),
        volume('lamp-domain', 2, { ...custom, maxLightPosition: xyz(2) }),
        volume('prefab-ancestor', 6),
        volume('broken-parent-cycle', 7),
        volume('translated-match', 3, { minPosition: xyz(-4, -1, -1), maxPosition: xyz(-2, 1, 1) }),
    );
    await fs.writeFile(scene.file, JSON.stringify(records));
    await fs.writeFile(file, JSON.stringify(modelAsset(1)));
    const report = await runNeuralProbeBuildPreflight({
        enginePath: path.resolve(__dirname, '../..'),
        getScenes: async () => [scene],
        resolveModelAsset: async () => ({ file }),
    });
    assert.equal(report.checkedVolumes, 8);
    assert.equal(report.unverifiedBounds, 2);
    assert.deepEqual(report.warnings.map(({ componentUuid, code }) => [componentUuid, code]), [
        ['translated', 'volume-bounds-mismatch'], ['probe-outside', 'volume-bounds-mismatch'],
        ['lamp-domain', 'volume-bounds-mismatch'],
    ]);
});

test('build preflight checks saved model references and distinguishes authoritative fingerprints', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neural-probe-preflight-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const source = path.join(root, 'cocos', 'gi', 'light-probe');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'neural-probe-volume.ts'), '');
    const packageFile = path.join(root, 'package.json');
    await fs.writeFile(packageFile, JSON.stringify({ version: '4.0.0-beta.3' }));

    const volume = (name, model, probeCount = positions.length) => ({
        __type__: 'cc.NeuralProbeVolume',
        _id: name,
        node: { __id__: 0 },
        modelAsset: model ? { __uuid__: model } : null,
        probeCount,
    });
    const sceneRecords = [
        { __type__: 'cc.Node', _name: 'Lamp room' },
        volume('missing', null),
        volume('broken-reference', 'missing'),
        volume('probe-count-mismatch', 'model', 8),
        { ...volume('wrong-bounces', 'model'), maximumBounces: 1 },
        volume('valid', 'model'),
        volume('invalid-format', 'invalid'),
    ];
    const scene = { file: path.join(root, 'room.scene'), url: 'db://assets/room.scene' };
    const model = modelAsset(1);
    model.models[0].sourceKey = sourceKey;
    const modelFile = path.join(root, 'model.json');
    const invalidFile = path.join(root, 'invalid.json');
    await Promise.all([
        fs.writeFile(scene.file, JSON.stringify(sceneRecords)),
        fs.writeFile(modelFile, JSON.stringify(model)),
        fs.writeFile(invalidFile, JSON.stringify({ format: 'old-format' })),
    ]);
    const assets = { model: { file: modelFile }, invalid: { file: invalidFile } };
    const context = {
        enginePath: root,
        getScenes: async () => [scene],
        resolveModelAsset: async (id) => assets[id],
    };

    const report = await runNeuralProbeBuildPreflight(context);
    assert.equal(report.status, 'checked');
    assert.equal(report.checkedVolumes, 6);
    assert.equal(report.unverifiedFingerprints, 1);
    assert.deepEqual(report.warnings.map(({ code }) => code), ['missing-model', 'missing-model', 'probe-count-mismatch', 'bounce-count-mismatch', 'invalid-model']);
    assert.ok(report.warnings.every((warning) => warning.scene === scene.url && warning.node === 'Lamp room'));

    const verified = await runNeuralProbeBuildPreflight({ ...context, getAuthoritativeSourceKeys: () => [['omni', sourceKey]] });
    assert.equal(verified.unverifiedFingerprints, 0);
    assert.equal(verified.warnings.length, report.warnings.length);
    const stale = await runNeuralProbeBuildPreflight({ ...context, getAuthoritativeSourceKeys: () => [['omni', changedSourceKey]] });
    assert.equal(stale.warnings.find(({ code }) => code === 'stale-model').componentUuid, 'valid');

    const failed = await runNeuralProbeBuildPreflight({ ...context, getScenes() { throw new Error('SDK unavailable'); } });
    assert.equal(failed.status, 'partial');
    assert.equal(failed.warnings[0].code, 'preflight-unavailable');
    const timedOut = await runNeuralProbeBuildPreflight({ ...context, timeoutMs: 20, getScenes: () => new Promise(() => {}) });
    assert.equal(timedOut.status, 'partial');
    assert.equal(timedOut.warnings[0].code, 'timeout');

    await fs.writeFile(packageFile, JSON.stringify({ version: '3.8.8' }));
    const skipped = await runNeuralProbeBuildPreflight({ ...context, getScenes: () => assert.fail('Cocos3 must not inspect assets') });
    assert.deepEqual(skipped, { status: 'skipped', checkedVolumes: 0, unverifiedFingerprints: 0, warnings: [] });
});

test('Scene View saves persist and reuse a binary Surface Cache alongside a one-shot model save', async () => {
    const ts = require('typescript');
    const vm = require('node:vm');
    const { webcrypto } = require('node:crypto');
    const file = path.resolve(__dirname, '../../cocos/gi/light-probe/neural/scene-view-model-asset.ts');
    const { outputText } = ts.transpileModule(await fs.readFile(file, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    class BufferAsset {
        constructor(bytes, uuid) {
            this.bytes = Uint8Array.from(bytes).buffer;
            this.uuid = uuid;
        }
        buffer() { return this.bytes; }
        validate() { return true; }
    }
    const scene = { uuid: 'fixture-scene' };
    const facade = { modeName: 'general' };
    const created = new Map();
    const loaded = new Map();
    const saves = [];
    const warnings = [];
    let succeeds = false;
    let prepared = 0;
    let modelPrepared = 0;
    let model = null;
    let cache = null;
    let latest = Uint8Array.of(0x4e, 0x50, 0, 0xff).buffer;
    let failImport = false;
    let revision = 0;
    let invalidateDuringImport = false;
    const manager = {
        getCurrentFacade() { return facade; },
        async saveScene() { saves.push({ model, cache }); return succeeds; },
    };
    const mockModules = {
        'internal:constants': { EDITOR_NOT_IN_PREVIEW: true },
        '../../../asset/asset-manager/asset-manager': { default: { loadAny: (uuid, cb) => cb(null, loaded.get(uuid)) } },
        '../../../asset/assets/buffer-asset': { BufferAsset },
        '../../../core': { warn: (error) => warnings.push(String(error)) },
        '../../../game/director': { director: { getScene: () => scene } },
        './model-asset': {},
        './probe-asset-folder': require('../../editor/extensions/neural-probe-model/probe-asset-folder'),
    };
    const exports = {};
    vm.runInNewContext(outputText, {
        exports, require: (name) => mockModules[name], Buffer, crypto: webcrypto, TextEncoder,
        cce: { SceneFacadeManager: manager },
        Editor: { Message: {
            async request(packageName, message, url, contents) {
                assert.equal(packageName, 'asset-db');
                if (message === 'query-asset-info') {
                    if (url === scene.uuid) return { url: 'db://assets/Bundle/fixture.scene' };
                    if (url === 'db://assets/Bundle/NeuralProbeModels') return { uuid: 'folder' };
                    return created.get(url);
                }
                assert.equal(message, 'create-asset');
                assert.ok(url.startsWith('db://assets/Bundle/NeuralProbeModels/'));
                assert.match(url, /surface-cache-fixture-scene-fixture-volume-[a-f0-9]{64}\.bin$/);
                assert.ok(Buffer.isBuffer(contents));
                assert.deepEqual(Array.from(contents), Array.from(new Uint8Array(latest)));
                if (failImport) throw new Error('test AssetDB failure');
                const asset = new BufferAsset(contents, `fixture-asset-${created.size}`);
                created.set(url, asset);
                loaded.set(asset.uuid, asset);
                if (invalidateDuringImport) ++revision;
                return asset;
            },
        } },
    });
    const cancel = exports.deferSceneViewProbeSurfaceCacheSave({
        scene, componentUuid: 'fixture-volume',
        async prepare() {
            ++prepared;
            const captured = revision;
            return { cache: latest, current: () => captured === revision };
        },
        getAsset: () => cache, bind: (value) => { cache = value; },
    });
    exports.deferSceneViewProbeSave({
        scene,
        async prepare() {
            ++modelPrepared;
            return { current: () => true, bind() { model = 'model-bound'; return () => { model = null; }; } };
        },
    });

    assert.equal(await manager.saveScene(), false);
    assert.equal(saves[0].model, 'model-bound');
    assert.ok(saves[0].cache instanceof BufferAsset);
    assert.equal(cache, null);
    assert.equal(model, null);
    assert.equal(created.size, 1);

    succeeds = true;
    assert.equal(await manager.saveScene(), true);
    assert.equal(cache, saves[0].cache);
    assert.equal(model, 'model-bound');

    latest = latest.slice(0);
    assert.equal(await manager.saveScene(), true);
    assert.equal(cache, saves[0].cache);
    assert.equal(created.size, 1);
    assert.equal(prepared, 3);

    latest = Uint8Array.of(0x4e, 0x50, 0, 0xfe).buffer;
    failImport = true;
    assert.equal(await manager.saveScene(), true);
    assert.equal(cache, saves[0].cache);
    assert.match(warnings[0], /test AssetDB failure/);
    failImport = false;
    invalidateDuringImport = true;
    assert.equal(await manager.saveScene(), true);
    assert.equal(cache, saves[0].cache, 'An edited scene must not bind a stale save candidate');
    invalidateDuringImport = false;
    assert.equal(await manager.saveScene(), true);
    assert.notEqual(cache, saves[0].cache);
    assert.equal(created.size, 2);
    assert.equal(modelPrepared, 2, 'The one-shot model save was not re-prepared on later scene saves');

    cancel();
    await manager.saveScene();
    assert.equal(prepared, 6);
});

test('probe inspector keeps only bounds and intensity on the first screen and hides legacy solver switches', () => {
    const inspector = require('../../editor/inspector/components/probe-volume');
    const prop = require('../../editor/inspector/utils/prop');
    const update = prop.updateCustomPropElements;
    const footer = neuralProbeVolumeFooter.update;
    try {
        neuralProbeVolumeFooter.update = () => {};
        prop.updateCustomPropElements = (section, exclude, dump) => { section.keys = Object.keys(dump.value); };
        // Require again after installing the test renderer, because the inspector imports the function directly.
        delete require.cache[require.resolve('../../editor/inspector/components/probe-volume')];
        const panel = require('../../editor/inspector/components/probe-volume');
        const $ = Object.fromEntries(Object.keys(inspector.$).map((key) => [key, { parentElement: {} }]));
        for (const geometry of [false, true]) {
            const type = geometry ? 'cc.GeometryProbeVolume' : 'cc.NeuralProbeVolume';
            const fields = ['minPosition', 'maxPosition', 'boundsCenter', 'boundsSize', 'showProbePositions', 'lights',
                'editorPreview', 'probeCount', 'surfaceCacheAsset', 'indirectIntensity', 'futureOption',
                'matchSceneExposure', 'automaticProbeExposure', 'priority',
                ...(geometry ? ['layoutPositions', 'geometryQuality'] : ['geometryGuidedIndirect', 'modelAsset', 'modelProbeOcclusion'])];
            const value = Object.fromEntries(fields.map((key) => [key, { visible: true }]));
            panel.update.call({ $ }, { type, value });
            assert.deepEqual($.range.keys, ['boundsCenter', 'boundsSize']);
            assert.deepEqual($.lighting.keys, ['indirectIntensity']);
            assert.deepEqual($.training.keys, geometry ? [] : ['modelAsset']);
            assert.equal($.training.parentElement.hidden, geometry);
            assert.deepEqual($.probes.keys, ['showProbePositions', 'probeCount',
                ...(geometry ? ['layoutPositions', 'geometryQuality'] : ['modelProbeOcclusion'])]);
            assert.deepEqual($.sources.keys, ['lights']);
            assert.deepEqual($.advanced.keys, ['priority', 'editorPreview', 'surfaceCacheAsset', 'futureOption']);
            if (!geometry) {
                value.modelFile = { visible: true };
                value.modelProbeOcclusion.visible = false;
                value.surfaceLightingQuality = { visible: true };
                panel.update.call({ $ }, { type, value });
                assert.deepEqual($.training.keys, ['modelFile']);
                assert.deepEqual($.advanced.keys, ['priority', 'editorPreview', 'surfaceCacheAsset', 'futureOption']);
                assert.deepEqual($.probes.keys, ['showProbePositions', 'probeCount', 'surfaceLightingQuality']);
            }
            value.boundsCenter.visible = false;
            panel.update.call({ $ }, { type, value });
            assert.deepEqual($.range.keys, ['minPosition', 'maxPosition']);
        }
    } finally {
        neuralProbeVolumeFooter.update = footer;
        prop.updateCustomPropElements = update;
        delete require.cache[require.resolve('../../editor/inspector/components/probe-volume')];
    }
});

test('probe inspector group names, property labels and hints have both Chinese and English copy', async () => {
    const panel = require('../../editor/inspector/components/probe-volume');
    const sources = await Promise.all(['geometry', 'neural'].map((name) =>
        fs.readFile(path.join(__dirname, '../../cocos/gi/light-probe', name + '-probe-volume.ts'), 'utf8')));
    const keys = [panel.template, ...sources].join('\n').matchAll(/i18n:ENGINE.components\.(\w+)\.(\w+)/g);
    const translations = ['en', 'zh'].map((lang) => require('../../editor/i18n/' + lang + '/components').components);
    for (const [label, group, key] of keys) {
        for (const copy of translations) assert.ok(copy[group]?.[key], label);
    }
});

test('the offline packer accepts legacy JSON and never overwrites existing assets', async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-packing-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const script = path.resolve(__dirname, '../../scripts/pack-neural-probe-model.cjs');
    const source = path.join(directory, 'trained.json');
    const target = path.join(directory, 'trained.bin');
    const json = JSON.stringify(modelAsset(2));
    await fs.writeFile(source, json);
    const pack = () => execFileSync(process.execPath, [script, source], { stdio: 'pipe' });
    pack();
    const bytes = await fs.readFile(target);
    const { decodeProbeBinary } = require('../../editor/extensions/neural-probe-model/model-binary');
    const decoded = decodeProbeBinary(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    assert.equal(validateModelStructure(decoded, { binary: true }), true);
    assert.deepEqual([...decoded.models[0].weights], modelAsset(2).models[0].weights);
    assert.equal(await fs.readFile(source, 'utf8'), json);
    assert.throws(pack, /EEXIST/);
    await fs.writeFile(source, '{}');
    assert.throws(pack, /Invalid neural probe/);
    assert.deepEqual(await fs.readFile(target), bytes);
});
