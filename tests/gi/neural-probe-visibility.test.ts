import { SpotLight as SpotLightComponent } from '../../cocos/3d/lights/spot-light-component';
import { Vec3, Vec4 } from '../../cocos/core';
import { Director, director } from '../../cocos/game/director';
import { LightProbes, LightProbesData } from '../../cocos/gi/light-probe/light-probe';
import { createExactProbeVisibility } from '../../cocos/gi/visibility/exact-probe-visibility';
import { PointShadowSolver } from '../../cocos/rendering/shadow/point/point-shadow';
import { findPointShadow, publishPointShadow } from '../../cocos/rendering/shadow/point/receiver';
import { createProbeDepthVisibility } from '../../cocos/gi/visibility/probe-visibility';
import { API } from '../../cocos/gfx';
import type { Device } from '../../cocos/gfx';
import { Model } from '../../cocos/render-scene/scene/model';
import { SpotLight } from '../../cocos/render-scene/scene/spot-light';
import type { SubModel } from '../../cocos/render-scene/scene/submodel';
import { SetLightUBO } from '../../cocos/rendering/custom/define';
import { UBOForwardLightEnum, UBOSHEnum } from '../../cocos/rendering/define';
import { getPipelineSceneData } from '../../cocos/rendering/pipeline-scene-data-utils';
import { Node } from '../../cocos/scene-graph/node';
import { MobilityMode } from '../../cocos/scene-graph/node-enum';
import { Scene } from '../../cocos/scene-graph/scene';
import { LightProbeInfo } from '../../cocos/scene-graph/scene-globals';

function createField (): LightProbesData {
    const data = new LightProbesData();
    const positions = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(positions);
    data.updateTetrahedrons();
    const coefficients = new Float32Array(positions.length * 27);
    for (const [i, position] of positions.entries()) {
        coefficients.set([position.x, position.y, position.z], i * 27);
    }
    data.setRuntimeCoefficients(coefficients);
    return data;
}

test('spot lights pack the runtime probe flag independently of soft edge and angle attenuation', () => {
    const scene = new Scene('probe-spot-test');
    const light = new SpotLight();
    const node = new Node('spot');
    scene.addChild(node);
    director.runSceneImmediate(scene);
    light.node = node;
    light.angleAttenuationStrength = 0.25;
    const buffer = new Float32Array(UBOForwardLightEnum.COUNT);
    const offset = UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET;
    const read = (): number[] => {
        SetLightUBO(light, false, 1, null, buffer, 0, buffer.length);
        return Array.from(buffer.subarray(offset, offset + 4));
    };
    expect(read()).toEqual([1, 0, 0, 0.25]);
    const info = scene.globals.lightProbeInfo;
    info.setNeuralProbeField({
        data: createField(), owner: light, id: 'spot', priority: 0, min: new Vec3(), max: new Vec3(4, 4, 4),
        usesLight: (candidate) => candidate === light,
    });
    expect(read()).toEqual([1, 0, 0, 0.25]);
    light.usesProbeLighting = true;
    light.artisticSoftEdge = 0;
    expect(read()).toEqual([0, 1, 0, 0.25]);
    light.artisticSoftEdge = 0.75;
    expect(read()).toEqual([0.75, 1, 0, 0.25]);
    info.clearNeuralProbeField(light);
    expect(read()).toEqual([0.75, 1, 0, 0.25]);
    light.usesProbeLighting = false;
    expect(read()).toEqual([0.75, 0, 0, 0.25]);
});

