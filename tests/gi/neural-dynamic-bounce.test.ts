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
import { sampleLight } from '../../cocos/gi/light-probe/neural/light-sources';
import { NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import { SH } from '../../cocos/gi/light-probe/sh';
import { sphere } from '../../cocos/primitive';
import { Camera } from '../../cocos/render-scene/scene/camera';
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
