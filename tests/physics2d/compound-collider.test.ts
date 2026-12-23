import { Box2D3 } from '../../exports/physics-2d-box2d-v3';
import { Rect, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, Scene } from '../../cocos/scene-graph';
import { instantiate } from '../../cocos/serialization';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';
import {
    BoxCollider2D, CapsuleCollider2D, CircleCollider2D, Contact2DType, ERaycast2DType, ERigidBody2DType, PHYSICS_2D_PTM_RATIO, PhysicsSystem2D,
    PolygonCollider2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';

const dt = 1 / 60;
let scene: Scene;
let system: PhysicsSystem2D;

function setup (backend: string): void {
    scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    system = PhysicsSystem2D.instance;
    system.gravity = new Vec2();
    system.resetAccumulator();
}

function addNode (x: number, y: number, parent: Node = scene): Node {
    const node = new Node();
    node.setPosition(x, y, 0);
    parent.addChild(node);
    return node;
}

function advance (frames: number): void {
    for (let frame = 0; frame < frames; frame++) director.tick(dt);
}

function expectPoint (actual: Readonly<Vec2>, x: number, y: number): void {
    expect(actual.x).toBeCloseTo(x, 3);
    expect(actual.y).toBeCloseTo(y, 3);
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
});

describe.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s compound colliders', (backend) => {
    beforeEach(() => setup(backend));

    test('a rotated and scaled child box, a sibling circle and a polygon share one moving body', () => {
        const owner = addNode(128, 128);
        owner.angle = 90;
        const body = owner.addComponent(RigidBody2D);

        const boxNode = addNode(16, 0, owner);
        boxNode.angle = 90;
        boxNode.setScale(2, 1, 1);
        const box = boxNode.addComponent(BoxCollider2D);
        box.size.set(20, 12);
        box.offset.set(4, 0);
        box.attachedRigidBody = body;

        const circleNode = addNode(170, 128);
        circleNode.angle = 90;
        const circle = circleNode.addComponent(CircleCollider2D);
        circle.radius = 8;
        circle.offset.set(2, 0);
        circle.attachedRigidBody = body;

        const polygonNode = addNode(128, 85);
        polygonNode.angle = -90;
        const polygon = polygonNode.addComponent(PolygonCollider2D);
        polygon.points = [new Vec2(-6, -8), new Vec2(6, -8), new Vec2(6, 8), new Vec2(-6, 8)];
        polygon.offset = new Vec2(2, 0);
        polygon.attachedRigidBody = body;

        expect(box.body === body && circle.body === body && polygon.body === body).toBe(true);
        expect(body.getMass()).toBeCloseTo((480 + Math.PI * 64 + 192) / 1024, 4);
        expect(system.testPoint(new Vec2(120, 144)).includes(box)).toBe(true);
        expect(system.testPoint(new Vec2(170, 130)).includes(circle)).toBe(true);
        expect(system.testPoint(new Vec2(128, 83)).includes(polygon)).toBe(true);
        expectPoint(box.worldPoints[0], 140, 150);
        expectPoint(circle.worldPosition, 170, 130);
        expect(circle.worldRadius).toBeCloseTo(8);
        expectPoint(polygon.worldPoints[0], 120, 89);

        const localCircle = body.getLocalPoint(circle.worldPosition, new Vec2());
        owner.angle = 180;
        body.linearVelocity = new Vec2(2, 0);
        advance(20);
        const center = body.getWorldPoint(localCircle, new Vec2());
        expect(system.testPoint(center).includes(circle)).toBe(true);
        expectPoint(circle.worldPosition, center.x, center.y);
        expect(circle.worldRadius).toBeCloseTo(8);
        expect(system.testPoint(new Vec2(170, 130)).includes(circle)).toBe(false);
        expect(circleNode.parent === scene).toBe(true);
        expect(circleNode.worldPosition.x).toBe(170);
        expect(circleNode.worldPosition.y).toBe(128);
    });

    test('a rotated child on a non-uniformly scaled body keeps its sheared outline and area', () => {
        const owner = addNode(0, 0);
        owner.setScale(4, 1, 1);
        const body = owner.addComponent(RigidBody2D);
        const child = addNode(0, 0, owner);
        child.angle = 45;
        const polygon = child.addComponent(PolygonCollider2D);
        polygon.points = [new Vec2(-10, -5), new Vec2(10, -5), new Vec2(10, 5), new Vec2(-10, 5)];
        polygon.attachedRigidBody = body;
        expect(body.getMass()).toBeCloseTo(20 * 10 * 4 / 1024, 4);
        const corner = Vec2.transformMat4(new Vec2(), polygon.points[0], child.worldMatrix);
        expectPoint(polygon.worldPoints[0], corner.x, corner.y);

        const box = child.addComponent(BoxCollider2D);
        box.size.set(12, 6);
        box.offset.set(60, 0);
        box.attachedRigidBody = body;
        const center = Vec2.transformMat4(new Vec2(), box.offset, child.worldMatrix);
        const first = Vec2.transformMat4(new Vec2(), new Vec2(54, -3), child.worldMatrix);
        expectPoint(box.worldPoints[0], first.x, first.y);
        expect(system.testPoint(center)).toContain(box);
        expect(body.getMass()).toBeCloseTo((20 * 10 + 12 * 6) * 4 / 1024, 4);

        // Independent box rotation acts on the transformed shape around its transformed offset.
        box.angle = 90;
        box.apply();
        const dx = first.x - center.x;
        const dy = first.y - center.y;
        expectPoint(box.worldPoints[0], center.x - dy, center.y + dx);
        expect(system.testPoint(new Vec2(center.x - dy / 2, center.y + dx / 2))).toContain(box);
        expect(system.testPoint(new Vec2(center.x + dx / 2, center.y + dy / 2))).not.toContain(box);
        expect(body.getMass()).toBeCloseTo((20 * 10 + 12 * 6) * 4 / 1024, 4);
    });

    test('re-enabling an independent collider keeps its relative pose until apply is requested', () => {
        const owner = addNode(0, 0);
        const body = owner.addComponent(RigidBody2D);
        const box = addNode(40, 0).addComponent(BoxCollider2D);
        box.size.set(12, 6);
        box.attachedRigidBody = body;
        owner.setPosition(100, 0, 0);
        advance(2);
        const moved = new Vec2(140, 0);
        const original = new Vec2(40, 0);
        expect(system.testPoint(moved)).toContain(box);
        box.enabled = false;
        box.node.setScale(2, 1, 1);
        box.enabled = true;
        advance(2);
        expect(system.testPoint(moved)).toContain(box);
        expect(system.testPoint(original)).not.toContain(box);
        expectPoint(box.worldPoints[0], 134, -3);
        box.apply();
        expect(system.testPoint(original)).toContain(box);
        expect(system.testPoint(moved)).not.toContain(box);
        expectPoint(box.worldPoints[0], 28, -3);
    });

    test('rebinds without changing hierarchy, updates mass, and detaches safely when the target is destroyed', () => {
        const ownBody = addNode(64, 32).addComponent(RigidBody2D);
        const firstBody = addNode(0, 0).addComponent(RigidBody2D);
        const secondBody = addNode(200, 80).addComponent(RigidBody2D);
        const box = ownBody.node.addComponent(BoxCollider2D);
        box.size.set(64, 32);
        box.attachedRigidBody = firstBody;
        expect(firstBody.getMass()).toBeCloseTo(2);
        expect(ownBody.getMass()).toBeLessThan(2);

        box.attachedRigidBody = secondBody;
        expect(box.body === secondBody).toBe(true);
        expect(firstBody.getMass()).toBeLessThan(2);
        expect(secondBody.getMass()).toBeCloseTo(2);

        box.node.setParent(addNode(8, 8), true);
        box.offset = new Vec2(10, 4);
        box.apply();
        expectPoint(box.worldPoints[0], 42, 20);
        expect(system.testPoint(new Vec2(74, 36)).includes(box)).toBe(true);

        secondBody.enabled = false;
        advance(2);
        expect(system.testPoint(new Vec2(74, 36)).includes(box)).toBe(false);
        secondBody.enabled = true;
        advance(2);
        expect(system.testPoint(new Vec2(74, 36)).includes(box)).toBe(true);

        secondBody.destroy();
        advance(2);
        expect(box.body).toBeNull();
        const bounds = box.worldAABB;
        expect([bounds.x, bounds.y, bounds.width, bounds.height]).toEqual([0, 0, 0, 0]);
        expect(system.testPoint(new Vec2(74, 36)).includes(box)).toBe(false);
        box.attachedRigidBody = null;
        expect(box.body === ownBody).toBe(true);
        expect(ownBody.getMass()).toBeCloseTo(2);
        expect(system.testPoint(new Vec2(74, 36)).includes(box)).toBe(true);
    });

    test('adding a same-node body preserves the original body lookup and fixture until apply', () => {
        const node = addNode(24, 0);
        const box = node.addComponent(BoxCollider2D);
        box.size.set(64, 32);
        box.apply();

        const body = node.addComponent(RigidBody2D);
        expect(box.body).toBeNull();
        expect(body.getMass()).toBeLessThan(2);
        expect(system.testPoint(new Vec2(24, 0)).includes(box)).toBe(true);

        box.apply();
        expect(body.getMass()).toBeCloseTo(2);

        const expandedEdge = new Vec2(72, 0);
        expect(system.testPoint(expandedEdge)).not.toContain(box);
        node.setScale(2, 1, 1);
        advance(2);
        expect(body.getMass()).toBeCloseTo(4);
        expect(system.testPoint(expandedEdge)).toContain(box);
    });

    test('clearing an attachment finds the late same-node body and uses its collision group', () => {
        const node = addNode(24, 0);
        const box = node.addComponent(BoxCollider2D);
        box.size.set(64, 32);
        const body = node.addComponent(RigidBody2D);
        body.group = 2;
        const target = addNode(120, 0).addComponent(RigidBody2D);
        expect(box.body).toBeNull();

        box.attachedRigidBody = target;
        expect(box.body === target).toBe(true);
        expect(target.getMass()).toBeCloseTo(2);
        node.setScale(2, 1, 1);
        advance(2);
        expect(target.getMass()).toBeCloseTo(2);

        box.attachedRigidBody = null;
        expect(box.body === body).toBe(true);
        expect(body.getMass()).toBeCloseTo(4);
        expect(target.getMass()).toBeLessThan(2);
        const hits = system.raycast(new Vec2(-64, 0), new Vec2(100, 0), ERaycast2DType.Closest, body.group);
        expect(hits[0]?.collider).toBe(box);
    });

    test('registers a collider that loads before its target becomes active', () => {
        const owner = addNode(0, 0);
        owner.active = false;
        const pendingBody = owner.addComponent(RigidBody2D);
        const circle = addNode(24, 0).addComponent(CircleCollider2D);
        circle.radius = 12;
        circle.attachedRigidBody = pendingBody;
        expect(system.testPoint(new Vec2(24, 0)).includes(circle)).toBe(false);
        owner.active = true;
        expect(system.testPoint(new Vec2(24, 0)).includes(circle)).toBe(true);
        expect(pendingBody.getMass()).toBeCloseTo(Math.PI * 144 / 1024, 4);
    });

    test('invalid unapplied surface data leaves the live attachment intact and does not block owner destruction', () => {
        const owner = addNode(0, 0).addComponent(RigidBody2D);
        const next = addNode(120, 0).addComponent(RigidBody2D);
        const part = addNode(24, 0).addComponent(BoxCollider2D);
        part.attachedRigidBody = owner;
        Box2D3.collider(part).rollingResistance = -1;

        expect(() => { part.attachedRigidBody = next; }).toThrow();
        expect(part.attachedRigidBody === owner).toBe(true);
        expect(system.testPoint(new Vec2(24, 0)).includes(part)).toBe(true);
        owner.destroy();
        advance(2);
        expect(part.body).toBeNull();
        expect(system.testPoint(new Vec2(24, 0)).includes(part)).toBe(false);
    });

    test('compounds still report the original collider and defer a rebind requested inside a manual contact callback', () => {
        const first = addNode(0, 24).addComponent(RigidBody2D);
        first.enabledContactListener = true;
        const partNode = addNode(0, 0, first.node);
        const part = partNode.addComponent(BoxCollider2D);
        part.size.set(64, 16);
        part.attachedRigidBody = first;

        const supports = [-20, 20].map((x) => {
            const floor = addNode(x, 0).addComponent(BoxCollider2D);
            floor.size.set(16, 16);
            floor.apply();
            return floor;
        });
        const second = addNode(120, 24).addComponent(RigidBody2D);
        second.type = ERigidBody2DType.Static;

        const begins: string[] = [];
        const ends: string[] = [];
        part.on(Contact2DType.BEGIN_CONTACT, (self: BoxCollider2D, other: BoxCollider2D) => {
            expect(self === part && supports.includes(other)).toBe(true);
            expect(system.stepping).toBe(backend === 'box2d-v3');
            if (!begins.length) {
                part.attachedRigidBody = second;
                part.apply();
            }
            expect(first.getMass()).toBeCloseTo(2);
            begins.push(other.uuid);
        });
        part.on(Contact2DType.END_CONTACT, (self: BoxCollider2D, other: BoxCollider2D) => {
            expect(self === part && supports.includes(other)).toBe(true);
            ends.push(other.uuid);
        });
        // Use a different density so that an empty first body has a different mass after rebinding.
        part.density = 2;
        part.apply();
        first.linearVelocity = new Vec2(0, -2);
        for (let tick = 0; tick < 25; ++tick) system.step(dt);
        const supportsIds = supports.map((support) => support.uuid).sort();
        expect(begins.sort()).toEqual(supportsIds);
        expect(ends.sort()).toEqual(supportsIds);
        expect(system.stepping).toBe(false);
        expect(part.body === second).toBe(true);
        expect(first.getMass()).toBeLessThan(2);
        expect(system.testPoint(new Vec2(0, 24)).includes(part)).toBe(true);
    });

    test('a contact end handler can change the target of an in-progress fixture rebuild', () => {
        const first = addNode(0, 14).addComponent(RigidBody2D);
        first.enabledContactListener = true;
        const intermediate = addNode(120, 14).addComponent(RigidBody2D);
        const destination = addNode(180, 14).addComponent(RigidBody2D);
        const part = addNode(0, 14).addComponent(BoxCollider2D);
        part.size.set(64, 16);
        part.density = 2;
        part.sensor = true;
        part.attachedRigidBody = first;
        const support = addNode(0, 0).addComponent(BoxCollider2D);
        support.size.set(128, 16);
        support.apply();

        const onBegin = jest.fn();
        let ends = 0;
        part.on(Contact2DType.BEGIN_CONTACT, onBegin);
        part.on(Contact2DType.END_CONTACT, (self: BoxCollider2D, other: BoxCollider2D) => {
            expect(self === part && other === support).toBe(true);
            ++ends;
            part.attachedRigidBody = destination;
        });
        system.step(dt);
        expect(onBegin).toHaveBeenCalledTimes(1);
        part.attachedRigidBody = intermediate;
        system.step(dt);
        expect(ends).toBe(1);
        expect(part.body === destination).toBe(true);
        expect((part.impl!.impl as unknown[]).length).toBe(1);
        expect(first.getMass()).toBeLessThan(2);
        expect(intermediate.getMass()).toBeLessThan(2);
        expect(destination.getMass()).toBeCloseTo(2);
        expect(system.testPoint(new Vec2(0, 14)).includes(part)).toBe(true);
    });
});

