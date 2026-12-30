import { minigame } from 'pal/minigame';
import { resetWorkerBackendCache } from '../../cocos/misc/worker';
import type { IWorker } from '../../cocos/misc/worker';
import { ProbeGeometryGuideClient } from '../../cocos/gi/light-probe/solvers/geometry-guide-client';
import { PointShadowClient } from '../../cocos/rendering/shadow/point/worker-client';
import { GeometryProbeVolume } from '../../cocos/gi/light-probe/geometry-probe-volume';
import { NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import { openProbeWorker, supportsGeometryProbeWorker } from '../../cocos/gi/light-probe/runtime/probe-worker';
import type { ProbeSceneSnapshot } from '../../cocos/gi/light-probe/runtime/types';

const workerFactory = jest.fn(() => new LegacyWorker());
const platform = minigame as unknown as Record<string, unknown>;
const packagedPath = 'preload-workers/neural-probe.js';
const readFileSync = jest.fn(() => JSON.stringify({ generatedBy: 'scripts/build-neural-probe-worker.cjs', path: packagedPath }));

interface PackagedMessage {
    probeSession: number;
    payload?: any;
    release?: boolean;
    probeGeometrySlice?: true;
}

class LegacyWorker implements IWorker {
    private receive?: Parameters<IWorker['onMessage']>[0];
    private error?: Parameters<IWorker['onError']>[0];
    public terminated = false;

    public onMessage (listener: Parameters<IWorker['onMessage']>[0]): void { this.receive = listener; }
    public onError (listener: Parameters<IWorker['onError']>[0]): void { this.error = listener; }
    public terminate (): void { this.terminated = true; }
    public fail (error: Error): void { this.error?.(error); }
    public requestGeometrySlice (): void { this.receive?.({ probeGeometrySlice: true }); }
    public reply (probeSession: number, payload: object): void { this.receive?.({ probeSession, payload }); }

    public postMessage = jest.fn(({ probeSession, payload, release, probeGeometrySlice }: PackagedMessage, transfer: Transferable[] = []): void => {
        if (release || probeGeometrySlice) return;
        expect(payload.packaged).toBe(true);
        const respond = (result: object): void => this.receive?.({ probeSession, payload: { ...result, id: payload.id } });
        if (payload.type === 'geometry-guide-init') {
            expect(payload.snapshot.positions).toBeInstanceOf(ArrayBuffer);
            expect(new Float32Array(payload.snapshot.positions)).toEqual(new Float32Array(9));
            expect(transfer).toHaveLength(0);
            expect(payload).not.toHaveProperty('gpuData');
            respond({ type: 'geometry-guide-ready', statistics: { probeCount: 1 }, visibility: {
                resolution: 2, maxDistance: 1, depths: new Uint16Array(4).fill(13).buffer,
            } });
        } else if (payload.type === 'geometry-guide-evaluate') {
            expect(payload.poses[0]).not.toHaveProperty('prediction');
            expect(payload.poses[0]).not.toHaveProperty('confidence');
            expect(transfer).toHaveLength(0);
            respond({
                type: payload.progressive ? 'geometry-guide-first-bounce' : 'geometry-guide-result',
                values: [new Float32Array(27).fill(probeSession).buffer],
            });
        } else if (payload.type === 'geometry-guide-continue-bounces') {
            if (payload.resume) respond({ type: 'geometry-guide-result', values: [new Float32Array(27).fill(3).buffer] });
            else respond({ type: 'geometry-guide-cancelled' });
        } else if (payload.type === 'geometry-guide-init-receiver-scene' && payload.pointShadow) {
            expect(new Float32Array(payload.snapshot.positions)).toEqual(new Float32Array(9));
            respond({ type: 'geometry-guide-receivers-ready', statistics: { probeCount: 0 } });
        } else if (payload.type === 'geometry-guide-point-depth') {
            respond({ type: 'geometry-guide-point-depth-result', resolution: 16, depth: new Uint16Array(16 * 16).fill(5).buffer });
        }
    });
}

const snapshot: ProbeSceneSnapshot = {
    // The mini-game message must own only the view's active subrange.
    positions: new Float32Array([1, ...new Float32Array(9), 2]).subarray(1, 10),
    albedos: new Float32Array(3),
    twoSided: new Uint8Array(1),
    lightDomain: { min: [-1, -1, -1], max: [1, 1, 1] },
};

beforeEach(() => {
    workerFactory.mockClear();
    platform.createWorker = workerFactory;
    platform.getFileSystemManager = (): object => ({ readFileSync, accessSync: (): void => {}, statSync: (): object => ({ size: 128 }) });
    resetWorkerBackendCache();
});

test('automatic point shadows, training and geometry use the same Worker in a custom subpackage', () => {
    const automatic = new PointShadowClient();
    const manual = new PointShadowClient(new NeuralProbeVolume().workerScriptPath);
    const training = openProbeWorker(new NeuralProbeVolume().workerScriptPath);
    const geometry = openProbeWorker(new GeometryProbeVolume().workerScriptPath);
    const visibility = openProbeWorker();
    try {
        expect(readFileSync).toHaveBeenCalledWith('cc-neural-probe-worker.json', 'utf8');
        expect(readFileSync).toHaveBeenCalledTimes(1);
        expect(workerFactory).toHaveBeenCalledTimes(1);
        expect(workerFactory).toHaveBeenCalledWith(packagedPath);
    } finally {
        automatic.destroy();
        manual.destroy();
        training.terminate();
        geometry.terminate();
        visibility.terminate();
    }
});

test('an explicit script path takes precedence for both point shadows and probe volumes', () => {
    const override = 'manual/custom-worker.js';
    const shadow = new PointShadowClient(override);
    const volume = openProbeWorker(override);
    try {
        expect(workerFactory).toHaveBeenCalledTimes(1);
        expect(workerFactory).toHaveBeenCalledWith(override);
    } finally {
        shadow.destroy();
        volume.terminate();
    }
});

test.each([
    undefined,
    JSON.stringify({ path: packagedPath }),
    JSON.stringify({ generatedBy: 'scripts/build-neural-probe-worker.cjs', path: '../outside/neural-probe.js' }),
])('legacy packages and invalid lookups retain the standard Worker location (%s)', (lookup: string | undefined) => {
    jest.isolateModules(() => {
        readFileSync.mockImplementationOnce(() => {
            if (!lookup) throw new Error('No lookup in this package');
            return lookup;
        });
        const runtime = jest.requireActual('../../cocos/gi/light-probe/runtime/probe-worker');
        runtime.openProbeWorker().terminate();
        expect(workerFactory).toHaveBeenCalledWith('workers/neural-probe.js');
    });
});

test('legacy geometry backend requests use the Worker without requesting GPU resources', async () => {
    const volume = new GeometryProbeVolume();
    expect(volume.experimentalGeometryBackend).toBe('worker');
    volume.experimentalGeometryBackend = 'webgpu-resident';
    const client = new ProbeGeometryGuideClient(openProbeWorker(), volume.experimentalGeometryBackend);
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    try {
        const { statistics } = await client.prepare(snapshot, [[0, 0, 0]], 1);
        expect(client.backend).toBe('worker');
        expect(client.backendReason).toMatch(/WebGPU.*unavailable.*Worker/);
        expect(statistics).toMatchObject({ backend: 'worker', backendReason: client.backendReason });
        const pose = { input: [0.2, 0.3, 0.4], kind: 'omni' as const };
        expect((await client.evaluate([pose], 27))[0][0]).toBe(1);
        expect(host.postMessage.mock.calls[1][0].payload).toMatchObject({ type: 'geometry-guide-evaluate', poses: [pose] });
        expect(workerFactory).toHaveBeenCalledTimes(1);
    } finally {
        client.destroy();
    }
});

afterEach(() => {
    delete platform.createWorker;
    delete platform.getFileSystemManager;
    resetWorkerBackendCache();
});

test('WeChat geometry clients handle ArrayBuffer replies and one Worker with independent sessions', async () => {
    expect(supportsGeometryProbeWorker()).toBe(true);
    const a = new ProbeGeometryGuideClient(openProbeWorker());
    const b = new ProbeGeometryGuideClient(openProbeWorker());
    const shadow = new PointShadowClient();
    expect(workerFactory).toHaveBeenCalledTimes(1);
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    try {
        const layout = await a.prepare(snapshot, [[0, 0, 0]], 1);
        expect(layout.visibility?.depths).toEqual(new Uint16Array(4).fill(13));
        expect(layout.statistics.backend).toBe('worker');
        expect(layout.statistics.backendReason).toBeUndefined();
        const pose = { input: [0, 0, 0], kind: 'omni' as const };
        const [first, second] = await Promise.all([a.evaluate([pose], 27), b.evaluate([pose], 27)]);
        expect(first[0][0]).toBe(1);
        expect(second[0][0]).toBe(2);
        a.destroy();
        expect(host.terminated).toBe(false);
        expect(host.postMessage).toHaveBeenCalledWith({ probeSession: 1, release: true });
        await shadow.prepareReceiverScene({ ...snapshot, casterLayers: [1, 1, 0] });
        expect((await shadow.evaluatePointDepth([0, 0, 0], 1, 16))?.[0]).toBe(5);
        await expect(shadow.evaluatePointDepth([0, 0, 0], 1, 16, 1, 2)).rejects.toThrow('Rebuild');
        expect((await shadow.evaluatePointDepth([0, 0, 0], 1, 16, 1, 1))?.[0]).toBe(5);
        shadow.destroy();
        expect(host.postMessage).toHaveBeenCalledWith({ probeSession: 3, release: true });
        expect((await b.evaluate([pose], 27))[0][0]).toBe(2);
    } finally {
        a.destroy();
        b.destroy();
        shadow.destroy();
    }
    expect(host.terminated).toBe(true);
});

test('the packaged host resumes work without delivering control messages to clients', () => {
    jest.useFakeTimers();
    const session = openProbeWorker();
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    const onMessage = jest.fn();
    session.onMessage(onMessage);
    try {
        host.requestGeometrySlice();
        host.requestGeometrySlice();
        expect(host.postMessage).not.toHaveBeenCalled();
        jest.runOnlyPendingTimers();
        expect(host.postMessage).toHaveBeenCalledWith({ probeGeometrySlice: true });
        expect(host.postMessage).toHaveBeenCalledTimes(1);
        expect(onMessage).not.toHaveBeenCalled();
        host.requestGeometrySlice();
        session.terminate();
        host.requestGeometrySlice();
        jest.runOnlyPendingTimers();
        expect(host.postMessage).toHaveBeenCalledTimes(1);
    } finally {
        session.terminate();
        jest.useRealTimers();
    }
});

test('progressive geometry resumes only after drawing the accepted first bounce and can cancel stale refinement', async () => {
    const client = new ProbeGeometryGuideClient(openProbeWorker());
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    const pose = { input: [0, 0, 0], kind: 'omni' as const };
    const firstBounce = jest.fn(() => Promise.resolve(false));
    let drawn!: (accepted: boolean) => void;
    firstBounce.mockImplementationOnce(() => new Promise((resolve) => { drawn = resolve; }));
    try {
        const active = client.evaluateProgressively(pose, 27, firstBounce);
        expect(firstBounce).toHaveBeenCalledWith(new Float32Array(27).fill(1));
        expect(host.postMessage).toHaveBeenCalledTimes(1);
        drawn(true);
        await expect(active).resolves.toEqual(new Float32Array(27).fill(3));
        expect(host.postMessage.mock.calls[1][0].payload).toMatchObject({ type: 'geometry-guide-continue-bounces', resume: true });

        await expect(client.evaluateProgressively(pose, 27, firstBounce)).resolves.toBeNull();
        expect(host.postMessage.mock.calls[3][0].payload).toMatchObject({ type: 'geometry-guide-continue-bounces', resume: false });
    } finally {
        client.destroy();
    }
});

test('local receiver progress extends the inactivity deadline and a stalled request still fails', async () => {
    jest.useFakeTimers();
    const client = new ProbeGeometryGuideClient(openProbeWorker());
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    try {
        const first = client.prepareReceivers([]);
        jest.advanceTimersByTime(9_000);
        host.reply(1, { type: 'geometry-guide-progress', id: 1 });
        jest.advanceTimersByTime(2_000);
        expect(host.terminated).toBe(false);
        host.reply(1, { type: 'geometry-guide-receivers-ready', id: 1, statistics: { probeCount: 0 } });
        await first;

        const second = client.prepareReceivers([]);
        const failed = expect(second).rejects.toThrow('stopped responding');
        host.reply(1, { type: 'geometry-guide-progress', id: 2 });
        jest.advanceTimersByTime(10_001);
        await failed;
        expect(host.terminated).toBe(true);
    } finally {
        client.destroy();
        jest.useRealTimers();
    }
});

test.each(['prepare', 'evaluate'])('a shared planar %s timeout leaves an in-flight main pose usable', async (step) => {
    jest.useFakeTimers();
    const client = new ProbeGeometryGuideClient(openProbeWorker());
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    const poses = [{ input: [0, 0, 0], kind: 'omni' as const }];
    try {
        await client.prepare(snapshot, [[0, 0, 0]], 1);
        const prepare = step === 'prepare';
        const plane = prepare ? client.preparePlanarReceivers([], 32) : client.evaluatePlanarReceivers(poses, 3);
        const timedOut = expect(plane).rejects.toThrow('timed out');
        jest.advanceTimersByTime((prepare ? 10_000 : 15_000) - 100);
        host.postMessage.mockImplementationOnce(() => {});
        const main = client.evaluate(poses, 27);
        jest.advanceTimersByTime(101);
        await timedOut;
        expect(host.terminated).toBe(false);
        expect(host.postMessage.mock.calls[3][0].payload).toMatchObject({ id: 2, interrupt: true, expired: true });
        host.reply(1, { type: 'geometry-guide-error', id: 2, message: 'late plane failure' });
        host.reply(1, { type: 'geometry-guide-result', id: 3, values: [new Float32Array(27).fill(3).buffer] });
        expect((await main)[0][0]).toBe(3);
        expect((await client.evaluate(poses, 27))[0][0]).toBe(1);
    } finally {
        client.destroy();
        jest.useRealTimers();
    }
});

test('a dedicated planar receiver session still closes on inactivity', async () => {
    jest.useFakeTimers();
    const client = new ProbeGeometryGuideClient(openProbeWorker());
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    try {
        const failed = expect(client.preparePlanarReceivers([], 32)).rejects.toThrow('stopped responding');
        jest.advanceTimersByTime(10_001);
        await failed;
        expect(host.terminated).toBe(true);
    } finally {
        client.destroy();
        jest.useRealTimers();
    }
});

test('a failed packaged host rejects live requests from all sessions and permits recreation', async () => {
    const a = new ProbeGeometryGuideClient(openProbeWorker());
    const b = new ProbeGeometryGuideClient(openProbeWorker());
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    const waiting = [a.prepareReceivers([]), b.prepareReceivers([])];
    host.fail(new Error('worker killed'));
    await expect(waiting[0]).rejects.toThrow('worker killed');
    await expect(waiting[1]).rejects.toThrow('worker killed');
    expect(host.terminated).toBe(true);
    openProbeWorker().terminate();
    expect(workerFactory).toHaveBeenCalledTimes(2);
    delete platform.createWorker;
    resetWorkerBackendCache();
    expect(supportsGeometryProbeWorker()).toBe(false);
});

test('a late point tile cannot terminate the shared packaged session or overwrite a second lamp', async () => {
    jest.useFakeTimers();
    const shadow = new PointShadowClient();
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    try {
        await shadow.prepareReceiverScene(snapshot);
        host.postMessage.mockImplementationOnce(() => {}).mockImplementationOnce(() => {});
        const expired = expect(shadow.evaluatePointDepth([1, 0, 0], 5, 16)).rejects.toThrow('timed out');
        jest.advanceTimersByTime(4_900);
        const second = shadow.evaluatePointDepth([2, 0, 0], 5, 16);
        jest.advanceTimersByTime(100);
        await expired;
        expect(host.terminated).toBe(false);
        const reply = (id: number): void => host.reply(1, {
            type: 'geometry-guide-point-depth-result',
            resolution: 16,
            depth: new Uint16Array(256).fill(id).buffer,
            id,
        });
        reply(2);
        reply(3);
        expect((await second)?.[0]).toBe(3);
        expect((await shadow.evaluatePointDepth([3, 0, 0], 5, 16))?.[0]).toBe(5);
        expect(workerFactory).toHaveBeenCalledTimes(1);
    } finally {
        shadow.destroy();
        jest.useRealTimers();
    }
});
