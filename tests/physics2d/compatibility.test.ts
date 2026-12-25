import { Box2D3 } from '../../exports/physics-2d-box2d-v3';
import { Rect, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { PhysicsRayCastCallback } from '../../cocos/physics-2d/box2d-jsb/platform/physics-ray-cast-callback';
import { b2Shape2D as JSBShape2D } from '../../cocos/physics-2d/box2d-jsb/shapes/shape-2d';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, DistanceJoint2D, ERaycast2DType, ERigidBody2DType,
    FixedJoint2D, HingeJoint2D, PHYSICS_2D_PTM_RATIO, PhysicsSystem2D, PolygonCollider2D, RigidBody2D, selector, SliderJoint2D, SpringJoint2D, WheelJoint2D,
} from '../../exports/physics-2d-framework';

const dt = 1 / 60;
let scene: Scene;

function addBody (x: number, y: number, type = ERigidBody2DType.Dynamic): RigidBody2D {
    const node = new Node();
    node.setPosition(x, y, 0);
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    body.type = type;
    return body;
}

function addBox (body: RigidBody2D, width = 32, height = width): BoxCollider2D {
    const collider = body.node.addComponent(BoxCollider2D);
    collider.size.set(width, height);
    collider.apply();
    return collider;
}

function advance (frames: number): void {
    for (let frame = 0; frame < frames; frame++) director.tick(dt);
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
});

test('the v2 JSB ray callback stops at a masked fixture and collects matching fixtures', () => {
    const callback = new PhysicsRayCastCallback();
    const fixture = { GetFilterData: () => ({ categoryBits: 2 }) } as b2jsb.Fixture;
    callback._type = ERaycast2DType.All;
    callback._mask = 1;
    expect(callback.ReportFixture(fixture, Vec2.ZERO, Vec2.UNIT_X, 0.5)).toBe(0);
    expect(callback.getFixtures()).toHaveLength(0);
    callback._mask = 2;
    expect(callback.ReportFixture(fixture, Vec2.ZERO, Vec2.UNIT_X, 0.5)).toBe(1);
    expect(callback.getFixtures()).toEqual([fixture]);
});

test('the v2 JSB shape also preserves the legacy empty AABB without an explicit attachment', () => {
    const shape = new JSBShape2D();
    shape.initialize(new BoxCollider2D());
    const limit = 10e6 * PHYSICS_2D_PTM_RATIO;
    expect(shape.worldAABB).toEqual(new Rect(limit, limit, -2 * limit, -2 * limit));
});

test.each(['box2d', 'box2d-wasm'])('%s preserves the legacy empty AABB for disabled same-node colliders', (backend) => {
    scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    const collider = addBox(addBody(0, 0));
    const active = collider.worldAABB.clone();
    const limit = 10e6 * PHYSICS_2D_PTM_RATIO;
    const empty = new Rect(limit, limit, -2 * limit, -2 * limit);
    collider.enabled = false;
    expect(collider.worldAABB).toEqual(empty);
    collider.attachedRigidBody = addBody(32, 0);
    expect(collider.worldAABB).toEqual(new Rect());
    collider.attachedRigidBody = null;
    expect(collider.worldAABB).toEqual(empty);
    collider.enabled = true;
    expect(collider.worldAABB).toEqual(active);
});

test('only v2 JS worlds with explicit attachments guard empty point, AABB and ray queries', () => {
    scene = new Scene('query results');
    director.runSceneImmediate(scene);
    selector.switchTo('box2d');
    const system = PhysicsSystem2D.instance;
    const box = addBox(addBody(0, 0));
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

    box.attachedRigidBody = addBody(32, 0);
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

    director.runSceneImmediate(new Scene('legacy world'));
    selector.switchTo('box2d');
    expect(() => system.testPoint(Vec2.ZERO)).toThrow();
});

