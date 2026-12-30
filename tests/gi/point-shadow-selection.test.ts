import { Vec3 } from '../../cocos/core';
import { Model } from '../../cocos/render-scene/scene/model';
import { findPointShadow, publishPointShadow } from '../../cocos/rendering/shadow/point/receiver';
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
        const solver = { pose: { position, range }, beforeRelease: new Set<() => void>(), getBuffer: jest.fn() };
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
