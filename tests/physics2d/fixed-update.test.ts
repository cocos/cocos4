import { Vec2 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { waitForBox2dWasmInstantiation } from '../../cocos/physics-2d/box2d-wasm/instantiated';
import { Component, Node, Scene } from '../../cocos/scene-graph';
import '../../exports/physics-2d-builtin';
import '../../exports/physics-2d-box2d';
import '../../exports/physics-2d-box2d-wasm';
import { PhysicsComponent2D, PhysicsSystem2D, PHYSICS_2D_PTM_RATIO, RigidBody2D, selector } from '../../exports/physics-2d-framework';

// Use a binary fraction to test the existing strict accumulator boundary exactly.
const dt = 1 / 64;
let system: PhysicsSystem2D;
let node: Node;

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await Promise.all([waitForBox2dWasmInstantiation(), waitForBox2D3()]);
    PhysicsSystem2D.constructAndRegister();
    system = PhysicsSystem2D.instance;
});

function setup (backend = 'box2d'): void {
    const scene = new Scene(backend);
    director.runSceneImmediate(scene);
    selector.switchTo(backend);
    expect(selector.id).toBe(backend);
    system.enable = true;
    system.autoSimulation = true;
    system.fixedTimeStep = dt;
    system.maxSubSteps = 3;
    system.resetAccumulator();
    system.gravity = new Vec2();
    node = new Node();
    scene.addChild(node);
}

afterEach(() => { jest.restoreAllMocks(); });

test.each(['builtin', 'box2d', 'box2d-wasm', 'box2d-v3'])('%s does not schedule existing fixedUpdate helpers', (backend) => {
    setup(backend);
    const calls: string[] = [];
    class LegacyController extends Component {
        private fixedUpdate (source: string): void { calls.push(source); }
        update (): void { this.fixedUpdate('player'); }
    }
    class LegacyMotor extends Component {
        fixedUpdate (delta: number): void { calls.push(String(delta)); }
    }
    node.addComponent(PhysicsComponent2D);
    node.addComponent(LegacyController);
    node.addComponent(LegacyMotor);
    const phase = jest.spyOn(director._compScheduler, 'fixedUpdatePhase');
    director.tick(2.5 * dt);
    expect(phase).not.toHaveBeenCalled();
    expect(calls).toEqual(['player']);
    class Timer extends PhysicsComponent2D {
        protected fixedUpdate (): void { calls.push('timer'); }
    }
    node.addComponent(Timer);
    director.tick(2 * dt);
    expect(calls).toEqual(['player', 'player', 'timer', 'timer']);
});

test('a subclass inherits registration and invokes its override only once', () => {
    setup();
    const calls: string[] = [];
    class Base extends PhysicsComponent2D {
        protected fixedUpdate (): void { calls.push('base'); }
    }
    class Derived extends Base {
        protected fixedUpdate (): void { calls.push('override'); }
    }
    node.addComponent(Derived);
    director.tick(1.5 * dt);
    expect(calls).toEqual(['override']);
});

test.each(['builtin', 'box2d', 'box2d-wasm'])('%s invokes fixedUpdate once immediately before each actual step', (backend) => {
    setup(backend);
    const calls: string[] = [];
    class Probe extends PhysicsComponent2D {
        start (): void { calls.push('start'); }
        update (): void { calls.push('update'); }
        lateUpdate (): void { calls.push('late'); }
        protected fixedUpdate (delta: number): void { calls.push(`fixed ${delta}`); }
    }
    node.addComponent(Probe);
    const world = system.physicsWorld;
    const step = world.step.bind(world);
    jest.spyOn(world, 'step').mockImplementation((delta, velocity, position) => {
        calls.push(`step ${delta}`);
        step(delta, velocity, position);
    });
    const push = jest.spyOn(world, 'syncSceneToPhysics');
    const pull = jest.spyOn(world, 'syncPhysicsToScene');
    director.tick(dt);
    expect(calls).toEqual(['start', 'update', 'late']);
    calls.length = 0;
    director.tick(3.5 * dt);
    const pair = [`fixed ${dt}`, `step ${dt}`];
    expect(calls).toEqual(['update', 'late', ...pair, ...pair, ...pair]);
    expect(push).toHaveBeenCalledTimes(2);
    expect(pull).toHaveBeenCalledTimes(2);
    calls.length = 0;
    director.tick(0);
    expect(calls).toEqual(['update', 'late', ...pair]);
});

test.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s applies each velocity to the corresponding substep', (backend) => {
    setup(backend);
    const body = node.addComponent(RigidBody2D);
    let speed = 0;
    class Motor extends PhysicsComponent2D {
        protected fixedUpdate (): void { body.linearVelocity = new Vec2(++speed, 0); }
    }
    node.addComponent(Motor);
    director.tick(2.5 * dt);
    expect(node.worldPosition.x).toBeCloseTo((1 + 2) * dt * PHYSICS_2D_PTM_RATIO);
});

