import type { Device } from '../../cocos/gfx';
import type { ProbeSceneSnapshot } from '../../cocos/gi/light-probe/runtime/types';
import * as webWorker from '../../cocos/misc/worker';
import { PointLight } from '../../cocos/3d/lights/point-light-component';
import { PointLight as RenderPointLight } from '../../cocos/render-scene/scene/point-light';
import { Node } from '../../cocos/scene-graph/node';
import { SetLightUBO } from '../../cocos/rendering/custom/define';
import { UBOForwardLightEnum, UBONeuralPointShadow } from '../../cocos/rendering/define';
import { createPointShadowSolver, PointShadowPose, PointShadowSolver } from '../../cocos/rendering/shadow/point/point-shadow';
import type { Scene } from '../../cocos/scene-graph/scene';

const red: PointShadowPose = { id: 'red', owner: 1025, range: 8, position: [1, 0, 0] };
const green: PointShadowPose = { id: 'green', owner: 4099, range: 30, position: [2, 0, 0] };
const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

function snapshot (): ProbeSceneSnapshot {
    return {
        positions: new Float32Array(9),
        albedos: new Float32Array(3),
        twoSided: new Uint8Array(1),
        lightDomain: { min: [-8, -8, -8], max: [8, 8, 8] },
    };
}

interface DepthRequest {
    id: number;
    type: string;
    resolution: number;
    position: number[];
    initialRange?: number;
}

type TestWorker = webWorker.IWorker & {
    onError: jest.Mock;
    terminate: jest.Mock;
    postMessage: jest.Mock<void, [DepthRequest]>;
};

function mockWorker (): TestWorker {
    let reply: (message: object) => void;
    return {
        onError: jest.fn(),
        onMessage: (handler: typeof reply): void => { reply = handler; },
        terminate: jest.fn(),
        postMessage: jest.fn(({ id, type, resolution, position }: DepthRequest) => {
            if (type === 'geometry-guide-init-receiver-scene') {
                reply({ type: 'geometry-guide-receivers-ready', id, statistics: { probeCount: 0 } });
            } else {
                const depth = new Uint16Array(resolution ** 2).fill(position[0]);
                reply({ type: 'geometry-guide-point-depth-result', id, resolution, depth });
            }
        }),
    };
}

function uploaded (solver: PointShadowSolver): ArrayBuffer {
    const update = jest.fn();
    solver.getBuffer({ createBuffer: () => ({ update, destroy: jest.fn() }) } as unknown as Device);
    return update.mock.calls[0][0] as ArrayBuffer;
}

test('coincident point lights upload different owners and pooled render lights keep their identity', () => {
    const node = new Node('coincident');
    const data = new Float32Array(UBOForwardLightEnum.COUNT);
    const bind = (light: RenderPointLight): number => {
        const lamp = new PointLight();
        Object.assign(lamp, { node, _light: light });
        lamp.onLoad();
        SetLightUBO(light, false, 1, null, data, 0, data.length);
        const offset = UBOForwardLightEnum.LIGHT_BOUNDING_SIZE_VS_OFFSET;
        const owner = data[offset + 1] + 1024 * data[offset + 2];
        expect(owner).toBeGreaterThan(0);
        expect(owner).toBe(lamp.shadowOwner);
        return owner;
    };
    const pooled = new RenderPointLight();
    const owner = bind(pooled);
    expect(bind(new RenderPointLight())).not.toBe(owner);
    expect(bind(pooled)).toBe(owner);
    node.destroy();
});

