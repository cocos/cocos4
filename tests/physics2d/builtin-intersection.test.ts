import { Rect, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, PhysicsSystem2D, PolygonCollider2D, selector,
} from '../../exports/physics-2d-framework';
import type { IColliderIntersection2D } from '../../exports/physics-2d-framework';

let scene: Scene;
let system: PhysicsSystem2D;

function nodeAt (x: number, y: number, parent: Node = scene): Node {
    const node = new Node();
    node.setPosition(x, y, 0);
    parent.addChild(node);
    return node;
}

function boxAt (x: number, y: number, width: number, height: number, parent: Node = scene): BoxCollider2D {
    const box = nodeAt(x, y, parent).addComponent(BoxCollider2D);
    box.size.set(width, height);
    return box;
}

function circleAt (x: number, y: number, radius: number): CircleCollider2D {
    const circle = nodeAt(x, y).addComponent(CircleCollider2D);
    circle.radius = radius;
    return circle;
}

function expectVec (point: Readonly<Vec2>, x: number, y: number): void {
    expect(point.x).toBeCloseTo(x, 6);
    expect(point.y).toBeCloseTo(y, 6);
}

function pointAt (result: IColliderIntersection2D, x: number, y: number): IColliderIntersection2D['points'][number] {
    const hit = result.points.find(({ point }) => Math.hypot(point.x - x, point.y - y) < 1e-6);
    expect(hit).toBeDefined();
    return hit!;
}

beforeAll(() => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    PhysicsSystem2D.constructAndRegister();
});

beforeEach(() => {
    scene = new Scene('Builtin intersections');
    director.runSceneImmediate(scene);
    selector.switchTo('builtin');
    system = PhysicsSystem2D.instance;
});

test('a box without an authored angle keeps the legacy corners and bounds under a mirrored parent', () => {
    const parent = nodeAt(15, -9);
    parent.setScale(-3, 0.5, 1);
    const box = boxAt(7, 2, 12, 4, parent);
    box.node.angle = 35;
    box.offset = new Vec2(3, -2);
    system.step(1 / 60);

    // The original Builtin path transformed the offset rectangle with the full world matrix.
    const bounds = new Rect(-3, -4, 12, 4);
    const corners = [new Vec2(), new Vec2(), new Vec2(), new Vec2()] as const;
    bounds.transformMat4ToPoints(box.node.worldMatrix, ...corners);
    expect(box.angle).toBe(0);
    expect(box.worldPoints).toEqual(corners);
    expect(box.worldAABB).toEqual(bounds.transformMat4(box.node.worldMatrix));
});

test('manual Builtin steps run after-step work inside the contact callback', () => {
    const box = boxAt(0, 0, 6, 2);
    boxAt(0, 0, 2, 6);
    const order: string[] = [];
    box.on(Contact2DType.BEGIN_CONTACT, () => {
        expect(system.stepping).toBe(false);
        system._callAfterStep(box, () => { order.push('operation'); });
        order.push('callback finished');
    });

    system.step(1 / 60);
    expect(order).toEqual(['operation', 'callback finished']);
    expect(system.stepping).toBe(false);
});

test('reports separate tangents at each crossing of two boxes', () => {
    expect(system.supportsColliderIntersections).toBe(true);
    const a = boxAt(0, 0, 6, 2);
    const b = boxAt(0, 0, 2, 6);
    const result = system.intersectColliders(a, b);
    expect(result.overlaps).toBe(true);
    expect(result.points).toHaveLength(4);
    expect(result.segments).toHaveLength(0);
    for (const x of [-1, 1]) {
        for (const y of [-1, 1]) {
            const hit = pointAt(result, x, y);
            expect(hit.tangentsA).toHaveLength(1);
            expect(hit.tangentsB).toHaveLength(1);
            expectVec(hit.tangentsA[0], y, 0);
            expectVec(hit.tangentsB[0], 0, -x);
        }
    }

    const reversed = system.intersectColliders(b, a);
    const hit = pointAt(reversed, 1, 1);
    expectVec(hit.tangentsA[0], 0, -1);
    expectVec(hit.tangentsB[0], 1, 0);
});

test('deduplicates corner contacts and reports both incident tangents for each shape', () => {
    const a = boxAt(0, 0, 4, 4);
    const b = boxAt(4, 4, 4, 4);
    const result = system.intersectColliders(a, b);
    expect(result.overlaps).toBe(true);
    expect(result.points).toHaveLength(1);
    expect(result.segments).toHaveLength(0);
    const hit = pointAt(result, 2, 2);
    expect(hit.tangentsA).toEqual(expect.arrayContaining([new Vec2(1, 0), new Vec2(0, -1)]));
    expect(hit.tangentsA).toHaveLength(2);
    expect(hit.tangentsB).toEqual(expect.arrayContaining([new Vec2(0, 1), new Vec2(-1, 0)]));
    expect(hit.tangentsB).toHaveLength(2);
});