test.each(['box2d', 'box2d-wasm'])('%s iteration controls affect velocity and position constraints independently', (backend) => {
    function solveContact (
        velocityIterations: number,
        positionIterations: number,
        y: number,
        supportType = ERigidBody2DType.Static,
    ): RigidBody2D {
        scene = new Scene(backend);
        director.runSceneImmediate(scene);
        selector.switchTo(backend);
        const system = PhysicsSystem2D.instance;
        system.gravity = new Vec2(0, -320);
        system.configureSolver({ velocityIterations, positionIterations });
        const support = addBody(0, 0, supportType);
        support.gravityScale = 0;
        addBox(support, 128, 16);
        const body = addBody(0, y);
        const circle = body.node.addComponent(CircleCollider2D);
        circle.radius = 8;
        circle.apply();
        system.step(dt);
        return body;
    }

    try {
        expect(solveContact(0, 0, 16).linearVelocity.y).toBeLessThan(-0.1);
        expect(solveContact(8, 0, 16).linearVelocity.y).toBeCloseTo(0, 4);
        // Two ordinary dynamic bodies keep the continuous solver out of this comparison.
        const unresolvedY = solveContact(8, 0, 12, ERigidBody2DType.Dynamic).getWorldCenter(new Vec2()).y;
        const resolvedY = solveContact(8, 8, 12, ERigidBody2DType.Dynamic).getWorldCenter(new Vec2()).y;
        expect(resolvedY).toBeGreaterThan(unresolvedY + 1);
    } finally {
        PhysicsSystem2D.instance.configureSolver({ velocityIterations: 10, positionIterations: 10 });
    }
});