describe('point shadow scene ownership', () => {
    const scene = {} as Scene;
    const capture = jest.fn((_cancelled: () => boolean): ProbeSceneSnapshot => snapshot());
    const fields: PointShadowSolver[] = [];
    function bind (pose: PointShadowPose, shared?: Scene): PointShadowSolver {
        const field = createPointShadowSolver(capture, jest.fn(), undefined, shared);
        fields.push(field);
        field.setLight(pose);
        return field;
    }

    afterEach(() => {
        for (const field of fields.splice(0)) field.dispose();
        capture.mockClear();
        jest.restoreAllMocks();
    });

    test('concurrent lights initialize one BVH and retain independent owners, depth maps and ray biases', async () => {
        const worker = mockWorker();
        const open = jest.spyOn(webWorker, 'createWebWorkerFromSource').mockReturnValue(worker);
        const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
        const a = bind(red, scene);
        const b = bind(green, scene);
        await flush();
        expect(capture).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledTimes(1);
        expect(worker.postMessage).toHaveBeenCalledTimes(3);
        expect(worker.postMessage.mock.calls.map(([m]) => m.initialRange)).toEqual([undefined, 8, 30]);
        const first = uploaded(a);
        const second = uploaded(b);
        expect(new Uint16Array(first, 16)[0]).toBe(1);
        expect(new Uint16Array(second, 16)[0]).toBe(2);
        const offset = UBONeuralPointShadow.OWNER_OFFSET * 4;
        expect([...new Float32Array(first, offset, 2)]).toEqual([1, 1]);
        expect([...new Float32Array(second, offset, 2)]).toEqual([3, 4]);
        a.dispose();
        a.dispose();
        expect(worker.terminate).not.toHaveBeenCalled();
        clock.mockReturnValue(100);
        b.setLight({ ...green, position: [3, 0, 0], range: 25 });
        await flush();
        expect(worker.postMessage.mock.calls[3][0]).toMatchObject({ initialRange: 30, range: 25 });
        expect(new Uint16Array(second, 16)[0]).toBe(3);
        b.dispose();
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        bind(red, scene);
        await flush();
        expect(capture).toHaveBeenCalledTimes(2);
    });

    test('disposing the first light during capture does not cancel its sibling', async () => {
        const worker = mockWorker();
        jest.spyOn(webWorker, 'createWebWorkerFromSource').mockReturnValue(worker);
        const a = bind(red, scene);
        const b = bind(green, scene);
        a.dispose();
        expect(capture.mock.calls[0][0]()).toBe(false);
        await flush();
        expect(worker.postMessage).toHaveBeenCalledTimes(2);
        expect(b.pose).toEqual(green);
        expect(a.pose).toBeNull();
        b.dispose();
        expect(capture.mock.calls[0][0]()).toBe(true);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    test('separate scenes and explicit caster captures never share a BVH', async () => {
        const open = jest.spyOn(webWorker, 'createWebWorkerFromSource').mockImplementation(mockWorker);
        bind(red, scene);
        bind(green, {} as Scene);
        bind(red);
        bind(green);
        await flush();
        expect(open).toHaveBeenCalledTimes(4);
        expect(capture).toHaveBeenCalledTimes(4);
    });

    test('a dead Worker cannot poison newly added or previously idle lights', async () => {
        const first = mockWorker();
        const second = mockWorker();
        const open = jest.spyOn(webWorker, 'createWebWorkerFromSource')
            .mockReturnValueOnce(first).mockReturnValueOnce(second);
        const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
        const a = bind(red, scene);
        await flush();
        first.onError.mock.calls[0][0](new Error('lost worker'));
        expect(first.terminate).toHaveBeenCalledTimes(1);
        const b = bind(green, scene);
        await flush();
        clock.mockReturnValue(100);
        a.setLight({ ...red, range: 7 });
        await flush();
        expect(b.pose).toEqual(green);
        expect(a.pose?.range).toBe(7);
        expect(second.postMessage.mock.calls[2][0]).toMatchObject({ initialRange: 8, range: 7 });
        expect(open).toHaveBeenCalledTimes(2);
        expect(second.terminate).not.toHaveBeenCalled();
    });

    test('empty geometry is evicted and can be captured again', async () => {
        const open = jest.spyOn(webWorker, 'createWebWorkerFromSource').mockImplementation(mockWorker);
        capture.mockReturnValueOnce({ ...snapshot(), positions: new Float32Array(0) });
        const a = bind(red, scene);
        const b = bind(green, scene);
        await flush();
        expect(a.available || b.available).toBe(false);
        expect(open).not.toHaveBeenCalled();
        const next = bind(red, scene);
        await flush();
        expect(next.pose).toEqual(red);
        expect(open).toHaveBeenCalledTimes(1);
    });
});
