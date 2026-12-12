import { settings, SettingsCategory } from '../../cocos/core';
import { game, Game } from '../../cocos/game';
import '../../exports/physics-2d-box2d';
import { PhysicsSystem2D } from '../../exports/physics-2d-framework';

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
    expect(system.supportsSolverOption('solverSubStepCount')).toBe(false);
    expect(() => system.configureSolver({ warmStarting: !warmStarting, solverSubStepCount: 2 })).toThrow('solverSubStepCount');
    expect(() => system.configureSolver({ warmStarting: !warmStarting, velocityIterations: -1 })).toThrow('velocityIterations');
    expect(system.physicsWorld.impl.GetWarmStarting()).toBe(warmStarting);
});