test('reports a collinear shared edge and keeps its two directions', () => {
    const a = boxAt(0, 0, 4, 4);
    const b = boxAt(3, 0, 2, 2);
    const result = system.intersectColliders(a, b);
    expect(result.overlaps).toBe(true);
    expect(result.points).toHaveLength(2);
    expect(result.segments).toHaveLength(1);
    const [segment] = result.segments;
    expectVec(segment.start, 2, 1);
    expectVec(segment.end, 2, -1);
    expectVec(segment.tangentA, 0, -1);
    expectVec(segment.tangentB, 0, 1);
    expect(pointAt(result, 2, 1).tangentsB).toHaveLength(2);
    expect(pointAt(result, 2, -1).tangentsB).toHaveLength(2);

    const identical = system.intersectColliders(a, boxAt(0, 0, 4, 4));
    expect(identical.segments).toHaveLength(4);
    expect(identical.points).toHaveLength(4);
});

test('distinguishes containment from disjoint shapes without inventing boundary contacts', () => {
    const a = boxAt(0, 0, 12, 12);
    const b = boxAt(0, 0, 2, 2);
    const circle = circleAt(0, 0, 2);
    expect(system.intersectColliders(a, b)).toEqual({ overlaps: true, points: [], segments: [], coincidentBoundary: false });
    expect(system.intersectColliders(circle, a)).toEqual({ overlaps: true, points: [], segments: [], coincidentBoundary: false });
    expect(system.intersectColliders(circle, b)).toEqual({ overlaps: true, points: [], segments: [], coincidentBoundary: false });
    circle.node.setPosition(20, 0, 0);
    expect(system.intersectColliders(circle, a)).toEqual({ overlaps: false, points: [], segments: [], coincidentBoundary: false });
});

test('reports circle crossings, outer and inner tangency, and a coincident boundary', () => {
    const a = circleAt(0, 0, 5);
    const b = circleAt(8, 0, 5);
    const result = system.intersectColliders(a, b);
    expect(result.overlaps).toBe(true);
    expect(result.points).toHaveLength(2);
    const above = pointAt(result, 4, 3);
    expectVec(above.tangentsA[0], -0.6, 0.8);
    expectVec(above.tangentsB[0], -0.6, -0.8);
    pointAt(result, 4, -3);

    b.node.setPosition(10, 0, 0);
    const external = system.intersectColliders(a, b);
    expect(external.points).toHaveLength(1);
    const hit = pointAt(external, 5, 0);
    expectVec(hit.tangentsA[0], 0, 1);
    expectVec(hit.tangentsB[0], 0, -1);

    b.radius = 2;
    b.node.setPosition(3, 0, 0);
    const internal = system.intersectColliders(a, b);
    expect(internal.points).toHaveLength(1);
    expectVec(pointAt(internal, 5, 0).tangentsB[0], 0, 1);
    b.node.setPosition(0, 0, 0);
    expect(system.intersectColliders(a, b)).toEqual({ overlaps: true, points: [], segments: [], coincidentBoundary: false });
    b.radius = 5;
    expect(system.intersectColliders(a, b)).toEqual({ overlaps: true, points: [], segments: [], coincidentBoundary: true });
});

test('reports circle intersections with box edges and polygon edges in either argument order', () => {
    const circle = circleAt(0, 0, 5);
    const box = boxAt(0, 0, 8, 16);
    const boxResult = system.intersectColliders(box, circle);
    expect(boxResult.points).toHaveLength(4);
    const hit = pointAt(boxResult, 4, 3);
    expectVec(hit.tangentsA[0], 0, -1);
    expectVec(hit.tangentsB[0], -0.6, 0.8);

    const tangent = system.intersectColliders(circle, boxAt(0, 7, 8, 4));
    expect(tangent.overlaps).toBe(true);
    expect(tangent.points).toHaveLength(1);
    expectVec(pointAt(tangent, 0, 5).tangentsA[0], -1, 0);

    circle.radius = 2;
    const polygon = nodeAt(0, 0).addComponent(PolygonCollider2D);
    polygon.points = [new Vec2(0, -4), new Vec2(0, 4), new Vec2(8, 0)];
    const polygonResult = system.intersectColliders(circle, polygon);
    expect(polygonResult.points).toHaveLength(2);
    const top = pointAt(polygonResult, 0, 2);
    expectVec(top.tangentsA[0], -1, 0);
    expectVec(top.tangentsB[0], 0, 1);
});

test('handles a circle in a concave notch independently of bounding box overlap', () => {
    const polygon = nodeAt(0, 0).addComponent(PolygonCollider2D);
    polygon.points = [
        new Vec2(-6, -6), new Vec2(6, -6), new Vec2(6, 6), new Vec2(2, 6),
        new Vec2(2, -2), new Vec2(-2, -2), new Vec2(-2, 6), new Vec2(-6, 6),
    ];
    const circle = circleAt(0, 2, 1);
    expect(system.intersectColliders(polygon, circle).overlaps).toBe(false);
    circle.radius = 3;
    const result = system.intersectColliders(polygon, circle);
    expect(result.overlaps).toBe(true);
    expect(result.points).toHaveLength(4);
    pointAt(result, 2, 2 + Math.sqrt(5));
    pointAt(result, -2, 2 - Math.sqrt(5));
});

