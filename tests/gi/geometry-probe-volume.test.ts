import { PointLight } from '../../cocos/3d/lights/point-light-component';
import { GeometryProbeController } from '../../cocos/gi/light-probe/geometry-probe-controller';
import { GeometryProbeVolume } from '../../cocos/gi/light-probe/geometry-probe-volume';
import { openProbeWorker, supportsGeometryProbeWorker } from '../../cocos/gi/light-probe/neural/probe-worker';
import type { NeuralSceneCapture } from '../../cocos/gi/light-probe/neural-scene';
import { Vec3 } from '../../cocos/core';
import type { IWorker } from '../../cocos/misc/worker';
import { Node } from '../../cocos/scene-graph/node';
import { Scene } from '../../cocos/scene-graph/scene';

jest.mock('../../cocos/gi/light-probe/neural/probe-worker', () => ({
    openProbeWorker: jest.fn(),
    supportsGeometryProbeWorker: jest.fn(),
}));
jest.mock('../../cocos/gi/light-probe/neural-scene', () => ({
    captureNeuralScene: (): Promise<NeuralSceneCapture> => Promise.resolve({
        snapshot: {
            positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            albedos: new Float32Array([0.6, 0.6, 0.6]),
            twoSided: new Uint8Array([0]),
            lightDomain: { min: [-5, -5, -5], max: [5, 5, 5] },
        },
        diagnostics: { sourceTriangles: 1 },
    } as NeuralSceneCapture),
}));
jest.mock('../../cocos/rendering/pipeline-scene-data-utils', () => ({
    getPipelineSceneData: (): { isHDR: boolean } => ({ isHDR: false }),
}));

const workerFactory = openProbeWorker as jest.MockedFunction<typeof openProbeWorker>;
const supported = supportsGeometryProbeWorker as jest.MockedFunction<typeof supportsGeometryProbeWorker>;
const positions = [-2, 2].flatMap((x) => [-2, 2].flatMap((y) => [-2, 2].map((z) => [x, y, z])));
const occluders = {
    bounds: new Float32Array([0, 0, 0, 1, 1, 0]),
    links: new Int32Array([0, 1, -1, -1]),
    triangles: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    surfaceBias: 0.001,
};

class FakeGeometryWorker implements IWorker {
    public terminated = false;
    public failEvaluation = false;
    private receive: ((data: any) => void) | null = null;

    public onMessage (listener: (message: any) => void): void { this.receive = listener; }
    public onError (): void { /* Tests return an explicit geometry error. */ }
    public terminate (): void { this.terminated = true; }

    public postMessage = jest.fn(({ type, id, poses, positions: custom, options }: any): void => {
        if (type === 'geometry-guide-init') {
            const { min, max } = options.placement;
            const selected = custom ?? positions.map((point) => point.map((value, i) => min[i] + (0.5 + value * 0.1) * (max[i] - min[i])));
            this.receive?.({ type: 'geometry-guide-ready', id, positions: selected, statistics: { probeCount: 8 }, occluders });
        } else if (type === 'geometry-guide-evaluate') {
            const values = poses.map(() => new Float32Array(8 * 27).fill(1));
            if (this.failEvaluation) this.receive?.({ type: 'geometry-guide-error', id, message: 'test failure' });
            else this.receive?.({ type: 'geometry-guide-result', id, values });
        } else throw new Error(`Unexpected geometry message ${type}`);
    });
}

function fixture () {
    const scene = new Scene('geometric probe scene');
    const volumeNode = new Node('volume');
    const lampNode = new Node('lamp');
    scene.addChild(volumeNode);
    scene.addChild(lampNode);
    Object.defineProperty(volumeNode, 'scene', { value: scene });
    Object.defineProperty(lampNode, 'scene', { value: scene });
    const volume = volumeNode.addComponent(GeometryProbeVolume);
    const lamp = lampNode.addComponent(PointLight);
    Object.defineProperty(volume, 'enabledInHierarchy', { value: true });
    Object.defineProperty(lamp, 'enabledInHierarchy', { get: () => lamp.enabled });
    volume.probeCount = 8;
    volume.lights = [lamp];
    return { scene, volume, lamp, lampNode };
}

