import { Mesh } from '../../cocos/3d/assets/mesh';
import { MeshRenderer } from '../../cocos/3d/framework/mesh-renderer';
import type { Material } from '../../cocos/asset/assets/material';
import { PixelFormat } from '../../cocos/asset/assets/asset-enum';
import { Texture2D } from '../../cocos/asset/assets/texture-2d';
import { Vec3, Vec4, sys } from '../../cocos/core';
import { API, Attribute, AttributeName, CullMode, Device, deviceManager, Format, PrimitiveMode } from '../../cocos/gfx';
import { prepareGeometryPointShadowField, capturePointShadowScene } from '../../cocos/rendering/shadow/point/point-shadow-field';
import * as webWorker from '../../cocos/misc/worker';
import { createPointShadowSolver } from '../../cocos/rendering/shadow/point/point-shadow';
import * as worker from '../../cocos/gi/light-probe/runtime/probe-worker';
import { Scene } from '../../cocos/scene-graph/scene';
import { captureNeuralScene, getEditorTrainingInputRevision } from '../../cocos/gi/light-probe/neural-scene';
import type { ProbeBounds } from '../../cocos/gi/light-probe/runtime/types';
import { Node } from '../../cocos/scene-graph/node';
import { MobilityMode } from '../../cocos/scene-graph/node-enum';

const lightDomain: ProbeBounds = { min: [-3, -3, -3], max: [3, 3, 3] };

function makeCaptureFixture (unaligned: boolean, triangleCount: number) {
    const root = new Node('Root');
    const node = new Node('Surface');
    root.addChild(node);
    node.mobility = MobilityMode.Static;
    node.setPosition(0.1, 0.6, 0.9);
    node.setScale(-2, 1, 1);

    const components = unaligned ? 4 : 3;
    const padBytes = unaligned ? 1 : 4;
    const stride = padBytes + components * 4;
    const vertexOffset = 4;
    const verticesLength = stride * 3;
    const indexOffset = vertexOffset + verticesLength;
    const data = new Uint8Array(indexOffset + triangleCount * 3);
    const view = new DataView(data.buffer);
    const vertices = [[0.35, 0.06, 0.5], [1.1, 0.06, 0.5], [0.35, 2.4, 0.5]];
    for (const [vertex, position] of vertices.entries()) {
        for (const [channel, value] of position.entries()) {
            view.setFloat32(vertexOffset + vertex * stride + padBytes + channel * 4, value, sys.isLittleEndian);
        }
    }
    for (let first = indexOffset; first < data.length; first += 3) data.set([2, 1, 0], first);
    const mesh = new Mesh();
    mesh.reset({
        data,
        struct: {
            vertexBundles: [{
                view: { offset: vertexOffset, length: verticesLength, count: 3, stride },
                attributes: [
                    new Attribute(AttributeName.ATTR_COLOR, unaligned ? Format.R8UI : Format.RGBA8),
                    new Attribute(AttributeName.ATTR_POSITION, unaligned ? Format.RGBA32F : Format.RGB32F),
                ],
            }],
            primitives: [{
                primitiveMode: PrimitiveMode.TRIANGLE_LIST,
                vertexBundelIndices: [0],
                indexView: { offset: indexOffset, length: triangleCount * 3, count: triangleCount * 3, stride: 1 },
            }],
        },
    });
    const renderer = node.addComponent(MeshRenderer);
    renderer.bakeSettings.bakeToLightProbe = true;
    jest.spyOn(renderer, 'enabledInHierarchy', 'get').mockReturnValue(true);
    jest.spyOn(renderer, 'mesh', 'get').mockReturnValue(mesh);
    const cullMode = unaligned ? CullMode.NONE : CullMode.FRONT;
    const handles = new Map([['albedo', 1], ['albedoScaleAndCutoff', 2], ['pbrParams', 3]]);
    const material = {
        effectAsset: { name: 'builtin-standard' },
        passes: [{
            depthStencilState: { depthTest: true, depthWrite: true },
            blendState: { targets: [{ blend: false }] },
            rasterizerState: { cullMode },
            defines: {},
            getHandle: (property: string): number => handles.get(property) ?? 0,
            getUniform: (handle: number, out: Vec4): Vec4 => (handle === 3 ? out.set(1, 0.5, 0.5, 0) : out.set(0.5, 1, 0.25, 1)),
        }],
    } as unknown as Material;
    jest.spyOn(renderer, 'getRenderMaterial').mockReturnValue(material);
    return { root, node, mesh, renderer, components, cullMode };
}

