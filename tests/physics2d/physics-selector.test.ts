import { Vec2 } from '../../cocos/core';
import { director, Game, game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d-wasm';
import '../../exports/physics-2d-box2d';
import { loadWasmModuleBox2DV3 } from '../../exports/physics-2d-box2d-v3';
import { BoxCollider2D, EPhysics2DDrawFlags, HingeJoint2D, PhysicsSystem2D, RigidBody2D, selector } from '../../exports/physics-2d-framework';

beforeAll(() => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    PhysicsSystem2D.constructAndRegister();
});

test('preserves the v2 world until v3 is loaded explicitly in a mixed build', async () => {
    expect(selector.id).toBe('box2d');

    const previousWorld = selector.physicsWorld;
    const previousWrapper = selector.wrapper;
    expect(() => selector.switchTo('box2d-v3')).toThrow('Box2D v3 is not initialized');
    expect(selector.id).toBe('box2d');
    expect(selector.wrapper).toBe(previousWrapper);
    expect(selector.physicsWorld).toBe(previousWorld);
    PhysicsSystem2D.instance.step(1 / 60);

    const loading = loadWasmModuleBox2DV3();
    expect(loadWasmModuleBox2DV3()).toBe(loading);
    await loading;
    expect(selector.physicsWorld).toBe(previousWorld);

    selector.switchTo('box2d-v3');
    const v3World = selector.physicsWorld;
    expect(selector.id).toBe('box2d-v3');
    expect(selector.wrapper).toBe(selector.backend['box2d-v3']);
    expect(v3World).not.toBe(previousWorld);
    expect(v3World?.impl).toBeGreaterThan(0);
    PhysicsSystem2D.instance.step(1 / 60);

    selector.switchTo('box2d');
    expect(selector.id).toBe('box2d');
    expect(selector.wrapper).toBe(previousWrapper);
    expect(v3World?.impl).toBe(0);
    PhysicsSystem2D.instance.step(1 / 60);
});

test('preserves world settings and restores v3 solver tuning when switching backends', async () => {
    const system = PhysicsSystem2D.instance;
    const initialGravity = system.gravity.clone();
    const initialAllowSleep = system.allowSleep;
    const initialDrawFlags = system.debugDrawFlags;
    const newScene = (): Scene => {
        const scene = new Scene('backend switch');
        director.runSceneImmediate(scene);
        return scene;
    };
    const addBody = (scene: Scene, x = 0): RigidBody2D => {
        const node = new Node('dynamic');
        node.setPosition(x, 0, 0);
        scene.addChild(node);
        const body = node.addComponent(RigidBody2D);
        node.addComponent(BoxCollider2D);
        return body;
    };
    try {
        system.gravity = new Vec2(0, 0);
        system.allowSleep = false;
        system.debugDrawFlags = EPhysics2DDrawFlags.Shape;

        await loadWasmModuleBox2DV3();
        selector.switchTo('box2d-v3');
        const body = addBody(newScene());
        for (let frame = 0; frame < 60; frame++) system.step(1 / 60);
        expect(body.linearVelocity.y).toBeCloseTo(0);
        expect(body.isAwake()).toBe(true);
        expect(system.debugDrawFlags).toBe(EPhysics2DDrawFlags.Shape);

        system.configureSolver({ maximumLinearSpeed: 2 });
        system.configureSolver({ maximumLinearSpeed: undefined, solverSubStepCount: 2 });
        newScene();
        selector.switchTo('box2d');
        const legacyBody = addBody(newScene());
        for (let frame = 0; frame < 120; frame++) system.step(1 / 60);
        // v2 preserves the old world policy even when returning from v3.
        expect(system.allowSleep).toBe(false);
        expect(legacyBody.isAwake()).toBe(false);
        expect(legacyBody.linearVelocity.y).toBeCloseTo(0);
        expect(system.debugDrawFlags).toBe(EPhysics2DDrawFlags.Shape);

        newScene();
        selector.switchTo('box2d-v3');
        const limitedBody = addBody(newScene(), 100);
        limitedBody.linearVelocity = new Vec2(20, 0);
        system.step(1 / 60);
        expect(limitedBody.linearVelocity.x).toBeCloseTo(2);
    } finally {
        newScene();
        selector.switchTo('box2d');
        system.gravity = initialGravity;
        system.allowSleep = initialAllowSleep;
        system.debugDrawFlags = initialDrawFlags;
    }
});