test('clearing an explicit WASM attachment reports the last contact to its original owner', () => {
    setup('box2d-wasm');
    const owner = addNode(0, 0).addComponent(RigidBody2D);
    owner.enabledContactListener = true;
    const part = addNode(0, 0).addComponent(BoxCollider2D);
    part.sensor = true;
    part.attachedRigidBody = owner;
    const support = addNode(0, 0).addComponent(BoxCollider2D);
    const begins = jest.fn();
    const ends = jest.fn();
    part.on(Contact2DType.BEGIN_CONTACT, begins);
    part.on(Contact2DType.END_CONTACT, ends);
    system.step(dt);
    expect(begins).toHaveBeenCalledTimes(1);
    part.attachedRigidBody = null;
    expect(ends).toHaveBeenCalledTimes(1);
    expect(ends.mock.calls[0][1]).toBe(support);
    expect(part.body).toBeNull();
});

test.each(['box2d', 'box2d-wasm'])('%s keeps the original contact listener lookup when adding a late same-node body', (backend) => {
    setup(backend);
    const node = addNode(0, 0);
    const box = node.addComponent(BoxCollider2D);
    box.size.set(64, 32);
    box.sensor = true;
    const owner = node.addComponent(RigidBody2D);
    owner.enabledContactListener = true;
    box.apply();
    const support = addNode(16, 0).addComponent(BoxCollider2D);
    support.size.set(32, 32);
    support.apply();
    const onBegin = jest.fn();
    box.on(Contact2DType.BEGIN_CONTACT, onBegin);
    advance(2);
    expect(box.body).toBeNull();
    expect(onBegin).not.toHaveBeenCalled();

    box.attachedRigidBody = owner;
    advance(2);
    expect(box.body).toBe(owner);
    expect(onBegin).toHaveBeenCalledTimes(1);
});

