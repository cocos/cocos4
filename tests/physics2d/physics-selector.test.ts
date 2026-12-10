import { Game, game } from '../../cocos/game';
import '../../exports/physics-2d-box2d';
import { loadWasmModuleBox2DV3 } from '../../exports/physics-2d-box2d-v3';
import { PhysicsSystem2D, selector } from '../../exports/physics-2d-framework';

test('preserves the v2 world until v3 is loaded explicitly in a mixed build', async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    PhysicsSystem2D.constructAndRegister();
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
