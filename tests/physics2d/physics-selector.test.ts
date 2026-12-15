import { Vec2 } from '../../cocos/core';
import { director, Game, game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-box2d';
import { loadWasmModuleBox2DV3 } from '../../exports/physics-2d-box2d-v3';
import { BoxCollider2D, EPhysics2DDrawFlags, PhysicsSystem2D, RigidBody2D, selector } from '../../exports/physics-2d-framework';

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
        system.step(1 / 60);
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