test('the serialized attachment of an instantiated compound refers to its cloned body', () => {
    setup('box2d');
    const prefab = new Node('Compound');
    const original = prefab.addComponent(RigidBody2D);
    const authored = addNode(16, 0, prefab).addComponent(BoxCollider2D);
    authored.attachedRigidBody = original;
    const clone = instantiate(prefab);
    const collider = clone.children[0].getComponent(BoxCollider2D)!;
    expect(collider.attachedRigidBody === clone.getComponent(RigidBody2D)).toBe(true);
    expect(collider.attachedRigidBody === original).toBe(false);
});

test('v3 capsule fixtures also translate and rotate with a body on a different node', () => {
    setup('box2d-v3');
    const body = addNode(0, 0).addComponent(RigidBody2D);
    const node = addNode(32, 0);
    node.angle = 90;
    const capsule = node.addComponent(CapsuleCollider2D);
    capsule.height = 40;
    capsule.radius = 6;
    capsule.attachedRigidBody = body;
    expect(system.testPoint(new Vec2(48, 0)).includes(capsule)).toBe(true);
    body.node.angle = 90;
    advance(2);
    expect(system.testPoint(new Vec2(0, 48)).includes(capsule)).toBe(true);
    expect(system.testPoint(new Vec2(48, 0)).includes(capsule)).toBe(false);
});

