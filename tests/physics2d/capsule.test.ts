import { Enum, Rect, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import { deserialize } from '../../cocos/serialization';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import {
    CapsuleCollider2D, ECapsuleDirection2D, ECollider2DType, PhysicsSystem2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-v3';

let scene: Scene;

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await waitForBox2D3();
    PhysicsSystem2D.constructAndRegister();
});

beforeEach(() => {
    scene = new Scene('Capsule collider');
    director.runSceneImmediate(scene);
    selector.switchTo('box2d-v3');
});

test('deserializes the capsule type, geometry and defaults', () => {
    const defaultCapsule = deserialize({ __type__: 'cc.CapsuleCollider2D' }) as CapsuleCollider2D;
    const capsule = deserialize({
        __type__: 'cc.CapsuleCollider2D',
        _radius: 8,
        _height: 40,
        _direction: ECapsuleDirection2D.HORIZONTAL,
    }) as CapsuleCollider2D;

    expect(defaultCapsule.radius).toBe(0.5);
    expect(defaultCapsule.height).toBe(2);
    expect(defaultCapsule.direction).toBe(ECapsuleDirection2D.VERTICAL);
    expect(capsule).toBeInstanceOf(CapsuleCollider2D);
    expect(capsule.TYPE).toBe(ECollider2DType.None);
    expect(capsule.radius).toBe(8);
    expect(capsule.height).toBe(40);
    expect(capsule.direction).toBe(ECapsuleDirection2D.HORIZONTAL);
});

test('applies separate axial and radial scales and supports point and AABB queries', () => {
    const node = new Node('Scaled capsule');
    node.setPosition(80, 40, 0);
    node.setScale(2, 0.5, 1);
    scene.addChild(node);
    const capsule = node.addComponent(CapsuleCollider2D);
    capsule.radius = 8;
    capsule.height = 48;
    capsule.offset = new Vec2(3, 4);
    capsule.apply();

    const system = PhysicsSystem2D.instance;
    const bounds = capsule.worldAABB;
    expect(Math.abs(bounds.width - 32)).toBeLessThan(2);
    expect(Math.abs(bounds.height - 48)).toBeLessThan(2);
    expect(system.testAABB(new Rect(69, 17, 34, 50))).toContain(capsule);
    expect(system.testPoint(new Vec2(100, 42))).toContain(capsule);
    expect(system.testPoint(new Vec2(86, 65))).toContain(capsule);
    expect(system.testPoint(new Vec2(101, 65))).not.toContain(capsule);

    capsule.enabled = false;
    expect(system.testPoint(new Vec2(86, 42))).not.toContain(capsule);
    capsule.enabled = true;
    expect(system.testPoint(new Vec2(86, 42))).toContain(capsule);
});

test('rotates a horizontal capsule with its node', () => {
    const node = new Node('Rotated capsule');
    node.angle = 90;
    scene.addChild(node);
    const capsule = node.addComponent(CapsuleCollider2D);
    capsule.radius = 8;
    capsule.height = 40;
    capsule.direction = ECapsuleDirection2D.HORIZONTAL;
    capsule.apply();

    const system = PhysicsSystem2D.instance;
    expect(system.testPoint(new Vec2(0, 18))).toContain(capsule);
    expect(system.testPoint(new Vec2(18, 0))).not.toContain(capsule);
    const [hit] = system.raycast(new Vec2(-50, 0), new Vec2(50, 0));
    expect(hit?.collider).toBe(capsule);
    expect(hit?.point.x).toBeCloseTo(-8, 3);
});

test('uses one capsule mass and falls back to a circle when height equals the diameter', () => {
    const node = new Node('Capsule rigid body');
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    const capsule = node.addComponent(CapsuleCollider2D);
    capsule.radius = 16;
    capsule.height = 64;
    capsule.density = 1;
    capsule.apply();

    // At 32 units per metre, the center-to-center length is 1 m and the radius is 0.5 m.
    expect(body.getMass()).toBeCloseTo(1 + Math.PI * 0.25, 4);

    capsule.height = 32;
    capsule.apply();
    expect(body.getMass()).toBeCloseTo(Math.PI * 0.25, 4);
    expect(PhysicsSystem2D.instance.testPoint(new Vec2(0, 15))).toContain(capsule);
    expect(PhysicsSystem2D.instance.testPoint(new Vec2(0, 17))).not.toContain(capsule);
});

test('capsules do not extend the shared collider enum, even after creating a v3 shape', () => {
    const node = new Node('Capsule');
    scene.addChild(node);
    expect(node.addComponent(CapsuleCollider2D).impl).toBeTruthy();
    expect(Enum.getList(ECollider2DType).map(({ name, value }) => [name, value])).toEqual([
        ['None', 0], ['BOX', 1], ['CIRCLE', 2], ['POLYGON', 3],
    ]);
    expect(ECollider2DType).not.toHaveProperty('CAPSULE');
    expect(ECollider2DType[4]).toBeUndefined();
});

test('reports the backend requirement before creating a shape on Box2D v2', () => {
    selector.switchTo('box2d');
    const capsule = new Node().addComponent(CapsuleCollider2D);
    expect(() => capsule['onLoad']()).toThrow('CapsuleCollider2D requires the Box2D v3 backend.');
});
