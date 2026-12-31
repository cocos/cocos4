import { prepareReceiverVisibility } from '../../cocos/gi/light-probe/receivers/receiver-visibility';
import { BufferAsset } from '../../cocos/asset/assets/buffer-asset';
import JsonAsset from '../../cocos/asset/assets/json-asset';
import { Vec3 } from '../../cocos/core';
import { PointLight } from '../../cocos/3d/lights/point-light-component';
import { GeometryProbeVolume } from '../../cocos/gi/light-probe/geometry-probe-volume';
import { NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import { ProbeLightSources } from '../../cocos/gi/light-probe/runtime/light-sources';
import { Node } from '../../cocos/scene-graph/node';
import { Scene } from '../../cocos/scene-graph/scene';
import { deserialize, Details } from '../../cocos/serialization/deserialize';
import { instantiate } from '../../cocos/serialization/instantiate';

test('legacy and new scene references resolve to the real model file and survive instantiation', () => {
    for (const asset of [new JsonAsset(), new BufferAsset()]) {
        const ref = { __uuid__: 'fixture-model', __expectedType__: asset instanceof BufferAsset ? 'cc.BufferAsset' : 'cc.JsonAsset' };
        const details = new Details();
        const node = deserialize([
            { __type__: 'cc.Node', _components: [{ __id__: 1 }] },
            {
                __type__: 'cc.NeuralProbeVolume', node: { __id__: 0 }, modelAsset: ref,
                // Creator serializes both keys while formerlySerializedAs is present.
                ...(asset instanceof BufferAsset ? { modelFile: ref } : {}),
            },
        ], details) as Node;
        expect(details.uuidPropList).toEqual(['modelFile']);
        details.assignAssetsBy(() => asset);
        const copy = instantiate(node);
        for (const target of [node, copy]) expect(target.getComponent(NeuralProbeVolume)!.modelFile).toBe(asset);
        copy.destroy();
        node.destroy();
    }
});

test('new probes match HDR exposure while old scene and prefab data preserve their authored light units', () => {
    for (const setting of [undefined, false, true]) {
        const data = {
            __type__: 'cc.NeuralProbeVolume',
            indirectIntensity: 7.5,
            ...(setting === undefined ? {} : { matchSceneExposure: setting }),
        };
        const node = deserialize([
            { __type__: 'cc.Node', _components: [{ __id__: 1 }] },
            { ...data, node: { __id__: 0 } },
        ], undefined, undefined) as Node;
        const volume = node.getComponent(NeuralProbeVolume)!;
        const expected = setting ?? false;
        expect(volume.matchSceneExposure).toBe(expected);
        expect(volume.automaticProbeExposure).toBe(false);
        expect(volume.indirectIntensity).toBe(7.5);
        const copy = instantiate(node);
        expect(copy.getComponent(NeuralProbeVolume)!.matchSceneExposure).toBe(expected);
        volume.matchSceneExposure = !expected;
        expect(volume.matchSceneExposure).toBe(!expected);
        expect(copy.getComponent(NeuralProbeVolume)!.matchSceneExposure).toBe(expected);
        copy.destroy();
        node.destroy();
    }
});

test.each([undefined, false, true])('legacy geometry selection %s survives scene load and prefab instantiation', (guided) => {
    const node = deserialize([
        { __type__: 'cc.Node', _components: [{ __id__: 1 }] },
        {
            __type__: 'cc.NeuralProbeVolume', node: { __id__: 0 },
            ...(guided === undefined ? {} : { geometryGuidedIndirect: guided }),
        },
    ], undefined, undefined) as Node;
    const copy = instantiate(node);
    try {
        for (const target of [node, copy]) {
            expect(target.getComponent(NeuralProbeVolume)!.geometryGuidedIndirect).toBe(guided === true);
        }
    } finally {
        copy.destroy();
        node.destroy();
    }
});

test('the exposure convention survives prefab instantiation for both solvers', () => {
    for (const type of ['cc.GeometryProbeVolume', 'cc.NeuralProbeVolume']) {
        for (const automatic of [true, false, undefined]) {
            const node = deserialize([
                { __type__: 'cc.Node', _components: [{ __id__: 1 }] },
                {
                    __type__: type, node: { __id__: 0 }, matchSceneExposure: true,
                    ...(automatic === undefined ? {} : { automaticProbeExposure: automatic }),
                },
            ], undefined, undefined) as Node;
            const copy = instantiate(node);
            for (const target of [node, copy]) {
                const volume = target.getComponent(type) as GeometryProbeVolume | NeuralProbeVolume;
                expect(volume.automaticProbeExposure).toBe(automatic === true);
                expect(volume.indirectIntensity).toBe(1);
            }
            copy.destroy();
            node.destroy();
        }
    }
});

test('common probe bounds preserve saved endpoints, ignore invalid edits and keep the original references', () => {
    const scene = new Scene('lighting');
    scene._load();
    const root = new Node('Volume');
    scene.addChild(root);
    const geometry = root.addComponent(GeometryProbeVolume);
    const neural = root.addComponent(NeuralProbeVolume);
    try {
        expect(neural.modelProbeOcclusion).toBe(true);
        expect(neural.geometryGuidedIndirect).toBe(false);
        for (const volume of [geometry, neural]) {
            const { minPosition, maxPosition } = volume;
            volume.boundsCenter = new Vec3(1, 2, 3);
            volume.boundsSize = new Vec3(4, 6, 8);
            volume.boundsSize = new Vec3(1, 0, 3);
            volume.boundsCenter = new Vec3(1, Infinity, 3);
            expect(volume.minPosition).toBe(minPosition);
            expect(volume.maxPosition).toBe(maxPosition);
            expect(volume.automaticProbeExposure).toBe(true);
            expect(volume.indirectIntensity).toBe(1);
            expect(minPosition).toEqual(new Vec3(-1, -1, -1));
            expect(maxPosition).toEqual(new Vec3(3, 5, 7));
        }
    } finally {
        scene.destroy();
    }
});

test('probe discovery handles explicit, duplicate, detached and newly spawned lights in all modes', () => {
    const scene = new Scene('lighting');
    scene._load();
    const lights = new ProbeLightSources();
    const scan = jest.spyOn(scene, 'getComponentsInChildren');
    const now = jest.spyOn(performance, 'now').mockReturnValue(100);
    try {
        const node = new Node('Lamp');
        scene.addChild(node);
        const point = node.addComponent(PointLight);
        expect(lights.collect(scene, [point, null, point])).toEqual([point]);
        expect(lights.collect(scene, [], point)).toEqual([point]);
        expect(scan).not.toHaveBeenCalled();
        expect(lights.collect(scene, [])).toEqual([point]);
        node.destroy();
        Object.defineProperty(node, 'scene', { value: null });
        expect(lights.collect(scene, [])).toEqual([]);
        expect(scan).toHaveBeenCalledTimes(1);
        const other = new Node('Replacement');
        scene.addChild(other);
        const replacement = other.addComponent(PointLight);
        now.mockReturnValue(351);
        expect(lights.collect(scene, [])).toEqual([replacement]);
        expect(scan).toHaveBeenCalledTimes(2);
    } finally {
        now.mockRestore();
        scan.mockRestore();
        scene.destroy();
    }
});

test('depth-only probe visibility ignores triangle cache data and still rejects blocked samples', async () => {
    const asset = new BufferAsset();
    const available = jest.spyOn(asset, 'validate').mockReturnValue(true);
    const client = { decodeReceiverVisibilityCache: jest.fn() };
    const visibility = { resolution: 1, maxDistance: 8, depths: new Uint16Array([32768]) };
    const query = await prepareReceiverVisibility([new Vec3()], { visibility }, client, asset, () => true);
    expect(available).not.toHaveBeenCalled();
    expect(client.decodeReceiverVisibilityCache).not.toHaveBeenCalled();
    expect(query!(0, new Vec3(0, 0, 2))).toBe(true);
    expect(query!(0, new Vec3(0, 0, 6))).toBe(false);
    asset.destroy();
});

test('volume bounce budgets preserve legacy recipes and separate alternate training data', () => {
    const geometry = new GeometryProbeVolume();
    const neural = new NeuralProbeVolume();
    expect(geometry.maximumBounces).toBe(3);
    expect(neural.maximumBounces).toBe(3);
    const defaults = neural.getTrainingRecipes();
    expect(defaults.omni).not.toHaveProperty('maximumBounces');
    for (const count of [1, 2, 4]) {
        neural.maximumBounces = count;
        for (const recipe of Object.values(neural.getTrainingRecipes())) expect(recipe.maximumBounces).toBe(count);
    }
    neural.maximumBounces = 3;
    expect(neural.getTrainingRecipes()).toEqual(defaults);
});