test('renormalizes the visible vertices and keeps their selection across updates to SH', () => {
    const data = createField();
    const center = new Vec3(1, 1, 1);
    const weights = new Vec4();
    const tetrahedron = data.getInterpolationWeights(center, -1, weights);
    const coefficients: Vec3[] = [];
    expect(data.getInterpolationSHCoefficients(tetrahedron, weights, coefficients)).toBe(true);
    expect(coefficients[0]).toEqual(new Vec3(1, 1, 1));

    const query = jest.fn((index: number) => index !== 1);
    data.setRuntimeVisibility(query);
    const visibilityRevision = data.runtimeVisibilityRevision;
    const sample = data.getVisibleRuntimeProbeWeights(center, tetrahedron, weights);
    expect(sample?.indices.length).toBe(3);
    expect(sample?.indices).not.toContain(1);
    expect(sample?.weights.reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);
    expect(data.getVisibleRuntimeSHCoefficients(sample, coefficients)).toBe(true);
    expect(coefficients[0].x).toBe(0);
    expect(coefficients[0].y).toBeCloseTo(4 / 3);

    data.setRuntimeCoefficients(new Float32Array(4 * 27).fill(2));
    expect(data.runtimeVisibilityRevision).toBe(visibilityRevision);
    expect(data.getVisibleRuntimeSHCoefficients(sample, coefficients)).toBe(true);
    expect(coefficients[0].x).toBeCloseTo(2);
    expect(query).toHaveBeenCalledTimes(4);
});

test('falls back to the nearest visible probe or skips the contribution when none is reachable', () => {
    const data = createField();
    const nearBlockedVertex = new Vec3(4, 0, 0);
    const weights = new Vec4();
    const tetrahedron = data.getInterpolationWeights(nearBlockedVertex, -1, weights);

    data.setRuntimeVisibility((index) => index !== 1);
    const sample = data.getVisibleRuntimeProbeWeights(nearBlockedVertex, tetrahedron, weights);
    expect(sample).toEqual({ indices: [0], weights: [1] });

    const revision = data.revision;
    data.setRuntimeVisibility(() => false);
    expect(data.revision).toBeGreaterThan(revision);
    expect(data.getVisibleRuntimeProbeWeights(nearBlockedVertex, tetrahedron, weights)).toBeNull();
    expect(data.getVisibleRuntimeSHCoefficients(null, [])).toBe(false);

    data.updateProbes([new Vec3()]);
    expect(data.hasRuntimeVisibility).toBe(false);
    expect(data.hasRuntimeCoefficients).toBe(false);
});

test('decodes octahedral blocker distance on both hemispheres and rejects malformed tiles', () => {
    const positions = [new Vec3(5, 0, 0)];
    const depths = new Uint16Array(16).fill(65535);
    depths[2 * 4 + 3] = Math.round(3 * 65535 / 20); // +X
    depths[3 * 4 + 3] = Math.round(2 * 65535 / 20); // -Z
    const visible = createProbeDepthVisibility(positions, { resolution: 4, maxDistance: 20, depths });

    expect(visible(0, new Vec3(8.01, 0, 0))).toBe(true);
    expect(visible(0, new Vec3(8.1, 0, 0))).toBe(false);
    expect(visible(0, new Vec3(5, 0, -2.05))).toBe(false);
    expect(visible(0, new Vec3(5, 0, 15))).toBe(true);
    expect(visible(0, new Vec3(-11, 0, 0))).toBe(true);
    expect(visible(0, new Vec3(5, 0, 21))).toBe(false);
    expect(visible(1, new Vec3())).toBe(false);
    expect(() => createProbeDepthVisibility(positions, { resolution: 3, maxDistance: 20, depths })).toThrow(RangeError);
});

class StationaryReceiver extends Model {
    public readonly coefficients = new Float32Array(UBOSHEnum.COUNT);

    constructor (node: Node) {
        super();
        this.node = node;
        this.allowNeuralProbe = true;
        this._localSHData = this.coefficients;
        this.createBoundingShape(new Vec3(0.9, 0.9, 0.9), new Vec3(1.1, 1.1, 1.1));
    }
}

