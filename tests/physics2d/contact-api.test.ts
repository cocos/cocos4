import { settings, SettingsCategory, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';
import {
    BoxCollider2D, Collider2D, Contact2DType, EPhysics2DDrawFlags, ERigidBody2DType, IPhysics2DContact, PhysicsGroup2D,
    PHYSICS_2D_PTM_RATIO, PhysicsSystem2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';

const dt = 1 / 60;
let scene: Scene;

function useBackend (backend: string): void {
    scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    expect(selector.id).toBe(backend);
    const system = PhysicsSystem2D.instance;
    system.enable = true;
    system.autoSimulation = true;
    system.gravity = new Vec2(0, -320);
    system.allowSleep = true;
    system.maxSubSteps = 1;
    system.fixedTimeStep = dt;
    system.resetAccumulator();
}

function makeImpact (): { body: RigidBody2D; collider: BoxCollider2D; ground: BoxCollider2D } {
    const floor = new Node('Ground');
    floor.setPosition(0, -8, 0);
    scene.addChild(floor);
    const floorBody = floor.addComponent(RigidBody2D);
    floorBody.type = ERigidBody2DType.Static;
    const ground = floor.addComponent(BoxCollider2D);
    ground.size.set(256, 16);
    ground.friction = 0.36;
    ground.restitution = 0.15;
    ground.apply();

    const actor = new Node('Body');
    actor.setPosition(0, 40, 0);
    scene.addChild(actor);
    const body = actor.addComponent(RigidBody2D);
    body.enabledContactListener = true;
    const collider = actor.addComponent(BoxCollider2D);
    collider.size.set(32, 32);
    collider.friction = 0.25;
    collider.restitution = 0.25;
    collider.apply();
    body.linearVelocity = new Vec2(0, -1.5);
    return { body, collider, ground };
}

function advance (frames: number): void {
    for (let frame = 0; frame < frames; frame++) director.tick(dt);
}

beforeAll(async () => {
    settings.overrideSettings(SettingsCategory.PHYSICS, 'collisionGroups', [
        { name: 'FLOOR', index: 2 },
        { name: 'PLAYER', index: 3 },
        { name: 'GHOST', index: 4 },
    ]);
    settings.overrideSettings(SettingsCategory.PHYSICS, 'collisionMatrix', { 2: 1 << 3, 3: 1 << 2, 4: 0 });
    try {
        game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
        await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
        PhysicsSystem2D.constructAndRegister();
    } finally {
        settings.overrideSettings(SettingsCategory.PHYSICS, 'collisionGroups', undefined);
        settings.overrideSettings(SettingsCategory.PHYSICS, 'collisionMatrix', undefined);
    }
});

test.each(['box2d', 'box2d-wasm'])('%s preserves legacy END_CONTACT when rebuilding the only listening fixture', (backend) => {
    useBackend(backend);
    const { body, collider } = makeImpact();
    body.gravityScale = 0;
    body.linearVelocity = new Vec2();
    body.node.setPosition(0, 12, 0);
    collider.sensor = true;
    collider.apply();
    const begins = jest.fn();
    const ends = jest.fn();
    collider.on(Contact2DType.BEGIN_CONTACT, begins);
    collider.on(Contact2DType.END_CONTACT, ends);
    advance(3);
    expect(begins).toHaveBeenCalledTimes(1);

    // WASM unregisters the listener before destroying the fixture. JS reports its removal.
    const removalEvents = backend === 'box2d-wasm' ? 0 : 1;
    collider.apply();
    expect(ends).toHaveBeenCalledTimes(removalEvents);
    advance(3);
    expect(begins).toHaveBeenCalledTimes(2);
    collider.enabled = false;
    expect(ends).toHaveBeenCalledTimes(2 * removalEvents);
    collider.enabled = true;
    advance(3);
    expect(begins).toHaveBeenCalledTimes(3);
    body.node.setPosition(0, 100, 0);
    advance(3);
    expect(ends).toHaveBeenCalledTimes(2 * removalEvents + 1);
});

describe.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s contact reporting', (backend) => {
    beforeEach(() => useBackend(backend));

    test('reports real world geometry, contact materials and touching state at both event boundaries', () => {
        const { body, collider, ground } = makeImpact();
        const begins = jest.fn();
        const ends = jest.fn();
        const preSolve = jest.fn();
        let reportedImpulse = false;
        collider.on(Contact2DType.BEGIN_CONTACT, (self: Collider2D, other: Collider2D, contact: IPhysics2DContact) => {
            expect(self).toBe(collider);
            expect(other).toBe(ground);
            expect([contact.colliderA, contact.colliderB]).toEqual(expect.arrayContaining([collider, ground]));
            expect(contact.isTouching()).toBe(true);
            expect(contact.disabled).toBe(false);
            expect(contact.disabledOnce).toBe(false);
            const manifold = contact.getWorldManifold();
            expect(manifold.points.length).toBeGreaterThan(0);
            expect(manifold.separations.length).toBe(manifold.points.length);
            expect(Math.abs(manifold.normal.y)).toBeCloseTo(1, 3);
            expect(Math.abs(manifold.points[0].y)).toBeLessThan(4);
            expect(contact.getFriction()).toBeCloseTo(0.3, 5);
            expect(contact.getRestitution()).toBeCloseTo(0.25, 5);
            expect(contact.getTangentSpeed()).toBe(0);
            expect(contact.getImpulse()).toBeNull();
            begins();
        });
        collider.on(Contact2DType.END_CONTACT, (self: Collider2D, other: Collider2D, contact: IPhysics2DContact) => {
            expect(self).toBe(collider);
            expect(other).toBe(ground);
            expect(contact.isTouching()).toBe(false);
            ends();
        });
        collider.on(Contact2DType.PRE_SOLVE, preSolve);
        collider.on(Contact2DType.POST_SOLVE, (_self: Collider2D, _other: Collider2D, contact: IPhysics2DContact) => {
            const impulse = contact.getImpulse();
            expect(impulse).not.toBeNull();
            expect(impulse!.normalImpulses.length).toBe(impulse!.tangentImpulses.length);
            reportedImpulse ||= impulse!.normalImpulses.some((value) => value > 0);
        });

        advance(20);
        expect(begins).toHaveBeenCalled();
        expect(preSolve.mock.calls.length > 0).toBe(backend !== 'box2d-v3');
        expect(reportedImpulse).toBe(backend !== 'box2d-v3');
        body.node.setPosition(0, 250, 0);
        body.linearVelocity = new Vec2();
        advance(5);
        expect(ends).toHaveBeenCalled();
    });

    test.each(['node', 'sensor node', 'rigid body'])('ends contacts before a destroyed %s loses its references', (target) => {
        const { body, collider, ground } = makeImpact();
        body.gravityScale = 0;
        body.linearVelocity = new Vec2();
        body.node.setPosition(0, 12, 0);
        ground.sensor = target === 'sensor node';
        ground.apply();
        const events: string[] = [];
        collider.on(Contact2DType.BEGIN_CONTACT, () => events.push('begin'));
        collider.on(Contact2DType.END_CONTACT, (_self: Collider2D, other: Collider2D) => {
            expect(other).toBe(ground);
            expect(other.isValid).toBe(true);
            expect(other.body?.isValid).toBe(true);
            expect(other.body?.node).toBe(other.node);
            events.push(other.node.name);
        });
        advance(3);
        expect(events).toEqual(['begin']);
        (target === 'rigid body' ? ground.body! : ground.node).destroy();
        advance(4);
        expect(events).toEqual(['begin', 'Ground']);
        expect(PhysicsSystem2D.instance.stepping).toBe(false);
    });

    test('system events preserve collider identities and can be unsubscribed', () => {
        const { body, collider, ground } = makeImpact();
        const system = PhysicsSystem2D.instance;
        const callback = jest.fn((a: Collider2D, b: Collider2D, contact: IPhysics2DContact): void => {
            expect([a, b]).toEqual(expect.arrayContaining([collider, ground]));
            expect(contact.isTouching()).toBe(true);
        });
        system.on(Contact2DType.BEGIN_CONTACT, callback);
        try {
            advance(20);
            expect(callback).toHaveBeenCalled();
            const previousCalls = callback.mock.calls.length;
            system.off(Contact2DType.BEGIN_CONTACT, callback);
            body.node.setPosition(0, 70, 0);
            advance(2);
            body.node.setPosition(0, 40, 0);
            body.linearVelocity = new Vec2(0, -1.5);
            advance(30);
            expect(callback).toHaveBeenCalledTimes(previousCalls);
        } finally {
            system.off(Contact2DType.BEGIN_CONTACT, callback);
        }
    });

    test('can report a new collision after clearing contacts from an active world', () => {
        const { body, collider, ground } = makeImpact();
        collider.restitution = 0;
        ground.restitution = 0;
        collider.apply();
        ground.apply();
        const onBegin = jest.fn();
        const onEnd = jest.fn();
        collider.on(Contact2DType.BEGIN_CONTACT, onBegin);
        collider.on(Contact2DType.END_CONTACT, onEnd);
        advance(30);
        expect(onBegin).toHaveBeenCalledTimes(1);
        expect(onEnd).not.toHaveBeenCalled();

        PhysicsSystem2D.instance.clearContacts();
        body.node.setPosition(0, 100, 0);
        body.linearVelocity = new Vec2();
        advance(3);
        // v2 WASM clears its pool but retains active wrappers until END_CONTACT.
        expect(onEnd).toHaveBeenCalledTimes(backend === 'box2d-wasm' ? 1 : 0);
        body.node.setPosition(0, 40, 0);
        body.linearVelocity = new Vec2(0, -1.5);
        advance(20);
        expect(onBegin).toHaveBeenCalledTimes(2);
        expect(onBegin.mock.calls[1].slice(0, 2)).toEqual([collider, ground]);
    });

    test('startup collision group indices become masks used by live collision filtering', () => {
        const { body, collider, ground } = makeImpact();
        const system = PhysicsSystem2D.instance;
        const groups = PhysicsSystem2D.PhysicsGroup as unknown as Record<string, number>;
        expect([groups.FLOOR, groups.PLAYER, groups.GHOST]).toEqual([4, 8, 16]);
        expect(system.collisionMatrix[groups.FLOOR]).toBe(groups.PLAYER);
        expect(system.collisionMatrix[groups.PLAYER]).toBe(groups.FLOOR);
        expect(system.collisionMatrix[groups.GHOST]).toBe(0);

        ground.group = groups.FLOOR;
        collider.group = groups.GHOST;
        const onBegin = jest.fn();
        collider.on(Contact2DType.BEGIN_CONTACT, onBegin);
        advance(28);
        expect(body.node.worldPosition.y).toBeLessThan(0);
        expect(onBegin).not.toHaveBeenCalled();

        collider.group = groups.PLAYER;
        body.node.setPosition(0, 40, 0);
        body.linearVelocity = new Vec2(0, -1.5);
        advance(20);
        expect(onBegin).toHaveBeenCalledTimes(1);
        expect(onBegin.mock.calls[0].slice(0, 2)).toEqual([collider, ground]);
    });

    test('resetAccumulator replaces accrued time with the supplied remainder', () => {
        const { body } = makeImpact();
        const system = PhysicsSystem2D.instance;
        body.gravityScale = 0;
        body.linearVelocity = new Vec2(1, 0);
        system.postUpdate(dt * 0.75);
        expect(body.node.worldPosition.x).toBe(0);
        system.resetAccumulator(dt * 0.25);
        system.postUpdate(dt * 0.5);
        expect(body.node.worldPosition.x).toBe(0);
        system.postUpdate(dt * 0.5);
        expect(body.node.worldPosition.x).toBeCloseTo(dt * PHYSICS_2D_PTM_RATIO, 4);
    });
});

