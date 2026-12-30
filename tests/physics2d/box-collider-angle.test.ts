import { Rect, Vec2, toRadian } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { deserialize } from '../../cocos/serialization';
import { Node, Scene } from '../../cocos/scene-graph';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { BoxCollider2D, ERaycast2DType, ERigidBody2DType, PhysicsSystem2D, RigidBody2D, selector } from '../../exports/physics-2d-framework';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';

const dt = 1 / 60;
let scene: Scene;
let physics: PhysicsSystem2D;

function addNode (x: number, y: number): Node {
    const node = new Node();
    node.setPosition(x, y, 0);
    scene.addChild(node);
    return node;
}

function addBox (node: Node, width: number, height: number, offset: Vec2, angle: number): BoxCollider2D {
    const box = node.addComponent(BoxCollider2D);
    box.size.set(width, height);
    box.offset = offset;
    box.angle = angle;
    box.apply();
    return box;
}

function expectCoord (point: Readonly<Vec2>, x: number, y: number): void {
    expect(point.x).toBeCloseTo(x, 3);
    expect(point.y).toBeCloseTo(y, 3);
}

function expectBoxWidthAxis (box: BoxCollider2D, degrees: number, width: number): void {
    const radians = toRadian(degrees);
    const [first, , , last] = box.worldPoints;
    expectCoord(new Vec2(last.x - first.x, last.y - first.y), Math.cos(radians) * width, Math.sin(radians) * width);
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
});

test('serializes the independent angle and keeps the zero default', () => {
    const defaultBox = deserialize({ __type__: 'cc.BoxCollider2D' }) as BoxCollider2D;
    const angledBox = deserialize({ __type__: 'cc.BoxCollider2D', _angle: -32.5 }) as BoxCollider2D;
    expect(defaultBox.angle).toBe(0);
    expect(angledBox.angle).toBe(-32.5);
    expect(() => { angledBox.angle = Number.NaN; }).toThrow(RangeError);
    expect(angledBox.angle).toBe(-32.5);
});

