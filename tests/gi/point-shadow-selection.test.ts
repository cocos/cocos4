import { Vec3 } from '../../cocos/core';
import { Model } from '../../cocos/render-scene/scene/model';
import { findPointShadow, publishPointShadow } from '../../cocos/rendering/shadow/point/receiver';
import { PointShadowSolver } from '../../cocos/rendering/shadow/point/point-shadow';
import type { PointShadowBounds } from '../../cocos/rendering/shadow/point/receiver';
import { Node } from '../../cocos/scene-graph/node';
import { Scene } from '../../cocos/scene-graph/scene';

type TestEntry = Parameters<typeof publishPointShadow>[1] & { visibility: number };

describe('point shadow selection for a single model', () => {
    let scene: Scene;
    let model: Model;

    beforeEach(() => {
        scene = new Scene('point shadows');
        model = new Model();
        model.node = new Node('receiver');
        scene.addChild(model.node);
        model.createBoundingShape(new Vec3(-0.25, -0.25, -0.25), new Vec3(0.25, 0.25, 0.25));
    });

    afterEach(() => {
        scene.destroy();
    });

    function publish (position: number[], range: number, bounds?: PointShadowBounds): TestEntry {
        const solver = { receiverPose: { position, range }, beforeRelease: new Set<() => void>(), getBuffer: jest.fn() };
        const entry = { solver, bounds, visibility: model.node.layer };
        publishPointShadow(scene, entry, true);
        return entry;
    }

    test('a closer light outside its range cannot take the only depth map from a light reaching the model', () => {
        const far = publish([4, 0, 0], 8);
        const near = publish([2, 0, 0], 1);
        expect(findPointShadow(scene, model)).toBe(far.solver);
        publishPointShadow(scene, far, false);
        expect(findPointShadow(scene, model)).toBeUndefined();
        model.createBoundingShape(new Vec3(-1.5, -0.25, -0.25), new Vec3(1.5, 0.25, 0.25));
        expect(findPointShadow(scene, model)).toBe(near.solver);
    });

    test('range excludes tangencies and diagonal misses but includes partial overlap and a coincident light', () => {
        const position = [1.25, 0, 0];
        const light = publish(position, 1);
        expect(findPointShadow(scene, model)).toBeUndefined();
        position[0] = 1;
        position[1] = 1;
        expect(findPointShadow(scene, model)).toBeUndefined();
        position[1] = 0.75;
        expect(findPointShadow(scene, model)).toBe(light.solver);
        position[0] = 0;
        position[1] = 0;
        expect(findPointShadow(scene, model)).toBe(light.solver);
    });

    test('only fast moving tiles can advance the deadline once, without increasing the in-flight count', async () => {
        jest.useFakeTimers();
        const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
        const pose = (x: number) => ({ id: 'moving', position: [x, 0, 0] as [number, number, number], range: 12 });
        const trace = jest.fn(async (_position: [number, number, number]) => new Uint16Array(64 * 64));
        const solver = new PointShadowSolver(trace, jest.fn(), jest.fn());
        try {
            solver.setLight(pose(0));
            clock.mockReturnValue(4);
            await Promise.resolve();
            clock.mockReturnValue(10);
            solver.setLight(pose(0.01));
            expect(trace).toHaveBeenCalledTimes(1);
            // A new pose can replace a pending timer but cannot bypass the 60 Hz limit.
            solver.setLight(pose(0.08));
            solver.setLight(pose(0.09));
            expect(trace).toHaveBeenCalledTimes(1);
            clock.mockReturnValue(17);
            jest.advanceTimersByTime(7);
            expect(trace).toHaveBeenCalledTimes(2);
            expect(trace.mock.calls[1][0]).toEqual([0.09, 0, 0]);
            solver.setLight(pose(0.18));
            expect(trace).toHaveBeenCalledTimes(2);
            clock.mockReturnValue(30);
            await Promise.resolve();
            // The slower result returns the solver to 30 Hz, with just the most recent pose queued.
            clock.mockReturnValue(35);
            solver.setLight(pose(0.2));
            jest.advanceTimersByTime(6);
            expect(trace).toHaveBeenCalledTimes(2);
            clock.mockReturnValue(51);
            jest.advanceTimersByTime(16);
            expect(trace).toHaveBeenCalledTimes(3);
            expect(trace.mock.calls[2][0]).toEqual([0.2, 0, 0]);
        } finally {
            solver.dispose();
            clock.mockRestore();
            jest.useRealTimers();
        }
    });

    test('all misses leave the slot free, while one valid hit and a partially faded map still count', async () => {
        const far = publish([2, 0, 0], 8);
        const tile = new Uint16Array(64 * 64).fill(0xffff);
        const pose = (x: number) => ({ id: 'near', position: [x, 0, 0] as [number, number, number], range: 8 });
        jest.useFakeTimers();
        const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
        const trace = jest.fn(async () => tile);
        const solver = new PointShadowSolver(trace, (result) => publishPointShadow(scene, entry, !!result), jest.fn());
        const entry = { visibility: model.node.layer, solver };
        try {
            solver.setLight(pose(0));
            await Promise.resolve();
            expect(solver.pose).toBeNull();
            expect(findPointShadow(scene, model)).toBe(far.solver);
            clock.mockReturnValue(50);
            solver.setLight(pose(0));
            expect(trace).toHaveBeenCalledTimes(1);

            tile[tile.length - 1] = 65534;
            solver.setLight(pose(1));
            await Promise.resolve();
            expect(findPointShadow(scene, model)).toBe(solver);
            solver.setLight(pose(1.2));
            expect(findPointShadow(scene, model)).toBe(solver);
            solver.setLight(pose(1.25));
            expect(findPointShadow(scene, model)).toBe(far.solver);
            solver.setLight(pose(1));
            expect(findPointShadow(scene, model)).toBe(solver);
            tile.fill(65535);
            clock.mockReturnValue(100);
            solver.setLight(pose(1.1));
            // The missed tile replaces the previous valid map.
            jest.runOnlyPendingTimers();
            await Promise.resolve();
            expect(findPointShadow(scene, model)).toBe(far.solver);
        } finally {
            solver.dispose();
            clock.mockRestore();
            jest.useRealTimers();
        }
    });

    test('changing a light mask or model visibility flags updates selection without moving either light', () => {
        const near = publish([1, 0, 0], 4);
        const far = publish([2, 0, 0], 4);
        expect(findPointShadow(scene, model)).toBe(near.solver);
        near.visibility = 1;
        expect(findPointShadow(scene, model)).toBe(far.solver);
        model.visFlags = 1;
        expect(findPointShadow(scene, model)).toBe(near.solver);
        near.visibility = 0;
        expect(findPointShadow(scene, model)).toBe(far.solver);
    });

    test('the smallest explicit region wins only if it covers the center and its light reaches the receiver', () => {
        const region = { min: new Vec3(-1, -1, -1), max: new Vec3(1, 1, 1) };
        const fallback = publish([0, 0, 0], 1);
        publish([2, 0, 0], 1, region);
        expect(findPointShadow(scene, model)).toBe(fallback.solver);
        const explicit = publish([3, 0, 0], 4, region);
        publish([1, 0, 0], 2, { min: new Vec3(-2, -2, -2), max: new Vec3(2, 2, 2) });
        expect(findPointShadow(scene, model)).toBe(explicit.solver);
    });
});