describe.each(['box2d', 'box2d-wasm'])('%s legacy mutable contacts', (backend) => {
    beforeEach(() => useBackend(backend));

    test('manual steps keep legacy callback timing but reject changes to the running solver', () => {
        const system = PhysicsSystem2D.instance;
        const { collider } = makeImpact();
        const order: string[] = [];
        collider.on(Contact2DType.BEGIN_CONTACT, () => {
            expect(system.stepping).toBe(false);
            expect(() => system.configureSolver({ velocityIterations: 2 })).toThrow('outside the physics step');
            system._callAfterStep(collider, () => { order.push('operation'); });
            order.push('callback finished');
        });
        for (let i = 0; i < 30 && !order.length; ++i) system.step(dt);
        expect(order).toEqual(['operation', 'callback finished']);
        expect(() => system.configureSolver({})).not.toThrow();
    });

    test('pre-solve compares actual local and world manifolds and applies material and conveyor overrides', () => {
        const { body, collider } = makeImpact();
        let touched = false;
        collider.on(Contact2DType.PRE_SOLVE, (_self: Collider2D, _other: Collider2D, contact: IPhysics2DContact) => {
            const local = contact.getManifold();
            const world = contact.getWorldManifold();
            expect(local.points.length).toBe(world.points.length);
            expect(local.points.length).toBeGreaterThan(0);
            expect(Number.isFinite(local.points[0].localPoint.x)).toBe(true);
            expect(Math.abs(local.localNormal.y)).toBeCloseTo(1, 3);
            contact.setFriction(1);
            contact.setRestitution(0);
            contact.setTangentSpeed(2);
            expect(contact.getFriction()).toBeCloseTo(1);
            expect(contact.getRestitution()).toBeCloseTo(0);
            expect(contact.getTangentSpeed()).toBeCloseTo(2);
            touched = true;
        });
        advance(35);
        expect(touched).toBe(true);
        expect(Math.abs(body.linearVelocity.x)).toBeGreaterThan(0.5);
        expect(body.node.worldPosition.y).toBeCloseTo(16.48, 0);
    });

    test('disabled suppresses the response until contact end', () => {
        const { body, collider } = makeImpact();
        const onPost = jest.fn();
        const onEnd = jest.fn();
        collider.on(Contact2DType.BEGIN_CONTACT, (_self: Collider2D, _other: Collider2D, contact: IPhysics2DContact) => {
            contact.disabled = true;
            expect(contact.disabled).toBe(true);
        });
        collider.on(Contact2DType.POST_SOLVE, onPost);
        collider.on(Contact2DType.END_CONTACT, onEnd);
        advance(36);
        expect(body.node.worldPosition.y).toBeLessThan(-25);
        expect(onPost).not.toHaveBeenCalled();
        expect(onEnd).toHaveBeenCalledTimes(1);
    });

    test('disabledOnce is cleared and the same contact can solve again', () => {
        const { body, collider } = makeImpact();
        let presolves = 0;
        let postsolves = 0;
        collider.on(Contact2DType.PRE_SOLVE, (_self: Collider2D, _other: Collider2D, contact: IPhysics2DContact) => {
            expect(contact.disabled).toBe(false);
            expect(contact.disabledOnce).toBe(false);
            if (presolves++ === 0) contact.disabledOnce = true;
        });
        collider.on(Contact2DType.POST_SOLVE, () => { postsolves++; });
        advance(35);
        expect(presolves).toBeGreaterThan(1);
        expect(postsolves).toBeGreaterThan(0);
        expect(body.node.worldPosition.y).toBeCloseTo(16.48, 0);
    });
});

