import { MeshRenderer } from '../../cocos/3d/framework/mesh-renderer';
import { PointLight } from '../../cocos/3d/lights/point-light-component';
import { SpotLight } from '../../cocos/3d/lights/spot-light-component';
import { createMesh } from '../../cocos/3d/misc/create-mesh';
import type { Material } from '../../cocos/asset/assets/material';
import { Color, Vec3, Vec4 } from '../../cocos/core';
import { director } from '../../cocos/game/director';
import { createNeuralProbeController } from '../../cocos/gi/light-probe/neural/controller';
import type { NeuralProbeController } from '../../cocos/gi/light-probe/neural/controller';
import { createDynamicProbeBounce } from '../../cocos/gi/light-probe/neural/dynamic-bounce';
import {
    captureProbeCalibration, meterProbeExposure, ProbeExposure, ProbeLightBatch, sampleLight,
} from '../../cocos/gi/light-probe/runtime/light-sources';
import type { ProbeLight } from '../../cocos/gi/light-probe/runtime/light-sources';
import type { ProbeBounds } from '../../cocos/gi/light-probe/runtime/types';
import { NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import { SH } from '../../cocos/gi/light-probe/sh';
import { sphere } from '../../cocos/primitive';
import { Camera, CameraUsage } from '../../cocos/render-scene/scene/camera';
import { getPipelineSceneData } from '../../cocos/rendering/pipeline-scene-data-utils';
import { Node, Scene } from '../../cocos/scene-graph';
import { MobilityMode } from '../../cocos/scene-graph/node-enum';

const handles = new Map([['albedo', 1], ['albedoScaleAndCutoff', 2], ['pbrParams', 3]]);
const metal = {
    effectAsset: { name: 'builtin-standard' },
    passes: [{
        blendState: { targets: [{ blend: false }] },
        defines: {},
        getHandle: (property: string): number => handles.get(property) ?? 0,
        getUniform: (handle: number, out: Vec4): Vec4 => (handle === 3 ? out.set(1, 0.24, 1, 1) : out.set(1, 0.7, 0.4, 1)),
    }],
} as unknown as Material;

function createFixture (): { scene: Scene; ball: Node; lamp: Node; cleanup: () => void } {
    const scene = new Scene('Dynamic bounce fixture');
    director.runSceneImmediate(scene);
    const ball = new Node('Ball');
    scene.addChild(ball);
    ball.mobility = MobilityMode.Movable;
    const renderer = ball.addComponent(MeshRenderer);
    const mesh = createMesh(sphere(0.7));
    renderer.mesh = mesh;
    jest.spyOn(renderer, 'getRenderMaterial').mockReturnValue(metal);
    const lamp = new Node('Lamp');
    scene.addChild(lamp);
    const cleanup = (): void => {
        director.runSceneImmediate(new Scene('Cleanup'));
        mesh.destroy();
    };
    return { scene, ball, lamp, cleanup };
}

test('moving an opaque standard Movable reflector replaces only its local support and clears old contributions', () => {
    const { scene, ball, lamp, cleanup } = createFixture();
    try {
        const light = lamp.addComponent(PointLight);
        light.range = 30;
        light.luminousFlux = 10000;
        lamp.setPosition(3, 0, 3);
        const bounce = createDynamicProbeBounce([[2, 0, 0], [2, 0, 7], [5, 0, 5], [30, 0, 0], [31, 0, 0], [32, 0, 0], [33, 0, 0], [34, 0, 0]]);
        expect(bounce.update(scene, [light], 1)).toEqual([0]);
        expect(bounce.stats.activeProbes).toBe(1);
        const sh = Array.from({ length: 9 }, (_, i) => new Vec3(...bounce.coefficients.subarray(i * 3, i * 3 + 3)));
        const normalTowardBall = new Vec3(-1, 0, 0);
        const normalAwayFromBall = new Vec3(1, 0, 0);
        expect(SH.evaluate(normalTowardBall, sh).x).toBeGreaterThan(SH.evaluate(normalAwayFromBall, sh).x);

        expect(bounce.update(scene, [light], 1)).toEqual([]);
        expect(bounce.stats.testedProbes).toBe(0);
        ball.setRotationFromEuler(45, 37, 0);
        expect(bounce.update(scene, [light], 1)).toEqual([]);
        ball.setPosition(0, 0, 7);
        expect(new Set(bounce.update(scene, [light], 1))).toEqual(new Set([0, 1]));
        expect(bounce.stats.activeProbes).toBe(1);
        expect(bounce.stats.testedProbes).toBe(1);
        expect(bounce.coefficients[0]).toBe(0);
        expect(bounce.coefficients[27]).toBeGreaterThan(0);
        expect(bounce.coefficients.subarray(54).every((value) => value === 0)).toBe(true);

        ball.mobility = MobilityMode.Static;
        expect(bounce.update(scene, [light], 1)).toEqual([1]);
        expect(bounce.stats.activeProbes).toBe(0);
        expect(bounce.coefficients.every((value) => value === 0)).toBe(true);
    } finally {
        cleanup();
    }
});

test('reflector reacts to spot direction and clearing leaves no residual coefficients', () => {
    const { scene, lamp, cleanup } = createFixture();
    try {
        const light = lamp.addComponent(SpotLight);
        light.range = 12;
        light.spotAngle = 65;
        light.luminousFlux = 10000;
        lamp.setPosition(3, 0, 0);
        lamp.lookAt(new Vec3(4, 0, 0));
        const bounce = createDynamicProbeBounce([[2, 0, 0]]);
        expect(bounce.update(scene, [light], 1)).toEqual([]);
        expect(bounce.stats.activeProbes).toBe(0);

        lamp.lookAt(Vec3.ZERO);
        expect(bounce.update(scene, [light], 1)).toEqual([0]);
        expect(bounce.coefficients[0]).toBeGreaterThan(0);
        expect(bounce.clear()).toEqual([0]);
        expect(bounce.coefficients.every((value) => value === 0)).toBe(true);
    } finally {
        cleanup();
    }
});

test('a moving spotlight fades off a Movable reflector with the static geometry cone profile', () => {
    const { scene, lamp, cleanup } = createFixture();
    try {
        const light = lamp.addComponent(SpotLight);
        light.range = 12;
        light.spotAngle = 2 * Math.acos(0.8) * 180 / Math.PI;
        light.angleAttenuationStrength = 0.36;
        light.luminousFlux = 10000;
        lamp.setPosition(3, 0, 0);
        const bounce = createDynamicProbeBounce([[2, 0, 0]]);
        // Keep the reflection patch and distance fixed. Only the beam rotates.
        const sample = (cosine: number): number => {
            lamp.lookAt(new Vec3(3 - cosine, 0, Math.sqrt(1 - cosine * cosine)));
            bounce.update(scene, [light], 1);
            return bounce.coefficients[0];
        };
        const peak = sample(1);
        expect(peak).toBeGreaterThan(0);
        // Halfway in cosine space, the static falloff is (1 / (1 + strength))².
        expect(sample(0.9) / peak).toBeCloseTo(1 / (1.36 ** 2), 5);
        expect(sample(0.8001) / peak).toBeLessThan(0.00001);
        expect(sample(0.7999)).toBe(0);
        light.angleAttenuationStrength = 0;
        expect(sample(0.9) / peak).toBeCloseTo(1, 5);
        light.angleAttenuationStrength = 1;
        expect(sample(0.9) / peak).toBeCloseTo(0.25, 5);
    } finally {
        cleanup();
    }
});

test('probe input follows the authored lamp while its direct contribution is hidden', () => {
    const { scene, lamp, cleanup } = createFixture();
    try {
        const volumeNode = new Node('Light probes');
        scene.addChild(volumeNode);
        const volume = volumeNode.addComponent(NeuralProbeVolume);
        volume.autoTrain = false;
        const point = lamp.addComponent(PointLight);
        point.luminousFlux = 100;
        point.range = 30;
        point.visibility = 0;
        volume.lights = [point];
        const editorPreview = volume as unknown as {
            _controller: NeuralProbeController;
            repaintSceneView(): void;
            watchEditorPreviewLights(): void;
        };
        editorPreview._controller = createNeuralProbeController(volume);
        const repaint = jest.spyOn(editorPreview, 'repaintSceneView').mockImplementation(() => {});
        editorPreview.watchEditorPreviewLights();
        const bounds = volume.getLightDomain();
        const full = sampleLight(point, bounds, volume.getLightIndirectScale(point));
        expect(full!.input).toEqual([0, 0, 0]);

        volume.lightIndirectScales = [0.4];
        lamp.setPosition(3, 0, 0);
        expect(repaint).toHaveBeenCalled();
        const scaled = sampleLight(point, bounds, volume.getLightIndirectScale(point));
        expect(scaled!.input).toEqual([3, 0, 0]);
        expect(scaled!.tint[0]).toBeCloseTo(full!.tint[0] * 0.4);
        expect(point.luminousFlux).toBe(100);

        lamp.setPosition(3, 0, 3);
        const bounce = createDynamicProbeBounce([[2, 0, 0], [2, 0, 7], [5, 0, 5], [30, 0, 0], [31, 0, 0], [32, 0, 0], [33, 0, 0], [34, 0, 0]]);
        expect(bounce.update(scene, [point], 1, (light) => volume.getLightIndirectScale(light))).toEqual([0]);
        volume.lightIndirectScales[0] = 0;
        expect(bounce.update(scene, [point], 1, (light) => volume.getLightIndirectScale(light))).toEqual([0]);
        expect(bounce.coefficients.every((value) => value === 0)).toBe(true);
    } finally {
        cleanup();
    }
});

test('automatic HDR metering follows material and camera, never the light pose or visibility', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const previousHDR = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const point = lamp.addComponent(PointLight);
        // Stay above the weak-light knee for the three-bounce highlight test.
        point.luminousFlux = 1000000;
        point.range = 60;
        const bounds: ProbeBounds = { min: [-20, -6, -6], max: [20, 6, 6] };
        const read = (rho?: number): number | undefined => meterProbeExposure(scene, point, bounds, rho);
        const initial = read()!;
        expect(initial).toBeGreaterThan(1);
        expect(read(0)).toBe(initial);
        expect(read(0.75)!).toBeLessThan(initial);
        // A white enclosure preserves energy on each of the three reference bounces.
        const bright = read(1)!;
        const surface = 2 * (40 * 12 + 40 * 12 + 12 * 12);
        const singleBounce = 0.18 * Math.PI / (point.luminousFlux / surface * Camera.standardExposureValue * 0.08);
        expect(bright).toBeLessThanOrEqual(singleBounce / 3);
        expect(bright).toBeGreaterThan(singleBounce * 0.32);
        expect(read(NaN)).toBe(initial);
        lamp.setPosition(19, -4, 3);
        point.visibility = 0;
        expect(read()).toBe(initial);
        const camera = { enabled: true, cameraUsage: CameraUsage.GAME, exposure: Camera.standardExposureValue * 32 };
        const target = { renderScene: { cameras: [camera] } } as unknown as Scene;
        expect(meterProbeExposure(target, point, bounds)!).toBeLessThan(initial);
        point.luminousFlux = 0;
        expect(read()).toBeUndefined();
        point.luminousFlux = 1e-10;
        expect(read()!).toBeCloseTo(2 ** 14 / 0.08);
        expect(read(1)!).toBeCloseTo(2 ** 14 * 0.18 * 0.18 / (3 * 0.08));
        point.enabled = false;
        expect(read()).toBeUndefined();
        pipeline.isHDR = false;
        expect(read()).toBe(1);
    } finally {
        pipeline.isHDR = previousHDR;
        cleanup();
    }
});

