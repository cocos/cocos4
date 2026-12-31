import { PointLight } from '../../cocos/3d/lights/point-light-component';
import { SpotLight } from '../../cocos/3d/lights/spot-light-component';
import { GeometryProbeController } from '../../cocos/gi/light-probe/geometry-probe-controller';
import { GeometryProbeVolume } from '../../cocos/gi/light-probe/geometry-probe-volume';
import { ProbeBounceBlend } from '../../cocos/gi/light-probe/runtime/probe-bounce-stage';
import { openProbeWorker, supportsGeometryProbeWorker } from '../../cocos/gi/light-probe/runtime/probe-worker';
import type { NeuralSceneCapture } from '../../cocos/gi/light-probe/neural-scene';
import { Vec3 } from '../../cocos/core';
import { director, Director } from '../../cocos/game/director';
import type { IWorker } from '../../cocos/misc/worker';
import { Node } from '../../cocos/scene-graph/node';
import { Scene } from '../../cocos/scene-graph/scene';

jest.mock('internal:constants', () => ({ ...jest.requireActual('internal:constants'), PREVIEW: false, MINIGAME: false }));

jest.mock('../../cocos/gi/light-probe/runtime/probe-worker', () => ({
    openProbeWorker: jest.fn(),
    supportsGeometryProbeWorker: jest.fn(),
    usesPackagedGeometryWorker: true,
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
    getPipelineSceneData: jest.fn(() => ({ isHDR: false })),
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
    public holdFirst = false;
    public holdEvaluation = false;
    public deferredBounces = true;
    public holdContinuation = false;
    private receive: ((data: any) => void) | null = null;

    public onMessage (listener: (message: any) => void): void { this.receive = listener; }
    public onError (): void { /* Tests return an explicit geometry error. */ }
    public terminate (): void { this.terminated = true; }
    public reply (id: number, coefficient: number, first = false): void {
        this.receive?.({
            type: first ? 'geometry-guide-first-bounce' : 'geometry-guide-result',
            id,
            values: [new Float32Array(8 * 27).fill(coefficient)],
        });
    }

    public postMessage = jest.fn(({ type, id, poses, positions: custom, options, progressive, resume }: any): void => {
        if (type === 'geometry-guide-init') {
            const { min, max } = options.placement;
            const selected = custom ?? positions.map((point) => point.map((value, i) => min[i] + (0.5 + value * 0.1) * (max[i] - min[i])));
            this.receive?.({ type: 'geometry-guide-ready', id, positions: selected, deferredBounces: this.deferredBounces, statistics: { probeCount: 8 }, occluders });
        } else if (type === 'geometry-guide-evaluate') {
            if (this.holdEvaluation) return;
            const values = poses.map(() => new Float32Array(8 * 27).fill(progressive ? 0.25 : 1));
            if (this.failEvaluation) this.receive?.({ type: 'geometry-guide-error', id, message: 'test failure' });
            else if (!progressive || !this.holdFirst) this.receive?.({ type: progressive ? 'geometry-guide-first-bounce' : 'geometry-guide-result', id, values });
        } else if (type === 'geometry-guide-continue-bounces') {
            if (this.holdContinuation) return;
            if (resume) this.reply(id, 1);
            else this.receive?.({ type: 'geometry-guide-cancelled', id });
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

function useBrowserPreview (): void {
    jest.requireMock('internal:constants').PREVIEW = true;
    jest.requireMock('../../cocos/gi/light-probe/runtime/probe-worker').usesPackagedGeometryWorker = false;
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
    jest.requireMock('internal:constants').PREVIEW = false;
    jest.requireMock('../../cocos/gi/light-probe/runtime/probe-worker').usesPackagedGeometryWorker = true;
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

test('late HDR lamp recalibrates both tints atomically without rebuilding the old transport', async () => {
    const { getPipelineSceneData } = jest.requireMock('../../cocos/rendering/pipeline-scene-data-utils');
    getPipelineSceneData.mockReturnValue({ isHDR: true });
    try {
        const { scene, volume, lamp } = fixture();
        const node = new Node('Strong');
        scene.addChild(node);
        Object.defineProperty(node, 'scene', { value: scene });
        const strong = node.addComponent(PointLight);
        Object.defineProperty(strong, 'enabledInHierarchy', { get: () => strong.enabled });
        strong.enabled = false;
        lamp.range = strong.range = 15;
        lamp.luminousFlux = 150000;
        strong.luminousFlux = 1500000;
        volume.lights = [lamp, strong];
        volume.automaticProbeExposure = true;
        volume.experimentalProgressiveBounces = false;
        controller = new GeometryProbeController(volume);
        await expect(controller.refresh()).resolves.toBe(true);
        const field = volume.runtimeProbeData!;
        const read = (): number => {
            const data: Vec3[] = [];
            expect(field.getVisibleRuntimeSHCoefficients({ indices: [0], weights: [1] }, data)).toBe(true);
            return data[0].x;
        };
        const before = read();
        const revision = field.revision;
        strong.enabled = true;
        controller.update();
        // The asynchronous result for the new light is still pending.
        expect(field.revision).toBe(revision);
        expect(read()).toBe(before);
        await settleUpdate();
        expect(worker.postMessage.mock.lastCall![0].poses).toHaveLength(1);
        const both = read();
        expect(both).toBeGreaterThan(before);
        expect(both).toBeLessThan(before * 1.2);
        strong.enabled = false;
        controller.update();
        expect(read()).toBeCloseTo(before, 5);
        // Deleting the disabled lamp must not change the result again.
        volume.lights = [lamp];
        controller.update();
        expect(read()).toBeCloseTo(before, 5);
        expect(worker.postMessage).toHaveBeenCalledTimes(3);
    } finally {
        getPipelineSceneData.mockReturnValue({ isHDR: false });
    }
});

test('changing only a spot emitter radius refreshes its response without rebuilding static paths', async () => {
    const { scene, volume } = fixture();
    const node = new Node('Spot');
    scene.addChild(node);
    Object.defineProperty(node, 'scene', { value: scene });
    const spot = node.addComponent(SpotLight);
    Object.defineProperty(spot, 'enabledInHierarchy', { value: true });
    spot.range = 12;
    spot.size = 0.1;
    volume.lights = [spot];
    volume.experimentalProgressiveBounces = false;
    controller = new GeometryProbeController(volume);
    await expect(controller.refresh()).resolves.toBe(true);
    const initial = worker.postMessage.mock.lastCall![0].poses[0];
    expect(initial.input.length).toBe(8);
    spot.size = 0.2;
    controller.update();
    await settleUpdate();
    const next = worker.postMessage.mock.lastCall![0].poses[0];
    expect(next.input).toEqual(initial.input);
    expect(next.aperture.radiusSquared).toBeCloseTo(initial.aperture.radiusSquared * 4);
    controller.update();
    expect(worker.postMessage.mock.calls.map(([msg]) => msg.type)).toEqual([
        'geometry-guide-init', 'geometry-guide-evaluate', 'geometry-guide-evaluate',
    ]);
});

test.each(['full', 'progressive', 'off', 'failure'])('switching from point to spot preserves the field during a pending solve (%s)', async (mode) => {
    useBrowserPreview();
    const { scene, volume, lamp } = fixture();
    const node = new Node('flashlight');
    scene.addChild(node);
    Object.defineProperty(node, 'scene', { value: scene });
    const spot = node.addComponent(SpotLight);
    Object.defineProperty(spot, 'enabledInHierarchy', { get: () => spot.enabled });
    spot.enabled = false;
    volume.lights.push(spot);
    volume.experimentalProgressiveBounces = mode === 'progressive';
    controller = new GeometryProbeController(volume);
    await expect(controller.refresh()).resolves.toBe(true);
    const field = volume.runtimeProbeData!;
    const revision = field.revision;

    lamp.enabled = false;
    spot.enabled = true;
    worker.holdFirst = mode === 'progressive';
    worker.failEvaluation = mode === 'failure';
    controller.update();
    const [request] = worker.postMessage.mock.lastCall!;
    expect(request.poses[0].kind).toBe('spot');
    expect(field.hasRuntimeCoefficients).toBe(true);
    expect(field.revision).toBe(revision);
    if (mode === 'off') {
        spot.enabled = false;
        controller.update();
        expect(field.hasRuntimeCoefficients).toBe(false);
    }
    if (mode === 'progressive') {
        worker.reply(request.id, 0.25, true);
        expect(field.revision).toBeGreaterThan(revision);
        director.emit(Director.EVENT_AFTER_DRAW);
    }
    await settleUpdate();
    if (mode === 'failure') {
        expect(controller.state.phase).toBe('fallback');
        expect(volume.runtimeProbeData).toBeNull();
        expect(worker.terminated).toBe(true);
    } else {
        expect(field.hasRuntimeCoefficients).toBe(mode !== 'off');
        expect(field.revision).toBeGreaterThan(revision);
    }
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

test.each(['packaged', 'legacy', 'preview'])('%s worker draws one bounce before full geometry and cancels stale higher bounces', async (mode) => {
    if (mode === 'preview') useBrowserPreview();
    if (mode === 'legacy') worker.deferredBounces = false;
    const { volume, lampNode } = fixture();
    controller = new GeometryProbeController(volume);
    volume.experimentalProgressiveBounces = true;
    await expect(controller.refresh()).resolves.toBe(true);
    const coefficient = (): number => {
        const values: Vec3[] = [];
        expect(volume.runtimeProbeData!.getVisibleRuntimeSHCoefficients({ indices: [0], weights: [1] }, values)).toBe(true);
        return values[0].x;
    };
    const full = coefficient();
    lampNode.setPosition(1, 0, 0);
    controller.update();
    expect(coefficient()).toBeCloseTo(full * 0.25);
    expect(worker.postMessage).toHaveBeenCalledTimes(3);

    lampNode.setPosition(2, 0, 0);
    director.emit(Director.EVENT_AFTER_DRAW);
    await settleUpdate();
    expect(worker.postMessage.mock.calls[3][0]).toMatchObject({ type: 'geometry-guide-continue-bounces', resume: false });
    expect(coefficient()).toBeCloseTo(full * 0.25);

    controller.update();
    expect(worker.postMessage.mock.calls[4][0]).toMatchObject({ poses: [{ input: [2, 0, 0] }], progressive: true });
    director.emit(Director.EVENT_AFTER_DRAW);
    await settleUpdate();
    expect(worker.postMessage.mock.calls[5][0]).toMatchObject({ type: 'geometry-guide-continue-bounces', resume: true });
    const calls = worker.postMessage.mock.calls.length;
    for (let i = 0; i < 4; ++i) {
        const previous = coefficient();
        expect(previous).toBeLessThan(full);
        controller.update();
        expect(coefficient()).toBeGreaterThan(previous);
    }
    expect(coefficient()).toBeCloseTo(full);
    expect(worker.postMessage.mock.calls).toHaveLength(calls);
});

test('moving a light drops newly occluded residuals immediately, and never blends across a teleport', () => {
    const blend = new ProbeBounceBlend();
    const pose = { input: [1, 0, 0], range: 10 };
    const first = new Float32Array(54).fill(1);
    const full = new Float32Array(54).fill(2);
    blend.accept(pose, pose, first, full, false);
    for (let i = 0; i < 4; ++i) blend.advance(full);
    expect(blend.values).toBeUndefined();
    const next = new Float32Array(54).fill(1).fill(0, 0, 27);
    const moved = { input: [1.05, 0, 0], range: 10 };
    blend.accept(pose, moved, full, next, true);
    expect(blend.values!.slice(0, 27)).toEqual(new Float32Array(27));
    expect(blend.values![27]).toBeGreaterThan(1);
    expect(blend.values![27]).toBeLessThan(2);
    blend.accept(moved, { input: [4, 0, 0], range: 10 }, next, first, true);
    expect(blend.values).toBeUndefined();
    expect(first[0]).toBe(1);
    expect(full[0]).toBe(2);
});

test.each(['preview', 'packaged'])('%s dispatches the latest pose while an older refinement is in flight and ignores its late reply', async (mode) => {
    if (mode === 'preview') useBrowserPreview();
    const { volume, lampNode } = fixture();
    controller = new GeometryProbeController(volume);
    volume.experimentalProgressiveBounces = true;
    await controller.refresh();
    worker.holdContinuation = true;
    lampNode.setPosition(1, 0, 0);
    controller.update();
    const [old] = worker.postMessage.mock.lastCall!;
    director.emit(Director.EVENT_AFTER_DRAW);
    await settleUpdate();
    expect(worker.postMessage.mock.lastCall![0]).toMatchObject({ id: old.id, resume: true });

    lampNode.setPosition(2, 0, 0);
    controller.update();
    expect(worker.postMessage.mock.calls.slice(-2).map(([message]) => message)).toEqual([
        { type: 'geometry-guide-continue-bounces', id: old.id, resume: false, interrupt: true, ...(mode === 'packaged' && { packaged: true }) },
        expect.objectContaining({ deferRefinement: true, poses: [expect.objectContaining({ input: [2, 0, 0] })] }),
    ]);
    lampNode.setPosition(1, 0, 0);
    controller.update();
    const [latest] = worker.postMessage.mock.lastCall!;
    expect(latest).toMatchObject({ poses: [{ input: [1, 0, 0] }] });
    const field = volume.runtimeProbeData!;
    const firstRevision = field.revision;
    worker.reply(old.id, 100);
    await settleUpdate();
    expect(field.revision).toBe(firstRevision);

    director.emit(Director.EVENT_AFTER_DRAW);
    await settleUpdate();
    expect(worker.postMessage.mock.lastCall![0]).toMatchObject({ id: latest.id, resume: true });
    worker.reply(latest.id, 1);
    await settleUpdate();
    expect(field.revision).toBe(firstRevision + 1);
});

test.each(['preview', 'packaged'])('%s only retains the latest target while a first bounce is computing', async (mode) => {
    if (mode === 'preview') useBrowserPreview();
    const { volume, lampNode } = fixture();
    controller = new GeometryProbeController(volume);
    volume.experimentalProgressiveBounces = true;
    await controller.refresh();
    worker.holdFirst = true;
    for (const x of [1, 2, 3]) {
        lampNode.setPosition(x, 0, 0);
        controller.update();
    }
    expect(worker.postMessage).toHaveBeenCalledTimes(3);
    const [old] = worker.postMessage.mock.lastCall!;
    worker.reply(old.id, 0.25, true);
    controller.update();
    expect(worker.postMessage.mock.lastCall![0]).toMatchObject({ poses: [{ input: [3, 0, 0] }] });
});

test('preview opts out of staged bounces without publishing a former request after the draw', async () => {
    useBrowserPreview();
    const { volume, lampNode } = fixture();
    controller = new GeometryProbeController(volume);
    volume.experimentalProgressiveBounces = true;
    await controller.refresh();
    lampNode.setPosition(1, 0, 0);
    controller.update();
    const [stage] = worker.postMessage.mock.lastCall!;
    volume.experimentalProgressiveBounces = false;
    controller.update();
    director.emit(Director.EVENT_AFTER_DRAW);
    await settleUpdate();
    expect(worker.postMessage.mock.calls.slice(-2).map(([message]) => message)).toEqual([
        { type: 'geometry-guide-continue-bounces', id: stage.id, resume: false, interrupt: true },
        expect.objectContaining({ type: 'geometry-guide-evaluate', poses: [expect.objectContaining({ input: [1, 0, 0] })] }),
    ]);
    expect(controller.state.phase).toBe('ready');
});

test.each(['full', 'progressive', 'refinement'])('queued %s timeout keeps SH and retries the newest lamp pose', async (mode) => {
    const { scene, volume, lampNode } = fixture();
    volume.experimentalProgressiveBounces = mode !== 'full';
    controller = new GeometryProbeController(volume);
    await expect(controller.refresh()).resolves.toBe(true);
    const field = volume.runtimeProbeData!;
    jest.useFakeTimers();
    try {
        worker.holdEvaluation = mode !== 'refinement';
        worker.holdContinuation = mode === 'refinement';
        lampNode.setPosition(1, 0, 0);
        controller.update();
        const [request] = worker.postMessage.mock.lastCall!;
        if (mode === 'refinement') {
            director.emit(Director.EVENT_AFTER_DRAW);
            await Promise.resolve();
            await Promise.resolve();
        }
        const published = field.revision;
        jest.advanceTimersByTime(5001);
        jest.useRealTimers();
        await settleUpdate();
        expect(controller.state.phase).toBe('ready');
        expect(worker.terminated).toBe(false);
        expect(worker.postMessage.mock.lastCall![0]).toMatchObject({ id: request.id, interrupt: true, resume: false, expired: true });
        expect(scene.globals.lightProbeInfo.findNeuralProbeField(new Vec3())?.owner).toBe(volume);
        expect(volume.runtimeProbeData).toBe(field);
        expect(field.hasRuntimeCoefficients).toBe(true);
        worker.reply(request.id, 100);
        expect(field.revision).toBe(published);

        worker.holdEvaluation = false;
        worker.holdContinuation = false;
        lampNode.setPosition(2, 0, 0);
        controller.update();
        expect(worker.postMessage.mock.lastCall![0].poses[0].input).toEqual([2, 0, 0]);
        director.emit(Director.EVENT_AFTER_DRAW);
        await settleUpdate();
        expect(field.revision).toBeGreaterThan(published);
        expect(controller.state.phase).toBe('ready');
    } finally {
        jest.useRealTimers();
    }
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
