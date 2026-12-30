import * as worker from '../../cocos/misc/worker';
import type { ProbeSceneSnapshot } from '../../cocos/gi/light-probe/runtime/types';
import { createPointShadowSolver } from '../../cocos/rendering/shadow/point/point-shadow';
import { PointShadowClient } from '../../cocos/rendering/shadow/point/worker-client';
import type { PointShadowPose, PointShadowSolver } from '../../cocos/rendering/shadow/point/point-shadow';
import type { Scene } from '../../cocos/scene-graph/scene';
import * as debug from '../../cocos/core/platform/debug';
import { createPointShadowField } from '../../cocos/rendering/shadow/point/point-shadow-field';
import type { PointLight } from '../../cocos/3d/lights/point-light-component';

interface DepthRequest {
    type: string;
    id: number;
    resolution: number;
    position: number[];
    visibility?: number;
}

const realTimeout = setTimeout;
const fields: PointShadowSolver[] = [];
const light = (owner: number, x: number): PointShadowPose => ({ id: 'lamp', owner, position: [x, 0, 0], range: 8 });

function advance (ms = 0): Promise<void> {
    jest.advanceTimersByTime(ms);
    return new Promise((resolve) => { realTimeout(resolve, 0); });
}

type Tile = 'hit' | 'miss' | 'noCasters';

interface Fixture {
    bind (pose: PointShadowPose, updated?: jest.Mock): PointShadowSolver;
    requests: DepthRequest[];
    complete (index: number, tile?: Tile): void;
    progress (index: number): void;
    terminate: jest.Mock;
    open: jest.SpyInstance;
    capture: jest.Mock;
    kill (): void;
}

function fixture (): Fixture {
    const scene = {} as Scene;
    const requests: DepthRequest[] = [];
    let reply: (message: object) => void;
    let fail: (error: Error) => void;
    const terminate = jest.fn();
    const open = jest.spyOn(worker, 'createWebWorkerFromSource').mockReturnValue({
        onMessage: (listener) => { reply = listener; },
        onError: (listener) => { fail = listener; },
        terminate,
        postMessage (request: DepthRequest): void {
            if (request.type === 'geometry-guide-init-receiver-scene') {
                reply({ type: 'geometry-guide-receivers-ready', id: request.id, statistics: { probeCount: 0 } });
            } else requests.push(request);
        },
    });
    const capture = jest.fn((): ProbeSceneSnapshot => ({
        positions: new Float32Array(9),
        albedos: new Float32Array(3),
        twoSided: new Uint8Array(1),
        lightDomain: { min: [-8, -8, -8], max: [8, 8, 8] },
    }));
    function bind (pose: PointShadowPose, updated = jest.fn()): PointShadowSolver {
        const solver = createPointShadowSolver(capture, updated, undefined, scene);
        fields.push(solver);
        solver.setLight(pose);
        return solver;
    }
    function complete (index: number, tile: Tile = 'hit'): void {
        const { id, resolution } = requests[index];
        const payload = tile === 'noCasters' ? { noCasters: true } : { depth: new Uint16Array(resolution ** 2).fill(tile === 'miss' ? 0xffff : 0) };
        reply({ type: 'geometry-guide-point-depth-result', id, resolution, ...payload });
    }
    const progress = (index: number): void => reply({ type: 'geometry-guide-progress', id: requests[index].id });
    return { bind, requests, complete, progress, terminate, open, capture, kill: (): void => fail(new Error('worker killed')) };
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => {
    for (const field of fields.splice(0)) field.dispose();
    jest.restoreAllMocks();
    jest.useRealTimers();
});

test.each(['hit', 'noCasters', 'miss'] as Tile[])('returning to a solved pose ignores an intervening %s tile', async (tile) => {
    const { bind, requests, complete } = fixture();
    const updated = jest.fn();
    const a = light(1, 0);
    const field = bind(a, updated);
    await advance();
    complete(0);
    await advance(50);
    field.setLight(light(1, 0.1));
    await advance();
    field.setLight(a);
    complete(1, tile);
    await advance();
    await advance(100);
    expect(field.pose).toEqual(a);
    expect(field.receiverPose).toEqual(a);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
});

test('a moving lamp can publish a recent tile inside the shader fade distance', async () => {
    const { bind, complete } = fixture();
    const field = bind(light(1, 0));
    await advance();
    field.setLight(light(1, 0.1));
    complete(0);
    await advance();
    expect(field.pose).toEqual(light(1, 0));
    expect(field.receiverPose).toEqual(light(1, 0.1));
});

