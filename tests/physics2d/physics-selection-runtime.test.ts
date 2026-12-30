// Unlike the cross-backend comparison suites, exercise the checks used by a built game.
// Keep the DOM, scene graph and core modules initialized by the usual test bootstrap.
const core = require('../../cocos/core');
const constants = require('internal:constants');
jest.resetModules();
jest.doMock('../../cocos/core', () => core);
jest.doMock('internal:constants', () => ({ ...constants, TEST: false, BUILD: true, PREVIEW: false }), { virtual: true });

test.each([
    ['box2d', 'box2d-v3'],
    ['box2d-wasm', 'box2d-v3'],
    ['builtin', 'box2d-v3'],
    ['box2d-v3', 'box2d'],
    ['box2d-v3', 'box2d-wasm'],
    ['box2d-v3', 'builtin'],
])('a %s game rejects %s without replacing its world', (active, other) => {
    jest.isolateModules(() => {
        const { selector } = require('../../cocos/physics-2d/framework/physics-selector') as
            typeof import('../../cocos/physics-2d/framework/physics-selector');
        const destroy = jest.fn();
        const wrapper = { PhysicsWorld: class { destroy = destroy; } };
        selector.register(active, wrapper);
        selector.switchTo(active);
        const world = selector.physicsWorld;
        expect(world).toBeInstanceOf(wrapper.PhysicsWorld);
        expect(() => selector.register(other, wrapper)).toThrow(/Feature Cropping/);
        expect(() => selector.switchTo(other)).toThrow(/Feature Cropping/);
        expect(Object.keys(selector.backend)).toEqual([active]);
        expect(selector.id).toBe(active);
        expect(selector.wrapper).toBe(wrapper);
        expect(selector.physicsWorld).toBe(world);
        expect(destroy).not.toHaveBeenCalled();
    });
});

export {};