test.each(['box2d', 'box2d-wasm', 'box2d-v3'])('%s can spawn a moving body before the first step', (backend) => {
    setup(backend);
    const stepping: boolean[] = [];
    class Spawner extends PhysicsComponent2D {
        protected fixedUpdate (): void {
            stepping.push(system.stepping);
            const body = node.addComponent(RigidBody2D);
            body.linearVelocity = new Vec2(2, 0);
            this.enabled = false;
        }
    }
    node.addComponent(Spawner);
    director.tick(2.5 * dt);
    expect(stepping).toEqual([false]);
    expect(node.worldPosition.x).toBeCloseTo(2 * 2 * dt * PHYSICS_2D_PTM_RATIO);
});

test('disabled physics and manual steps leave the component schedule alone', () => {
    setup();
    const callback = jest.fn();
    class Probe extends PhysicsComponent2D {
        protected fixedUpdate (delta: number): void { callback(delta); }
    }
    node.addComponent(Probe);
    system.enable = false;
    director.tick(2.5 * dt);
    system.enable = true;
    system.autoSimulation = false;
    director.tick(2.5 * dt);
    system.step(dt);
    expect(callback).not.toHaveBeenCalled();
    system.autoSimulation = true;
    director.tick(1.5 * dt);
    expect(callback).toHaveBeenCalledTimes(1);
});

test('a component cannot run twice in one step or before start', () => {
    setup();
    const calls: string[] = [];
    class Added extends PhysicsComponent2D {
        start (): void { calls.push('start'); }
        protected fixedUpdate (): void { calls.push('added'); }
    }
    class Probe extends PhysicsComponent2D {
        protected fixedUpdate (): void {
            calls.push('probe');
            if (calls.length === 1) {
                this.enabled = false;
                this.enabled = true;
                node.addComponent(Added);
            }
        }
    }
    const comp = node.addComponent(Probe);
    director.tick(2.5 * dt);
    expect(calls).toEqual(['probe', 'probe']);
    comp.destroy();
    director.tick(dt);
    expect(calls).toEqual(['probe', 'probe', 'start', 'added']);
    node.active = false;
    director.tick(dt);
    expect(calls).toHaveLength(4);
});

test('disabling a component that already ran does not repeat or skip another callback', () => {
    setup();
    const calls: string[] = [];
    class First extends PhysicsComponent2D {
        protected fixedUpdate (): void { calls.push('first'); }
    }
    const first = node.addComponent(First);
    class Second extends PhysicsComponent2D {
        protected fixedUpdate (): void {
            calls.push('second');
            first.enabled = false;
        }
    }
    class Third extends PhysicsComponent2D {
        protected fixedUpdate (): void { calls.push('third'); }
    }
    node.addComponent(Second);
    node.addComponent(Third);
    director.tick(1.5 * dt);
    expect(calls).toEqual(['first', 'second', 'third']);
});

test('respects script execution order and drops callbacks when changing scenes', () => {
    setup();
    const calls: number[] = [];
    class Early extends PhysicsComponent2D {
        static _executionOrder = -1;
        protected fixedUpdate (): void { calls.push(-1); }
    }
    class Default extends PhysicsComponent2D {
        protected fixedUpdate (): void { calls.push(0); }
    }
    class Late extends PhysicsComponent2D {
        static _executionOrder = 1;
        protected fixedUpdate (): void { calls.push(1); }
    }
    node.addComponent(Late);
    node.addComponent(Default);
    node.addComponent(Early);
    director.tick(2.5 * dt);
    expect(calls).toEqual([-1, 0, 1, -1, 0, 1]);
    director.runSceneImmediate(new Scene('next'));
    director.tick(2 * dt);
    expect(calls).toHaveLength(6);
});

test.each([1, 4, 8])('v3 calls fixedUpdate once per automatic tick with %i internal solver substeps', (substeps) => {
    setup('box2d-v3');
    system.configureSolver({ solverSubStepCount: substeps });
    const calls: string[] = [];
    class Probe extends PhysicsComponent2D {
        protected fixedUpdate (delta: number): void {
            expect(system.stepping).toBe(false);
            expect(delta).toBe(dt);
            calls.push('fixed');
        }
    }
    node.addComponent(Probe);
    const world = system.physicsWorld;
    const step = world.step.bind(world);
    jest.spyOn(world, 'step').mockImplementation((delta) => {
        calls.push('step');
        step(delta);
    });
    director.tick(2 * dt);
    expect(calls).toEqual(['fixed', 'step', 'fixed', 'step']);
    calls.length = 0;
    system.step(dt);
    expect(calls).toEqual(['step']);
});
