import { geometry, Vec3 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import { builtinResMgr } from '../../exports/base';
import { physics, PhysicsMaterial, PhysicsSystem } from '../../exports/physics-framework';
import '../../exports/physics-box2d';
import { waitForBox2D3 } from '../../cocos/physics/box2d/box2d-loader';

// The test PAL resolves external URLs from disk and runs the shipped Wasm.
jest.mock('external:../../cocos/physics/box2d/vendor/box2d3.wasm', () => ({
    __esModule: true,
    default: 'external:../../cocos/physics/box2d/vendor/box2d3.wasm',
}), { virtual: true });

let root: Node;
let system: PhysicsSystem;

beforeAll(async () => {
    game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
    await waitForBox2D3();
    PhysicsSystem.constructAndRegister();
    system = PhysicsSystem.instance;
    system.setDefaultPhysicsMaterial(builtinResMgr.get<PhysicsMaterial>('default-physics-material'));
    director.runSceneImmediate(new Scene('Box2D'));
});

beforeEach(() => {
    root = new Node();
    director.getScene()!.addChild(root);
});

afterEach(() => {
    root.destroy();
    director.tick(system.fixedTimeStep);
});

function addBox (x: number, z: number): physics.BoxCollider {
    const node = new Node();
    node.setPosition(x, 5, z);
    root.addChild(node);
    return node.addComponent(physics.BoxCollider);
}

function step (): void {
    director.tick(system.fixedTimeStep);
}

test('selects the 3D backend and preserves elevation under a transformed parent', () => {
    expect(physics.selector.id).toBe('box2d');
    root.setPosition(4, 3, -2);
    root.setRotationFromEuler(0, 45, 0);
    const body = addBox(0, 0).node.addComponent(physics.RigidBody);
    body.linearDamping = 0;
    body.setLinearVelocity(new Vec3(3, 9, -6));
    step();
    const p = body.node.worldPosition;
    expect(p.x).toBeCloseTo(4 + 3 * system.fixedTimeStep, 5);
    expect(p.y).toBeCloseTo(8, 5);
    expect(p.z).toBeCloseTo(-2 - 6 * system.fixedTimeStep, 5);
    const v = new Vec3();
    body.getLinearVelocity(v);
    expect(v).toEqual(new Vec3(3, 0, -6));
});

test('queries respect groups and triggers even when collision response is masked out', () => {
    const sensor = addBox(2, 0);
    sensor.isTrigger = true;
    const target = addBox(4, 0);
    target.setGroup(2);
    target.setMask(0);
    const ray = new geometry.Ray(0, 10, 0, 1, 0, 0);
    expect(system.raycastClosest(ray, 3, 10)).toBe(true);
    expect(system.raycastClosestResult.collider).toBe(sensor);
    expect(system.raycastClosest(ray, 3, 10, false)).toBe(true);
    expect(system.raycastClosestResult.collider).toBe(target);
    expect(system.raycastClosestResult.distance).toBeCloseTo(3.5);
    expect(system.sweepSphereClosest(ray, 0.25, 2, 10)).toBe(true);
    expect(system.sweepCastClosestResult.collider).toBe(target);
    target.node.active = false;
    expect(system.raycastClosest(ray, 2, 10)).toBe(false);
    target.node.active = true;
    expect(system.raycastClosest(ray, 2, 10)).toBe(true);
});

test('reports opposite contact normals to the two colliders', () => {
    const a = addBox(0, 0);
    a.node.addComponent(physics.RigidBody);
    const b = addBox(0.9, 0);
    const normals: number[] = [];
    for (const collider of [a, b]) {
        collider.on('onCollisionEnter', (event: physics.ICollisionEvent) => {
            expect(event.selfCollider).toBe(collider);
            const normal = new Vec3();
            event.contacts[0].getWorldNormalOnA(normal);
            normals.push(normal.x);
        });
    }
    step();
    expect(normals).toHaveLength(2);
    expect(Math.abs(normals[0])).toBeCloseTo(1);
    expect(normals[0]).toBeCloseTo(-normals[1]);
});

test('sends trigger exit to the survivor if the other shape is disabled during enter', () => {
    const trigger = addBox(0, 0);
    trigger.isTrigger = true;
    const visitor = addBox(0, 0);
    visitor.node.addComponent(physics.RigidBody);
    const events: string[] = [];
    trigger.on('onTriggerEnter', (event: physics.ITriggerEvent) => {
        events.push(event.type);
        visitor.node.active = false;
    });
    trigger.on('onTriggerExit', (event: physics.ITriggerEvent) => {
        expect(event.otherCollider).toBe(visitor);
        events.push(event.type);
    });
    step();
    step();
    expect(events).toEqual(['onTriggerEnter', 'onTriggerExit']);
});

test('keeps enabled colliders in queries when the rigid body is disabled or removed', () => {
    const shape = addBox(3, 0);
    const body = shape.node.addComponent(physics.RigidBody);
    const ray = new geometry.Ray(0, 0, 0, 1, 0, 0);
    body.enabled = false;
    step();
    expect(system.raycastClosest(ray)).toBe(true);
    shape.enabled = false;
    expect(system.raycastClosest(ray)).toBe(false);
    shape.enabled = true;
    expect(system.raycastClosest(ray)).toBe(true);
    body.destroy();
    step();
    expect(shape.attachedRigidBody).toBeNull();
    expect(system.raycastClosest(ray)).toBe(true);
    expect(system.raycastClosestResult.collider).toBe(shape);
});

test('preserves mass, locks and damping when the collider is resized', () => {
    const shape = addBox(0, 0);
    const body = shape.node.addComponent(physics.RigidBody);
    body.mass = 2;
    body.useCCD = true;
    body.linearDamping = 0.5;
    body.linearFactor = new Vec3(1, 0, 0);
    shape.size = new Vec3(2, 1, 3);
    body.applyImpulse(new Vec3(4, 0, 4));
    const velocity = new Vec3();
    body.getLinearVelocity(velocity);
    expect(velocity.x).toBeCloseTo(2);
    expect(velocity.z).toBe(0);
    expect(body.useCCD).toBe(true);
    for (let i = 0; i < 60; ++i) step();
    body.getLinearVelocity(velocity);
    expect(velocity.x).toBeCloseTo(1, 4);
    expect(body.node.worldPosition.z).toBe(0);
    body.sleep();
    expect(body.isSleeping).toBe(true);
    body.wakeUp();
    expect(body.isAwake).toBe(true);
});

test('a kinematic target is applied once and motion stops on the following step', () => {
    const body = addBox(0, 0).node.addComponent(physics.RigidBody);
    body.type = physics.RigidBody.Type.KINEMATIC;
    body.node.setPosition(1, 5, 0);
    step();
    const velocity = new Vec3();
    body.getLinearVelocity(velocity);
    expect(velocity.x).toBeCloseTo(1 / system.fixedTimeStep);
    step();
    body.getLinearVelocity(velocity);
    expect(velocity.x).toBe(0);
    expect(body.node.worldPosition.x).toBeCloseTo(1);
    body.type = physics.RigidBody.Type.DYNAMIC;
    body.setLinearVelocity(new Vec3(1, 0, 0));
    step();
    expect(body.node.worldPosition.x).toBeGreaterThan(1);
});

test('honors a late collision listener and does not retain a destroyed collider on slot reuse', () => {
    const a = addBox(0, 0);
    a.node.addComponent(physics.RigidBody);
    const b = addBox(0.9, 0);
    step();
    const received: physics.Collider[] = [];
    a.on('onCollisionEnter', (event: physics.ICollisionEvent) => { received.push(event.otherCollider); });
    step();
    expect(received).toHaveLength(1);
    expect(received[0]).toBe(b);
    b.node.destroy();
    step();
    const replacement = addBox(0.9, 0);
    step();
    expect(received).toHaveLength(2);
    expect(received[1]).toBe(replacement);
});