test('shadow headroom needs measured dark surfaces and leaves bright fields and authored gains alone', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const hdr = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const light = lamp.addComponent(PointLight);
        light.range = 60;
        const bounds: ProbeBounds = { min: [-40, -8, -8], max: [40, 8, 8] };
        const gain = (rho?: number, intensity = 1): number => meterProbeExposure(scene, light, bounds, rho, undefined, undefined, intensity)!;
        light.luminousFlux = 50000;
        const base = gain();
        expect(gain(0.04)).toBeGreaterThan(base);
        expect(gain(0.04)).toBeLessThan(4 * base);
        expect(gain(0.04, 4)).toBe(base);
        expect(gain(0.5)).toBe(gain(0.5, 4));
        expect(gain(NaN)).toBe(base);
        let last = 0;
        for (let ev = -8; ev < 16; ev += 0.125) {
            light.luminousFlux = 50000 * 2 ** ev;
            const energy = gain(0.04) * light.luminousFlux;
            expect(energy).toBeGreaterThanOrEqual(last);
            last = energy;
        }
        expect(gain(0.04)).toBe(gain());
    } finally {
        pipeline.isHDR = hdr;
        cleanup();
    }
});

test('legacy HDR recovery is independent of the first visible frame, dimmer, and solver rebuilds', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const hdr = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const light = lamp.addComponent(PointLight);
        light.luminousFlux = 75000;
        light.range = 55;
        const bounds: ProbeBounds = { min: [-48, -11, -10], max: [48, 11, 10] };
        const volume = {
            node: lamp,
            automaticProbeExposure: false,
            matchSceneExposure: true,
            lights: [light],
            indirectIntensity: 38.5,
            getLightIndirectScale: (): number => 1,
        };
        const read = (source: ProbeLight, scale: number): ReturnType<typeof sampleLight> => sampleLight(
            source,
            bounds,
            volume.indirectIntensity * scale,
            true,
            true,
        );
        const create = (paired = false): ProbeLightBatch => new ProbeLightBatch(
            paired ? { ...volume, automaticProbeExposure: true } : volume,
            () => bounds,
            read,
            0.04,
            volume,
        );
        const tint = (batch: ProbeLightBatch): number => {
            batch.sync([light]);
            return batch.sample(light, 0)?.tint[0] ?? 0;
        };
        light.enabled = false;
        captureProbeCalibration(volume);
        const field = create();
        expect(tint(field)).toBe(0);
        light.enabled = true;
        const target = sampleLight(light, bounds, meterProbeExposure(scene, light, bounds, 0.04)!, true, true)!;
        expect(tint(field)).toBeCloseTo(target.tint[0], 6);
        light.luminousFlux *= 100;
        const paired = create(true);
        expect(tint(paired)).toBeCloseTo(tint(field), 6);
        light.luminousFlux /= 100;
        expect(tint(paired)).toBeCloseTo(target.tint[0], 6);
        volume.indirectIntensity = 0;
        expect(tint(field)).toBe(0);
        volume.indirectIntensity = 19.25;
        expect(tint(create())).toBeCloseTo(target.tint[0] / 2, 6);
        const camera = { enabled: true, cameraUsage: CameraUsage.GAME, exposure: Camera.standardExposureValue };
        const view = { renderScene: { cameras: [camera] } } as unknown as Scene;
        const metered = new ProbeExposure(view, bounds, 0.04, captureProbeCalibration(volume));
        const sample = (): number => metered.sync([light], read, volume)[0]!.tint[0];
        const baseline = sample();
        expect(baseline).toBeGreaterThan(read(light, 1)!.tint[0]);
        camera.exposure *= 1024;
        expect(sample()).toBe(read(light, 1)!.tint[0]);
        camera.enabled = false;
        expect(sample()).toBe(baseline);
        for (const authored of [100, 240]) {
            volume.indirectIntensity = authored;
            captureProbeCalibration(volume);
            volume.indirectIntensity = 12;
            expect(tint(create(true))).toBe(read(light, 1)!.tint[0]);
        }
        light.luminousFlux = 2e8;
        captureProbeCalibration(volume);
        expect(tint(create())).toBe(read(light, 1)!.tint[0]);
    } finally {
        pipeline.isHDR = hdr;
        cleanup();
    }
});

