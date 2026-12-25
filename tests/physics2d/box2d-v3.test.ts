import { Box2D3 } from '../../exports/physics-2d-box2d-v3';
import { Rect, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import type { Box2D3Shape } from '../../cocos/physics-2d/box2d-v3/shapes';
import type { Box2D3Joint } from '../../cocos/physics-2d/box2d-v3/joints';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, DistanceJoint2D, EPhysics2DDrawFlags, ERaycast2DType, ERigidBody2DType,
    HingeJoint2D, PhysicsSystem2D, PolygonCollider2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';

const dt = 1 / 60;
let scene: Scene;

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await waitForBox2D3();
    expect(selector.id).toBe('box2d-v3');
    PhysicsSystem2D.constructAndRegister();
});

beforeEach(() => {
    scene = new Scene('Box2D v3');
    director.runSceneImmediate(scene);
    selector.switchTo('box2d-v3');
    const system = PhysicsSystem2D.instance;
    system.gravity = new Vec2(0, -320);
    system.allowSleep = true;
    system.fixedTimeStep = dt;
    system.resetAccumulator();
});

function addBody (name: string, y: number, type: ERigidBody2DType): RigidBody2D {
    const node = new Node(name);
    node.setPosition(0, y, 0);
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    body.type = type;
    return body;
}

test('live edits of serialized options reach v3 before any Box2D3 accessor is called', () => {
    const body = addBody('Live options', 0, ERigidBody2DType.Dynamic);
    const box = body.node.addComponent(BoxCollider2D);
    const hitChanged = jest.spyOn(box.impl as Box2D3Shape, 'onHitEventsChanged');
    box._box2dV3.enableHitEvents = true;
    expect(hitChanged).toHaveBeenCalledTimes(1);

    body._box2dV3.lockPositionX = true;
    body.linearVelocity = new Vec2(3, 1);
    const system = PhysicsSystem2D.instance;
    system.step(dt);
    system.physicsWorld.syncPhysicsToScene();
    expect(body.node.worldPosition.x).toBeCloseTo(0, 4);
    expect(body.node.worldPosition.y).toBeGreaterThan(0);

    const joint = body.node.addComponent(HingeJoint2D);
    const thresholdsChanged = jest.spyOn(joint.impl as Box2D3Joint, 'setBreakThresholds');
    joint._box2dV3.breakForce = 1;
    expect(thresholdsChanged).toHaveBeenCalledTimes(1);
});

test('solves a falling body and reports the contacted shape', () => {
    const ground = addBody('Ground', 0, ERigidBody2DType.Static).node.addComponent(BoxCollider2D);
    ground.size.set(160, 16);
    ground.apply();

    const body = addBody('Dynamic', 96, ERigidBody2DType.Dynamic);
    body.enabledContactListener = true;
    const circle = body.node.addComponent(CircleCollider2D);
    circle.radius = 8;
    circle.apply();
    const onBegin = jest.fn();
    circle.on(Contact2DType.BEGIN_CONTACT, onBegin);

    for (let frame = 0; frame < 150; frame++) director.tick(dt);

    expect(body.node.worldPosition.y).toBeCloseTo(16, 0);
    expect(onBegin).toHaveBeenCalledTimes(1);
    expect(onBegin.mock.calls[0].slice(0, 2)).toEqual([circle, ground]);

    const system = PhysicsSystem2D.instance;
    expect(system.testPoint(new Vec2(0, 0))).toContain(ground);
    expect(system.testAABB(new Rect(-10, -10, 20, 40))).toEqual(expect.arrayContaining([ground, circle]));
    expect(system.raycast(new Vec2(0, 120), new Vec2(0, -10))[0]?.collider).toBe(circle);
});