afterEach(() => {
    jest.restoreAllMocks();
});

test.each([false, true])('sliced capture matches decoded positions with unaligned layout %s', async (unaligned) => {
    const triangleCount = 513;
    const { root, node, mesh, components, cullMode } = makeCaptureFixture(unaligned, triangleCount);
    try {
        const attribute = mesh.readAttribute(0, AttributeName.ATTR_POSITION)!;
        const expected = new Float32Array(triangleCount * 9);
        const order = cullMode === CullMode.FRONT ? [2, 1, 0] : [2, 0, 1];
        const vertex = new Vec3();
        const triangle = order.flatMap((index) => {
            const offset = index * components;
            Vec3.transformAffine(vertex, vertex.set(attribute[offset], attribute[offset + 1], attribute[offset + 2]), node.worldMatrix);
            return [vertex.x, vertex.y, vertex.z];
        });
        for (let offset = 0; offset < expected.length; offset += 9) expected.set(triangle, offset);
        // Force budget expirations to cover the sliced path even on a fast test host.
        let time = 0;
        jest.spyOn(performance, 'now').mockImplementation(() => { time += 5; return time; });
        const interrupted = jest.fn().mockReturnValue(false);
        const { snapshot, diagnostics } = await captureNeuralScene(root, lightDomain, interrupted);
        expect(interrupted.mock.calls.length).toBeGreaterThan(2);
        expect(diagnostics.sourceTriangles).toBe(triangleCount);
        expect(diagnostics.degenerateTriangles).toBe(0);
        expect(snapshot.positions).toEqual(expected);
        expect(snapshot.diffuseReflectance).toBeCloseTo(0.125 * 0.2126 + 0.5 * 0.7152 + 0.03125 * 0.0722);
        expect(snapshot.albedos).toEqual(Float32Array.from({ length: triangleCount * 3 }, (_, i) => [0.125, 0.5, 0.03125][i % 3]));
        expect(snapshot.twoSided).toEqual(new Uint8Array(triangleCount).fill(unaligned ? 1 : 0));
        expect(snapshot.lightDomain).toEqual(lightDomain);
    } finally {
        root.destroy();
        mesh.destroy();
    }
});

test('capture checks for cancellation between geometry batches', async () => {
    const { root, mesh } = makeCaptureFixture(false, 1024);
    try {
        const indices = jest.spyOn(mesh, 'readIndices');
        const clock = jest.spyOn(performance, 'now').mockReturnValue(5);
        clock.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(0);
        let stop = false;
        setTimeout(() => { stop = true; }, 0);
        const capture = captureNeuralScene(root, lightDomain, () => stop);
        expect(indices).toHaveBeenCalledTimes(1);
        await expect(capture).rejects.toThrow('Static scene capture was cancelled.');
    } finally {
        root.destroy();
        mesh.destroy();
    }
});

test('a custom first pass can opt into Standard-compatible transport independently of receiving SH', async () => {
    const { root, mesh, renderer } = makeCaptureFixture(false, 1);
    try {
        const original = renderer.getRenderMaterial(0)!;
        const baseline = await captureNeuralScene(root, lightDomain, () => false);
        const pass = original.passes[0];
        const custom = {
            effectAsset: { name: 'custom-lighting' },
            passes: [{ ...pass, defines: { USE_NEURAL_PROBE_TRAINING: true } }],
        } as unknown as Material;
        jest.mocked(renderer.getRenderMaterial).mockReturnValue(custom);
        const result = await captureNeuralScene(root, lightDomain, () => false);
        expect(result.diagnostics.sourceTriangles).toBe(1);
        expect(result.snapshot).toEqual(baseline.snapshot);
        custom.passes[0].defines.USE_ALPHA_TEST = true;
        const cutout = await captureNeuralScene(root, lightDomain, () => false);
        expect(cutout.diagnostics.sourceTriangles).toBe(0);
        custom.passes[0].defines.USE_ALPHA_TEST = false;
        jest.spyOn(custom.passes[0], 'getHandle').mockReturnValue(0);
        const incomplete = await captureNeuralScene(root, lightDomain, () => false);
        expect(incomplete.diagnostics.sourceTriangles).toBe(0);
    } finally {
        root.destroy();
        mesh.destroy();
    }
});