function meter (field: ProbeExposure, lights: ProbeLight[], scales: number[] = []): ReturnType<ProbeExposure['sync']> {
    const bounds: ProbeBounds = { min: [-12, 0, -12], max: [12, 6, 12] };
    return field.sync(lights, (light, scale) => sampleLight(light, bounds, scale, true, true), {
        getLightIndirectScale: (light) => scales[lights.indexOf(light)] ?? 1,
    });
}

test('a probe batch meters each lamp once, invalidates rejected lamps and respects legacy exposure settings', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const previousHDR = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const light = lamp.addComponent(PointLight);
        light.luminousFlux = 100000;
        light.range = 15;
        const volume = { node: lamp, automaticProbeExposure: true, matchSceneExposure: true, getLightIndirectScale: jest.fn(() => 0.25) };
        const bounds: ProbeBounds = { min: [-12, 0, -12], max: [12, 6, 12] };
        const read = jest.fn((source: ProbeLight, scale: number) => sampleLight(source, bounds, scale));
        const getBounds = jest.fn((): ProbeBounds | null => bounds);
        const batch = new ProbeLightBatch(volume, getBounds, read);
        batch.sync([]);
        expect(getBounds).not.toHaveBeenCalled();
        batch.sync([light]);
        const raw = sampleLight(light, bounds, 0.25)!;
        expect(batch.sample(light, 0)!.tint[0]).toBeCloseTo(raw.tint[0] * meterProbeExposure(scene, light, bounds)!);
        expect(read).toHaveBeenCalledTimes(1);
        read.mockReturnValueOnce(null);
        batch.sync([light]);
        expect(batch.sample(light, 0)).toBeNull();
        expect(batch.exposure!.scale(light)).toBe(0);
        expect(volume.getLightIndirectScale).toHaveBeenCalledTimes(2);
        batch.sync([light]);
        expect(batch.exposure!.scale(light)).toBeGreaterThan(1);
        batch.sync([]);
        expect(batch.exposure!.scale(light)).toBe(0);
        expect(getBounds).toHaveBeenCalledTimes(1);
        volume.matchSceneExposure = false;
        batch.sync([light]);
        expect(batch.exposure).toBeUndefined();
        expect(batch.sample(light, 0)).toEqual(raw);
        volume.matchSceneExposure = true;
        getBounds.mockReturnValueOnce(null);
        batch.sync([light]);
        batch.sync([light]);
        expect(batch.exposure).toBeNull();
        expect(getBounds).toHaveBeenCalledTimes(2);
        expect(batch.sample(light, 0)).toEqual(raw);
        pipeline.isHDR = false;
        batch.sync([light]);
        expect(batch.exposure).toBeUndefined();
        pipeline.isHDR = true;
        batch.sync([light]);
        expect(batch.exposure!.scale(light)).toBeGreaterThan(1);
    } finally {
        pipeline.isHDR = previousHDR;
        cleanup();
    }
});