async function settleUpdate (): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

let controller: GeometryProbeController | undefined;
let worker: FakeGeometryWorker;
beforeEach(() => {
    worker = new FakeGeometryWorker();
    supported.mockReturnValue(true);
    workerFactory.mockReturnValue(worker);
});
afterEach(() => {
    controller?.dispose();
    controller = undefined;
    jest.clearAllMocks();
});

test('publishes live geometry SH and only reevaluates when the lamp pose changes', async () => {
    const { scene, volume, lamp, lampNode } = fixture();
    controller = new GeometryProbeController(volume);
    await expect(controller.refresh()).resolves.toBe(true);
    expect(controller.state.phase).toBe('ready');
    expect(volume.runtimeProbeData?.hasRuntimeCoefficients).toBe(true);
    expect(scene.globals.lightProbeInfo.findNeuralProbeField(new Vec3())?.owner).toBe(volume);
    expect(worker.postMessage.mock.calls.map(([message]) => message.type)).toEqual(['geometry-guide-init', 'geometry-guide-evaluate']);
    expect(worker.postMessage.mock.calls[0][0]).toMatchObject({ positions: null, options: { spotRays: 48 } });
    expect(worker.postMessage.mock.calls[1][0].poses[0]).not.toHaveProperty('prediction');

    controller.update();
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    const field = volume.runtimeProbeData!;
    const weights = { indices: [0], weights: [1] };
    const before: Vec3[] = [];
    expect(field.getVisibleRuntimeSHCoefficients(weights, before)).toBe(true);
    volume.lightIndirectScales = [0.25];
    controller.update();
    const after: Vec3[] = [];
    expect(field.getVisibleRuntimeSHCoefficients(weights, after)).toBe(true);
    expect(after[0].x).toBeCloseTo(before[0].x * 0.25);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    const revision = field.revision;
    lampNode.setPosition(1, 0, 0);
    controller.update();
    await settleUpdate();
    expect(worker.postMessage).toHaveBeenCalledTimes(3);
    expect(worker.postMessage.mock.calls[2][0].poses[0].input).toEqual([1, 0, 0]);
    expect(volume.runtimeProbeData!.revision).toBeGreaterThan(revision);

    lamp.enabled = false;
    controller.update();
    expect(worker.postMessage).toHaveBeenCalledTimes(3);
    expect(scene.globals.lightProbeInfo.findNeuralProbeField(new Vec3())).toBeNull();
    expect(volume.runtimeProbeData?.hasRuntimeCoefficients).toBe(false);
});

test('authoring returns probe offsets without installing lighting or changing the serialized layout', async () => {
    const { volume } = fixture();
    expect(volume.editorPreview).toBe(0);
    const layout = await volume.generateLayout();
    expect(layout.map(({ x, y, z }) => [Math.round(x), Math.round(y), Math.round(z)])).toEqual(positions);
    expect(volume.layoutPositions).toEqual([]);
    expect(volume.runtimeProbeData).toBeNull();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.terminated).toBe(true);
});

test('unsupported platforms and Worker evaluation failure restore ordinary lighting', async () => {
    const { scene, volume, lampNode } = fixture();
    controller = new GeometryProbeController(volume);
    supported.mockReturnValue(false);
    await expect(controller.refresh()).resolves.toBe(false);
    expect(controller.state).toMatchObject({ phase: 'fallback' });
    expect(workerFactory).not.toHaveBeenCalled();
    supported.mockReturnValue(true);
    await expect(controller.refresh()).resolves.toBe(true);
    worker.failEvaluation = true;
    lampNode.setPosition(1, 0, 0);
    controller.update();
    await settleUpdate();
    expect(controller.state).toMatchObject({ phase: 'fallback', reason: expect.stringContaining('test failure') });
    expect(volume.runtimeProbeData).toBeNull();
    expect(scene.globals.lightProbeInfo.findNeuralProbeField(new Vec3())).toBeNull();
    expect(worker.terminated).toBe(true);
});