test('a stale all-miss tile cannot clear a usable map while the latest pose is queued', async () => {
    const { bind, complete } = fixture();
    const field = bind(light(1, 0));
    await advance();
    complete(0);
    await advance(50);
    field.setLight(light(1, 0.1));
    await advance();
    field.setLight(light(1, 0.2));
    complete(1, 'miss');
    await advance();
    expect(field.pose).toEqual(light(1, 0));
    expect(field.receiverPose).toEqual(light(1, 0.2));
    await advance(50);
    complete(2, 'miss');
    await advance();
    expect(field.pose).toBeNull();
});

test('successive six-second tiles can publish without retrying a slow but responsive Worker', async () => {
    const { bind, requests, complete } = fixture();
    const field = bind(light(1, 1));
    await advance();
    for (let i = 0; i < 3; ++i) {
        field.setLight(light(1, i + 1));
        await advance();
        await advance(5000);
        await advance(1000);
        expect(requests).toHaveLength(i + 1);
        complete(i);
        await advance();
        expect(field.pose).toEqual(light(1, i + 1));
    }
});

test('active tile progress keeps both the running lamp and the queued lamp alive beyond the recovery window', async () => {
    const { bind, requests, progress, complete } = fixture();
    const a = bind(light(1, 0));
    const b = bind(light(2, 1));
    await advance();
    for (let i = 0; i < 2; ++i) {
        await advance(6000);
        for (let t = 0; t < 5; ++t) {
            progress(i);
            await advance(4000);
        }
        expect(requests).toHaveLength(2);
        complete(i);
        await advance();
    }
    expect([a.pose, b.pose]).toEqual([light(1, 0), light(2, 1)]);
    expect(requests).toHaveLength(2);
});

test('a late original tile can satisfy only its own identical retry after a silent stall', async () => {
    const { bind, requests, complete } = fixture();
    const pose = light(1, 0);
    const updated = jest.fn();
    const a = bind(pose, updated);
    const b = bind(pose);
    const c = bind(pose);
    await advance();
    await advance(5000);
    c.setLight(light(2, 0));
    await advance(10_000);
    expect(requests).toHaveLength(6);
    await advance(5000);
    complete(0);
    await advance();
    expect(a.pose).toEqual(pose);
    expect(b.pose).toBeNull();
    expect(c.pose).toBeNull();
    complete(1);
    complete(2);
    await advance();
    expect(b.pose).toEqual(pose);
    expect(c.pose).toBeNull();
    complete(3, 'noCasters');
    complete(4);
    complete(5);
    await advance();
    expect(updated).toHaveBeenCalledTimes(1);
    expect(a.pose).toEqual(pose);
    expect(c.pose).toEqual(light(2, 0));
    expect(requests).toHaveLength(6);
});

test('one expired depth keeps its map and a sibling request alive, then retries only the newest pose', async () => {
    const { bind, requests, complete, terminate, open, capture } = fixture();
    const updated = jest.fn();
    const a = bind(light(1, 0), updated);
    await advance();
    complete(0);
    await advance(50);
    a.setLight(light(1, 1));
    await advance();
    await advance(4900);
    const b = bind(light(2, 2));
    await advance();
    expect(requests).toHaveLength(3);
    await advance(100);
    expect(terminate).not.toHaveBeenCalled();
    expect(a.available && b.available).toBe(true);
    expect(a.pose).toEqual(light(1, 0));
    complete(2);
    a.setLight(light(1, 3));
    await advance(100);
    expect(b.pose).toEqual(light(2, 2));
    expect(requests).toHaveLength(3);
    a.setLight(light(1, 4));
    await advance(500);
    expect(requests).toHaveLength(4);
    expect(requests[3].position).toEqual([4, 0, 0]);
    complete(1);
    await advance();
    expect(a.pose).toEqual(light(1, 0));
    expect(updated).toHaveBeenCalledTimes(1);
    complete(3);
    await advance();
    expect(a.pose).toEqual(light(1, 4));
    b.setLight(light(2, 5));
    await advance();
    complete(4);
    await advance();
    expect(b.pose).toEqual(light(2, 5));
    expect(open).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
});

test('an unchanged light retries automatically, never revives another owner and cancels retries on disposal', async () => {
    const { bind, requests, complete, terminate } = fixture();
    const a = bind(light(1, 0));
    await advance();
    complete(0);
    await advance(50);
    a.setLight(light(1, 1));
    await advance();
    a.setLight(light(2, 1));
    await advance(5000);
    complete(1);
    await advance(500);
    expect(a.pose).toBeNull();
    expect(requests).toHaveLength(3);
    await advance(5000);
    await advance(9999);
    expect(requests).toHaveLength(3);
    await advance(1);
    expect(requests).toHaveLength(4);
    complete(3);
    await advance();
    expect(a.pose).toEqual(light(2, 1));
    a.setLight(light(2, 2));
    await advance();
    await advance(5000);
    a.dispose();
    await advance(1000);
    expect(requests).toHaveLength(5);
    expect(terminate).toHaveBeenCalledTimes(1);
});