test('Builtin rejects an explicit compound owner', () => {
    setup('builtin');
    const body = addNode(0, 0).addComponent(RigidBody2D);
    const box = addNode(24, 0).addComponent(BoxCollider2D);
    expect(() => { box.attachedRigidBody = body; }).toThrow('requires a Box2D backend');
    expect(box.attachedRigidBody).toBeNull();
});

test.each(['box2d', 'box2d-wasm'])('%s preserves the legacy empty AABB for disabled same-node colliders', (backend) => {
    setup(backend);
    const node = addNode(0, 0);
    node.addComponent(RigidBody2D);
    const collider = node.addComponent(BoxCollider2D);
    const active = collider.worldAABB.clone();
    const limit = 10e6 * PHYSICS_2D_PTM_RATIO;
    const empty = new Rect(limit, limit, -2 * limit, -2 * limit);
    collider.enabled = false;
    expect(collider.worldAABB).toEqual(empty);
    collider.attachedRigidBody = addNode(32, 0).addComponent(RigidBody2D);
    expect(collider.worldAABB).toEqual(new Rect());
    collider.attachedRigidBody = null;
    expect(collider.worldAABB).toEqual(empty);
    collider.enabled = true;
    expect(collider.worldAABB).toEqual(active);
});

test('only v2 JS worlds with explicit attachments guard empty point, AABB and ray queries', () => {
    setup('box2d');
    const node = addNode(0, 0);
    node.addComponent(RigidBody2D);
    const box = node.addComponent(BoxCollider2D);
    const area = new Rect(-32, -32, 64, 64);
    const hits = system.testPoint(Vec2.ZERO);
    expect(hits).toContain(box);
    box.enabled = false;
    // @cocos/box2d 1.0.2 throws on empty trees. Legacy queries delegate to it before replacing the result array.
    expect(() => system.testAABB(area)).toThrow();
    expect(() => system.testPoint(Vec2.ZERO)).toThrow();
    expect(() => system.raycast(Vec2.ZERO, Vec2.UNIT_X)).toThrow();
    expect(system.raycast(Vec2.ZERO, Vec2.ZERO)).toHaveLength(0);
    expect(hits).toContain(box);

    box.attachedRigidBody = addNode(32, 0).addComponent(RigidBody2D);
    expect(system.testPoint(Vec2.ZERO)).toHaveLength(0);
    box.enabled = true;
    expect(system.testPoint(Vec2.ZERO)).toContain(box);
    box.enabled = false;
    expect(system.testAABB(area)).toBe(hits);
    expect(hits).toHaveLength(0);
    expect(system.raycast(Vec2.ZERO, Vec2.UNIT_X)).toHaveLength(0);
    box.enabled = true;
    expect(system.testAABB(area)).toContain(box);
    box.enabled = false;
    expect(system.testPoint(Vec2.ZERO)).toBe(hits);
    expect(hits).toHaveLength(0);

    // A project may return to ordinary colliders without recreating the world.
    box.attachedRigidBody = null;
    expect(() => system.testPoint(Vec2.ZERO)).toThrow();
    box.attachedRigidBody = addNode(32, 0).addComponent(RigidBody2D);
    expect(system.testPoint(Vec2.ZERO)).toHaveLength(0);
    box.destroy();
    advance(2);
    expect(() => system.testPoint(Vec2.ZERO)).toThrow();
});