test.each([false, true])('returns one sensor enter and exit when both shapes are sensors=%s', (bothSensors) => {
    const sensor = addBody('Sensor', 0, ERigidBody2DType.Static).node.addComponent(BoxCollider2D);
    sensor.size.set(160, 16);
    sensor.sensor = true;
    sensor.apply();

    const body = addBody('Visitor', 48, ERigidBody2DType.Dynamic);
    body.enabledContactListener = true;
    const circle = body.node.addComponent(CircleCollider2D);
    circle.radius = 8;
    circle.sensor = bothSensors;
    circle.apply();
    const begin = jest.fn();
    const end = jest.fn();
    circle.on(Contact2DType.BEGIN_CONTACT, begin);
    circle.on(Contact2DType.END_CONTACT, end);
    for (let frame = 0; frame < 60; frame++) director.tick(dt);

    expect(body.node.worldPosition.y).toBeLessThan(-16);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(begin.mock.calls[0].slice(0, 2)).toEqual([circle, sensor]);
    expect(end.mock.calls[0].slice(0, 2)).toEqual([circle, sensor]);
});

test('reports the old end before a new begin when an overlapping rigid body is re-enabled between steps', () => {
    const fixed = addBody('Fixed', 0, ERigidBody2DType.Static).node.addComponent(CircleCollider2D);
    fixed.radius = 32;
    fixed.apply();

    const body = addBody('Reused body', 0, ERigidBody2DType.Dynamic);
    body.node.setPosition(16, 0, 0);
    body.gravityScale = 0;
    Box2D3.body(body).lockPositionX = true;
    Box2D3.body(body).lockPositionY = true;
    body.enabledContactListener = true;
    const circle = body.node.addComponent(CircleCollider2D);
    circle.radius = 32;
    circle.apply();
    const begin = Contact2DType.BEGIN_CONTACT;
    const end = Contact2DType.END_CONTACT;
    const events: string[] = [];
    circle.on(begin, () => events.push(begin));
    circle.on(end, () => events.push(end));

    director.tick(dt * 2);
    expect(events).toEqual([begin]);

    body.enabled = false;
    body.enabled = true;
    director.tick(dt * 2);
    expect(body.node.worldPosition.x).toBe(16);
    expect(events).toEqual([begin, end, begin]);

    body.node.setPosition(120, 0, 0);
    director.tick(dt * 2);
    expect(events).toEqual([begin, end, begin, end]);
});

test('enforces the configured linear speed limit in metres per second', () => {
    const system = PhysicsSystem2D.instance;
    system.configureSolver({ solverSubStepCount: 4, maximumLinearSpeed: 2 });
    const body = addBody('Speed limited', 96, ERigidBody2DType.Dynamic);
    body.gravityScale = 0;
    body.node.addComponent(BoxCollider2D);
    body.linearVelocity = new Vec2(20, 0);
    for (let frame = 0; frame < 12; frame++) director.tick(dt);

    expect(body.linearVelocity.x).toBeCloseTo(2, 3);
});

test.each([0.1, 10])('uses restitution threshold %s in the contact solver', (threshold) => {
    PhysicsSystem2D.instance.configureSolver({ restitutionThreshold: threshold });
    const ground = addBody('Ground', 0, ERigidBody2DType.Static).node.addComponent(BoxCollider2D);
    ground.size.set(160, 16);
    ground.apply();
    const body = addBody('Slow impact', 24, ERigidBody2DType.Dynamic);
    body.gravityScale = 0;
    const circle = body.node.addComponent(CircleCollider2D);
    circle.radius = 8;
    circle.restitution = 1;
    circle.apply();
    body.linearVelocity = new Vec2(0, -1);

    for (let frame = 0; frame < 36; frame++) director.tick(dt);

    expect(body.linearVelocity.y).toBeCloseTo(threshold < 1 ? 1 : 0, 1);
});

test('exposes the Box2D v3 per-body sleep speed', () => {
    const body = addBody('Sleeper', 96, ERigidBody2DType.Dynamic);
    Box2D3.body(body).setSleepThreshold(0.125);
    expect(Box2D3.body(body).getSleepThreshold()).toBeCloseTo(0.125, 5);
});