test('probe exposure keeps lamp types independent and never locks in an inactive or zero-output light', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const previousHDR = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const point = lamp.addComponent(PointLight);
        const torch = new Node('Switchable spotlight');
        scene.addChild(torch);
        const spot = torch.addComponent(SpotLight);
        const second = torch.addComponent(PointLight);
        point.luminousFlux = 100000;
        point.range = second.range = 15;
        spot.luminousFlux = 3000000;
        spot.range = 20;
        spot.size = 0.9;
        spot.spotAngle = 50;
        const bounds: ProbeBounds = { min: [-12, 0, -12], max: [12, 6, 12] };
        const field = new ProbeExposure(scene, bounds);
        const lamps = [point, spot, second];
        spot.enabled = false;
        second.luminousFlux = 0;
        meter(field, lamps);
        expect(field.scale(spot)).toBe(0);
        expect(field.scale(second)).toBe(0);
        const pointFirst = field.scale(point);
        expect(pointFirst).toBeGreaterThan(1);
        expect(pointFirst).toBe(meterProbeExposure(scene, point, bounds));
        spot.enabled = true;
        meter(field, lamps);
        const spotSecond = field.scale(spot);
        expect(spotSecond).toBeLessThan(pointFirst);
        expect(spotSecond).toBeGreaterThan(1);
        expect(field.scale(point)).toBe(pointFirst);
        second.luminousFlux = point.luminousFlux * 4;
        meter(field, lamps);
        const recalibrated = field.scale(point);
        expect(recalibrated).toBeLessThan(pointFirst);
        expect(field.scale(second)).toBe(recalibrated);
        const reversed = new ProbeExposure(scene, bounds);
        meter(reversed, lamps.slice().reverse());
        expect(reversed.scale(spot)).toBe(spotSecond);
        expect(reversed.scale(point)).toBe(recalibrated);
        point.enabled = false;
        expect(sampleLight(point, bounds, field.scale(point), true, true)).toBeNull();
        point.luminousFlux *= 0.5;
        point.enabled = true;
        spot.luminousFlux *= 10;
        meter(field, lamps);
        expect(field.scale(spot)).toBeLessThan(spotSecond);
        const fresh = new ProbeExposure(scene, bounds);
        meter(fresh, lamps);
        expect(field.scale(spot)).toBe(fresh.scale(spot));
        expect(field.scale(point)).toBe(fresh.scale(point));
        expect(field.scale(second)).toBe(field.scale(point));
        spot.baked = true;
        expect(meterProbeExposure(scene, spot, bounds)).toBeUndefined();
        expect(sampleLight(spot, bounds, field.scale(spot), true, true)).toBeNull();
    } finally {
        pipeline.isHDR = previousHDR;
        cleanup();
    }
});