test('model sampling reacts to mobility changes at an unchanged receiver center', () => {
    const scene = new Scene('visibility-test');
    const node = new Node('receiver');
    scene.addChild(node);
    director.runSceneImmediate(scene);
    const model = new StationaryReceiver(node);
    const data = createField();
    scene.globals.lightProbeInfo.setNeuralProbeField({
        data, owner: model, id: 'test', priority: 0, min: new Vec3(), max: new Vec3(4, 4, 4),
    });
    const query = jest.fn((index: number) => index !== 1);
    data.setRuntimeMovableVisibility(query);

    model.updateSHUBOs();
    const constantRed = UBOSHEnum.SH_LINEAR_CONST_R_OFFSET + 3;
    expect(model.coefficients[constantRed]).toBeGreaterThan(0);
    expect(query).not.toHaveBeenCalled();

    // Clearing all SH buffers must also invalidate the stationary receiver's last sample.
    model.clearSHUBOs();
    expect(model.coefficients[constantRed]).toBe(0);
    model.updateSHUBOs();
    expect(model.coefficients[constantRed]).toBeGreaterThan(0);
    expect(model.getActiveNeuralProbeOwner()).toBe('test');

    node.mobility = MobilityMode.Movable;
    model.updateSHUBOs();
    expect(model.coefficients[constantRed]).toBe(0);
    expect(query).toHaveBeenCalledTimes(4);
    model.updateSHUBOs();
    expect(query).toHaveBeenCalledTimes(4);

    node.mobility = MobilityMode.Static;
    model.updateSHUBOs();
    expect(model.coefficients[constantRed]).toBeGreaterThan(0);
    expect(query).toHaveBeenCalledTimes(4);
    const useProbeSpot = (): boolean => !!model.getMacroPatches(0)?.some(({ name }) => name === 'CC_USE_PROBE_SPOT_LIGHTING');
    expect(useProbeSpot()).toBe(false);
    data.setRuntimeCoefficients(null);
    model.updateSHUBOs();
    expect(useProbeSpot()).toBe(false);
    scene.globals.lightProbeInfo.clearNeuralProbeField(model);
    model.updateSHUBOs();
    expect(useProbeSpot()).toBe(false);
});

test('a queued WeChat plane contributes no center SH before its occlusion data is complete', () => {
    class ReceiverModel extends Model {
        public readonly coefficients = new Float32Array(UBOSHEnum.COUNT);

        constructor (node: Node) {
            super();
            this.node = node;
            this.allowNeuralProbe = true;
            this._localSHData = this.coefficients;
            this._device = { gfxAPI: API.WEBGL2 } as Device;
            this._subModels.push({
                subMesh: { subMeshIdx: 0, mesh: { readAttribute: () => new Float32Array([0, 1, 0]) } },
            } as unknown as SubModel);
            this.createBoundingShape(new Vec3(0, 1, 0), new Vec3(2, 1, 2));
        }

        public onMacroPatchesStateChanged (): void {}
        protected _updateAttributesAndBinding (): void {}
    }

    const flags = jest.requireMock('internal:constants');
    const previous = { MINIGAME: flags.MINIGAME, WECHAT: flags.WECHAT };
    Object.assign(flags, { MINIGAME: true, WECHAT: true });
    const scene = new Scene('visibility-pending-test');
    const node = new Node('receiver');
    node.mobility = MobilityMode.Static;
    scene.addChild(node);
    director.runSceneImmediate(scene);
    const model = new ReceiverModel(node);
    const data = createField();
    scene.globals.lightProbeInfo.setNeuralProbeField({
        data, owner: model, id: 'test', priority: 0, min: new Vec3(), max: new Vec3(4, 4, 4),
    });
    let time = 0;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => ++time);
    try {
        model.updateSHUBOs();
        const red = UBOSHEnum.SH_LINEAR_CONST_R_OFFSET + 3;
        expect(model.coefficients[red]).toBeGreaterThan(0);
        const visibility = jest.fn(() => false);
        data.setRuntimeMovableVisibility(visibility);
        model.updateSHUBOs();
        expect(visibility).not.toHaveBeenCalled();
        expect(model.coefficients.every((value) => value === 0)).toBe(true);
        director.emit(Director.EVENT_AFTER_DRAW);
        model.updateSHUBOs();
        expect(model.coefficients.every((value) => value === 0)).toBe(true);
        expect(model.getMacroPatches(0)?.some(({ name }) => name === 'CC_USE_NEURAL_SURFACE_SH')).toBe(false);
        // A collapsed transform has no receiving plane. A completed preparation
        // with no result resumes the usual center SH and does not enqueue again.
        node.setScale(1, 0, 1);
        model.updateSHUBOs();
        director.emit(Director.EVENT_AFTER_DRAW);
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeGreaterThan(0);
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeGreaterThan(0);
        data.setRuntimeMovableVisibility(null);
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeGreaterThan(0);
    } finally {
        model.detachFromScene();
        clock.mockRestore();
        Object.assign(flags, previous);
    }
});