describe.each(['builtin', 'box2d', 'box2d-wasm', 'box2d-v3'])('%s box angles', (backend) => {
    beforeEach(() => {
        scene = new Scene(backend);
        director.runSceneImmediate(scene);
        selector.switchTo(backend);
        physics = PhysicsSystem2D.instance;
        physics.gravity = new Vec2();
        physics.resetAccumulator();
    });

    if (backend !== 'box2d-v3') {
        test('a box without an authored angle preserves its corners under a mirrored nonuniform parent', () => {
            const parent = addNode(15, -9);
            parent.setScale(-3, 0.5, 1);
            const node = addNode(7, 2);
            node.setParent(parent);
            node.angle = 35;
            const box = node.addComponent(BoxCollider2D);
            box.size.set(12, 4);
            box.offset = new Vec2(3, -2);
            box.apply();
            director.tick(dt * 2);

            // The original path transformed the offset rectangle with the full world matrix.
            const bounds = new Rect(-3, -4, 12, 4);
            const corners = [new Vec2(), new Vec2(), new Vec2(), new Vec2()] as const;
            bounds.transformMat4ToPoints(node.worldMatrix, ...corners);
            expect(box.angle).toBe(0);
            expect(box.worldPoints).toEqual(corners);
            if (backend !== 'builtin') {
                // Ground-body fixtures historically use the absolute scale to place the offset.
                const { worldPosition, worldScale } = node;
                const y = worldPosition.y - 2 * Math.abs(worldScale.y);
                const dx = 6 * Math.abs(worldScale.x);
                expect(physics.testPoint(new Vec2(worldPosition.x + dx, y))).toContain(box);
                expect(physics.testPoint(new Vec2(worldPosition.x - dx, y))).not.toContain(box);
            } else {
                expect(box.worldAABB).toEqual(bounds.transformMat4(node.worldMatrix));
            }
        });
    }

    test('two boxes on the same node retain independent fixture angles', () => {
        const node = addNode(256, 128);
        if (backend !== 'builtin') {
            node.addComponent(RigidBody2D).type = ERigidBody2DType.Static;
        }

        const left = addBox(node, 64, 12, new Vec2(-64, 0), -90);
        const right = addBox(node, 64, 12, new Vec2(64, 0), 30);
        director.tick(dt * 2);

        expectBoxWidthAxis(left, -90, 64);
        expectBoxWidthAxis(right, 30, 64);
        expect(physics.testPoint(new Vec2(192, 152))).toContain(left);
        expect(physics.testPoint(new Vec2(216, 128))).not.toContain(left);
        expect(physics.testPoint(new Vec2(340, 140))).toContain(right);
        expect(physics.testPoint(new Vec2(320, 152))).not.toContain(right);
        if (backend !== 'builtin') {
            const [hit] = physics.raycast(new Vec2(182, 152), new Vec2(202, 152), ERaycast2DType.Closest);
            expect(hit.collider === left).toBe(true);
            expectCoord(hit.point, 186, 152);
        }

        right.angle = 90;
        right.apply();
        director.tick(dt);
        expect(node.getAngle2D()).toBe(0);
        expectBoxWidthAxis(left, -90, 64);
        expectBoxWidthAxis(right, 90, 64);
        expect(physics.testPoint(new Vec2(340, 140))).not.toContain(right);
        expect(physics.testPoint(new Vec2(320, 152))).toContain(right);
    });

    test('a bodyless box rotates around its offset', () => {
        const node = addNode(80, 44);
        node.angle = 90;
        node.setScale(2, 0.5, 1);
        const box = addBox(node, 24, 16, new Vec2(4, 8), 30);
        director.tick(dt * 2);

        expectBoxWidthAxis(box, 120, 48);
        const [p0, , p2] = box.worldPoints;
        expectCoord(new Vec2((p0.x + p2.x) / 2, (p0.y + p2.y) / 2), 76, 52);

        // A v2 ground fixture rotates around its original center using its own angle.
        const isV2 = backend === 'box2d' || backend === 'box2d-wasm';
        const nearWidthAxis = isV2 ? new Vec2(105, 58) : new Vec2(66, 69);
        const outside = isV2 ? new Vec2(66, 69) : new Vec2(95, 52);
        expect(physics.testPoint(nearWidthAxis)).toContain(box);
        expect(physics.testPoint(outside)).not.toContain(box);
    });

    test('a bodyless box keeps its fixture and world points continuous through zero angle', () => {
        const node = addNode(80, 44);
        node.angle = 90;
        node.setScale(2, 0.5, 1);
        const box = addBox(node, 24, 16, new Vec2(4, 8), 0);
        director.tick(dt * 2);

        const isV2 = backend === 'box2d' || backend === 'box2d-wasm';
        const onWidthAxis = isV2 ? new Vec2(108, 48) : new Vec2(76, 72);
        const outside = isV2 ? new Vec2(88, 68) : new Vec2(96, 52);
        expect(physics.testPoint(onWidthAxis)).toContain(box);
        expect(physics.testPoint(outside)).not.toContain(box);
        const original = box.worldPoints.map((point) => new Vec2(point));

        for (const angle of [-0.0001, 0.0001, 0]) {
            box.angle = angle;
            box.apply();
            director.tick(dt * 2);
            expect(physics.testPoint(onWidthAxis)).toContain(box);
            expect(physics.testPoint(outside)).not.toContain(box);
            box.worldPoints.forEach((point, index) => expectCoord(point, original[index].x, original[index].y));
        }
    });

    test('a box rotates around the same transformed center under a nonuniform ancestor', () => {
        const parent = addNode(0, 0);
        parent.setScale(4, 1, 1);
        const node = addNode(0, 0);
        node.setParent(parent);
        node.angle = 45;
        const box = addBox(node, 80, 20, new Vec2(60, 0), 0);
        director.tick(dt * 2);
        const original = box.worldPoints.map((point) => new Vec2(point));
        const center = new Vec2((original[0].x + original[2].x) / 2, (original[0].y + original[2].y) / 2);

        box.angle = 30;
        box.apply();
        director.tick(dt * 2);
        box.worldPoints.forEach((point, index) => {
            const expected = original[index].subtract(center).rotate(toRadian(30)).add(center);
            expectCoord(point, expected.x, expected.y);
        });
    });
});

describe.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s attached box angle', (backend) => {
    test('an attached mirrored rectangle follows body rotation while preserving its own angle', () => {
        scene = new Scene(backend);
        director.runSceneImmediate(scene);
        selector.switchTo(backend);
        physics = PhysicsSystem2D.instance;
        physics.gravity = new Vec2();
        physics.resetAccumulator();

        const owner = addNode(0, 0);
        owner.angle = 30;
        const body = owner.addComponent(RigidBody2D);
        body.type = ERigidBody2DType.Static;
        const node = addNode(70, 0);
        node.setScale(-2, 0.5, 1);
        node.angle = 90;
        const box = addBox(node, 24, 16, new Vec2(4, 8), -30);
        box.attachedRigidBody = body;
        director.tick(dt * 2);

        expectBoxWidthAxis(box, 60, 48);
        expect(physics.testPoint(new Vec2(76, 9.3205))).toContain(box);
        expect(physics.testPoint(new Vec2(86, -8))).not.toContain(box);
        // The visual node stays in its own hierarchy while the fixture follows the body.
        owner.angle = 120;
        director.tick(dt);
        expectBoxWidthAxis(box, 150, 48);
        expect(physics.testPoint(new Vec2(-9.3205, 76))).toContain(box);
        expect(physics.testPoint(new Vec2(76, 9.3205))).not.toContain(box);
    });
});