test.each(['point', 'spot'])('%s lights use only the current field and preserve relative power within the batch', (kind) => {
    const { scene, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const previousHDR = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const bounds: ProbeBounds = { min: [-12, 0, -12], max: [12, 6, 12] };
        const create = (flux: number): PointLight | SpotLight => {
            const node = new Node('Lamp');
            scene.addChild(node);
            const light = kind === 'spot' ? node.addComponent(SpotLight) : node.addComponent(PointLight);
            light.range = 15;
            light.luminousFlux = flux;
            return light;
        };
        const weak = create(150000);
        const strong = create(1500000);
        const disabled = create(150000000);
        disabled.enabled = false;
        const baked = create(150000000);
        baked.baked = true;
        const lamps = [disabled, weak, baked, strong];
        const field = new ProbeExposure(scene, bounds);
        meter(field, lamps);
        const tint = (lamp: PointLight | SpotLight): number => sampleLight(lamp, bounds, field.scale(lamp), true, true)!.tint[0];
        const dim = tint(weak);
        expect(tint(strong) / dim).toBeCloseTo(10, 5);
        const weakOnly = meterProbeExposure(scene, weak, bounds)!;
        expect(field.scale(weak)).toBeLessThan(weakOnly);
        const expected = field.scale(weak);
        for (const first of [weak, strong]) {
            const later = first === weak ? strong : weak;
            const sequential = new ProbeExposure(scene, bounds);
            later.enabled = false;
            meter(sequential, lamps);
            expect(sequential.scale(first)).toBe(meterProbeExposure(scene, first, bounds));
            later.enabled = true;
            meter(sequential, [later, first]);
            // Reading the old light first must not observe its cached higher gain.
            expect(sequential.scale(first)).toBe(expected);
            expect(sequential.scale(later)).toBe(expected);
        }
        strong.enabled = false;
        meter(field, lamps);
        expect(field.scale(weak)).toBe(weakOnly);
        expect(field.scale(strong)).toBe(0);
        strong.enabled = true;
        strong.luminousFlux *= 0.5;
        meter(field, lamps);
        expect(tint(strong) / tint(weak)).toBeCloseTo(5, 5);
        const half = field.scale(weak);
        meter(field, [weak]);
        expect(field.scale(weak)).toBe(weakOnly);
        expect(field.scale(strong)).toBe(0);
        meter(field, lamps);
        expect(field.scale(weak)).toBe(half);
        strong.luminousFlux *= 2;
        meter(field, lamps);
        expect(field.scale(weak)).toBe(expected);
        expect(tint(weak)).toBe(dim);
        // The same attached light can disappear from the effective set in several ways.
        meter(field, [weak, strong], [1, 0]);
        expect(field.scale(weak)).toBe(weakOnly);
        strong.color = new Color(0, 0, 0);
        meter(field, lamps);
        expect(field.scale(weak)).toBe(weakOnly);
        strong.color = new Color(255, 255, 255);
        strong.range = 0;
        meter(field, lamps);
        expect(field.scale(weak)).toBe(weakOnly);
        strong.range = 15;
        strong.baked = true;
        meter(field, lamps);
        expect(field.scale(weak)).toBe(weakOnly);
        strong.baked = false;
        let last = 0;
        const values: number[] = [];
        for (const fraction of [0, 0.01, 0.05, 0.1, 0.2, 0.5, 1]) {
            strong.luminousFlux = weak.luminousFlux * 10 * fraction;
            const samples = meter(field, [weak, strong]);
            const total = samples[0]!.tint[0] + (samples[1]?.tint[0] ?? 0);
            expect(total).toBeGreaterThanOrEqual(last - 1e-8);
            last = total;
            values.push(total);
        }
        for (const fraction of [1, 0.5, 0.2, 0.1, 0.05, 0.01, 0]) {
            strong.luminousFlux = weak.luminousFlux * 10 * fraction;
            const samples = meter(field, [strong, weak]);
            expect(samples[1]!.tint[0] + (samples[0]?.tint[0] ?? 0)).toBeCloseTo(values.pop()!, 8);
        }
        expect(field.scale(weak)).toBe(weakOnly);
        const single = meter(field, [weak])[0]!.tint[0];
        expect(meter(field, [weak], [0.25])[0]!.tint[0]).toBeCloseTo(single * 0.25, 6);
    } finally {
        pipeline.isHDR = previousHDR;
        cleanup();
    }
});

