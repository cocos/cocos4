import { settings, SettingsCategory, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d-wasm';
import '../../exports/physics-2d-box2d';
import { loadWasmModuleBox2DV3 } from '../../exports/physics-2d-box2d-v3';
import {
    BoxCollider2D, CircleCollider2D, Contact2DType, ERigidBody2DType, PhysicsSystem2D, RigidBody2D, selector,
} from '../../exports/physics-2d-framework';

const dt = 1 / 60;
let scene: Scene;
let system: PhysicsSystem2D;
let startup: { backend: string; velocity: number; position: number; continuous: boolean; warm: boolean };

beforeAll(async () => {
    settings.overrideSettings(SettingsCategory.PHYSICS, 'physics2D', {
        velocityIterations: 6, positionIterations: 3, continuousCollision: false, warmStarting: false,
    });
    try {
        game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
        PhysicsSystem2D.constructAndRegister();
        system = PhysicsSystem2D.instance;
        startup = {
            backend: selector.id,
            velocity: system.velocityIterations,
            position: system.positionIterations,
            continuous: system.physicsWorld.impl.GetContinuousPhysics(),
            warm: system.physicsWorld.impl.GetWarmStarting(),
        };
    } finally {
        settings.overrideSettings(SettingsCategory.PHYSICS, 'physics2D', undefined);
    }
    await waitForBox2dWasmInstantiation();
});

function useBackend (backend: string): void {
    scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    expect(selector.id).toBe(backend);
    system.gravity = new Vec2(0, -320);
    system.resetAccumulator();
}

test('startup settings reach the selected Box2D solver', () => {
    expect(startup).toEqual({ backend: 'box2d', velocity: 6, position: 3, continuous: false, warm: false });
});

test.each(['box2d', 'box2d-wasm'])('%s keeps defaults and applies each supported solver switch independently', (backend) => {
    useBackend(backend);
    const world = system.physicsWorld.impl;
    if (backend === 'box2d-wasm' && !world.SetWarmStarting && !world.SetContinuousPhysics) {
        // Older packages, including cached v4.0.0-11 builds before external #529, lack both bindings.
        expect(() => system.configureSolver({ warmStarting: false })).toThrow('does not support');
        expect(() => system.configureSolver({ continuousCollision: false })).toThrow('does not support');
        return;
    }
    expect(world.GetContinuousPhysics()).toBe(true);
    expect(world.GetWarmStarting()).toBe(true);
    system.configureSolver({ continuousCollision: false, warmStarting: undefined });
    expect(world.GetContinuousPhysics()).toBe(false);
    expect(world.GetWarmStarting()).toBe(true);
    system.configureSolver({ warmStarting: false });
    expect(world.GetContinuousPhysics()).toBe(false);
    expect(world.GetWarmStarting()).toBe(false);
    system.configureSolver({ continuousCollision: true, warmStarting: true });
    expect(world.GetContinuousPhysics()).toBe(true);
    expect(world.GetWarmStarting()).toBe(true);
});

test.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s rejects mixed v2 and v3 settings before applying any changes', async (backend) => {
    if (backend === 'box2d-v3') await loadWasmModuleBox2DV3();
    useBackend(backend);
    const iterations = system.velocityIterations;
    // A variable can carry extra keys even when a mixed object literal is rejected by TypeScript.
    const mixed = { velocityIterations: iterations + 1, solverSubStepCount: 2 };
    const unsupported = backend === 'box2d-v3' ? 'velocityIterations' : 'solverSubStepCount';
    expect(() => system.configureSolver(mixed)).toThrow(`does not support "${unsupported}"`);
    expect(system.velocityIterations).toBe(iterations);
});

test('invalid input is rejected before changing the current world', () => {
    useBackend('box2d');
    system.velocityIterations = 10;
    const world = system.physicsWorld.impl;
    expect(world.GetWarmStarting()).toBe(true);
    [-1, 0.1, NaN, Infinity, 2 ** 31].forEach((value) => {
        expect(() => system.configureSolver({ warmStarting: false, positionIterations: value })).toThrow(RangeError);
        expect(() => system.configureSolver({ warmStarting: false, velocityIterations: value })).toThrow(RangeError);
    });
    expect(() => system.configureSolver({ velocityIterations: 4, warmStarting: 1 as any })).toThrow(TypeError);
    expect(() => system.configureSolver({ warmStarting: false, continuousCollision: null as any })).toThrow(TypeError);
    const misspelled = { warmStarting: false, typo: true };
    expect(() => system.configureSolver(misspelled)).toThrow('does not support "typo"');
    expect(world.GetWarmStarting()).toBe(true);
    expect(system.velocityIterations).toBe(10);
});

test.each(['builtin', 'box2d-wasm', 'box2d'])('%s reports only available options', (backend: string) => {
    useBackend(backend);
    expect(system.supportsSolverOption('velocityIterations')).toBe(backend !== 'builtin');
    expect(system.supportsSolverOption('positionIterations')).toBe(backend !== 'builtin');
    const world = system.physicsWorld.impl;
    const ccd = backend === 'box2d' || (backend === 'box2d-wasm' && typeof world.SetContinuousPhysics === 'function');
    const warm = backend === 'box2d' || (backend === 'box2d-wasm' && typeof world.SetWarmStarting === 'function');
    expect(system.supportsSolverOption('continuousCollision')).toBe(ccd);
    expect(system.supportsSolverOption('warmStarting')).toBe(warm);
    if (!ccd) {
        const velocity = system.velocityIterations;
        expect(() => system.configureSolver({ velocityIterations: 2, continuousCollision: true })).toThrow('does not support');
        expect(system.velocityIterations).toBe(velocity);
    }
});