test('resolves joint constructors from the current backend after a Builtin scene', async () => {
    await loadWasmModuleBox2DV3();
    const system = PhysicsSystem2D.instance;
    const switchScene = (backend: string): Node => {
        const scene = new Scene(backend);
        director.runSceneImmediate(scene);
        selector.switchTo(backend);
        const node = new Node('pivot');
        scene.addChild(node);
        return node;
    };
    try {
        const builtin = switchScene('builtin');
        builtin.addComponent(RigidBody2D);
        expect(builtin.addComponent(HingeJoint2D).impl?.impl).toBeNull();

        const node = switchScene('box2d-v3');
        const body = node.addComponent(RigidBody2D);
        body.gravityScale = 0;
        node.addComponent(BoxCollider2D);
        const hinge = node.addComponent(HingeJoint2D);
        hinge.apply();
        expect(hinge.impl?.impl).toBeTruthy();
        body.linearVelocity = new Vec2(3, 0);
        for (let i = 0; i < 10; ++i) system.step(1 / 60);
        system.physicsWorld.syncPhysicsToScene();
        expect(node.worldPosition.x).toBeCloseTo(0, 3);

        const other = switchScene('builtin');
        other.addComponent(RigidBody2D);
        expect(other.addComponent(HingeJoint2D).impl?.impl).toBeNull();
    } finally {
        switchScene('box2d');
    }
});

test('restores v2 iterations and keeps legacy sleep behavior on round trips through v3', async () => {
    await Promise.all([loadWasmModuleBox2DV3(), waitForBox2dWasmInstantiation()]);
    const system = PhysicsSystem2D.instance;
    const gravity = system.gravity.clone();
    const allowSleep = system.allowSleep;
    const iterations = { velocityIterations: system.velocityIterations, positionIterations: system.positionIterations };
    try {
        system.gravity = new Vec2();
        system.allowSleep = false;
        system.configureSolver({ velocityIterations: 3, positionIterations: 4, warmStarting: false });
        selector.switchTo('box2d-v3');
        selector.switchTo('box2d-wasm');
        expect(system.allowSleep).toBe(false);
        expect(system.physicsWorld.impl.GetAllowSleeping()).toBe(true);
        system.configureSolver({ velocityIterations: 7, positionIterations: 9 });
        selector.switchTo('box2d-v3');
        selector.switchTo('box2d');
        expect([system.velocityIterations, system.positionIterations]).toEqual([3, 4]);
        expect(system.physicsWorld.impl.GetWarmStarting()).toBe(false);
        system.velocityIterations = 5;
        // A direct legacy switch still shares the iteration fields. A subsequent v3 round trip
        // must remember the values that were active on each backend before leaving it.
        selector.switchTo('box2d-wasm');
        expect([system.velocityIterations, system.positionIterations]).toEqual([5, 4]);
        system.configureSolver({ velocityIterations: 7, positionIterations: 9 });
        selector.switchTo('box2d-v3');
        selector.switchTo('box2d-wasm');
        expect([system.velocityIterations, system.positionIterations]).toEqual([7, 9]);
        selector.switchTo('box2d-v3');
        selector.switchTo('box2d');
        expect([system.velocityIterations, system.positionIterations]).toEqual([5, 4]);
    } finally {
        selector.switchTo('box2d');
        system.configureSolver({ ...iterations, warmStarting: true });
        system.gravity = gravity;
        system.allowSleep = allowSleep;
    }
});

test('recovers the stepping flag if a callback throws during automatic simulation', () => {
    const system = PhysicsSystem2D.instance;
    const step = jest.spyOn(system.physicsWorld, 'step').mockImplementationOnce(() => {
        expect(system.stepping).toBe(true);
        throw new Error('test callback');
    });
    try {
        system.resetAccumulator();
        expect(() => system.postUpdate(2 * system.fixedTimeStep)).toThrow('test callback');
        expect(system.stepping).toBe(false);
        expect(() => system.configureSolver({ velocityIterations: system.velocityIterations })).not.toThrow();
    } finally {
        step.mockRestore();
        system.resetAccumulator();
    }
});

test.each(['box2d', 'box2d-wasm'])('%s preserves legacy world sleep policy for either value of allowSleep', async (backend) => {
    if (backend === 'box2d-wasm') await waitForBox2dWasmInstantiation();
    const system = PhysicsSystem2D.instance;
    const initialAllowSleep = system.allowSleep;
    const scene = new Scene(backend);
    director.runSceneImmediate(scene);
    try {
        selector.switchTo(backend);
        const node = new Node('idle');
        scene.addChild(node);
        const body = node.addComponent(RigidBody2D);
        body.gravityScale = 0;
        node.addComponent(BoxCollider2D);
        for (const allowSleep of [true, false, true]) {
            system.allowSleep = allowSleep;
            expect(system.allowSleep).toBe(allowSleep);
            expect(system.physicsWorld.impl.GetAllowSleeping()).toBe(true);
            body.wakeUp();
            expect(body.isAwake()).toBe(true);
            for (let i = 0; i < 120; ++i) system.step(1 / 60);
            expect(body.isAwake()).toBe(false);
        }
    } finally {
        director.runSceneImmediate(new Scene('empty'));
        selector.switchTo('box2d');
        system.allowSleep = initialAllowSleep;
    }
});