test('changing bounds regenerates a stale authored layout while preserving the original saved coordinates', async () => {
    const { volume } = fixture();
    const saved = positions.map(([x, y, z]) => new Vec3(x, y, z));
    volume.layoutPositions = saved;
    volume.minPosition.set(-1, -1, -1);
    volume.maxPosition.set(1, 1, 1);
    controller = new GeometryProbeController(volume);
    await expect(controller.refresh()).resolves.toBe(true);
    expect(controller.state).toMatchObject({ phase: 'ready', reason: expect.stringContaining('outside the volume') });
    expect(worker.postMessage.mock.calls[0][0].positions).toBeNull();
    expect(controller.getComputedLayout().every((point) => Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z)) < 1)).toBe(true);
    expect(volume.layoutPositions).toBe(saved);
});

test('a rejected Scene View edit preserves the last coherent geometry lighting', async () => {
    const { volume } = fixture();
    controller = new GeometryProbeController(volume, jest.fn());
    await expect(controller.refresh()).resolves.toBe(true);
    const previous = volume.runtimeProbeData;
    volume.minPosition.set(9, 9, 9);
    await expect(controller.refresh()).resolves.toBe(false);
    expect(volume.runtimeProbeData).toBe(previous);
    expect(controller.state).toMatchObject({ phase: 'ready', reason: expect.stringContaining('Previous lighting remains active') });
    expect(worker.terminated).toBe(false);
});

test('world-aligned bounds and saved layouts follow translation and absolute node scale', async () => {
    const { volume } = fixture();
    volume.node.setPosition(10, -2, 3);
    volume.node.setScale(-2, 3, 0.5);
    volume.node.setRotationFromEuler(0, 0, 90);
    const { bounds } = volume.getGeometryInputs();
    for (const [i, expected] of [0, -17, 0.5].entries()) expect(bounds.min[i]).toBeCloseTo(expected);
    for (const [i, expected] of [20, 13, 5.5].entries()) expect(bounds.max[i]).toBeCloseTo(expected);

    const generated = await volume.generateLayout();
    expect(generated).toHaveLength(positions.length);
    for (const [index, [x, y, z]] of positions.entries()) {
        expect(generated[index].x).toBeCloseTo(x);
        expect(generated[index].y).toBeCloseTo(y);
        expect(generated[index].z).toBeCloseTo(z);
    }

    volume.layoutPositions = generated;
    const saved = volume.getGeometryInputs();
    expect(saved.layoutStale).toBe(false);
    for (const [index, [x, y, z]] of positions.entries()) {
        const [worldX, worldY, worldZ] = saved.positions[index];
        expect(worldX).toBeCloseTo(10 + 2 * x);
        expect(worldY).toBeCloseTo(-2 + 3 * y);
        expect(worldZ).toBeCloseTo(3 + 0.5 * z);
    }
});

test('editable center and size preserve their complementary value and serialize through min and max', () => {
    const { volume } = fixture();
    volume.boundsCenter = new Vec3(1, 2, 3);
    expect(volume.boundsSize).toEqual(new Vec3(10, 10, 10));
    volume.boundsSize = new Vec3(4, 6, 8);
    expect(volume.boundsCenter).toEqual(new Vec3(1, 2, 3));
    expect(volume.minPosition).toEqual(new Vec3(-1, -1, -1));
    expect(volume.maxPosition).toEqual(new Vec3(3, 5, 7));
    volume.boundsCenter = new Vec3(Infinity, 2, 3);
    volume.boundsSize = new Vec3(0, 6, -8);
    expect(volume.boundsCenter).toEqual(new Vec3(1, 2, 3));
    expect(volume.boundsSize).toEqual(new Vec3(4, 6, 8));
});
