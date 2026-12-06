const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const routes = require('../../demos/neural-light/creator-extension/server');

const origin = 'http://127.0.0.1:7457';
const sceneUuid = 'fixture-scene';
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

test('concurrent Creator saves persist and bind each trained volume independently', { timeout: 5000 }, async (t) => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'neural-probe-creator-save-'));
    const previousEditor = global.Editor;
    t.after(async () => {
        if (previousEditor) global.Editor = previousEditor;
        else delete global.Editor;
        await fs.rm(project, { recursive: true, force: true });
    });
    await fs.mkdir(path.join(project, 'assets'));

    const nodeUuid = 'fixture-shared-node';
    const volumes = [0, 1].map((index) => ({
        componentUuid: `fixture-volume-${index}`,
        index,
        boundUuid: null,
        bounds: lightDomain,
        lightDomain,
        probeCount: positions.length,
    }));
    const assets = new Map();
    const snapshots = [];
    let dirty = false;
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
                    case 'query-asset-info': return assets.get(url);
                    case 'query-path': return assetPath(url);
                    case 'create-asset': {
                        const info = { uuid: `asset-${assets.size}` };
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
                    return volumes.find(({ componentUuid }) => componentUuid === receiver.componentUuid);
                }
                case 'query-dirty': return dirty;
                case 'begin-recording': return 'undo-record';
                case 'set-property': {
                    const [property] = args;
                    assert.equal(property.uuid, nodeUuid);
                    assert.equal(property.dump.type, 'cc.JsonAsset');
                    const volume = volumes.find(({ index }) => property.path === `__comps__.${index}.modelAsset`);
                    assert.ok(volume, 'the save must bind a specific component on the shared node');
                    volume.boundUuid = property.dump.value.uuid;
                    dirty = true;
                    return true;
                }
                case 'end-recording': return true;
                case 'save-scene':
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

    const { body: { token } } = await callRoute(routes.get[0]);
    const requests = volumes.map(({ componentUuid }, index) => ({ sceneUuid, nodeUuid, componentUuid, model: modelAsset(index + 1) }));
    const first = callRoute(routes.post[0], requests[0], token);
    await firstSaveStarted;
    const invalid = callRoute(routes.post[0], { ...requests[1], model: {} }, token);
    const second = callRoute(routes.post[0], requests[1], token);
    releaseFirstSave();

    const [firstSave, invalidSave, secondSave] = await Promise.all([first, invalid, second]);
    assert.deepEqual([firstSave.statusCode, invalidSave.statusCode, secondSave.statusCode], [200, 400, 200]);
    const responses = [firstSave.body, secondSave.body];
    assert.notEqual(responses[0].uuid, responses[1].uuid);
    assert.notEqual(responses[0].url, responses[1].url);
    assert.deepEqual(snapshots, [[responses[0].uuid, null], responses.map(({ uuid }) => uuid)]);
    for (const [index, response] of responses.entries()) {
        const saved = JSON.parse(await fs.readFile(assetPath(response.url), 'utf8'));
        assert.deepEqual(saved, { ...requests[index].model, owner: { sceneUuid, componentUuid: volumes[index].componentUuid } });
    }
});