test('starts point shadow tracing immediately and coalesces motion while a trace is pending', async () => {
    let finish!: (depth: Uint16Array) => void;
    const trace = jest.fn(() => new Promise<Uint16Array>((resolve) => { finish = resolve; }));
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const updated = jest.fn();
    const shadow = new PointShadowSolver(trace, updated, jest.fn());
    try {
        const move = (x: number): void => shadow.setLight({ id: 'moving', range: 10, position: [x, 0, 0], visibility: 3 });
        move(0);
        expect(trace).toHaveBeenCalledTimes(1);
        move(1);
        move(2);
        expect(trace).toHaveBeenCalledTimes(1);
        clock.mockReturnValue(50);
        finish(new Uint16Array(4096));
        await Promise.resolve();
        expect(trace).toHaveBeenLastCalledWith([2, 0, 0], 10, 64, 3);
        // The first result was already outside the shader fade distance.
        expect(updated).not.toHaveBeenCalled();
        finish(new Uint16Array(4096));
        await Promise.resolve();
        expect(shadow.pose?.position).toEqual([2, 0, 0]);
        clock.mockReturnValue(100);
        move(3);
        shadow.setLight(null);
        finish(new Uint16Array(4096));
        await Promise.resolve();
        expect(updated).toHaveBeenCalledTimes(2);
        expect(updated).toHaveBeenLastCalledWith(null, 0);
    } finally {
        shadow.dispose();
        clock.mockRestore();
    }
});

test('point shadow regions do not register indirect probes or change the spotlight path', async () => {
    const scene = new Scene('shadows');
    const info = scene.globals.lightProbeInfo;
    const indirect = createField();
    const solver = new PointShadowSolver(async () => new Uint16Array(4096), jest.fn(), jest.fn());
    const min = new Vec3();
    const max = new Vec3(4, 4, 4);
    const node = new Node('receiver');
    scene.addChild(node);
    const model = new StationaryReceiver(node);
    const center = model.worldBounds!.center;
    const entry = { bounds: { min, max }, solver, visibility: node.layer };
    solver.setLight({ id: 'moving', range: 10, position: [1, 1, 1] });
    await Promise.resolve();
    publishPointShadow(scene, entry, true);
    expect(info.hasRuntimeProbeVolumes).toBe(false);
    expect(findPointShadow(scene, model)).toBe(solver);
    center.x = 5;
    expect(findPointShadow(scene, model)).toBeUndefined();
    center.x = 1;
    info.setNeuralProbeField({ data: indirect, owner: indirect, id: 'indirect', priority: 2, min, max });
    expect(info.findNeuralProbeField(center)?.data).toBe(indirect);
    indirect.setRuntimeCoefficients(null);
    expect(info.findNeuralProbeField(center)).toBeNull();
    expect(findPointShadow(scene, model)).toBe(solver);
    publishPointShadow(scene, entry, false);
    expect(findPointShadow(scene, model)).toBeUndefined();
    solver.dispose();
    scene.destroy();
});