test('locks world translation on either axis and preserves the existing rotation lock', () => {
    const system = PhysicsSystem2D.instance;
    expect(system.supportsMotionLocks).toBe(true);
    system.gravity = new Vec2();
    const node = new Node('Motion locks');
    node.setPosition(16, 24);
    node.angle = 45;
    const body = node.addComponent(RigidBody2D);
    Box2D3.body(body).lockPositionX = true;
    const shape = node.addComponent(BoxCollider2D);
    shape.size.set(32, 32);
    scene.addChild(node);
    body.linearVelocity = new Vec2(3, 5);

    director.tick(dt * 2);
    expect(node.worldPosition.x).toBeCloseTo(16, 4);
    expect(node.worldPosition.y).toBeGreaterThan(25);
    expect(body.linearVelocity.x).toBeCloseTo(0, 4);

    Box2D3.body(body).lockPositionX = false;
    Box2D3.body(body).lockPositionY = true;
    body.fixedRotation = true;
    const lockedY = node.worldPosition.y;
    body.linearVelocity = new Vec2(3, 5);
    body.applyAngularImpulse(2, true);
    director.tick(dt);
    expect(node.worldPosition.x).toBeGreaterThan(17);
    expect(node.worldPosition.y).toBeCloseTo(lockedY, 4);
    expect(body.linearVelocity.y).toBeCloseTo(0, 4);
    expect(node.getAngle2D()).toBeCloseTo(45, 3);

    Box2D3.body(body).lockPositionY = false;
    body.linearVelocity = new Vec2(0, 5);
    director.tick(dt);
    expect(node.worldPosition.y).toBeGreaterThan(lockedY + 1);
    expect(node.getAngle2D()).toBeCloseTo(45, 3);
});

test('debug draw submits active collider geometry and native AABBs in scene coordinates', () => {
    const body = addBody('Debug circle', 32, ERigidBody2DType.Static);
    const circle = body.node.addComponent(CircleCollider2D);
    circle.radius = 8;
    circle.offset.set(6, 4);
    circle.apply();
    const system = PhysicsSystem2D.instance;
    const graphics = { isValid: true, clear: jest.fn(), circle: jest.fn(), rect: jest.fn(), stroke: jest.fn() };
    const world = system.physicsWorld as unknown as { _debugGraphics: typeof graphics | null; drawDebug(): void };
    world._debugGraphics = graphics;
    try {
        system.debugDrawFlags = EPhysics2DDrawFlags.Shape | EPhysics2DDrawFlags.Aabb;
        world.drawDebug();
        const { x, y, width, height } = circle.worldAABB;
        expect(graphics.circle).toHaveBeenCalledWith(6, 36, 8);
        expect(graphics.rect).toHaveBeenCalledWith(x, y, width, height);
        expect(graphics.stroke).toHaveBeenCalledTimes(1);

        circle.enabled = false;
        system.debugDrawFlags = EPhysics2DDrawFlags.Aabb;
        world.drawDebug();
        expect(graphics.circle).toHaveBeenCalledTimes(1);
        expect(graphics.rect).toHaveBeenCalledTimes(1);
        system.debugDrawFlags = EPhysics2DDrawFlags.Joint;
        world.drawDebug();
        expect(graphics.clear).toHaveBeenCalledTimes(3);
        system.debugDrawFlags = EPhysics2DDrawFlags.None;
        expect(graphics.clear).toHaveBeenCalledTimes(4);
    } finally {
        world._debugGraphics = null;
        system.debugDrawFlags = EPhysics2DDrawFlags.None;
    }
});

test.each([true, false])('world continuous collision enabled=%s controls tunneling against static walls', (continuousCollision) => {
    const system = PhysicsSystem2D.instance;
    system.configureSolver({ continuousCollision, maximumLinearSpeed: 300 });
    const wall = addBody('Thin wall', 0, ERigidBody2DType.Static);
    wall.node.setPosition(48, 0, 0);
    const box = wall.node.addComponent(BoxCollider2D);
    box.size.set(2, 128);
    box.apply();
    const mover = addBody('Fast ordinary body', 0, ERigidBody2DType.Dynamic);
    mover.gravityScale = 0;
    const circle = mover.node.addComponent(CircleCollider2D);
    circle.radius = 4;
    circle.apply();
    mover.linearVelocity = new Vec2(200, 0);
    director.tick(dt * 2);
    const x = mover.node.worldPosition.x;
    if (continuousCollision) {
        expect(x).toBeGreaterThan(35);
        expect(x).toBeLessThan(48);
    } else {
        expect(x).toBeGreaterThan(90);
    }
});

