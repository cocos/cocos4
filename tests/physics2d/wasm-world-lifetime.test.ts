import { Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { B2, waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../cocos/2d/components/graphics';
import '../../exports/physics-2d-box2d-wasm';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, EPhysics2DDrawFlags, HingeJoint2D,
    PhysicsSystem2D, PolygonCollider2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await waitForBox2dWasmInstantiation();
    PhysicsSystem2D.constructAndRegister();
});

test('repeated disposal releases the v2 WASM world and its callback handles', () => {
    director.runSceneImmediate(new Scene('empty'));
    PhysicsSystem2D.instance.physicsWorld.destroy!();
    const before = B2.count_emval_handles();
    const capacity = B2.HEAP8.buffer.byteLength;
    for (let i = 0; i < 500; ++i) {
        selector.switchTo('box2d-wasm');
        PhysicsSystem2D.instance.physicsWorld.destroy!();
    }
    expect(B2.count_emval_handles()).toBe(before);
    expect(B2.HEAP8.buffer.byteLength).toBe(capacity);
});

test('v2 WASM queries reuse the same result array across a legacy world switch', () => {
    const scene = new Scene('shared results');
    director.runSceneImmediate(scene);
    selector.switchTo('box2d-wasm');
    const system = PhysicsSystem2D.instance;
    const previous = system.physicsWorld;
    const hits = previous.testPoint(Vec2.ZERO);
    selector.switchTo('box2d-wasm');
    const node = new Node('box');
    scene.addChild(node);
    const box = node.addComponent(BoxCollider2D);
    expect(system.testPoint(Vec2.ZERO) === hits).toBe(true);
    expect(hits).toContain(box);
    previous.destroy!();
    expect(hits).toContain(box);
    director.runSceneImmediate(new Scene('empty'));
    PhysicsSystem2D.instance.physicsWorld.destroy!();
    expect(hits).toHaveLength(0);
});

test('a same-backend v2 switch keeps the old world alive until disposed without breaking the replacement', () => {
    const scene = new Scene('replacement');
    director.runSceneImmediate(scene);
    selector.switchTo('box2d-wasm');
    const previous = PhysicsSystem2D.instance.physicsWorld;
    selector.switchTo('box2d-wasm');
    expect(previous).not.toBe(PhysicsSystem2D.instance.physicsWorld);
    expect(previous.impl.isDeleted()).toBe(false);
    previous.step(1 / 60, 10, 10);
    previous.destroy!();
    expect(previous.impl.isDeleted()).toBe(true);

    const system = PhysicsSystem2D.instance;
    const node = new Node('sensor');
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    body.enabledContactListener = true;
    const sensor = node.addComponent(BoxCollider2D);
    sensor.sensor = true;
    sensor.apply();
    const onBegin = jest.fn();
    sensor.on(Contact2DType.BEGIN_CONTACT, onBegin);

    const other = new Node('solid');
    scene.addChild(other);
    other.addComponent(BoxCollider2D);
    system.step(1 / 60);
    expect(onBegin).toHaveBeenCalledTimes(1);
    expect(system.testPoint(Vec2.ZERO)).toContain(sensor);
    expect(system.raycast(new Vec2(-100, 0), new Vec2(100, 0))).toHaveLength(1);
    director.runSceneImmediate(new Scene('empty'));
    PhysicsSystem2D.instance.physicsWorld.destroy!();
});

test('the v2 WASM world reuses its native debug drawer across scenes and releases it on disposal', () => {
    const loadScene = (): void => {
        const scene = new Scene('draw');
        // Keep rendering disabled in the headless test while creating real graphics nodes.
        const canvas = new Node('Canvas');
        canvas.active = false;
        scene.addChild(canvas);
        director.runSceneImmediate(scene);
    };
    loadScene();
    PhysicsSystem2D.instance.physicsWorld.destroy!();
    const before = B2.count_emval_handles();
    selector.switchTo('box2d-wasm');
    const system = PhysicsSystem2D.instance;
    const withoutDrawer = B2.count_emval_handles();
    system.debugDrawFlags = EPhysics2DDrawFlags.Shape;
    system.physicsWorld.drawDebug();
    expect(B2.count_emval_handles()).toBe(withoutDrawer + 1);
    loadScene();
    system.physicsWorld.drawDebug();
    expect(B2.count_emval_handles()).toBe(withoutDrawer + 1);
    system.debugDrawFlags = EPhysics2DDrawFlags.None;
    PhysicsSystem2D.instance.physicsWorld.destroy!();
    expect(B2.count_emval_handles()).toBe(before);
});

test('rebuilding v2 WASM fixtures and joints releases the original shapes and definitions', () => {
    const scene = new Scene('rebuild');
    director.runSceneImmediate(scene);
    selector.switchTo('box2d-wasm');
    const node = new Node('owner');
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    const box = node.addComponent(BoxCollider2D);
    const circle = node.addComponent(CircleCollider2D);
    const polygon = node.addComponent(PolygonCollider2D);
    const hinge = node.addComponent(HingeJoint2D);
    const mass = body.getMass();
    const polygons = jest.spyOn(B2, 'PolygonShapeDelete');
    const circles = jest.spyOn(B2, 'CircleShapeDelete');
    const definitions = jest.spyOn(B2.RevoluteJointDef.prototype, 'delete');
    try {
        for (let i = 0; i < 10; ++i) {
            box.apply();
            circle.apply();
            polygon.apply();
            hinge.apply();
        }
        expect(polygons).toHaveBeenCalledTimes(20);
        expect(circles).toHaveBeenCalledTimes(10);
        expect(definitions).toHaveBeenCalledTimes(10);
        expect(body.getMass()).toBeCloseTo(mass);
        expect(hinge.impl?.impl).toBeTruthy();
    } finally {
        definitions.mockRestore();
        circles.mockRestore();
        polygons.mockRestore();
        director.runSceneImmediate(new Scene('empty'));
        PhysicsSystem2D.instance.physicsWorld.destroy!();
    }
});
