import { Box2D3, Physics2DEventType } from '../../exports/physics-2d-box2d-v3';
import { Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { Node, Scene } from '../../cocos/scene-graph';
import { deserialize } from '../../cocos/serialization';
import '../../exports/physics-2d-box2d';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, ERigidBody2DType, FixedJoint2D, Joint2D, PhysicsSystem2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';
import type { Collider2D, IPhysics2DHitEvent } from '../../exports/physics-2d-framework';

test('v3 hit events leave the shared contact keys unchanged', () => {
    expect(Physics2DEventType.HIT).toBe('hit');
    expect(Object.keys(Contact2DType)).toEqual(['None', 'BEGIN_CONTACT', 'END_CONTACT', 'PRE_SOLVE', 'POST_SOLVE']);
});

const dt = 1 / 60;
let scene: Scene;

function useBackend (backend: string): void {
    scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    const system = PhysicsSystem2D.instance;
    system.gravity = new Vec2();
    system.enable = true;
    system.autoSimulation = true;
    system.maxSubSteps = 1;
    system.fixedTimeStep = dt;
    system.resetAccumulator();
}

function addBody (y: number, x = 0): RigidBody2D {
    const node = new Node();
    node.setPosition(x, y);
    scene.addChild(node);
    return node.addComponent(RigidBody2D);
}

function advance (frames: number): void {
    for (let frame = 0; frame < frames; ++frame) director.tick(dt);
}

function makeImpact (): { floor: BoxCollider2D; ball: CircleCollider2D } {
    const ground = addBody(-8);
    ground.type = ERigidBody2DType.Static;
    const floor = ground.node.addComponent(BoxCollider2D);
    floor.size.set(160, 16);
    floor.apply();
    const body = addBody(32);
    const ball = body.node.addComponent(CircleCollider2D);
    ball.radius = 8;
    ball.apply();
    body.linearVelocity = new Vec2(0, -6);
    return { floor, ball };
}

function makeJoint (x = 0): { body: RigidBody2D; joint: FixedJoint2D } {
    const body = addBody(96, x);
    const box = body.node.addComponent(BoxCollider2D);
    box.size.set(32, 32);
    box.apply();
    const joint = body.node.addComponent(FixedJoint2D);
    joint.connectedAnchor.set(x, 96);
    joint.apply();
    return { body, joint };
}

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await waitForBox2D3();
    PhysicsSystem2D.constructAndRegister();
});

beforeEach(() => {
    useBackend('box2d-v3');
});

test('v3 reads inherited break thresholds and legacy joint fields from a serialized component', () => {
    const joint = deserialize({
        __type__: 'cc.FixedJoint2D',
        _box2dV3: { __type__: 'cc.Box2D3JointOptions', _breakForce: 14, _breakTorque: 2 },
        collideConnected: true,
    }) as FixedJoint2D;
    expect(joint).toBeInstanceOf(Joint2D);
    expect(Box2D3.joint(joint).breakForce).toBe(14);
    expect(Box2D3.joint(joint).breakTorque).toBe(2);
    expect(joint.collideConnected).toBe(true);
    expect(Physics2DEventType.JOINT_BREAK).toBe('joint-break');
});

test('reports one hit to each opted-in collider and dispatches physical geometry in both directions', () => {
    const system = PhysicsSystem2D.instance;
    expect(system.supportsHitEvents).toBe(true);
    system.configureSolver({ hitEventThreshold: 2 });
    const { floor, ball } = makeImpact();
    Box2D3.collider(floor).enableHitEvents = true;
    Box2D3.collider(ball).enableHitEvents = true;
    expect(ball.body?.enabledContactListener).toBe(false);
    const fromFloor = jest.fn((self: Collider2D, other: Collider2D, hit: IPhysics2DHitEvent) => {
        expect(self).toBe(floor);
        expect(other).toBe(ball);
        expect(hit.normal.y).toBeCloseTo(1, 4);
        expect(hit.point.x).toBeCloseTo(0, 4);
        expect(Math.abs(hit.point.y)).toBeLessThan(3);
        expect(hit.approachSpeed).toBeCloseTo(6, 2);
    });
    const fromBall = jest.fn((self: Collider2D, other: Collider2D, hit: IPhysics2DHitEvent) => {
        expect(self).toBe(ball);
        expect(other).toBe(floor);
        expect(hit.normal.y).toBeCloseTo(-1, 4);
        expect(hit.approachSpeed).toBeCloseTo(6, 2);
    });
    const worldHit = jest.fn();
    floor.on(Physics2DEventType.HIT, fromFloor);
    ball.on(Physics2DEventType.HIT, fromBall);
    system.on(Physics2DEventType.HIT, worldHit);
    try {
        advance(30);
        expect(fromFloor).toHaveBeenCalledTimes(1);
        expect(fromBall).toHaveBeenCalledTimes(1);
        expect(worldHit).toHaveBeenCalledTimes(1);
    } finally {
        system.off(Physics2DEventType.HIT, worldHit);
    }
});

test.each([
    ['only reports on the opted-in collider', true, 2, false, 1],
    ['honors the speed threshold', true, 12, false, 0],
    ['honors the live opt-out', false, 2, false, 0],
    ['never reports sensor impact', true, 2, true, 0],
] as const)('%s', (_name, finalEnable, threshold, sensor, expectedCount) => {
    const system = PhysicsSystem2D.instance;
    system.configureSolver({ hitEventThreshold: threshold });
    const { floor, ball } = makeImpact();
    floor.sensor = sensor;
    floor.apply();
    Box2D3.collider(ball).enableHitEvents = true;
    Box2D3.collider(ball).enableHitEvents = finalEnable;
    const spectator = jest.fn();
    const impact = jest.fn();
    floor.on(Physics2DEventType.HIT, spectator);
    ball.on(Physics2DEventType.HIT, impact);
    advance(30);
    expect(spectator).not.toHaveBeenCalled();
    expect(impact).toHaveBeenCalledTimes(expectedCount);
});