test('a lamp rejected by the current model cannot affect the exposure or secondary receivers', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const previousHDR = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const weak = lamp.addComponent(PointLight);
        const moving = new Node('Strong');
        scene.addChild(moving);
        const strong = moving.addComponent(PointLight);
        weak.range = strong.range = 15;
        weak.luminousFlux = 150000;
        strong.luminousFlux = 1500000;
        const bounds: ProbeBounds = { min: [-12, 0, -12], max: [12, 6, 12] };
        const field = new ProbeExposure(scene, bounds);
        const sample = (): number => field.sync([weak, strong],
            (light, scale) => sampleLight(light, bounds, scale, false, true),
            { getLightIndirectScale: () => 1 })[0]!.tint[0];
        moving.setPosition(20, 1, 0);
        const initial = sample();
        expect(field.scale(strong)).toBe(0);
        moving.setPosition(1, 1, 0);
        expect(sample()).toBeLessThan(initial);
        expect(field.scale(strong)).toBeGreaterThan(0);
        moving.setPosition(20, 1, 0);
        expect(sample()).toBe(initial);
        expect(field.scale(strong)).toBe(0);
    } finally {
        pipeline.isHDR = previousHDR;
        cleanup();
    }
});

test('a tighter spotlight gets more highlight headroom without rescaling other lights', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const previousHDR = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const spot = lamp.addComponent(SpotLight);
        spot.luminousFlux = 3000000;
        spot.range = 20;
        spot.size = 0.9;
        spot.spotAngle = 80;
        const bounds: ProbeBounds = { min: [-12, 0, -12], max: [12, 6, 12] };
        const field = new ProbeExposure(scene, bounds);
        meter(field, [spot]);
        const wide = field.scale(spot);
        const wideTint = sampleLight(spot, bounds, wide, true, true)!.tint[0];
        spot.spotAngle = 30;
        const zoomed = new ProbeExposure(scene, bounds);
        meter(zoomed, [spot]);
        const narrow = zoomed.scale(spot);
        expect(narrow).toBeLessThan(wide);
        const narrowTint = sampleLight(spot, bounds, narrow, true, true)!.tint[0];
        expect(narrowTint / wideTint).toBeCloseTo(1, 2);
        meter(field, [spot]);
        expect(field.scale(spot)).toBe(narrow);
        spot.spotAngle = 80;
        meter(field, [spot]);
        expect(field.scale(spot)).toBe(wide);
        spot.range = 8;
        spot.size = 0.45;
        meter(field, [spot]);
        expect(field.scale(spot)).toBe(meterProbeExposure(scene, spot, bounds));
        const camera = { enabled: true, cameraUsage: CameraUsage.GAME, exposure: Camera.standardExposureValue };
        const target = { renderScene: { cameras: [camera] } } as unknown as Scene;
        const exposure = new ProbeExposure(target, bounds);
        meter(exposure, [spot]);
        const original = exposure.scale(spot);
        camera.exposure *= 8;
        meter(exposure, [spot]);
        expect(exposure.scale(spot)).toBeLessThan(original);
        camera.enabled = false;
        meter(exposure, [spot]);
        expect(exposure.scale(spot)).toBe(original);
    } finally {
        pipeline.isHDR = previousHDR;
        cleanup();
    }
});

