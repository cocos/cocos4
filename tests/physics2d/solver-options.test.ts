import { settings, SettingsCategory, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import '../../exports/physics-2d-box2d';
import { Node, Scene } from '../../cocos/scene-graph';
import { BoxCollider2D, PhysicsSystem2D, RigidBody2D } from '../../exports/physics-2d-framework';

// Exercise the framework that ccbuild selects when v3 is stripped.
jest.mock('../../cocos/physics-2d/framework/box2d-v3-support',
    () => jest.requireActual('../../cocos/physics-2d/framework/box2d-v3-support-disabled'));

settings.overrideSettings(SettingsCategory.PHYSICS, 'physics2D', {
    velocityIterations: 6,
    positionIterations: 3,
    continuousCollision: false,
    warmStarting: false,
});
game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
PhysicsSystem2D.constructAndRegister();
settings.overrideSettings(SettingsCategory.PHYSICS, 'physics2D', undefined);

test('2D solver startup settings reach the selected Box2D v2 solver', () => {
    const system = PhysicsSystem2D.instance;
    expect(system.velocityIterations).toBe(6);
    expect(system.positionIterations).toBe(3);
    expect(system.supportsSolverOption('continuousCollision')).toBe(true);
    expect(system.supportsSolverOption('warmStarting')).toBe(true);
    expect(system.physicsWorld.impl.GetContinuousPhysics()).toBe(false);
    expect(system.physicsWorld.impl.GetWarmStarting()).toBe(false);
});

test('2D solver settings can be changed at runtime', () => {
    const system = PhysicsSystem2D.instance;
    system.configureSolver({ continuousCollision: true, warmStarting: true });
    expect(system.physicsWorld.impl.GetContinuousPhysics()).toBe(true);
    expect(system.physicsWorld.impl.GetWarmStarting()).toBe(true);
});

test('invalid or unsupported 2D solver options fail before modifying the current world', () => {
    const system = PhysicsSystem2D.instance;
    const warmStarting = system.physicsWorld.impl.GetWarmStarting() as boolean;
    const v3Options = {
        solverSubStepCount: 2,
        maximumLinearSpeed: 3,
        restitutionThreshold: 0,
        hitEventThreshold: 0,
        contactTuning: { hertz: 30, dampingRatio: 1, pushSpeed: 2 },
    };
    for (const key of Object.keys(v3Options) as (keyof typeof v3Options)[]) {
        expect(system.supportsSolverOption(key)).toBe(false);
        expect(() => system.configureSolver({ warmStarting: !warmStarting, [key]: v3Options[key] })).toThrow(`does not support "${key}"`);
        expect(system.physicsWorld.impl.GetWarmStarting()).toBe(warmStarting);
    }
    expect(() => system.configureSolver({ solverSubStepCount: undefined })).not.toThrow();
    expect(() => system.configureSolver({ warmStarting: !warmStarting, velocityIterations: -1 })).toThrow('velocityIterations');
    expect(system.physicsWorld.impl.GetWarmStarting()).toBe(warmStarting);
});

test('stripping v3 preserves the v2 fixture and rejects unsupported component settings', () => {
    const system = PhysicsSystem2D.instance;
    const scene = new Scene('v2-only');
    director.runSceneImmediate(scene);
    const node = new Node('box');
    scene.addChild(node);
    const body = node.addComponent(RigidBody2D);
    const box = node.addComponent(BoxCollider2D);
    box.size.set(160, 16);
    box.angle = 90;
    box.apply();
    const inside = new Vec2(0, 40);
    expect(system.testPoint(inside)).toContain(box);
    expect(system.supportsSurfaceMaterial).toBe(false);
    expect(system.supportsHitEvents).toBe(false);
    expect(() => body.getSleepThreshold()).toThrow('Box2D v3');
    expect(() => body.setSleepThreshold(1)).toThrow('Box2D v3');
    expect(() => { box.enableHitEvents = true; }).toThrow('Box2D v3');
    expect(box.enableHitEvents).toBe(false);
    box.tangentSpeed = 1;
    expect(() => box.apply()).toThrow('Box2D v3');
    expect(system.testPoint(inside)).toContain(box);
    scene.destroy();
    director.tick(1 / 60);
});