describe.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s shared physics API', (backend) => {
    beforeEach(() => {
        // The previous scene must release its bodies before replacing its physics world.
        scene = new Scene(backend);
        director.runSceneImmediate(scene);
        selector.switchTo(backend);
        expect(selector.id).toBe(backend);
        const system = PhysicsSystem2D.instance;
        system.enable = true;
        system.autoSimulation = true;
        system.maxSubSteps = 1;
        system.gravity = new Vec2(0, -320);
        system.allowSleep = true;
        system.fixedTimeStep = dt;
        system.resetAccumulator();
    });

    test('limits automatic fixed steps and allows a separate manual step', () => {
        const body = addBody(0, 0);
        body.gravityScale = 0;
        addBox(body);
        body.linearVelocity = new Vec2(1, 0);
        const system = PhysicsSystem2D.instance;
        const sceneUnitsPerTick = dt * PHYSICS_2D_PTM_RATIO;
        system.maxSubSteps = 2;

        system.enable = false;
        system.postUpdate(5 * dt);
        expect(body.getWorldCenter(new Vec2()).x).toBe(0);
        system.enable = true;
        system.postUpdate(5 * dt);
        expect(body.node.worldPosition.x).toBeCloseTo(2 * sceneUnitsPerTick, 4);

        system.autoSimulation = false;
        system.postUpdate(5 * dt);
        expect(body.getWorldCenter(new Vec2()).x).toBeCloseTo(2 * sceneUnitsPerTick, 4);
        system.step(dt);
        expect(body.getWorldCenter(new Vec2()).x).toBeCloseTo(3 * sceneUnitsPerTick, 4);
    });

    test('reports whether translation locks are supported without changing legacy bodies', () => {
        const body = addBody(0, 0);
        const supports = PhysicsSystem2D.instance.supportsMotionLocks;
        expect(supports).toBe(backend === 'box2d-v3');
        expect(Box2D3.body(body).lockPositionX).toBe(false);
        expect(Box2D3.body(body).lockPositionY).toBe(false);
        if (!supports) {
            expect(() => { Box2D3.body(body).lockPositionX = true; }).toThrow('Box2D v3');
            expect(() => { Box2D3.body(body).lockPositionY = true; }).toThrow('Box2D v3');
            expect(Box2D3.body(body).lockPositionX).toBe(false);
            expect(Box2D3.body(body).lockPositionY).toBe(false);
        }
    });

    test('applies forces and impulses with scene-space points and solver-space units', () => {
        const body = addBody(32, 96);
        body.gravityScale = 0;
        addBox(body);
        expect(body.getMass()).toBeCloseTo(1);
        expect(body.getInertia()).toBeCloseTo(1 / 6);

        const center = body.getWorldCenter(new Vec2());
        expect(center.x).toBeCloseTo(32);
        expect(center.y).toBeCloseTo(96);
        body.applyForce(new Vec2(6, 0), center, true);
        PhysicsSystem2D.instance.step(dt);
        expect(body.linearVelocity.x).toBeCloseTo(0.1, 4);
        expect(body.angularVelocity).toBeCloseTo(0, 4);

        body.applyLinearImpulse(new Vec2(0, 1), new Vec2(body.getWorldCenter(new Vec2()).x + 16, center.y), true);
        expect(body.linearVelocity.y).toBeCloseTo(1, 4);
        expect(body.angularVelocity).toBeCloseTo(3, 4);

        body.applyLinearImpulseToCenter(new Vec2(1, 0), true);
        expect(body.linearVelocity.x).toBeCloseTo(1.1, 4);
        expect(body.angularVelocity).toBeCloseTo(3, 4);
        body.applyAngularImpulse(0.5, true);
        expect(body.angularVelocity).toBeCloseTo(6, 4);
        body.applyTorque(1, true);
        PhysicsSystem2D.instance.step(dt);
        expect(body.angularVelocity).toBeCloseTo(6.1, 4);
    });

    test('queries all ray modes, reacts to group changes and rebuilds collider geometry', () => {
        const near = addBox(addBody(40, 0, ERigidBody2DType.Static), 16);
        const far = addBox(addBody(80, 0, ERigidBody2DType.Static), 16);
        far.group = 2;

        const system = PhysicsSystem2D.instance;
        const start = new Vec2(0, 0);
        const end = new Vec2(100, 0);
        expect(system.raycast(start, start)).toHaveLength(0);
        if (backend !== 'box2d-v3') {
            const customStart = new Vec2();
            const equals = jest.spyOn(customStart, 'equals').mockReturnValue(true);
            expect(system.raycast(customStart, end)).toHaveLength(0);
            expect(equals).toHaveBeenCalledWith(end);
            expect(system.supportsShapeCast).toBe(false);
            expect(() => system.shapeCast({ type: 'circle', radius: 4 }, start, end)).toThrow('Box2D v3');
        }
        const closest = system.raycast(start, end);
        expect(closest.map((hit) => hit.collider.uuid)).toEqual([near.uuid]);
        expect(closest[0].point.x).toBeCloseTo(32, 3);
        expect(closest[0].normal.x).toBeCloseTo(-1, 3);
        expect(closest[0].fraction).toBeCloseTo(0.32, 3);
        const any = system.raycast(start, end, ERaycast2DType.Any);
        expect(any).toHaveLength(1);
        expect([near.uuid, far.uuid]).toContain(any[0].collider.uuid);
        for (const mode of [ERaycast2DType.All, ERaycast2DType.AllClosest]) {
            expect(system.raycast(start, end, mode).map((hit) => hit.collider.uuid).sort()).toEqual([near.uuid, far.uuid].sort());
        }
        expect(system.raycast(start, end, ERaycast2DType.All, 2).map((hit) => hit.collider.uuid)).toEqual([far.uuid]);

        near.group = 2;
        expect(system.raycast(start, end, ERaycast2DType.Closest, 2).map((hit) => hit.collider.uuid)).toEqual([near.uuid]);
        expect(system.raycast(start, end, ERaycast2DType.All, 1)).toHaveLength(0);
        expect(system.testPoint(new Vec2(40, 0)).map((shape) => shape.uuid)).toEqual([near.uuid]);
        expect(system.testAABB(new Rect(30, -10, 20, 20)).map((shape) => shape.uuid)).toEqual([near.uuid]);

        near.enabled = false;
        expect(system.testPoint(new Vec2(40, 0))).toHaveLength(0);
        near.enabled = true;
        near.offset.set(0, 32);
        near.apply();
        expect(system.testPoint(new Vec2(40, 0))).toHaveLength(0);
        expect(system.testPoint(new Vec2(40, 32)).map((shape) => shape.uuid)).toEqual([near.uuid]);
        near.node.destroy();
        advance(2);
        expect(system.testPoint(new Vec2(40, 32))).toHaveLength(0);
    });

    test('returns distinct fixtures for a concave shape and its nearest hit in AllClosest', () => {
        const polygon = addBody(64, 0, ERigidBody2DType.Static).node.addComponent(PolygonCollider2D);
        polygon.points = [
            new Vec2(-24, -20), new Vec2(24, -20), new Vec2(24, 24), new Vec2(8, 24),
            new Vec2(8, -4), new Vec2(-8, -4), new Vec2(-8, 24), new Vec2(-24, 24),
        ];
        polygon.apply();
        const box = addBox(addBody(64, 16, ERigidBody2DType.Static), 8);
        const start = new Vec2(0, 16);
        const end = new Vec2(128, 16);
        const system = PhysicsSystem2D.instance;
        const hits = [...system.raycast(start, end, ERaycast2DType.All)].sort((a, b) => a.fraction - b.fraction);
        expect(hits.map((hit) => hit.collider)).toEqual([polygon, box, polygon]);
        expect(hits[1].fixtureIndex).toBe(0);
        expect(new Set([hits[0].fixtureIndex, hits[2].fixtureIndex]).size).toBe(2);
        for (const [index, hit] of hits.entries()) {
            const x = [40, 60, 72][index];
            expect(Number.isInteger(hit.fixtureIndex)).toBe(true);
            expect(hit.fixtureIndex).toBeGreaterThanOrEqual(0);
            expect(hit.point.x).toBeCloseTo(x, 3);
            expect(hit.point.y).toBeCloseTo(16, 3);
            expect(hit.normal.x).toBeCloseTo(-1, 5);
            expect(hit.normal.y).toBeCloseTo(0, 5);
            expect(hit.fraction).toBeCloseTo(x / 128, 5);
        }

        const nearest = [...system.raycast(start, end, ERaycast2DType.AllClosest)].sort((a, b) => a.fraction - b.fraction);
        expect(nearest).toEqual(hits.slice(0, 2));
    });

    test('sends actual solid-contact events with stable self and other arguments', () => {
        const floor = addBox(addBody(0, 0, ERigidBody2DType.Static), 192, 16);
        const body = addBody(0, 48);
        body.enabledContactListener = true;
        const circle = body.node.addComponent(CircleCollider2D);
        circle.radius = 8;
        circle.apply();
        const begin = jest.fn();
        const preSolve = jest.fn();
        const postSolve = jest.fn();
        const end = jest.fn();
        circle.on(Contact2DType.BEGIN_CONTACT, begin);
        circle.on(Contact2DType.PRE_SOLVE, preSolve);
        circle.on(Contact2DType.POST_SOLVE, postSolve);
        circle.on(Contact2DType.END_CONTACT, end);

        advance(90);
        expect(begin.mock.calls.map(([self, other]) => [self.uuid, other.uuid])).toEqual([[circle.uuid, floor.uuid]]);
        expect(body.node.worldPosition.y).toBeCloseTo(16, 0);
        if (backend === 'box2d-v3') {
            expect(preSolve).not.toHaveBeenCalled();
            expect(postSolve).not.toHaveBeenCalled();
        } else {
            expect(preSolve).toHaveBeenCalled();
            expect(postSolve).toHaveBeenCalled();
        }

        body.applyLinearImpulseToCenter(new Vec2(0, 2), true);
        advance(6);
        expect(end.mock.calls.map(([self, other]) => [self.uuid, other.uuid])).toEqual([[circle.uuid, floor.uuid]]);
    });

    test('reports sensor enter and exit without stopping a body', () => {
        const sensor = addBox(addBody(0, 0, ERigidBody2DType.Static), 192, 16);
        sensor.sensor = true;
        sensor.apply();
        const body = addBody(0, 48);
        body.enabledContactListener = true;
        body.gravityScale = 0;
        const collider = addBox(body, 16);
        const enter = jest.fn();
        const exit = jest.fn();
        collider.on(Contact2DType.BEGIN_CONTACT, enter);
        collider.on(Contact2DType.END_CONTACT, exit);
        body.linearVelocity = new Vec2(0, -4);

        advance(45);
        expect(enter.mock.calls.map(([self, other]) => [self.uuid, other.uuid])).toEqual([[collider.uuid, sensor.uuid]]);
        expect(exit.mock.calls.map(([self, other]) => [self.uuid, other.uuid])).toEqual([[collider.uuid, sensor.uuid]]);
        expect(body.node.worldPosition.y).toBeLessThan(-32);
        expect(body.linearVelocity.y).toBeCloseTo(-4);
    });

    test('distance joint allows slack and limits separation', () => {
        const anchor = addBody(0, 96, ERigidBody2DType.Static);
        const body = addBody(0, 80);
        addBox(body);
        const joint = body.node.addComponent(DistanceJoint2D);
        joint.connectedBody = anchor;
        joint.autoCalcDistance = false;
        joint.maxLength = 64;
        joint.apply();

        advance(10);
        expect(body.node.worldPosition.y).toBeGreaterThan(64);
        expect(body.node.worldPosition.y).toBeLessThan(80);
        advance(120);
        expect(body.node.worldPosition.y).toBeCloseTo(32, 0);
    });

    test('spring joint draws the body towards the configured rest length', () => {
        const anchor = addBody(0, 96, ERigidBody2DType.Static);
        const body = addBody(0, 24);
        body.gravityScale = 0;
        addBox(body);
        const joint = body.node.addComponent(SpringJoint2D);
        joint.connectedBody = anchor;
        joint.autoCalcDistance = false;
        joint.distance = 48;
        joint.frequency = 4;
        joint.dampingRatio = 0.8;
        joint.apply();

        advance(120);
        expect(body.node.worldPosition.y).toBeCloseTo(48, 0);
    });

    test('fixed joint holds its position and rotation until disabled', () => {
        const anchor = addBody(0, 96, ERigidBody2DType.Static);
        const body = addBody(0, 96);
        addBox(body);
        const joint = body.node.addComponent(FixedJoint2D);
        joint.connectedBody = anchor;
        joint.frequency = 0;
        joint.apply();
        body.applyAngularImpulse(1, true);

        advance(60);
        expect(body.node.worldPosition.y).toBeCloseTo(96, 0);
        expect(body.node.getAngle2D()).toBeCloseTo(0, 0);

        joint.enabled = false;
        body.wakeUp();
        advance(30);
        expect(body.node.worldPosition.y).toBeLessThan(80);
    });

    test('hinge motor rotates the body against its angular limit', () => {
        const anchor = addBody(0, 96, ERigidBody2DType.Static);
        const body = addBody(0, 96);
        addBox(body);
        const joint = body.node.addComponent(HingeJoint2D);
        joint.connectedBody = anchor;
        joint.enableMotor = true;
        joint.motorSpeed = 90;
        joint.enableLimit = true;
        joint.lowerAngle = -20;
        joint.upperAngle = 20;
        joint.apply();

        advance(60);
        expect(body.node.worldPosition.y).toBeCloseTo(96, 0);
        expect(Math.abs(body.node.getAngle2D())).toBeGreaterThan(18);
        expect(Math.abs(body.node.getAngle2D())).toBeLessThan(23);
    });

    test('slider limits motion to its axis and range', () => {
        const anchor = addBody(0, 96, ERigidBody2DType.Static);
        const body = addBody(0, 96);
        addBox(body);
        const joint = body.node.addComponent(SliderJoint2D);
        joint.connectedBody = anchor;
        joint.autoCalcAngle = false;
        joint.angle = 0;
        joint.enableLimit = true;
        joint.lowerLimit = -16;
        joint.upperLimit = 16;
        joint.apply();
        body.applyLinearImpulseToCenter(new Vec2(2, 2), true);

        advance(60);
        expect(body.node.worldPosition.y).toBeCloseTo(96, 0);
        expect(body.node.worldPosition.x).toBeCloseTo(16, 0);
    });

    test('wheel suspension absorbs displacement along its axis', () => {
        const anchor = addBody(0, 96, ERigidBody2DType.Static);
        const body = addBody(0, 96);
        body.gravityScale = 0;
        addBox(body);
        const joint = body.node.addComponent(WheelJoint2D);
        joint.connectedBody = anchor;
        joint.angle = 90;
        joint.frequency = 4;
        joint.dampingRatio = 0.8;
        joint.apply();
        body.applyLinearImpulseToCenter(new Vec2(2, 2), true);

        advance(3);
        expect(body.node.worldPosition.y).toBeGreaterThan(96.5);
        expect(body.node.worldPosition.x).toBeCloseTo(0, 0);
        advance(120);
        expect(body.node.worldPosition.y).toBeCloseTo(96, 0);
        expect(body.node.worldPosition.x).toBeCloseTo(0, 0);
    });
});
