import { _decorator, settings, SettingsCategory, Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d-wasm';
import '../../exports/physics-2d-box2d';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Component, Node, Scene } from '../../cocos/scene-graph';
import { deserialize } from '../../cocos/serialization';
import * as framework from '../../exports/physics-2d-framework';
import { BoxCollider2D, DistanceJoint2D, Joint2D, PhysicsSystem2D, RigidBody2D } from '../../exports/physics-2d-framework';

// Exercise the framework that ccbuild selects when v3 is stripped.
jest.mock('../../cocos/physics-2d/framework/box2d-v3-support',
    () => jest.requireActual('../../cocos/physics-2d/framework/box2d-v3-support-disabled'));

jest.mock('../../cocos/physics-2d/framework/components/colliders/capsule-collider-2d',
    () => jest.requireActual('../../cocos/physics-2d/framework/components/colliders/capsule-collider-2d-disabled'));
jest.mock('../../cocos/physics-2d/framework/box2d-v3-options',
    () => jest.requireActual('../../cocos/physics-2d/framework/box2d-v3-options-disabled'));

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

test('v2-only builds preserve serialized joints without capsule or break event code', () => {
    expect(framework.Contact2DType).not.toHaveProperty('HIT');
    expect(framework).not.toHaveProperty('CapsuleCollider2D');
    expect(framework).not.toHaveProperty('ECapsuleDirection2D');
    expect(framework.ECollider2DType).not.toHaveProperty('CAPSULE');
    expect(framework.ECollider2DType[4]).toBeUndefined();
    expect(PhysicsSystem2D.instance.supportsJointBreakEvents).toBe(false);
    expect(Object.getPrototypeOf(Joint2D.prototype)).toBe(Component.prototype);
    const joint = deserialize({
        __type__: 'cc.DistanceJoint2D',
        anchor: { __type__: 'cc.Vec2', x: 3, y: -7 },
        collideConnected: true,
        _autoCalcDistance: false,
        _maxLength: 18,
    }) as DistanceJoint2D;
    expect(joint).toBeInstanceOf(Joint2D);
    expect(joint.anchor).toEqual(new Vec2(3, -7));
    expect(joint.collideConnected).toBe(true);
    expect(joint.maxLength).toBe(18);
    expect(joint).not.toHaveProperty('breakForce');
    expect(joint).not.toHaveProperty('breakTorque');
    expect(Joint2D).not.toHaveProperty('EventType.BREAK');
});

test('stripping v3 retains original component properties and the v2 fixture', () => {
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
    expect(system.supportsMotionLocks).toBe(false);
    for (const key of ['lockPositionX', 'lockPositionY', 'getSleepThreshold', 'setSleepThreshold', '_box2dV3']) {
        expect(body).not.toHaveProperty(key);
    }
    for (const key of ['enableHitEvents', 'tangentSpeed', 'rollingResistance', 'frictionCombine', 'restitutionCombine', '_box2dV3']) {
        expect(box).not.toHaveProperty(key);
    }
    expect(Object.getPrototypeOf(RigidBody2D.prototype)).toBe(Component.prototype);
    expect(system.testPoint(inside)).toContain(box);
    scene.destroy();
    director.tick(1 / 60);
});

@_decorator.ccclass('LegacyBelt2D')
class LegacyBelt2D extends BoxCollider2D {
    @_decorator.property
    tangentSpeed = 2.5;
    enableHitEvents = true;
    frictionCombine = 42;
    restitutionCombine = 31;
    rollingResistance = -1;
}

test.each(['builtin', 'box2d', 'box2d-wasm'])('%s leaves legacy subclass settings alone on load and apply', async (backend) => {
    if (backend === 'box2d-wasm') await waitForBox2dWasmInstantiation();
    const scene = new Scene(backend);
    director.runSceneImmediate(scene);
    framework.selector.switchTo(backend);
    try {
        const node = new Node('conveyor');
        scene.addChild(node);
        const belt = node.addComponent(LegacyBelt2D);
        expect(belt.impl).toBeTruthy();
        expect(belt.tangentSpeed).toBe(2.5);
        belt.enabled = false;
        belt.enabled = true;
        if (backend !== 'builtin') {
            const owner = new Node('owner');
            scene.addChild(owner);
            belt.attachedRigidBody = owner.addComponent(RigidBody2D);
        }
        belt.apply();
        expect(belt.enableHitEvents).toBe(true);
        expect(belt).not.toHaveProperty('_box2dV3');
        const authored = deserialize({ __type__: 'LegacyBelt2D', tangentSpeed: 3 }) as LegacyBelt2D;
        expect(authored.tangentSpeed).toBe(3);
        expect(authored).not.toHaveProperty('_box2dV3');
    } finally {
        director.runSceneImmediate(new Scene('empty'));
        framework.selector.switchTo('box2d');
    }
});