test('a stalled serial Worker drains old tiles before retrying only the latest poses', async () => {
    const { bind, requests, complete, terminate } = fixture();
    const a = bind(light(1, 0));
    const b = bind(light(2, 0));
    await advance();
    complete(0);
    complete(1);
    await advance(50);
    a.setLight(light(1, 1));
    b.setLight(light(2, -1));
    await advance();
    // A takes 12 s, then each tile takes 3 s. Neither lamp should refill the stalled queue.
    await advance(5000);
    a.setLight(light(1, 2));
    b.setLight(light(2, -2));
    await advance(5000);
    a.setLight(light(1, 13));
    b.setLight(light(2, -13));
    await advance(2000);
    expect(requests).toHaveLength(4);
    complete(2);
    await advance();
    expect(a.pose).toEqual(light(1, 0));
    expect(requests[4].position[0]).toBe(13);
    b.setLight(light(2, -14));
    await advance(3000);
    complete(3);
    await advance();
    expect(b.pose).toEqual(light(2, 0));
    expect(requests[5].position[0]).toBe(-14);
    // Each retry is queued for 3 s, so its round trip exceeds the 5 s processing timeout.
    await advance(3000);
    complete(4);
    await advance(3000);
    complete(5);
    await advance(60_000);
    expect([a.pose, b.pose]).toEqual([light(1, 13), light(2, -14)]);
    expect(requests).toHaveLength(6);
    expect(terminate).not.toHaveBeenCalled();
});

test('a busy sibling cannot postpone recovery of an earlier lost reply', async () => {
    const { bind, requests, complete } = fixture();
    const a = bind(light(1, 0));
    const b = bind(light(2, -1));
    await advance();
    complete(1);
    await advance(4000);
    b.setLight(light(2, -5));
    await advance();
    complete(2);
    await advance(1000);
    await advance(300);
    expect(requests).toHaveLength(4);
    complete(3);
    await advance();
    expect([a.pose, b.pose]).toEqual([light(1, 0), light(2, -5)]);
});

test('a silent Worker gets one bounded recovery attempt, even if both replies were lost', async () => {
    const { bind, requests, complete, terminate } = fixture();
    const a = bind(light(1, 1));
    const b = bind(light(2, 2));
    await advance();
    await advance(5000);
    await advance(10_000);
    await advance(5000);
    await advance(60_000);
    expect(requests).toHaveLength(4);
    expect(terminate).not.toHaveBeenCalled();
    complete(2);
    complete(3);
    await advance(500);
    expect(requests).toHaveLength(4);
    expect([a.pose, b.pose]).toEqual([light(1, 1), light(2, 2)]);
});

test('a late response for a disabled sibling cannot strand a lost tile', async () => {
    const { bind, requests, complete } = fixture();
    const a = bind(light(1, 1));
    const b = bind(light(2, 2));
    await advance();
    await advance(6000);
    a.setLight(null);
    complete(0);
    await advance(10_000);
    expect(requests).toHaveLength(3);
    complete(2);
    await advance();
    expect(a.pose).toBeNull();
    expect(b.pose).toEqual(light(2, 2));
});

test('a late tile from a disposed lamp grants one new retry to the surviving lamp', async () => {
    const { bind, requests, complete, terminate } = fixture();
    const updated = jest.fn();
    const a = bind(light(1, 1), updated);
    const b = bind(light(2, 2));
    await advance();
    await advance(5000);
    await advance(10_000);
    expect(requests).toHaveLength(4);
    await advance(6000);
    a.dispose();
    complete(2);
    b.setLight(light(2, 3));
    await advance(9000);
    expect(requests).toHaveLength(4);
    // Duplicate and reordered acknowledgements must not reset the deadline.
    complete(2);
    complete(0);
    await advance(1000);
    expect(requests).toHaveLength(5);
    expect(requests[4].position[0]).toBe(3);
    await advance(5000);
    complete(2);
    await advance(45_000);
    expect(requests).toHaveLength(5);
    expect(terminate).not.toHaveBeenCalled();
    expect(updated).not.toHaveBeenCalled();
    // The slow recovery result still matches B and needs no extra retry.
    complete(4);
    await advance();
    expect(requests).toHaveLength(5);
    expect(b.pose).toEqual(light(2, 3));
});