test('direct spotlight falloff is shared by probe and non-probe receivers, including outside bounds', () => {
    const scene = new Scene('direct-spot');
    const node = new Node('receiver');
    scene.addChild(node);
    director.runSceneImmediate(scene);
    const model = new StationaryReceiver(node);
    model.allowNeuralProbe = false;
    const info = scene.globals.lightProbeInfo;
    const pending = new LightProbesData();
    info.setNeuralProbeField({
        data: pending, owner: model, id: 'other', priority: 1, min: new Vec3(5, 5, 5), max: new Vec3(9, 9, 9),
    });
    const remote = new Node('remote spot');
    remote.setPosition(100, 0, 0);
    scene.addChild(remote);
    const component = remote.addComponent(SpotLightComponent);
    const other = node.addComponent(SpotLightComponent);
    const renderScene = scene.renderScene!;
    const enabled = (): boolean => {
        renderScene.update(1);
        model.updateSHUBOs();
        return !!model.getMacroPatches(0)?.some(({ name }) => name === 'CC_USE_PROBE_SPOT_LIGHTING');
    };
    expect(enabled()).toBe(false);
    expect(model.getActiveNeuralProbeOwner()).toBe('');
    expect(pending.hasRuntimeCoefficients).toBe(false);
    expect(component.useCalibratedAttenuation).toBe(false);
    component.useCalibratedAttenuation = true;
    expect(enabled()).toBe(true);
    expect(renderScene.spotLights.find((l) => component.ownsRenderLight(l))?.usesProbeLighting).toBe(true);
    expect(renderScene.spotLights.find((l) => other.ownsRenderLight(l))?.usesProbeLighting).toBe(false);
    info.clearNeuralProbeField(model);
    expect(enabled()).toBe(true);
    component.enabled = false;
    expect(enabled()).toBe(false);
    component.enabled = true;
    expect(enabled()).toBe(true);
    component.useCalibratedAttenuation = false;
    expect(enabled()).toBe(false);
});

test('receiver visibility blocks across a wall and preserves a grazing floor ray on the same side', () => {
    const positions = [new Vec3(1, 0.036, 0), new Vec3(-1, 0.036, 0)];
    const visible = createExactProbeVisibility(positions, {
        bounds: new Float32Array([
            -5, 0, -5, 5, 3, 5,
            -5, 0, -5, 5, 0, 5,
            0, 0, -1, 0, 3, 1,
        ]),
        links: new Int32Array([0, 4, 1, 2, 0, 2, -1, -1, 2, 4, -1, -1]),
        triangles: new Float32Array([
            -5, 0, -5, 10, 0, 0, 0, 0, 10,
            5, 0, 5, -10, 0, 0, 0, 0, -10,
            0, 0, -1, 0, 3, 0, 0, 0, 2,
            0, 3, 1, 0, -3, 0, 0, 0, -2,
        ]),
        surfaceBias: 0.02,
    });

    expect(visible(0, new Vec3(4, 0.035, 0))).toBe(true);
    expect(visible(0, new Vec3(-4, 0.035, 0))).toBe(false);
    expect(visible(1, new Vec3(4, 0.035, 0))).toBe(false);
    expect(visible(1, new Vec3(-4, 0.035, 0))).toBe(true);
    expect(visible(0, new Vec3(-1, 0.035, 3))).toBe(true);
    expect(visible(0, new Vec3(2, -1, 0))).toBe(false);
});