test('capture an unconditional custom albedo sampler, respecting disabled maps and texture replacements', async () => {
    const { root, mesh, renderer } = makeCaptureFixture(false, 1);
    const texture = new Texture2D();
    try {
        const pass = renderer.getRenderMaterial(0)!.passes[0];
        const image = { data: new Uint8Array([255, 0, 0, 255]), format: PixelFormat.RGBA8888, width: 1, height: 1 };
        Object.defineProperty(texture, 'image', { get: () => image });
        const defines = { USE_NEURAL_PROBE_TRAINING: true } as Record<string, boolean>;
        const custom = {
            effectAsset: { name: 'custom-lit' },
            passes: [{ ...pass, defines, getHandle: (key: string) => (key === 'albedoMap' ? 4 : pass.getHandle(key)) }],
            getProperty: (key: string) => (key === 'albedoMap' ? texture : null),
        } as unknown as Material;
        jest.mocked(renderer.getRenderMaterial).mockReturnValue(custom);
        const capture = async (): Promise<number[]> => Array.from((await captureNeuralScene(root, lightDomain, () => false)).snapshot.albedos);
        const revision = getEditorTrainingInputRevision(root);
        expect(await capture()).toEqual([0.125, 0, 0]);
        image.data = new Uint8Array([0, 255, 0, 255]);
        expect(getEditorTrainingInputRevision(root)).not.toBe(revision);
        expect(await capture()).toEqual([0, 0.5, 0]);
        defines.USE_ALBEDO_MAP = false;
        expect(await capture()).toEqual([0.125, 0.5, 0.03125]);
        delete defines.USE_ALBEDO_MAP;
        defines.USE_NEURAL_PROBE_TRAINING = false;
        jest.mocked(renderer.getRenderMaterial).mockReturnValue({ ...custom, effectAsset: { name: 'builtin-standard' } } as unknown as Material);
        expect(await capture()).toEqual([0.125, 0.5, 0.03125]);
    } finally {
        texture.destroy();
        root.destroy();
        mesh.destroy();
    }
});

test('receiver occlusion captures an opaque custom effect while preserving the training material filter', async () => {
    const { root, mesh, renderer } = makeCaptureFixture(false, 1);
    try {
        const pass = {
            depthStencilState: { depthTest: true, depthWrite: true },
            blendState: { targets: [{ blend: false }] },
            rasterizerState: { cullMode: CullMode.BACK },
            defines: { USE_ALPHA_TEST: false },
        };
        const custom = { effectAsset: { name: 'custom-probe-receiver' }, passes: [pass] } as unknown as Material;
        jest.mocked(renderer.getRenderMaterial).mockReturnValue(custom);
        const training = await captureNeuralScene(root, lightDomain, () => false);
        expect(training.diagnostics.sourceTriangles).toBe(0);

        const occlusion = await captureNeuralScene(root, lightDomain, () => false, { occlusionOnly: true });
        expect(occlusion.diagnostics.sourceTriangles).toBe(1);
        expect(occlusion.snapshot.diffuseReflectance).toBeUndefined();
        expect(occlusion.snapshot.albedos).toEqual(new Float32Array(3));

        pass.defines.USE_ALPHA_TEST = true;
        const cutout = await captureNeuralScene(root, lightDomain, () => false, { occlusionOnly: true });
        expect(cutout.diagnostics.sourceTriangles).toBe(0);
    } finally {
        root.destroy();
        mesh.destroy();
    }
});

test.each([[true, true], [true, false], [false, true], [false, false]])(
    'decouple GI capture (bake %s) from independent point shadows (cast %s)', async (bake, cast) => {
        jest.spyOn(worker, 'supportsGeometryProbeWorker').mockReturnValue(true);
        jest.spyOn(deviceManager, 'gfxDevice', 'get').mockReturnValue({ gfxAPI: API.WEBGL2 } as Device);
        const { root, mesh, renderer } = makeCaptureFixture(false, 1);
        const scene = new Scene('Caster');
        scene.addChild(root);
        Object.defineProperty(root, 'scene', { value: scene });
        try {
            renderer.bakeSettings.bakeToLightProbe = bake;
            renderer.shadowCastingModeForInspector = cast;
            const field = await prepareGeometryPointShadowField(scene, root, { min: new Vec3(-3, -3, -3), max: new Vec3(3, 3, 3) }, () => false);
            field?.dispose();
            expect(!!field).toBe(cast);
            for (const occlusionOnly of [false, true]) {
                const result = await captureNeuralScene(root, lightDomain, () => false, { occlusionOnly });
                expect(result.diagnostics.sourceTriangles).toBe(Number(bake));
            }
        } finally {
            scene.destroy();
            mesh.destroy();
        }
    },
);