test('warm starting preserves contact support in a short stack with one solver substep', () => {
    function stackHeight (warmStarting: boolean): number {
        scene = new Scene('Contact stack');
        director.runSceneImmediate(scene);
        selector.switchTo('box2d-v3');
        const system = PhysicsSystem2D.instance;
        system.gravity = new Vec2(0, -320);
        system.allowSleep = false;
        system.resetAccumulator();
        system.configureSolver({ warmStarting, solverSubStepCount: 1 });
        const floor = addBody('Stack floor', 0, ERigidBody2DType.Static).node.addComponent(BoxCollider2D);
        floor.size.set(256, 16);
        floor.apply();
        const bodies = Array.from({ length: 10 }, (_, index) => {
            const body = addBody('Stack box', 24 + index * 32, ERigidBody2DType.Dynamic);
            const collider = body.node.addComponent(BoxCollider2D);
            collider.size.set(32, 32);
            collider.apply();
            return body;
        });
        for (let frame = 0; frame < 60; frame++) director.tick(dt);
        return bodies[bodies.length - 1].node.worldPosition.y;
    }

    const coldHeight = stackHeight(false);
    const warmHeight = stackHeight(true);
    expect(warmHeight).toBeGreaterThan(coldHeight + 1);
    expect(warmHeight).toBeGreaterThan(290);
});

test('solver substeps, contact hertz and damping independently change penetration recovery', () => {
    function penetrationRecovery (substeps: number, hertz: number, dampingRatio: number): number {
        scene = new Scene('Tuning penetration');
        director.runSceneImmediate(scene);
        selector.switchTo('box2d-v3');
        const system = PhysicsSystem2D.instance;
        system.resetAccumulator();
        system.gravity = new Vec2();
        system.configureSolver({ solverSubStepCount: substeps, contactTuning: { hertz, dampingRatio, pushSpeed: 10 } });
        const floor = addBody('Floor', 0, ERigidBody2DType.Static).node.addComponent(BoxCollider2D);
        floor.size.set(160, 16);
        floor.apply();
        const body = addBody('Penetrating circle', 8, ERigidBody2DType.Dynamic);
        const collider = body.node.addComponent(CircleCollider2D);
        collider.radius = 8;
        collider.apply();
        director.tick(dt * 2);
        return body.node.worldPosition.y - 8;
    }

    const baseline = penetrationRecovery(4, 20, 1);
    expect(baseline).toBeGreaterThan(0);
    expect(penetrationRecovery(4, 2, 1)).toBeLessThan(baseline - 0.1);
    expect(penetrationRecovery(4, 20, 4)).toBeLessThan(baseline - 0.1);
    expect(Math.abs(penetrationRecovery(1, 20, 1) - baseline)).toBeGreaterThan(0.1);
});

test('preserves authored angles near the wrap point on physics writeback', () => {
    const body = addBody('Rotating', 96, ERigidBody2DType.Dynamic);
    body.gravityScale = 0;
    body.node.addComponent(BoxCollider2D);
    for (const angle of [-179, 179]) {
        body.node.angle = angle;
        director.tick(dt);
        expect(body.node.getAngle2D()).toBeCloseTo(angle, 3);
    }
});

