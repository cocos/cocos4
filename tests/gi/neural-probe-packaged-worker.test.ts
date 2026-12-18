import { minigame } from 'pal/minigame';
import { resetWorkerBackendCache } from '../../cocos/misc/worker';
import type { IWorker } from '../../cocos/misc/worker';
import { ProbeGeometryGuideClient } from '../../cocos/gi/light-probe/solvers/geometry-guide-client';
import { createWebGPUProbeGeometry } from '../../cocos/gi/light-probe/solvers/geometry-webgpu';
import { openProbeWorker, supportsGeometryProbeWorker } from '../../cocos/gi/light-probe/runtime/probe-worker';
import type { ProbeSceneSnapshot } from '../../cocos/gi/light-probe/runtime/types';

jest.mock('../../cocos/gi/light-probe/solvers/geometry-webgpu', () => ({ createWebGPUProbeGeometry: jest.fn() }));
const mockGPU = jest.mocked(createWebGPUProbeGeometry);
const workerFactory = jest.fn(() => new LegacyWorker());
const platform = minigame as unknown as Record<string, unknown>;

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
            const gpuData = payload.gpuData ? Object.fromEntries(
                ['paths', 'offsets', 'weights', 'positions', 'bounds', 'links', 'triangles', 'materials'].map((key) => [key, new ArrayBuffer(16)]),
            ) : undefined;
            respond({ type: 'geometry-guide-ready', statistics: { probeCount: 1 }, gpuData, visibility: {
                resolution: 2, maxDistance: 1, depths: new Uint16Array(4).fill(13).buffer,
            } });
        } else if (payload.type === 'geometry-guide-evaluate') {
            const prediction = payload.poses[0].prediction;
            if (prediction) {
                expect(new Float32Array(prediction)).toEqual(new Float32Array(27).fill(1));
                expect(transfer).toHaveLength(0);
            }
            respond({
                type: payload.progressive ? 'geometry-guide-first-bounce' : 'geometry-guide-result',
                values: [new Float32Array(27).fill(probeSession).buffer],
            });
        } else if (payload.type === 'geometry-guide-continue-bounces') {
            if (payload.resume) respond({ type: 'geometry-guide-result', values: [new Float32Array(27).fill(3).buffer] });
            else respond({ type: 'geometry-guide-cancelled' });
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
    mockGPU.mockReset();
    platform.createWorker = workerFactory;
    platform.getFileSystemManager = () => ({ accessSync: (): void => {}, statSync: () => ({ size: 128 }) });
    resetWorkerBackendCache();
});

test('a failed resident solve leaves the same prepared CPU Worker available', async () => {
    const destroy = jest.fn();
    const lease = {
        device: {} as GPUDevice,
        buffer: {} as GPUBuffer,
        probeCount: 1,
        lightCount: 1,
        release: jest.fn(),
    };
    const evaluateResident = jest.fn()
        .mockResolvedValueOnce(lease)
        .mockRejectedValueOnce(new Error('GPU context lost'));
    mockGPU.mockResolvedValue({ backend: 'webgpu-resident', evaluateResident, destroy });
    const client = new ProbeGeometryGuideClient(openProbeWorker(), 'webgpu-resident');
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    try {
        await client.prepare(snapshot, [[0, 0, 0]], 1);
        expect(client.backend).toBe('webgpu-resident');
        const first = { input: [0, 0, 0], kind: 'omni' as const };
        expect(await client.evaluateResident([first])).toBe(lease);
        lease.release();
        expect(host.postMessage).toHaveBeenCalledTimes(1);
        const moved = { ...first, input: [0.2, 0.3, 0.4] };
        expect(await client.evaluateResident([moved])).toBeNull();
        expect(client.backend).toBe('worker');
        expect(client.backendReason).toContain('GPU context lost');
        expect((await client.evaluate([moved], 27))[0][0]).toBe(1);
        expect(host.postMessage.mock.calls[1][0].payload).toMatchObject({ type: 'geometry-guide-evaluate', poses: [moved] });
        expect(destroy).toHaveBeenCalledTimes(1);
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
    expect(workerFactory).toHaveBeenCalledTimes(1);
    const host = workerFactory.mock.results[0].value as LegacyWorker;
    try {
        const layout = await a.prepare(snapshot, [[0, 0, 0]], 1);
        expect(layout.visibility?.depths).toEqual(new Uint16Array(4).fill(13));
        expect(layout.statistics.backend).toBe('worker');
        expect(host.postMessage.mock.calls[0][0].payload.gpuData).toBe(false);
        expect(mockGPU).not.toHaveBeenCalled();
        const pose = { input: [0, 0, 0], kind: 'omni' as const };
        const prediction = new Float32Array([0, ...new Float32Array(27).fill(1), 0]).subarray(1, 28);
        const [first, second] = await Promise.all([a.evaluate([{ ...pose, prediction }], 27), b.evaluate([pose], 27)]);
        expect(first[0][0]).toBe(1);
        expect(second[0][0]).toBe(2);
        expect(prediction.byteLength).toBe(27 * Float32Array.BYTES_PER_ELEMENT);
        a.destroy();
        expect(host.terminated).toBe(false);
        expect(host.postMessage).toHaveBeenCalledWith({ probeSession: 1, release: true });
        expect((await b.evaluatePointDepth([0, 0, 0], 1, 16))[0]).toBe(5);
    } finally {
        a.destroy();
        b.destroy();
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