test('scene exposure matching scales HDR probe tint and dynamic bounce while preserving legacy and LDR tint', () => {
    const { scene, lamp, cleanup } = createFixture();
    const pipeline = getPipelineSceneData();
    const previousHDR = pipeline.isHDR;
    try {
        pipeline.isHDR = true;
        const volumeNode = new Node('Light probes');
        scene.addChild(volumeNode);
        const volume = volumeNode.addComponent(NeuralProbeVolume);
        volume.autoTrain = false;
        volume.indirectIntensity = 2;
        volume.lightIndirectScales = [0.4];
        const point = lamp.addComponent(PointLight);
        point.luminousFlux = 10000;
        point.range = 30;
        point.color = new Color(255, 180, 95);
        lamp.setPosition(3, 0, 3);
        volume.lights = [point];
        const bounds = volume.getLightDomain();
        const intensity = volume.indirectIntensity * volume.getLightIndirectScale(point);
        const legacy = sampleLight(point, bounds, intensity, true);
        expect(volume.matchSceneExposure).toBe(true);
        // Existing assets with explicit legacy exposure keep the original shading.
        volume.matchSceneExposure = false;
        expect(volume.getLightIndirectTint(point)).toEqual(legacy!.tint);
        expect(legacy?.input).toEqual([3, 0, 3]);
        expect(legacy?.tint[0]).toBe(point.luminousFlux * (0.08 / (4 * Math.PI)) * intensity);

        const bounce = createDynamicProbeBounce([[2, 0, 0]]);
        const lightScale = volume.getLightIndirectScale.bind(volume);
        expect(bounce.update(scene, [point], volume.indirectIntensity, lightScale)).toEqual([0]);
        const legacyBounce = bounce.coefficients.slice();
        expect(legacyBounce[0]).toBeGreaterThan(0);

        volume.matchSceneExposure = true;
        const normalized = sampleLight(point, bounds, intensity, true, volume.matchSceneExposure);
        const expected = legacy!.tint.map((channel) => channel * Camera.standardExposureValue);
        expect(normalized).toEqual({ ...legacy, tint: expected });
        expect(volume.getLightIndirectTint(point)).toEqual(expected);
        point.enabled = false;
        expect(volume.getLightIndirectTint(point)).toBeNull();
        point.enabled = true;
        point.baked = true;
        expect(volume.getLightIndirectTint(point)).toBeNull();
        point.baked = false;
        expect(bounce.update(scene, [point], volume.indirectIntensity, lightScale, volume.matchSceneExposure)).toEqual([0]);
        expect(bounce.coefficients[0]).toBeGreaterThan(0);
        expect(bounce.coefficients[0] / legacyBounce[0]).toBeCloseTo(Camera.standardExposureValue, 10);

        pipeline.isHDR = false;
        const legacyLDR = sampleLight(point, bounds, intensity, true);
        expect(legacyLDR?.tint[0]).toBe(point.luminousFlux * (0.08 / (4 * Math.PI)) * intensity);
        expect(sampleLight(point, bounds, intensity, true, volume.matchSceneExposure)).toEqual(legacyLDR);
        expect(volume.getLightIndirectTint(point)).toEqual(legacyLDR!.tint);
    } finally {
        pipeline.isHDR = previousHDR;
        cleanup();
    }
});