test('does not send remaining hit notifications through a destroyed collider', () => {
    const system = PhysicsSystem2D.instance;
    const { floor, ball } = makeImpact();
    const listener = jest.fn(() => ball.destroy());
    const worldHit = jest.fn();
    system.configureSolver({ hitEventThreshold: 2 });
    Box2D3.collider(ball).enableHitEvents = true;
    ball.on(Physics2DEventType.HIT, listener);
    system.on(Physics2DEventType.HIT, worldHit);
    try {
        advance(30);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(worldHit).not.toHaveBeenCalled();
    } finally {
        system.off(Physics2DEventType.HIT, worldHit);
    }
});

test('suppresses a hit whose collider is disabled by the preceding contact callback', () => {
    const system = PhysicsSystem2D.instance;
    const { ball } = makeImpact();
    const begin = jest.fn(() => { ball.enabled = false; });
    const hit = jest.fn();
    system.configureSolver({ hitEventThreshold: 2 });
    Box2D3.collider(ball).enableHitEvents = true;
    ball.body!.enabledContactListener = true;
    ball.on(Contact2DType.BEGIN_CONTACT, begin);
    ball.on(Physics2DEventType.HIT, hit);
    advance(30);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(hit).not.toHaveBeenCalled();
});

test.each(['force', 'torque'])('disables the joint once when its %s threshold is exceeded', (kind) => {
    const system = PhysicsSystem2D.instance;
    expect(system.supportsJointBreakEvents).toBe(true);
    const { body, joint } = makeJoint();
    expect(joint.impl?.impl).toBeGreaterThan(0);
    const onBreak = jest.fn((broken: Joint2D) => {
        expect(broken).toBe(joint);
        expect(broken.enabled).toBe(false);
        expect(broken.impl?.impl).toBe(0);
    });
    const globalBreak = jest.fn();
    Box2D3.joint(joint).on(Physics2DEventType.JOINT_BREAK, onBreak);
    system.on(Physics2DEventType.JOINT_BREAK, globalBreak);
    try {
        advance(2);
        expect(joint.enabled).toBe(true);
        if (kind === 'force') {
            Box2D3.joint(joint).breakForce = 0.5;
            body.applyForceToCenter(new Vec2(25, 0), true);
        } else {
            Box2D3.joint(joint).breakTorque = 0.5;
            body.applyTorque(25, true);
        }
        advance(8);
        expect(onBreak).toHaveBeenCalledTimes(1);
        expect(globalBreak).toHaveBeenCalledTimes(1);
        expect(globalBreak.mock.calls[0][0]).toBe(joint);

        Box2D3.joint(joint).breakForce = 0;
        Box2D3.joint(joint).breakTorque = 0;
        joint.enabled = true;
        expect(joint.impl?.impl).toBeGreaterThan(0);
        body.applyForceToCenter(new Vec2(25, 0), true);
        body.applyTorque(25, true);
        advance(8);
        expect(onBreak).toHaveBeenCalledTimes(1);
        expect(joint.enabled).toBe(true);
    } finally {
        system.off(Physics2DEventType.JOINT_BREAK, globalBreak);
    }
});

test('snapshots both threshold events before removing the native joints', () => {
    const first = makeJoint(0);
    const second = makeJoint(160);
    advance(2);
    for (const { body, joint } of [first, second]) {
        joint.enabled = false;
        Box2D3.joint(joint).breakForce = 0.5;
        joint.enabled = true;
        body.applyForceToCenter(new Vec2(25, 0), true);
    }
    const whenBroken = jest.fn(() => {
        expect(first.joint.impl?.impl).toBe(0);
        expect(second.joint.impl?.impl).toBe(0);
    });
    Box2D3.joint(first.joint).on(Physics2DEventType.JOINT_BREAK, whenBroken);
    Box2D3.joint(second.joint).on(Physics2DEventType.JOINT_BREAK, whenBroken);
    advance(8);
    expect(whenBroken).toHaveBeenCalledTimes(2);
});

test('validates unsupported legacy settings and invalid thresholds', () => {
    const system = PhysicsSystem2D.instance;
    const { joint } = makeJoint();
    expect(() => system.configureSolver({ hitEventThreshold: -1 })).toThrow(RangeError);
    expect(() => { Box2D3.joint(joint).breakTorque = Number.NaN; }).toThrow(RangeError);
    expect(() => { Box2D3.joint(joint).breakForce = 1e-100; }).toThrow(RangeError);
    expect(Box2D3.joint(joint).breakForce).toBe(0);
    expect(Box2D3.joint(joint).breakTorque).toBe(0);

    useBackend('box2d');
    expect(system.supportsHitEvents).toBe(false);
    expect(system.supportsJointBreakEvents).toBe(false);
    expect(() => system.configureSolver({ hitEventThreshold: 2 })).toThrow('hitEventThreshold');
    const { ball } = makeImpact();
    const legacy = makeJoint().joint;
    expect(() => { Box2D3.collider(ball).enableHitEvents = true; }).toThrow('Box2D v3');
    expect(() => { Box2D3.joint(legacy).breakForce = 1; }).toThrow('Box2D v3');
    expect(Box2D3.collider(ball).enableHitEvents).toBe(false);
    expect(Box2D3.joint(legacy).breakForce).toBe(0);
});