function addBody (y: number, type: ERigidBody2DType): RigidBody2D {
    const node = new Node();
    node.setPosition(0, y, 0);
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    body.type = type;
    return body;
}

function addPlatform (type = ERigidBody2DType.Static): void {
    const support = addBody(0, type);
    support.gravityScale = 0;
    const platform = support.node.addComponent(BoxCollider2D);
    platform.size.set(128, 16);
    platform.apply();
}

test.each(['box2d', 'box2d-wasm'])('%s continuous collision stops a fast box at a static platform', (backend) => {
    function drop (continuousCollision?: boolean): number {
        useBackend(backend);
        system.configureSolver({ continuousCollision, velocityIterations: 10, positionIterations: 10 });
        addPlatform();
        const body = addBody(20, ERigidBody2DType.Dynamic);
        body.gravityScale = 0;
        const box = body.node.addComponent(BoxCollider2D);
        box.size.set(2, 2);
        box.apply();
        body.linearVelocity = new Vec2(0, -60);
        system.step(dt);
        return body.getWorldCenter(new Vec2()).y;
    }
    expect(drop()).toBeGreaterThan(8);
    if (system.supportsSolverOption('continuousCollision')) {
        expect(drop(false)).toBeLessThan(-8);
        expect(drop(true)).toBeGreaterThan(8);
    }
});

test.each(['box2d', 'box2d-wasm'])('%s warm starting stabilizes a stack at low iteration counts', (backend) => {
    function stackHeight (warmStarting?: boolean): number {
        useBackend(backend);
        system.configureSolver({ velocityIterations: 1, positionIterations: 1, warmStarting });
        addPlatform();
        const bodies: RigidBody2D[] = [];
        for (let i = 0; i < 10; ++i) {
            const body = addBody(20 + i * 24, ERigidBody2DType.Dynamic);
            body.fixedRotation = true;
            const box = body.node.addComponent(BoxCollider2D);
            box.size.set(48, 24);
            box.apply();
            bodies.push(body);
        }
        for (let i = 0; i < 90; ++i) system.step(dt);
        return bodies[9].getWorldCenter(new Vec2()).y;
    }
    const original = stackHeight();
    if (system.supportsSolverOption('warmStarting')) {
        expect(stackHeight(false)).toBeLessThan(original - 20);
        expect(stackHeight(true)).toBeCloseTo(original, 2);
    }
});

test.each(['box2d', 'box2d-wasm'])('%s iteration controls affect velocity and position constraints independently', (backend: string) => {
    function solveContact (velocityIterations: number, positionIterations: number, y: number, support = ERigidBody2DType.Static): RigidBody2D {
        useBackend(backend);
        system.configureSolver({ velocityIterations, positionIterations });
        addPlatform(support);
        const body = addBody(y, ERigidBody2DType.Dynamic);
        const circle = body.node.addComponent(CircleCollider2D);
        circle.radius = 8;
        circle.apply();
        system.step(dt);
        return body;
    }
    expect(solveContact(0, 0, 16).linearVelocity.y).toBeLessThan(-0.1);
    expect(solveContact(8, 0, 16).linearVelocity.y).toBeCloseTo(0, 4);
    // Two ordinary dynamic bodies keep the continuous solver out of this comparison.
    const unresolved = solveContact(8, 0, 12, ERigidBody2DType.Dynamic).getWorldCenter(new Vec2()).y;
    const resolved = solveContact(8, 8, 12, ERigidBody2DType.Dynamic).getWorldCenter(new Vec2()).y;
    expect(resolved).toBeGreaterThan(unresolved + 1);
});

test.each(['box2d', 'box2d-wasm'])('%s rejects solver changes in a manual step without changing legacy timing', (backend: string) => {
    useBackend(backend);
    system.configureSolver({ velocityIterations: 10, positionIterations: 10 });
    addPlatform();
    const body = addBody(24, ERigidBody2DType.Dynamic);
    body.enabledContactListener = true;
    const collider = body.node.addComponent(BoxCollider2D);
    collider.size.set(32, 32);
    collider.apply();
    const order: string[] = [];
    collider.on(Contact2DType.BEGIN_CONTACT, () => {
        expect(system.stepping).toBe(false);
        expect(() => system.configureSolver({ velocityIterations: 2 })).toThrow('outside the physics step');
        system._callAfterStep(collider, () => { order.push('operation'); });
        order.push('callback finished');
    });
    for (let tick = 0; tick < 30 && !order.length; ++tick) system.step(dt);
    expect(order).toEqual(['operation', 'callback finished']);
    expect(system.velocityIterations).toBe(10);
    expect(() => system.configureSolver({ velocityIterations: 2 })).not.toThrow();
});