test('progress just before recovery postpones the retry of a tile that is still running', async () => {
    const { bind, requests, complete } = fixture();
    const a = bind(light(1, 1));
    const b = bind(light(2, 2));
    await advance();
    await advance(5000);
    await advance(9000);
    complete(0);
    await advance();
    await advance(1000);
    expect(requests.map((tile) => tile.position[0])).toEqual([1, 2]);
    expect(a.pose).toEqual(light(1, 1));
    await advance(2000);
    complete(1);
    await advance();
    expect(requests).toHaveLength(2);
    expect(b.pose).toEqual(light(2, 2));
});

test('disposal removes only that solver’s live or expired requests even with identical poses', async () => {
    const { bind, complete, terminate } = fixture();
    const depth = jest.spyOn(PointShadowClient.prototype, 'evaluatePointDepth');
    const keeper = bind(light(1, 1));
    const transient = bind(light(1, 1));
    await advance();
    const client = depth.mock.instances[0] as unknown as { pending: Map<number, unknown>; expired: Map<number, unknown> };
    const counts = (): number[] => [client.pending.size, client.expired.size];
    expect(counts()).toEqual([2, 0]);
    transient.dispose();
    expect(counts()).toEqual([1, 0]);
    const others = Array.from({ length: 8 }, () => bind(light(1, 1)));
    await advance();
    await advance(5000);
    expect(counts()).toEqual([9, 9]);
    others.forEach((solver) => solver.dispose());
    expect(counts()).toEqual([1, 1]);
    expect(terminate).not.toHaveBeenCalled();
    complete(0);
    await advance(500);
    expect(depth).toHaveBeenCalledTimes(10);
    expect(keeper.pose).toEqual(light(1, 1));
    expect(counts()).toEqual([0, 0]);
    keeper.dispose();
    expect(terminate).toHaveBeenCalledTimes(1);
});

test('actual Worker failure still rejects all in-flight lights and clears their maps', async () => {
    const { bind, complete, kill, terminate } = fixture();
    const a = bind(light(1, 0));
    const b = bind(light(2, 0));
    await advance();
    complete(0);
    complete(1);
    await advance(50);
    a.setLight(light(1, 1));
    b.setLight(light(2, 2));
    await advance();
    const warnings = jest.spyOn(debug, 'warn').mockImplementation(() => {});
    warnings.mockClear();
    kill();
    await advance();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(a.available || b.available).toBe(false);
    expect(a.pose).toBeNull();
    expect(b.pose).toBeNull();
    expect(warnings).toHaveBeenCalledTimes(2);
});

test('mask changes invalidate a stationary light, reject late replies and recover from an empty layer', async () => {
    const { bind, requests, complete, capture } = fixture();
    const pose = (visibility: number): PointShadowPose => ({ ...light(1, 0), visibility });
    const field = bind(pose(1));
    await advance();
    complete(0);
    await advance(50);
    expect(field.pose).toEqual(pose(1));
    field.setLight(pose(2));
    expect(field.pose).toBeNull();
    await advance();
    field.setLight(pose(4));
    complete(1);
    await advance(50);
    await advance(50);
    expect(field.pose).toBeNull();
    expect(requests.map((request) => request.visibility)).toEqual([1, 2, 4]);
    complete(2, 'noCasters');
    await advance();
    await advance(500);
    expect(field.available).toBe(true);
    expect(field.pose).toBeNull();
    expect(requests).toHaveLength(3);
    field.setLight(pose(1));
    await advance();
    complete(3);
    await advance();
    expect(field.pose).toEqual(pose(1));
    expect(capture).toHaveBeenCalledTimes(1);
});

test('a live field sends a layer-only change and a zero mask immediately unpublishes the map', async () => {
    const { capture, requests, complete } = fixture();
    const scene = {} as Scene;
    const field = createPointShadowField(scene, capture);
    const lamp = {
        uuid: 'lamp',
        range: 8,
        visibility: 1,
        enabledInHierarchy: true,
        node: { scene, worldPosition: { x: 1, y: 1, z: 1 } },
    } as unknown as PointLight;
    try {
        field.setLight(lamp);
        await advance();
        complete(0);
        await advance(50);
        expect(field.result?.position).toEqual([1, 1, 1]);
        lamp.visibility = 2;
        field.setLight(lamp);
        expect(field.result).toBeNull();
        await advance();
        expect(requests.map((request) => request.visibility)).toEqual([1, 2]);
        complete(1);
        await advance(50);
        expect(field.result?.position).toEqual([1, 1, 1]);
        lamp.visibility = 0;
        field.setLight(lamp);
        expect(field.result).toBeNull();
        await advance(500);
        expect(requests).toHaveLength(2);
        expect(capture).toHaveBeenCalledTimes(1);
    } finally {
        field.dispose();
    }
});