test('point shadow layer ranges count only captured triangles and stay out of GI snapshots', async () => {
    const root = new Node('Shadow layers');
    const parts = [2, 1, 3, 1].map((n) => makeCaptureFixture(false, n));
    try {
        parts.forEach(({ renderer, node }, i) => {
            root.addChild(node);
            renderer.shadowCastingModeForInspector = i !== 1;
            node.layer = i === 3 ? 2 : 1;
            renderer.visibility = i === 3 ? 4 : 0;
        });
        const { snapshot } = await capturePointShadowScene(root, lightDomain, () => false);
        expect(snapshot).toHaveProperty('casterLayers', [5, 1, 0, 6, 2, 4]);
        const gi = await captureNeuralScene(root, lightDomain, () => false, { occlusionOnly: true });
        expect(gi.snapshot).not.toHaveProperty('casterLayers');
    } finally {
        root.destroy();
        parts.forEach((part) => { part.root.destroy(); part.mesh.destroy(); });
    }
});

test('custom opaque casters require no probe metadata or albedo uniforms and exclude transparent geometry', async () => {
    const { root, mesh, renderer, node } = makeCaptureFixture(false, 1);
    try {
        renderer.shadowCastingModeForInspector = true;
        const pass = {
            depthStencilState: { depthTest: true, depthWrite: true },
            blendState: { targets: [{ blend: false }] },
            rasterizerState: { cullMode: CullMode.BACK },
            defines: { USE_ALPHA_TEST: false },
        };
        const material = { effectAsset: { name: 'custom-opaque' }, passes: [pass] } as unknown as Material;
        jest.mocked(renderer.getRenderMaterial).mockReturnValue(material);
        const training = await captureNeuralScene(root, lightDomain, () => false);
        expect(training.diagnostics.sourceTriangles).toBe(0);
        const capture = async () => (await capturePointShadowScene(root, lightDomain, () => false)).snapshot;
        const opaque = await capture();
        expect(opaque.positions.length).toBe(9);
        expect(opaque.albedos).toEqual(new Float32Array(3));
        expect(opaque.diffuseReflectance).toBeUndefined();
        pass.defines.USE_ALPHA_TEST = true;
        expect((await capture()).positions.length).toBe(0);
        pass.defines.USE_ALPHA_TEST = false;
        pass.depthStencilState.depthWrite = false;
        expect((await capture()).positions.length).toBe(0);
        pass.depthStencilState.depthWrite = true;
        pass.blendState.targets[0].blend = true;
        expect((await capture()).positions.length).toBe(0);
        pass.blendState.targets[0].blend = false;
        node.mobility = MobilityMode.Movable;
        expect((await capture()).positions.length).toBe(0);
    } finally {
        root.destroy();
        mesh.destroy();
    }
});

test.each([true, false])('empty or cancelled point shadow capture starts no Worker (cancel %s)', async (cancel) => {
    const open = jest.spyOn(webWorker, 'createWebWorkerFromSource');
    const onUpdated = jest.fn();
    const capture = jest.fn(async () => ({
        positions: new Float32Array(cancel ? 9 : 0), albedos: new Float32Array(), twoSided: new Uint8Array(), lightDomain,
    }));
    const solver = createPointShadowSolver(capture, onUpdated);
    expect(capture).not.toHaveBeenCalled();
    solver.setLight({ id: 'one', position: [1, 1, 1], range: 6 });
    if (cancel) solver.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(solver.available).toBe(false);
    expect(onUpdated).toHaveBeenCalledTimes(cancel ? 0 : 1);
    solver.dispose();
});

test('point shadow registration is opt-in and does not create duplicate subscriptions', () => {
    const { PointLight } = jest.requireActual('../../cocos/3d/lights/point-light-component');
    const previous = PointLight.trackShadow;
    const light = new PointLight();
    Object.defineProperty(light, 'enabledInHierarchy', { value: true });
    const dispose = jest.fn();
    const track = jest.fn(() => dispose);
    PointLight.trackShadow = track;
    try {
        expect(light.shadowEnabled).toBe(false);
        expect(track).not.toHaveBeenCalled();
        light.shadowEnabled = true;
        light.shadowEnabled = true;
        expect(track).toHaveBeenCalledTimes(1);
        light.shadowEnabled = false;
        light.shadowEnabled = false;
        expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
        PointLight.trackShadow = previous;
    }
});