test.each(['node', 'collider'])('v3 ends a contact once when its %s is destroyed during BEGIN', (target) => {
    useBackend('box2d-v3');
    const { collider, ground } = makeImpact();
    const events: string[] = [];
    const system = PhysicsSystem2D.instance;
    const onEnd = jest.fn();
    system.on(Contact2DType.END_CONTACT, onEnd);
    collider.on(Contact2DType.BEGIN_CONTACT, () => {
        events.push('begin');
        (target === 'node' ? ground.node : ground).destroy();
    });
    collider.on(Contact2DType.END_CONTACT, (_self: Collider2D, other: Collider2D) => {
        events.push(other.node.name);
        collider.apply();
    });
    try {
        advance(30);
        expect(events).toEqual(['begin', 'Ground']);
        expect(onEnd).toHaveBeenCalledTimes(1);
        expect(ground.isValid).toBe(false);
        expect(collider.impl!.impl).toHaveLength(1);
        expect(system.stepping).toBe(false);
    } finally {
        system.off(Contact2DType.END_CONTACT, onEnd);
    }
});

test('v3 contact snapshots reject unsupported mutable and local contact APIs', () => {
    useBackend('box2d-v3');
    const { collider } = makeImpact();
    const checked = jest.fn();
    collider.on(Contact2DType.BEGIN_CONTACT, (_self: Collider2D, _other: Collider2D, contact: IPhysics2DContact) => {
        expect(() => contact.getManifold()).toThrow('getWorldManifold');
        expect(() => { contact.disabled = true; }).toThrow('read-only');
        expect(() => { contact.disabledOnce = true; }).toThrow('read-only');
        expect(() => contact.setFriction(0)).toThrow('read-only');
        expect(() => contact.setRestitution(0)).toThrow('read-only');
        expect(() => contact.setTangentSpeed(0)).toThrow('read-only');
        checked();
    });
    advance(20);
    expect(checked).toHaveBeenCalled();
});

