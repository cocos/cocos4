import { Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';
import {
    BoxCollider2D, CircleCollider2D, Collider2D, PhysicsSystem2D, PolygonCollider2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';

let scene: Scene;

function addNode (parent: Node = scene): Node {
    const node = new Node();
    parent.addChild(node);
    return node;
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
});

test('Builtin has no Box2D bindings and does not change same-node collider ownership', () => {
    scene = new Scene('builtin');
    director.runSceneImmediate(scene);
    selector.switchTo('builtin');
    const body = addNode().addComponent(RigidBody2D);
    const collider = body.node.addComponent(BoxCollider2D);
    const results: Collider2D[] = [collider];
    expect(body.getAttachedColliders(results)).toBe(0);
    expect(results).toHaveLength(0);
    expect(body.attachedColliderCount).toBe(0);
    expect(collider.body).toBe(body);
});

describe.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s attached collider queries', (backend) => {
    beforeEach(() => {
        scene = new Scene(backend);
        director.runSceneImmediate(scene);
        selector.switchTo(backend);
    });

    test('lists each bound component once, filters sensors and overwrites reusable results', () => {
        const owner = addNode().addComponent(RigidBody2D);
        const box = owner.node.addComponent(BoxCollider2D);
        const sensor = owner.node.addComponent(CircleCollider2D);
        sensor.sensor = true;
        sensor.attachedRigidBody = owner;
        const part = addNode().addComponent(PolygonCollider2D);
        part.points = [new Vec2(0, 0), new Vec2(32, 0), new Vec2(32, 32), new Vec2(16, 8), new Vec2(0, 32)];
        part.attachedRigidBody = owner;
        expect(part.impl!.impl.length).toBeGreaterThan(1);
        const unbound = addNode(owner.node).addComponent(BoxCollider2D);
        const results: Collider2D[] = [unbound, unbound, unbound, unbound];
        const mass = owner.getMass();
        const shape = box.impl!.impl[0];
        expect(owner.attachedColliderCount).toBe(3);
        expect(owner.getAttachedColliders(results)).toBe(3);
        expect(results).toHaveLength(3);
        for (const collider of [box, sensor, part]) expect(results).toContain(collider);
        expect(owner.getAttachedColliders(results, false)).toBe(2);
        expect(results).toHaveLength(2);
        expect(results).toContain(box);
        expect(results).toContain(part);
        expect(box.impl!.impl[0]).toBe(shape);
        expect(owner.getMass()).toBe(mass);
        expect(unbound.body).toBeNull();
    });

    test('only reports an explicit binding after the owner has initialized', () => {
        const node = addNode();
        node.active = false;
        const owner = node.addComponent(RigidBody2D);
        const part = addNode().addComponent(BoxCollider2D);
        part.attachedRigidBody = owner;
        expect(owner.attachedColliderCount).toBe(0);
        node.active = true;
        expect(owner.attachedColliderCount).toBe(1);
    });

    test('follows explicit reassignment and clearing without changing the legacy same-node lookup', () => {
        const source = addNode();
        const early = source.addComponent(BoxCollider2D);
        const owner = source.addComponent(RigidBody2D);
        const box = source.addComponent(BoxCollider2D);
        const other = addNode().addComponent(RigidBody2D);
        const results: Collider2D[] = [];
        expect(owner.getAttachedColliders(results)).toBe(1);
        expect(results[0]).toBe(box);
        expect(early.body).toBeNull();
        box.attachedRigidBody = other;
        expect(owner.getAttachedColliders(results)).toBe(0);
        expect(results).toHaveLength(0);
        expect(other.getAttachedColliders(results)).toBe(1);
        expect(results[0]).toBe(box);
        box.attachedRigidBody = null;
        expect(other.attachedColliderCount).toBe(0);
        expect(owner.getAttachedColliders(results)).toBe(1);
        expect(results[0]).toBe(box);
    });

    test('retains initialized bindings while disabled and excludes pending destruction', () => {
        const owner = addNode().addComponent(RigidBody2D);
        const box = owner.node.addComponent(BoxCollider2D);
        const part = addNode().addComponent(CircleCollider2D);
        part.attachedRigidBody = owner;
        const results: Collider2D[] = [];
        box.enabled = false;
        part.node.active = false;
        owner.enabled = false;
        expect(owner.getAttachedColliders(results)).toBe(2);
        expect(results).toContain(box);
        expect(results).toContain(part);
        owner.enabled = true;
        box.enabled = true;
        part.node.active = true;
        expect(owner.attachedColliderCount).toBe(2);
        box.destroy();
        expect(owner.attachedColliderCount).toBe(1);
        part.node.destroy();
        expect(owner.getAttachedColliders(results)).toBe(0);
        expect(results).toHaveLength(0);
        director.tick(1 / 60);
        expect(owner.attachedColliderCount).toBe(0);
    });

    test('skips cross-scene links and clears results for a destroyed target', () => {
        const owner = addNode().addComponent(RigidBody2D);
        const part = addNode().addComponent(BoxCollider2D);
        part.attachedRigidBody = owner;
        const results: Collider2D[] = [];
        expect(owner.getAttachedColliders(results)).toBe(1);
        const other = new Scene('other');
        other._load();
        part.node.parent = other;
        expect(part.body).toBeNull();
        expect(owner.attachedColliderCount).toBe(0);
        part.node.parent = scene;
        expect(owner.attachedColliderCount).toBe(1);
        owner.destroy();
        expect(owner.getAttachedColliders(results)).toBe(0);
        expect(results).toHaveLength(0);
        other.destroy();
    });
});
