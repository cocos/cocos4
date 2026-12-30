import { Box2D3 } from '../../exports/physics-2d-box2d-v3';
import { Rect, Size, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, ECollider2DType, ERaycast2DType,
    ERigidBody2DType, PhysicsSystem2D, PolygonCollider2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';

// Complements compatibility.test.ts (forces, impulses, inertia, filters, contacts and teardown)
// and capsule.test.ts (the v3-only radius, height, direction and geometry contract).
const dt = 1 / 60;
const backends = ['box2d', 'box2d-wasm', 'box2d-v3'];
let scene: Scene;

function createNode (x = 0, y = 0): Node {
    const node = new Node();
    node.setPosition(x, y, 0);
    scene.addChild(node);
    return node;
}

function attachBox (node: Node, width = 32, height = width): BoxCollider2D {
    const box = node.addComponent(BoxCollider2D);
    box.size = new Size(width, height);
    box.apply();
    return box;
}

function advance (frames: number): void {
    for (let frame = 0; frame < frames; frame++) director.tick(dt);
}

function expectXY (value: { x: number; y: number }, x: number, y: number, precision = 3): void {
    expect(value.x).toBeCloseTo(x, precision);
    expect(value.y).toBeCloseTo(y, precision);
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
});

describe.each(backends)('%s public rigid body and collider APIs', (backend) => {
    beforeEach(() => {
        scene = new Scene(backend);
        director.runSceneImmediate(scene);
        selector.switchTo(backend);
        expect(selector.id).toBe(backend);
        const system = PhysicsSystem2D.instance;
        system.enable = true;
        system.autoSimulation = true;
        system.maxSubSteps = 1;
        system.fixedTimeStep = dt;
        system.gravity = new Vec2(0, -320);
        system.allowSleep = true;
        system.resetAccumulator();
    });

    test('converts rotated points and vectors and calculates the velocity at an offset world point', () => {
        const node = createNode(96, 64);
        node.angle = 90;
        const body = node.addComponent(RigidBody2D);
        const box = attachBox(node);
        box.offset = new Vec2(16, 0);
        box.apply();
        expect(body.impl).not.toBeNull();
        expect(box.impl).not.toBeNull();
        expect(box.body === body).toBe(true);
        expect(body.getMass()).toBeCloseTo(1);
        expect(body.getInertia()).toBeCloseTo(1 / 6 + 0.25);

        const out = { x: NaN, y: NaN };
        expect(body.getLocalCenter(out)).toBe(out);
        expectXY(out, 16, 0);
        expectXY(body.getWorldCenter(out), 96, 80);
        expectXY(body.getWorldPoint({ x: 32, y: 8 }, out), 88, 96);
        expectXY(body.getLocalPoint({ x: 88, y: 96 }, out), 32, 8);
        expectXY(body.getWorldVector({ x: 32, y: 8 }, out), -8, 32);
        expectXY(body.getLocalVector({ x: -8, y: 32 }, out), 32, 8);

        body.linearVelocity = new Vec2(2, 1);
        body.angularVelocity = 3;
        expectXY(body.linearVelocity, 2, 1);
        expect(body.angularVelocity).toBeCloseTo(3);
        expectXY(body.getLinearVelocityFromWorldPoint({ x: 96, y: 80 }, out), 64, 32);
        expectXY(body.getLinearVelocityFromWorldPoint({ x: 128, y: 80 }, out), 64, 128);
    });

    test('applies gravity scale, damping, fixed rotation and center force to simulation', () => {
        const node = createNode(0, 100);
        const body = node.addComponent(RigidBody2D);
        attachBox(node);
        body.gravityScale = 2;
        expect(body.gravityScale).toBe(2);
        PhysicsSystem2D.instance.step(dt);
        expect(body.linearVelocity.y).toBeCloseTo(-20 * dt, 3);
        body.gravityScale = 0;
        body.linearVelocity = new Vec2(4, 0);
        body.angularVelocity = 4;
        body.linearDamping = 3;
        body.angularDamping = 6;
        expect(body.linearDamping).toBe(3);
        expect(body.angularDamping).toBe(6);
        for (let i = 0; i < 10; i++) PhysicsSystem2D.instance.step(dt);
        expect(body.linearVelocity.x).toBeGreaterThan(0);
        expect(body.linearVelocity.x).toBeLessThan(3);
        expect(body.angularVelocity).toBeGreaterThan(0);
        expect(body.angularVelocity).toBeLessThan(2);
        body.fixedRotation = true;
        expect(body.fixedRotation).toBe(true);
        body.applyAngularImpulse(2, true);
        expect(body.angularVelocity).toBe(0);
        body.fixedRotation = false;
        body.applyAngularImpulse(0.5, true);
        expect(body.angularVelocity).toBeCloseTo(3);
        body.linearDamping = 0;
        body.linearVelocity = Vec2.ZERO.clone();
        body.applyForceToCenter(new Vec2(60, 0), true);
        PhysicsSystem2D.instance.step(dt);
        expect(body.linearVelocity.x).toBeCloseTo(1);
        expect(body.linearVelocity.y).toBeCloseTo(0);
    });

    test('applies a center impulse according to the backend convention with an offset fixture', () => {
        const node = createNode(96, 64);
        const body = node.addComponent(RigidBody2D);
        const box = attachBox(node);
        box.offset = new Vec2(16, 0);
        box.apply();
        expectXY(body.getWorldCenter(new Vec2()), 112, 64);
        body.applyLinearImpulseToCenter(new Vec2(0, 1), true);
        expectXY(body.linearVelocity, 0, 1);
        // The v2 backends apply this method at the body origin.
        expect(body.angularVelocity).toBeCloseTo(backend === 'box2d-v3' ? 0 : -3, 4);
    });

    test('initializes asleep, supports manual sleep and controls automatic sleep per body', () => {
        const node = createNode();
        node.active = false;
        const body = node.addComponent(RigidBody2D);
        body.awakeOnLoad = false;
        body.gravityScale = 0;
        attachBox(node);
        expect(body.impl).toBeNull();
        node.active = true;
        expect(body.awakeOnLoad).toBe(false);
        expect(body.isAwake()).toBe(false);
        body.wakeUp();
        expect(body.isAwake()).toBe(true);
        body.sleep();
        expect(body.isAwake()).toBe(false);

        body.allowSleep = false;
        body.wakeUp();
        expect(body.allowSleep).toBe(false);
        advance(90);
        expect(body.isAwake()).toBe(true);
        body.allowSleep = true;
        expect(body.allowSleep).toBe(true);
        advance(90);
        expect(body.isAwake()).toBe(false);
        body.wakeUp();
        body.enabled = false;
        body.enabled = true;
        expect(body.isAwake()).toBe(true);
    });

    test.each([ERigidBody2DType.Dynamic, ERigidBody2DType.Kinematic])('keeps authored velocity on first activation of body type %d', (type) => {
        const node = createNode();
        node.active = false;
        const body = node.addComponent(RigidBody2D);
        body.type = type;
        body.gravityScale = 0;
        body.linearVelocity = new Vec2(3, 4);
        body.angularVelocity = 2;
        attachBox(node);

        node.active = true;
        expectXY(body.linearVelocity, 3, 4);
        expect(body.angularVelocity).toBeCloseTo(2);
        advance(backend === 'box2d-v3' ? 10 : 11);
        expect(node.worldPosition.x).toBeCloseTo(16, 3);
    });

    test.each(['wakeUp', 'body', 'world', 'impulse'])('keeps initial velocity through a sleeping pause with %s', (method) => {
        const node = createNode();
        node.active = false;
        const body = node.addComponent(RigidBody2D);
        body.gravityScale = 0;
        body.awakeOnLoad = false;
        body.linearVelocity = new Vec2(3, 4);
        body.angularVelocity = 2;
        attachBox(node);
        node.active = true;
        advance(5);
        expect(body.isAwake()).toBe(false);
        expect(node.worldPosition.x).toBe(0);
        expectXY(body.linearVelocity, 3, 4);
        expect(body.angularVelocity).toBeCloseTo(2);
        body.enabled = false;
        body.enabled = true;
        advance(3);
        expect(body.isAwake()).toBe(false);
        expect(node.worldPosition.x).toBe(0);
        if (method === 'world') {
            PhysicsSystem2D.instance.allowSleep = false;
            if (backend !== 'box2d-v3') {
                expect(body.isAwake()).toBe(false);
                expectXY(body.linearVelocity, 3, 4);
                body.wakeUp();
            }
        } else if (method === 'body') body.allowSleep = false;
        else if (method === 'impulse') body.applyLinearImpulseToCenter(new Vec2(1, 0), true);
        else body.wakeUp();
        const speed = method === 'impulse' ? 4 : 3;
        expect(body.isAwake()).toBe(true);
        expectXY(body.linearVelocity, speed, 4);
        advance(10);
        expect(node.worldPosition.x).toBeCloseTo(speed * 32 * dt * 10, 3);
        expect(body.angularVelocity).toBeCloseTo(2);
    });

    test.each(['static', 'fixed rotation', 'sleep'])('updates paused velocity and wake state on %s', (change) => {
        const node = createNode();
        const body = node.addComponent(RigidBody2D);
        body.gravityScale = 0;
        attachBox(node);
        body.linearVelocity = new Vec2(3, 4);
        body.angularVelocity = 2;
        body.enabled = false;
        if (change === 'static') {
            body.type = ERigidBody2DType.Static;
            body.type = ERigidBody2DType.Dynamic;
        } else if (change === 'fixed rotation') {
            body.fixedRotation = true;
            body.fixedRotation = false;
        } else {
            body.sleep();
        }
        body.enabled = true;
        expect(body.isAwake()).toBe(change !== 'sleep');
        const translating = change === 'fixed rotation';
        expectXY(body.linearVelocity, translating ? 3 : 0, translating ? 4 : 0);
        expect(body.angularVelocity).toBe(0);
        advance(backend === 'box2d-v3' ? 10 : 11);
        expect(node.worldPosition.x).toBeCloseTo(translating ? 16 : 0, 3);
    });

    test('preserves simulated velocities across a pause and accepts replacements while disabled', () => {
        const node = createNode();
        const body = node.addComponent(RigidBody2D);
        body.gravityScale = 0;
        attachBox(node);
        body.applyLinearImpulseToCenter(new Vec2(3, 4), true);
        body.applyAngularImpulse(1 / 3, true);
        body.enabled = false;
        advance(3);
        expectXY(body.linearVelocity, 3, 4);
        expect(body.angularVelocity).toBeCloseTo(2);
        body.enabled = true;
        expectXY(body.linearVelocity, 3, 4);
        expect(body.angularVelocity).toBeCloseTo(2);

        body.enabled = false;
        body.linearVelocity = new Vec2(-2, 1);
        body.angularVelocity = -3;
        expectXY(body.linearVelocity, -2, 1);
        expect(body.angularVelocity).toBeCloseTo(-3);
        body.enabled = true;
        expectXY(body.linearVelocity, -2, 1);
        expect(body.angularVelocity).toBeCloseTo(-3);
        advance(15);
        expect(node.worldPosition.x).toBeCloseTo(-16, 3);
    });

    test('disables and re-enables simulation of an attached rigid body', () => {
        const node = createNode(0, 100);
        const body = node.addComponent(RigidBody2D);
        attachBox(node);
        body.enabled = false;
        advance(20);
        expect(body.getWorldPoint(Vec2.ZERO, new Vec2()).y).toBeCloseTo(100, 4);
        expect(node.worldPosition.y).toBeCloseTo(100, 4);

        body.enabled = true;
        body.wakeUp();
        advance(20);
        expect(node.worldPosition.y).toBeLessThan(85);
    });

    test('applies dynamic, static, kinematic and animated body type transitions', () => {
        const node = createNode(0, 128);
        const body = node.addComponent(RigidBody2D);
        attachBox(node);
        expect(body.type).toBe(ERigidBody2DType.Dynamic);
        advance(12);
        expect(node.worldPosition.y).toBeLessThan(128);

        body.type = ERigidBody2DType.Static;
        expect(body.type).toBe(ERigidBody2DType.Static);
        const staticY = node.worldPosition.y;
        advance(12);
        expect(node.worldPosition.y).toBeCloseTo(staticY, 3);

        body.type = ERigidBody2DType.Kinematic;
        expect(body.type).toBe(ERigidBody2DType.Kinematic);
        body.linearVelocity = new Vec2(2, 0);
        advance(10);
        expect(node.worldPosition.x).toBeGreaterThan(8);
        expect(node.worldPosition.y).toBeCloseTo(staticY, 3);

        body.type = ERigidBody2DType.Animated;
        expect(body.type).toBe(ERigidBody2DType.Animated);
        node.setPosition(48, 96, 0);
        node.angle = 35;
        advance(3);
        expectXY(body.getWorldPoint(Vec2.ZERO, new Vec2()), 48, 96);
        expectXY(body.getWorldVector({ x: 16, y: 0 }, new Vec2()), 16 * Math.cos(35 * Math.PI / 180), 16 * Math.sin(35 * Math.PI / 180));

        body.type = ERigidBody2DType.Dynamic;
        body.gravityScale = 0;
        body.linearVelocity = new Vec2(3, 0);
        advance(3);
        expectXY(body.getWorldPoint(Vec2.ZERO, new Vec2()), 52.8, 96);
    });

    test('uses the authored body group unless a collider overrides it', () => {
        const node = createNode(48, 0);
        const body = node.addComponent(RigidBody2D);
        body.type = ERigidBody2DType.Static;
        body.group = 2;
        const collider = attachBox(node, 16);
        expect(body.group).toBe(2);
        expect(collider.group).toBe(1);
        expect(collider.TYPE).toBe(ECollider2DType.BOX);
        expect(collider.size.width).toBe(16);
        const world = PhysicsSystem2D.instance;
        const start = new Vec2(0, 0);
        const end = new Vec2(96, 0);
        expect(world.raycast(start, end, ERaycast2DType.All, 1)).toHaveLength(0);
        expect(world.raycast(start, end, ERaycast2DType.All, 2).map((hit) => hit.collider.uuid)).toEqual([collider.uuid]);
        collider.group = 4;
        expect(collider.group).toBe(4);
        expect(world.raycast(start, end, ERaycast2DType.All, 2)).toHaveLength(0);
        expect(world.raycast(start, end, ERaycast2DType.All, 4).map((hit) => hit.collider.uuid)).toEqual([collider.uuid]);
    });

    test('delivers the sensor tag only through an enabled rigid-body listener', () => {
        const floor = createNode();
        const sensor = attachBox(floor, 96, 8);
        sensor.sensor = true;
        sensor.tag = 71;
        sensor.apply();
        expect(sensor.sensor).toBe(true);
        expect(sensor.body).toBeNull();

        const run = (withListener: boolean): number[] => {
            const node = createNode(0, 32);
            const body = node.addComponent(RigidBody2D);
            body.enabledContactListener = withListener;
            const box = attachBox(node, 8);
            const tags: number[] = [];
            box.on(Contact2DType.BEGIN_CONTACT, (_self: BoxCollider2D, other: BoxCollider2D) => tags.push(other.tag));
            body.gravityScale = 0;
            body.linearVelocity = new Vec2(0, -4);
            expect(body.enabledContactListener).toBe(withListener);
            advance(25);
            expect(body.node.worldPosition.y).toBeLessThan(0);
            node.destroy();
            advance(2);
            return tags;
        };
        expect(run(false)).toEqual([]);
        expect(run(true)).toEqual([71]);
    });

    test('gets circle world geometry and polygon and box world points', () => {
        const circleNode = createNode(64, 48);
        circleNode.setScale(2, 2, 1);
        const circle = circleNode.addComponent(CircleCollider2D);
        circle.radius = 6;
        circle.offset = new Vec2(4, -2);
        circle.apply();
        expect(circle.TYPE).toBe(ECollider2DType.CIRCLE);
        expect(circle.radius).toBe(6);
        expectXY(circle.offset, 4, -2);
        if (backend === 'box2d-wasm') {
            // The original v2 binding is absent from both shipped binaries. Keep the legacy call for unbound circles.
            expect(() => circle.worldRadius).toThrow(/CircleShapeGetRadius/);
        } else {
            expect(circle.worldRadius).toBeCloseTo(12);
        }
        expectXY(circle.worldPosition, 72, 44);
        expect(PhysicsSystem2D.instance.testPoint(new Vec2(80, 44))).toContain(circle);
        expect(PhysicsSystem2D.instance.testPoint(new Vec2(85, 44))).not.toContain(circle);
        expect(circle.worldAABB.width).toBeGreaterThanOrEqual(24 - 0.001);
        expect(circle.worldAABB.width).toBeLessThan(26);
        if (backend === 'box2d-wasm') {
            circle.enabled = false;
            expect(() => circle.worldRadius).toThrow(/CircleShapeGetRadius/);
            circle.enabled = true;
            circle.attachedRigidBody = createNode().addComponent(RigidBody2D);
            expect(circle.worldRadius).toBeCloseTo(12);
            circle.enabled = false;
            expect(circle.worldRadius).toBeCloseTo(12);
            circle.enabled = true;
            circle.attachedRigidBody = null;
            expect(() => circle.worldRadius).toThrow(/CircleShapeGetRadius/);
        }

        const box = attachBox(createNode(-64, 32), 16, 24);
        box.offset = new Vec2(4, 2);
        box.apply();
        expect(box.worldPoints).toHaveLength(4);
        expect(Math.min(...box.worldPoints.map((point) => point.x))).toBeCloseTo(-68);
        expect(Math.max(...box.worldPoints.map((point) => point.y))).toBeCloseTo(46);

        const polygonNode = createNode(0, 64);
        polygonNode.angle = 90;
        const polygon = polygonNode.addComponent(PolygonCollider2D);
        polygon.points = [new Vec2(-8, -8), new Vec2(8, -8), new Vec2(0, 8)];
        polygon.threshold = 0.25;
        polygon.editing = true;
        polygon.apply();
        expect(polygon.TYPE).toBe(ECollider2DType.POLYGON);
        expect(polygon.threshold).toBe(0.25);
        expect(polygon.editing).toBe(true);
        expect(polygon.points).toHaveLength(3);
        expect(polygon.worldPoints).toHaveLength(3);
        expectXY(polygon.worldPoints[0], 8, 56);
        expectXY(polygon.worldPoints[1], 8, 72);
        expectXY(polygon.worldPoints[2], -8, 64);
        expect(PhysicsSystem2D.instance.testAABB(new Rect(-10, 54, 20, 20))).toContain(polygon);
    });

    test('rebuilds collider density, friction and restitution with observable results', () => {
        const ground = attachBox(createNode(0, 0), 400, 16);
        ground.friction = 1;
        ground.apply();
        const node = createNode(0, 64);
        const body = node.addComponent(RigidBody2D);
        body.enabledContactListener = true;
        const circle = node.addComponent(CircleCollider2D);
        circle.radius = 8;
        circle.density = 4;
        circle.friction = 0.75;
        circle.restitution = 0.8;
        circle.apply();
        expect(circle.density).toBe(4);
        expect(circle.friction).toBe(0.75);
        expect(circle.restitution).toBe(0.8);
        expect(body.getMass()).toBeCloseTo(Math.PI * 0.25);
        circle.density = 2;
        circle.apply();
        expect(body.getMass()).toBeCloseTo(Math.PI * 0.125);

        body.linearVelocity = new Vec2(3, -3);
        const contacts: Array<{ friction: number; restitution: number }> = [];
        circle.on(Contact2DType.BEGIN_CONTACT, (_self, other, contact) => {
            if (other === ground) contacts.push({ friction: contact.getFriction(), restitution: contact.getRestitution() });
        });
        let bounced = false;
        for (let i = 0; i < 55; i++) {
            advance(1);
            bounced = bounced || body.linearVelocity.y > 1;
        }
        expect(bounced).toBe(true);
        expect(body.linearVelocity.x).toBeLessThan(2.9);
        expect(contacts[0]?.friction).toBeCloseTo(Math.sqrt(0.75));
        expect(contacts[0]?.restitution).toBeCloseTo(0.8);
    });

    test('uses the backend-specific sleep speed threshold or explicitly reports it unavailable', () => {
        const node = createNode();
        const body = node.addComponent(RigidBody2D);
        body.gravityScale = 0;
        attachBox(node);
        if (backend !== 'box2d-v3') {
            expect(() => Box2D3.body(body).getSleepThreshold()).toThrow('requires an initialized Box2D v3');
            expect(() => Box2D3.body(body).setSleepThreshold(0.25)).toThrow('requires an initialized Box2D v3');
            return;
        }

        expect(() => Box2D3.body(body).setSleepThreshold(-1)).toThrow(RangeError);
        expect(() => Box2D3.body(body).setSleepThreshold(Infinity)).toThrow(RangeError);
        Box2D3.body(body).setSleepThreshold(0.1);
        expect(Box2D3.body(body).getSleepThreshold()).toBeCloseTo(0.1, 5);
        body.linearVelocity = new Vec2(0.2, 0);
        advance(90);
        expect(body.isAwake()).toBe(true);
        Box2D3.body(body).setSleepThreshold(0.4);
        expect(Box2D3.body(body).getSleepThreshold()).toBeCloseTo(0.4, 5);
        advance(90);
        expect(body.isAwake()).toBe(false);
    });

    test('uses bullet CCD against a thin dynamic fixture', () => {
        const target = createNode();
        const targetBody = target.addComponent(RigidBody2D);
        targetBody.gravityScale = 0;
        targetBody.fixedRotation = true;
        const targetShape = attachBox(target, 2, 64);
        targetShape.density = 500;
        targetShape.apply();

        const source = createNode(-32, 0);
        source.active = false;
        const body = source.addComponent(RigidBody2D);
        body.bullet = true;
        body.gravityScale = 0;
        source.active = true;
        const circle = source.addComponent(CircleCollider2D);
        circle.radius = 4;
        circle.apply();
        body.linearVelocity = new Vec2(120, 0);
        expect(body.bullet).toBe(true);
        PhysicsSystem2D.instance.step(dt);
        expect(body.getWorldCenter(new Vec2()).x).toBeLessThan(0);
        PhysicsSystem2D.instance.step(dt);
        expect(body.linearVelocity.x).toBeLessThan(10);
    });
});