describe('stationary receivers using baked probes', () => {
    const red = UBOSHEnum.SH_LINEAR_CONST_R_OFFSET + 3;
    let previous: LightProbes;
    let probes: LightProbes;
    let model: StationaryReceiver;
    let info: LightProbeInfo;

    beforeEach(() => {
        const scene = new Scene('baked-probes');
        const node = new Node('receiver');
        scene.addChild(node);
        director.runSceneImmediate(scene);
        info = scene.globals.lightProbeInfo;
        model = new StationaryReceiver(node);
        model.useLightProbe = true;
        previous = getPipelineSceneData().lightProbes;
        probes = new LightProbes();
        getPipelineSceneData().lightProbes = probes;
    });

    afterEach(() => {
        getPipelineSceneData().lightProbes = previous;
    });

    function bakedField (value: number): LightProbesData {
        const data = createField();
        data.setRuntimeCoefficients(null);
        for (const probe of data.probes) probe.coefficients[0] = new Vec3(value, 0, 0);
        return data;
    }

    test.each([true, false])('leaving a volume restores the correct SH with baked data = %s', (hasBaked) => {
        probes.data = hasBaked ? bakedField(2) : null;
        info.setNeuralProbeField({
            data: createField(), owner: model, id: 'volume', priority: 0, min: new Vec3(), max: new Vec3(4, 4, 4),
        });
        model.updateSHUBOs();
        const initial = model.coefficients[red];
        expect(initial).toBeGreaterThan(0);
        expect(model.getActiveNeuralProbeOwner()).toBe('volume');
        info.clearNeuralProbeField(model);
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeCloseTo(hasBaked ? 2 * initial : 0);
        expect(model.coefficients[UBOSHEnum.COUNT - 1]).toBe(0);
        expect(model.getActiveNeuralProbeOwner()).toBe('');
    });

    test('disabling baked probes drops old SH before re-enabling in a scene with no data', () => {
        probes.data = bakedField(2);
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeGreaterThan(0);
        model.useLightProbe = false;
        expect(model.coefficients[red]).toBe(0);
        probes.data = null;
        model.useLightProbe = true;
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBe(0);
        probes.data = bakedField(3);
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeGreaterThan(0);
    });

    test('switching off baked probes leaves the active runtime field intact', () => {
        probes.data = bakedField(1);
        model.updateSHUBOs();
        info.setNeuralProbeField({
            data: createField(), owner: model, id: 'runtime', priority: 0, min: new Vec3(), max: new Vec3(4, 4, 4),
        });
        model.updateSHUBOs();
        const current = model.coefficients.slice();
        expect(current[red]).toBeGreaterThan(0);
        model.useLightProbe = false;
        expect(model.getActiveNeuralProbeOwner()).toBe('runtime');
        expect(model.coefficients).toEqual(current);
    });

    test('replacing baked data or updating coefficients refreshes SH without movement', () => {
        probes.data = bakedField(1);
        model.updateSHUBOs();
        const initial = model.coefficients[red];
        expect(initial).toBeGreaterThan(0);
        const replacement = bakedField(3);
        expect(replacement.revision).toBe(probes.data.revision);
        probes.data = replacement;
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeCloseTo(3 * initial);
        replacement.setRuntimeCoefficients(new Float32Array(4 * 27));
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBe(0);
        replacement.setRuntimeCoefficients(null);
        model.updateSHUBOs();
        expect(model.coefficients[red]).toBeCloseTo(3 * initial);
    });
});

test('releasing a shadow field clears every live binding before destroying the shared depth UBO', async () => {
    const scene = new Scene('release');
    director.runSceneImmediate(scene);
    const bound = new Map<number, object>();
    const local = {};
    const depth = {
        update: jest.fn(),
        destroy: jest.fn(() => expect(bound.get(17)).toBe(local)),
    };
    const device = { gfxAPI: API.WEBGPU, createBuffer: () => depth };
    const descriptorSet = {
        layout: { bindings: [{ binding: 17 }] },
        getBuffer: (binding: number) => bound.get(binding),
        bindBuffer: (binding: number, buffer: object) => bound.set(binding, buffer),
        update: jest.fn(),
    };
    const sub = { descriptorSet, onMacroPatchesStateChanged: jest.fn() };
    const node = new Node('dynamic receiver');
    scene.addChild(node);
    const model = new StationaryReceiver(node);
    Object.assign(model, { _device: device, _localBuffer: local, _subModels: [sub], _receiveShadow: true });
    const solver = new PointShadowSolver(async () => new Uint16Array(4096), jest.fn(), jest.fn());
    const entry = { solver, visibility: node.layer };
    solver.setLight({ id: 'moving', range: 10, position: [1, 1, 1] });
    await Promise.resolve();
    publishPointShadow(scene, entry, true);
    model.updateSHUBOs();
    expect(bound.get(17)).toBe(depth);
    expect(solver.beforeRelease.size).toBe(1);
    publishPointShadow(scene, entry, false);
    solver.dispose();
    // No model update or visible frame between light disposal and WebGPU descriptor processing.
    expect(bound.get(17)).toBe(local);
    expect(solver.beforeRelease.size).toBe(0);
    expect(depth.destroy).toHaveBeenCalledTimes(1);
    expect(model.getMacroPatches(0)?.some(({ name }) => name === 'CC_USE_NEURAL_POINT_SHADOW')).toBe(false);
});