test('v3 contact tuning changes how quickly the solver separates penetrating shapes', () => {
    function separationAfterSixFrames (pushSpeed: number): number {
        useBackend('box2d-v3');
        const system = PhysicsSystem2D.instance;
        system.gravity = new Vec2();
        system.configureSolver({ contactTuning: { hertz: 30, dampingRatio: 1, pushSpeed } });
        const { body } = makeImpact();
        // Start 8 scene units inside the floor without velocity or gravity.
        body.node.setPosition(0, 8, 0);
        body.linearVelocity = new Vec2();
        advance(6);
        return body.node.worldPosition.y - 8;
    }

    const slow = separationAfterSixFrames(0.1);
    const fast = separationAfterSixFrames(4);
    expect(slow).toBeGreaterThan(0);
    expect(fast).toBeGreaterThan(slow + 2);
});

test.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s exposes the registered world and its backend capabilities', (backend) => {
    useBackend(backend);
    const system = PhysicsSystem2D.instance;
    expect(PhysicsSystem2D.ID).toBe('PHYSICS_2D');
    expect(PhysicsSystem2D.PHYSICS_NONE).toBe(false);
    expect(PhysicsSystem2D.PHYSICS_BUILTIN).toBe(false);
    expect(PhysicsSystem2D.PHYSICS_BOX2D).toBe(backend === 'box2d');
    expect(PhysicsSystem2D.PHYSICS_BOX2D_WASM).toBe(backend === 'box2d-wasm');
    expect(PhysicsSystem2D.PHYSICS_BOX2D_V3).toBe(backend === 'box2d-v3');
    expect(PhysicsSystem2D.PhysicsGroup).toBe(PhysicsGroup2D);
    expect(system.physicsWorld).toBe(selector.physicsWorld);
    expect(system.supportsShapeCast).toBe(backend === 'box2d-v3');
    system.debugDrawFlags = EPhysics2DDrawFlags.Shape | EPhysics2DDrawFlags.Aabb;
    expect(system.debugDrawFlags).toBe(EPhysics2DDrawFlags.Shape | EPhysics2DDrawFlags.Aabb);
    system.debugDrawFlags = EPhysics2DDrawFlags.None;
    expect(system.debugDrawFlags).toBe(EPhysics2DDrawFlags.None);
    const solverOptions = {
        velocityIterations: backend !== 'box2d-v3',
        positionIterations: backend !== 'box2d-v3',
        continuousCollision: backend !== 'box2d-wasm',
        warmStarting: backend !== 'box2d-wasm',
        restitutionThreshold: backend === 'box2d-v3',
        maximumLinearSpeed: backend === 'box2d-v3',
        solverSubStepCount: backend === 'box2d-v3',
        contactTuning: backend === 'box2d-v3',
    } as const;
    for (const option of Object.keys(solverOptions) as (keyof typeof solverOptions)[]) {
        expect(system.supportsSolverOption(option)).toBe(solverOptions[option]);
    }
    system.clearContacts();
    const { collider } = makeImpact();
    const checked = jest.fn();
    collider.on(Contact2DType.BEGIN_CONTACT, () => {
        expect(system.stepping).toBe(true);
        expect(() => system.configureSolver({})).toThrow('outside the physics step');
        checked();
    });
    advance(20);
    expect(system.stepping).toBe(false);
    expect(checked).toHaveBeenCalled();
});