test('preserves fixtureless force, then uses the actual collider mass', () => {
    const body = addBody('Changing mass', 96, ERigidBody2DType.Dynamic);
    body.gravityScale = 0;
    const system = PhysicsSystem2D.instance;
    expect(body.getMass()).toBe(1);

    body.applyForceToCenter(new Vec2(60, 0), true);
    system.step(dt);
    expect(body.linearVelocity.x).toBeCloseTo(1, 4);

    const collider = body.node.addComponent(BoxCollider2D);
    collider.size.set(64, 64);
    collider.density = 2;
    collider.apply();
    expect(body.getMass()).toBeCloseTo(8, 4);

    body.linearVelocity = new Vec2();
    body.applyForceToCenter(new Vec2(60, 0), true);
    system.step(dt);
    expect(body.linearVelocity.x).toBeCloseTo(0.125, 4);

    collider.enabled = false;
    expect(body.getMass()).toBe(1);
});

test('preserves the concave area when decomposing a polygon into shapes', () => {
    const node = new Node('Concave shape');
    scene.addChild(node);
    const polygon = node.addComponent(PolygonCollider2D);
    polygon.points = [
        new Vec2(-24, -24), new Vec2(24, -24), new Vec2(24, -8),
        new Vec2(0, -8), new Vec2(0, 24), new Vec2(-24, 24),
    ];
    polygon.apply();

    const system = PhysicsSystem2D.instance;
    expect(system.testPoint(new Vec2(-12, 12))).toContain(polygon);
    expect(system.testPoint(new Vec2(12, -16))).toContain(polygon);
    expect(system.testPoint(new Vec2(12, 12))).not.toContain(polygon);
});

test('distance joint leaves slack and then enforces the maximum length', () => {
    const anchor = addBody('Anchor', 96, ERigidBody2DType.Static);
    const body = addBody('Suspended', 80, ERigidBody2DType.Dynamic);
    body.node.addComponent(BoxCollider2D);
    const joint = body.node.addComponent(DistanceJoint2D);
    joint.connectedBody = anchor;
    joint.autoCalcDistance = false;
    joint.maxLength = 64;
    joint.apply();

    for (let frame = 0; frame < 10; frame++) director.tick(dt);
    expect(body.node.worldPosition.y).toBeGreaterThan(64);
    expect(body.node.worldPosition.y).toBeLessThan(80);
    for (let frame = 0; frame < 180; frame++) director.tick(dt);

    expect(body.node.worldPosition.y).toBeCloseTo(32, 0);
});

test('shape cast detects an obstacle outside the center ray for circle, box and capsule', () => {
    const node = new Node('Off-axis obstacle');
    node.setPosition(70, 12, 0);
    scene.addChild(node);
    const obstacle = node.addComponent(BoxCollider2D);
    obstacle.size.set(16, 8);
    obstacle.apply();
    const start = new Vec2(0, 0);
    const end = new Vec2(140, 0);
    const system = PhysicsSystem2D.instance;

    expect(system.supportsShapeCast).toBe(true);
    expect(system.raycast({ x: start.x, y: start.y }, { x: end.x, y: end.y })).toHaveLength(0);
    const circle = system.shapeCast({ type: 'circle', radius: 10 }, start, end)[0];
    expect(circle?.collider).toBe(obstacle);
    expect(circle.fraction).toBeGreaterThan(0);
    expect(circle.fraction).toBeLessThan(0.5);
    expect(circle.normal.y).toBeLessThan(0);
    expect(system.shapeCast({ type: 'box', size: { width: 4, height: 20 } }, start, end)[0]?.collider).toBe(obstacle);
    expect(system.shapeCast({ type: 'capsule', radius: 4, height: 20 }, start, end)[0]?.collider).toBe(obstacle);
    expect(system.shapeCast({ type: 'capsule', radius: 4, height: 20, angle: 90 }, start, end)).toHaveLength(0);
    expect(system.shapeCast({ type: 'box', size: { width: 4, height: 20 }, angle: 90 }, start, end)).toHaveLength(0);
});

