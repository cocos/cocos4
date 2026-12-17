const assert = require('node:assert/strict');
const { test } = require('node:test');

const source = '../../cocos/gi/light-probe/neural/';

function dividedRoom() {
    const positions = [];
    const albedos = [];
    const twoSided = [];
    function quad(a, b, c, d, albedo) {
        positions.push(...a, ...b, ...c, ...a, ...c, ...d);
        albedos.push(...albedo, ...albedo);
        twoSided.push(1, 1);
    }
    quad([-4, 0, -4], [-4, 0, 4], [4, 0, 4], [4, 0, -4], [.65, .50, .40]);
    quad([-4, 0, 0], [4, 0, 0], [4, 3.8, 0], [-4, 3.8, 0], [.4, .6, .7]);
    quad([-4, 0, 4], [-4, 3.8, 4], [4, 3.8, 4], [4, 0, 4], [.6, .4, .7]);
    quad([-4, 0, -4], [4, 0, -4], [4, 3.8, -4], [-4, 3.8, -4], [.72, .4, .3]);
    quad([-4, 0, -4], [-4, 3.8, -4], [-4, 3.8, 4], [-4, 0, 4], [.4, .65, .6]);
    quad([4, 0, -4], [4, 0, 4], [4, 3.8, 4], [4, 3.8, -4], [.5, .65, .4]);
    return {
        positions: Float32Array.from(positions),
        albedos: Float32Array.from(albedos),
        twoSided: Uint8Array.from(twoSided),
        lightDomain: { min: [-3.85, .6, -3.85], max: [3.85, 3.5, 3.85] },
    };
}

async function makeModel(lightKind, lightDomain) {
    const { layerSizes, weightCount } = await import(source + 'model-format.mjs');
    const positions = [-3.1, -.8, 2.4].flatMap(x => [-2.8, -1.3, 1.3, 2.8].flatMap(z => [.5, 1.9].map(y => [x, y, z])));
    const layers = layerSizes(positions.length, lightKind);
    const weights = new Float32Array(weightCount(layers));
    // Deliberate uniform false indirect light. Physical labels vary independently by room and pose.
    const bias = weights.length - layers.at(-1);
    for (let i = 0; i < positions.length; ++i) weights.fill(.0002, bias + 27 * i, bias + 27 * i + 3);
    const spot = lightKind === 'spot';
    return {
        lightKind, lightDomain, layers, weights,
        placement: { positions },
        probeCount: positions.length,
        sourceKey: 'a'.repeat(64),
        inputCenter: [0, 2.05, 0, ...(spot ? [0, 0, 0, .5, .5] : [])],
        inputScale: [3.85, 1.45, 3.85, ...(spot ? [1, 1, 1, .5, .5] : [])],
    };
}

test('scene-wide point and spot discovery emits bounded corrections only after disjoint receiver validation', async () => {
    const { bakeAutomaticProbeCorrection } = await import(source + 'auto-probe-correction.mjs');
    const scene = dividedRoom();
    const kinds = ['omni', 'spot'];
    const models = await Promise.all(kinds.map(kind => makeModel(kind, scene.lightDomain)));
    const lights = kinds.map(kind => ({ kind, range: 5, coneCosine: .8, softness: .35 }));
    const settings = { maxPoses: 48, receiverSites: 32, planarRays: 32 };
    const result = bakeAutomaticProbeCorrection(scene, models, lights, settings);
    assert.deepEqual(result, bakeAutomaticProbeCorrection(scene, models, lights, settings));
    assert.equal(result.asset.format, 'cocos-neural-probe-local-correction-v1');
    assert.deepEqual(result.asset.models.map(entry => entry.lightKind), kinds);

    for (const [i, report] of result.report.models.entries()) {
        const { discoveryPoses, holdoutPoses, anchorInputs, holdout } = report;
        const discovery = new Set(discoveryPoses.map(pose => pose.join(',')));
        assert.equal(report.status, 'accepted');
        assert.equal(discoveryPoses.length + holdoutPoses.length, settings.maxPoses);
        assert.ok(holdoutPoses.every(pose => !discovery.has(pose.join(','))));
        assert.ok(anchorInputs.every(pose => discovery.has(pose.join(','))));
        assert.ok(holdout.coveredPoses >= 2 && holdout.severeAfter < holdout.severeBefore);
        assert.ok(holdout.darkExcessAfter <= holdout.darkExcessBefore * .8);
        assert.ok(holdout.brightSites + holdout.brightProbeCases > 0);
        assert.equal(holdout.brightRegressions + holdout.brightProbeRegressions, 0);
        const modelCorrection = result.asset.models[i];
        const patches = modelCorrection.regions ?? [modelCorrection];
        const exported = report.regions.filter(region => region.exported);
        assert.equal(report.regionCount, patches.length);
        assert.equal(exported.length, patches.length);
        assert.ok(patches.length <= 4);
        assert.equal(holdout.overlapInstabilities, 0);
        for (const [region, patch] of patches.entries()) {
            const check = exported[region].holdout;
            assert.equal(exported[region].status, 'accepted');
            assert.ok(check.severeAfter < check.severeBefore);
            assert.ok(check.coveredHoldoutInputs.every(pose => !discovery.has(pose.join(','))));
            assert.equal(patch.range, lights[i].range);
            assert.equal(patch.sourceKey, models[i].sourceKey);
            assert.deepEqual(patch.probePositions, models[i].placement.positions);
            assert.ok(patch.probeIndices.length <= 8 && patch.samples.length <= 32);
            assert.ok(patch.samples.every(sample => sample.coefficients.length === patch.probeIndices.length * 27));
        }
    }
    assert.ok(result.asset.models.some(model => model.regions?.length > 1));
});

test('missing bright controls prevents unattended export', async () => {
    const { bakeAutomaticProbeCorrection } = await import(source + 'auto-probe-correction.mjs');
    const scene = dividedRoom();
    scene.albedos.fill(0);
    const model = await makeModel('omni', scene.lightDomain);
    const result = bakeAutomaticProbeCorrection(scene, [model], [{ kind: 'omni', range: 5 }], {
        maxPoses: 48, receiverSites: 32, planarRays: 32,
    });
    assert.equal(result.report.models[0].status, 'no-suitable-discovery-correction');
    assert.deepEqual(result.asset.models, []);
});