test.each(['box2d', 'box2d-wasm'])('%s keeps legacy sensor callbacks when a disabled collider loses its same-node body', (backend) => {
    setup(backend);
    const source = new Node('sensor');
    scene.addChild(source);
    const oldBody = source.addComponent(RigidBody2D);
    oldBody.enabledContactListener = true;
    const sensor = source.addComponent(BoxCollider2D);
    sensor.size.set(32, 32);
    sensor.sensor = true;
    sensor.enabled = false;
    oldBody.destroy();
    advance(3);
    expect(oldBody.isValid).toBe(false);
    sensor.enabled = true;

    const target = new Node('target');
    scene.addChild(target);
    const mover = target.addComponent(RigidBody2D);
    mover.gravityScale = 0;
    mover.enabledContactListener = true;
    const moving = target.addComponent(BoxCollider2D);
    moving.size.set(32, 32);
    moving.apply();

    const events = [sensor, moving].map((box) => {
        const observed: string[] = [];
        box.on(Contact2DType.BEGIN_CONTACT, () => observed.push('begin'));
        box.on(Contact2DType.END_CONTACT, () => observed.push('end'));
        return observed;
    });
    advance(3);
    target.setPosition(300, 0, 0);
    advance(3);
    expect(events).toEqual([['begin', 'end'], ['begin', 'end']]);
});