test('shape cast filters collision groups and ignores initial overlap', () => {
    const nearer = addBody('Group 2', 0, ERigidBody2DType.Static).node;
    nearer.setPosition(24, 0, 0);
    const nearShape = nearer.addComponent(BoxCollider2D);
    nearShape.size.set(8, 8);
    nearShape.group = 2;
    nearShape.apply();
    const farther = addBody('Default group', 0, ERigidBody2DType.Static).node;
    farther.setPosition(64, 0, 0);
    const farShape = farther.addComponent(BoxCollider2D);
    farShape.size.set(8, 8);
    farShape.apply();
    director.tick(dt * 2);

    const system = PhysicsSystem2D.instance;
    const start = new Vec2(0, 0);
    const end = new Vec2(96, 0);
    const shape = { type: 'circle', radius: 4 } as const;
    expect(system.shapeCast(shape, start, end)[0]?.collider).toBe(nearShape);
    expect(system.shapeCast(shape, start, end, ERaycast2DType.Closest, 1)[0]?.collider).toBe(farShape);
    expect(system.shapeCast(shape, start, end, ERaycast2DType.Any)).toHaveLength(1);
    for (const mode of [ERaycast2DType.All, ERaycast2DType.AllClosest]) {
        const colliders = system.shapeCast(shape, start, end, mode).map(({ collider }) => collider);
        expect(colliders).toHaveLength(2);
        expect(colliders).toEqual(expect.arrayContaining([nearShape, farShape]));
    }
    expect(system.shapeCast(shape, new Vec2(24, 0), end)[0]?.collider).toBe(farShape);
    expect(system.shapeCast(shape, start, start)).toHaveLength(0);
    expect(() => system.shapeCast({ type: 'circle', radius: -1 }, start, end)).toThrow(RangeError);
});

test('casts select the same closest fixture with both the original and mode-aware WASM exports', () => {
    const system = PhysicsSystem2D.instance;
    const world = system.physicsWorld as import('../../cocos/physics-2d/box2d-v3/physics-world').Box2D3World;
    const boxes = Array.from({ length: 128 }, (_, i) => {
        const node = new Node();
        node.setPosition((i + 1) * 64, 0, 0);
        scene.addChild(node);
        const box = node.addComponent(BoxCollider2D);
        box.size.set(10, 10);
        box.apply();
        return box;
    });
    const start = new Vec2();
    const end = new Vec2(130 * 64, 0);
    for (const mode of [ERaycast2DType.Any, ERaycast2DType.Closest, ERaycast2DType.All, ERaycast2DType.AllClosest]) {
        const single = mode === ERaycast2DType.Any || mode === ERaycast2DType.Closest;
        const ray = system.raycast(start, end, mode);
        if (world.api.b2v3_worldRayWithMode) expect(world.api.b2v3_worldHitCount(world.impl)).toBe(single ? 1 : boxes.length);
        const sweep = system.shapeCast({ type: 'circle', radius: 5 }, start, end, mode);
        if (world.api.b2v3_worldShapeCastWithMode) expect(world.api.b2v3_worldHitCount(world.impl)).toBe(single ? 1 : boxes.length);
        for (const hits of [ray, sweep]) {
            expect(hits).toHaveLength(single ? 1 : boxes.length);
            if (mode === ERaycast2DType.Closest) expect(hits[0].collider).toBe(boxes[0]);
        }
    }
});

test('shape cast skips initial overlap per fixture, matching raycast on split polygons', () => {
    const system = PhysicsSystem2D.instance;
    const body = addBody('Split polygon', 0, ERigidBody2DType.Static);
    const polygon = body.node.addComponent(PolygonCollider2D);
    polygon.points = Array.from({ length: 12 }, (_, i) => new Vec2(Math.cos(i * Math.PI / 6) * 100, Math.sin(i * Math.PI / 6) * 100));
    polygon.apply();
    const start = new Vec2();
    const end = new Vec2(0, -50);
    const [ray] = system.raycast(start, end);
    const [hit] = system.shapeCast({ type: 'circle', radius: 4 }, start, end);
    expect(hit.collider).toBe(polygon);
    expect(hit.fixtureIndex).toBe(ray.fixtureIndex);
    expect(hit.fraction).toBeGreaterThan(0);
    expect(hit.fraction).toBeLessThan(ray.fraction);
});
