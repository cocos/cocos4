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

// These tests register source modules together to compare backends in isolation.
// The production build rejects such selections before bundling.
test('loading a module for comparison does not replace the initialized world', async () => {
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

test('recreating a v3 world preserves its gravity, sleep policy, debug flags and tuning', async () => {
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
        await loadWasmModuleBox2DV3();
        selector.switchTo('box2d-v3');
        system.gravity = new Vec2(0, 0);
        system.allowSleep = false;
        system.debugDrawFlags = EPhysics2DDrawFlags.Shape;

        selector.switchTo('box2d-v3');
        const body = addBody(newScene());
        for (let frame = 0; frame < 60; frame++) system.step(1 / 60);
        expect(body.linearVelocity.y).toBeCloseTo(0);
        expect(body.isAwake()).toBe(true);
        expect(system.debugDrawFlags).toBe(EPhysics2DDrawFlags.Shape);

        system.configureSolver({ maximumLinearSpeed: 2 });
        system.configureSolver({ maximumLinearSpeed: undefined, solverSubStepCount: 2 });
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

test('v2 backends share iteration fields and create a fresh solver on a legacy switch', async () => {
    await waitForBox2dWasmInstantiation();
    const system = PhysicsSystem2D.instance;
    const iterations = { velocityIterations: system.velocityIterations, positionIterations: system.positionIterations };
    try {
        system.configureSolver({ velocityIterations: 3, positionIterations: 4, warmStarting: false });
        expect(system.physicsWorld.impl.GetWarmStarting()).toBe(false);
        system.velocityIterations = 5;
        selector.switchTo('box2d-wasm');
        expect([system.velocityIterations, system.positionIterations]).toEqual([5, 4]);
        system.configureSolver({ velocityIterations: 7, positionIterations: 9 });
        selector.switchTo('box2d');
        expect([system.velocityIterations, system.positionIterations]).toEqual([7, 9]);
        expect(system.physicsWorld.impl.GetWarmStarting()).toBe(true);
    } finally {
        selector.switchTo('box2d');
        system.configureSolver(iterations);
    }
});

test.each(['builtin', 'box2d', 'box2d-wasm', 'box2d-v3'])('%s keeps its fixed-step boundary', async (backend) => {
    await Promise.all([loadWasmModuleBox2DV3(), waitForBox2dWasmInstantiation()]);
    selector.switchTo(backend);
    const system = PhysicsSystem2D.instance;
    const step = jest.spyOn(system.physicsWorld, 'step');
    try {
        system.resetAccumulator();
        const half = system.fixedTimeStep / 2;
        system.postUpdate(half);
        expect(step).not.toHaveBeenCalled();
        system.postUpdate(half);
        expect(step).toHaveBeenCalledTimes(backend === 'box2d-v3' ? 1 : 0);
        system.postUpdate(half);
        expect(step).toHaveBeenCalledTimes(1);
    } finally {
        step.mockRestore();
        system.resetAccumulator();
        selector.switchTo('box2d');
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

test('legacy world constructors see the selected backend and a failed constructor rolls back', () => {
    selector.switchTo('box2d');
    const original = selector.wrapper;
    const calls: string[] = [];
    const destroy = jest.fn();
    const cast = jest.fn();
    class CustomWorld {
        destroy = destroy;
        shapeCast = cast;
        setSolverSubStepCount = jest.fn();
        constructor () {
            calls.push(selector.id);
            expect(selector.wrapper.PhysicsWorld).toBe(CustomWorld);
        }
    }
    class BrokenWorld {
        constructor () {
            calls.push(selector.id);
            expect(selector.wrapper.PhysicsWorld).toBe(BrokenWorld);
            throw new Error('test constructor failed');
        }
    }
    const custom = { PhysicsWorld: CustomWorld };
    selector.register('custom-test-world', custom);
    selector.register('broken-test-world', { PhysicsWorld: BrokenWorld });
    try {
        selector.switchTo('custom-test-world');
        const world = selector.physicsWorld;
        expect(world).toBeInstanceOf(CustomWorld);
        const system = PhysicsSystem2D.instance;
        expect(system.supportsShapeCast).toBe(false);
        expect(system.supportsSolverOption('solverSubStepCount')).toBe(false);
        expect(() => system.shapeCast({ type: 'circle', radius: 1 }, new Vec2(), new Vec2(1, 0))).toThrow(/Box2D v3/);
        expect(cast).not.toHaveBeenCalled();
        expect(() => selector.switchTo('broken-test-world')).toThrow('test constructor failed');
        expect(calls).toEqual(['custom-test-world', 'broken-test-world']);
        expect(selector.physicsWorld).toBe(world);
        expect(selector.wrapper).toBe(custom);
        expect(selector.id).toBe('custom-test-world');
    } finally {
        selector.switchTo('box2d');
        delete selector.backend['custom-test-world'];
        delete selector.backend['broken-test-world'];
    }
    expect(selector.wrapper).toBe(original);
    expect(destroy).not.toHaveBeenCalled();
});