test.each(['awake', 'settled'])('v3 discards the initial velocity after a collision wakes a body (%s)', (state) => {
    scene = new Scene('collision wake');
    director.runSceneImmediate(scene);
    selector.switchTo('box2d-v3');
    const system = PhysicsSystem2D.instance;
    system.allowSleep = true;
    system.gravity = new Vec2();
    system.resetAccumulator();
    const node = createNode();
    node.active = false;
    const target = node.addComponent(RigidBody2D);
    target.awakeOnLoad = false;
    if (state === 'settled') target.linearDamping = 8;
    target.linearVelocity = new Vec2(-10, 0);
    attachBox(node);
    node.active = true;
    const source = createNode(-48);
    const body = source.addComponent(RigidBody2D);
    attachBox(source);
    body.linearVelocity = new Vec2(4, 0);
    advance(20);
    expect(target.isAwake()).toBe(true);
    expect(node.worldPosition.x).toBeGreaterThan(0);
    if (state === 'settled') {
        // Do not access velocity during the collision response.
        advance(300);
        expect(target.isAwake()).toBe(false);
        expect(target.linearVelocity.x).toBeCloseTo(0);
        target.wakeUp();
        expect(target.linearVelocity.x).toBeCloseTo(0);
    } else {
        system.allowSleep = false;
        expect(target.linearVelocity.x).toBeGreaterThan(0);
    }
});