test('uses the transformed world shape immediately and keeps earlier results', () => {
    const parent = nodeAt(20, 12);
    parent.setScale(2, 1, 1);
    parent.angle = 90;
    const box = boxAt(0, 0, 2, 2, parent);
    const circle = circleAt(21, 12, 1);
    const original = system.intersectColliders(box, circle);
    expect(original.points).toHaveLength(2);
    const first = pointAt(original, 21, 13);
    expectVec(first.tangentsA[0], 0, -1);
    expectVec(first.tangentsB[0], -1, 0);

    parent.setPosition(60, 10, 0);
    expect(system.intersectColliders(box, circle).overlaps).toBe(false);
    expectVec(first.point, 21, 13);
});

test('keeps queries separate from overlap events and same-node filtering', () => {
    const a = boxAt(0, 0, 6, 2);
    const b = boxAt(0, 0, 2, 6);
    const begin = jest.fn();
    a.on(Contact2DType.BEGIN_CONTACT, begin);
    expect(system.intersectColliders(a, b).overlaps).toBe(true);
    expect(begin).not.toHaveBeenCalled();
    system.step(1 / 60);
    expect(begin).toHaveBeenCalledTimes(1);
    b.enabled = false;
    expect(system.intersectColliders(a, b).overlaps).toBe(true);

    const sameNode = a.node.addComponent(BoxCollider2D);
    sameNode.size.set(2, 6);
    expect(system.intersectColliders(a, sameNode).points).toHaveLength(4);
    system.step(1 / 60);
    expect(begin).toHaveBeenCalledTimes(1);
});

test('reports point geometry without inventing a tangent', () => {
    const point = circleAt(5, 0, 0);
    const circle = circleAt(0, 0, 5);
    const result = system.intersectColliders(point, circle);
    expect(result.points).toHaveLength(1);
    const hit = pointAt(result, 5, 0);
    expect(hit.tangentsA).toHaveLength(0);
    expectVec(hit.tangentsB[0], 0, 1);
});

test('reports one shared segment for two boxes collapsed to the same axis', () => {
    const a = boxAt(0, 0, 0, 6);
    const b = boxAt(0, 1, 0, 2);
    const result = system.intersectColliders(a, b);
    expect(result.overlaps).toBe(true);
    expect(result.segments).toHaveLength(1);
    expect(result.points).toHaveLength(2);
    expectVec(result.segments[0].start, 0, 0);
    expectVec(result.segments[0].end, 0, 2);
    expect(pointAt(result, 0, 0).tangentsA).toHaveLength(2);
    expect(pointAt(result, 0, 2).tangentsB).toHaveLength(2);
});

test('rejects invalid colliders and unsupported backends', () => {
    const a = boxAt(0, 0, 2, 2);
    const b = boxAt(1, 0, 2, 2);
    const inactiveNode = new Node();
    const uninitialized = inactiveNode.addComponent(BoxCollider2D);
    expect(() => system.intersectColliders(a, uninitialized)).toThrow('initialized Builtin');
    inactiveNode.destroy();
    b.destroy();
    expect(() => system.intersectColliders(a, b)).toThrow('valid Builtin');

    director.runSceneImmediate(new Scene('Unsupported query backend'));
    selector.switchTo('box2d');
    expect(system.supportsColliderIntersections).toBe(false);
    expect(() => system.intersectColliders(a, b)).toThrow('only supported by the Builtin backend');
});

test('a shared edge stays collinear under a translated and rotated parent in either order', () => {
    const parent = nodeAt(960, 540);
    const a = boxAt(0, 0, 40, 40, parent);
    const b = boxAt(30, 0, 20, 20, parent);
    for (let degrees = 0; degrees < 90; ++degrees) {
        parent.angle = degrees;
        for (const result of [system.intersectColliders(a, b), system.intersectColliders(b, a)]) {
            expect(result.points).toHaveLength(2);
            expect(result.segments).toHaveLength(1);
            const [edge] = result.segments;
            expect(Vec2.distance(edge.start, edge.end)).toBeCloseTo(20, 5);
            expect(Vec2.dot(edge.tangentA, edge.tangentB)).toBeCloseTo(-1, 5);
        }
    }
});

test('nearly parallel edges crossing at a single point are not reported as a shared edge', () => {
    const a = boxAt(0, 0, 1000, 10);
    const b = boxAt(0, 10, 800, 10);
    b.node.angle = 0.00001;
    const result = system.intersectColliders(a, b);
    expect(result.segments).toHaveLength(0);
    expect(result.points).toHaveLength(2);
    expect(result.points.some(({ point }) => Math.abs(point.x) < 0.001 && Math.abs(point.y - 5) < 1e-6)).toBe(true);
});
