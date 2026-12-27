import { geometry, Vec3 } from '../../cocos/core';
import { director, game, Game } from '../../cocos/game';
import { Node, Scene } from '../../cocos/scene-graph';
import { builtinResMgr } from '../../exports/base';
import { physics, PhysicsMaterial, PhysicsSystem } from '../../exports/physics-framework';
import '../../exports/physics-box2d';
import { waitForBox2D3 } from '../../cocos/physics/box2d/box2d-loader';
import type { Box2DRigidBody } from '../../cocos/physics/box2d/box2d-rigid-body';
import type { Box2DWorld } from '../../cocos/physics/box2d/box2d-world';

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

test.each([30, 60])('node drive stops against a wall and can reverse at %i Hz', (hz) => {
    addBox(0, 0).size = new Vec3(0.84, 4, 50);
    const vehicle = (z: number): physics.RigidBody => {
        const node = new Node();
        node.setPosition(-3.2, 5, z);
        root.addChild(node);
        const body = node.addComponent(physics.RigidBody);
        body.angularFactor = Vec3.ZERO;
        body.linearDamping = 0.1;
        node.addComponent(physics.CylinderCollider).radius = 1.8;
        return body;
    };
    const body = vehicle(0);
    const reference = vehicle(-10);
    const node = body.node;
    step();
    const move = (dx: number, dz: number): void => {
        node.setWorldPosition(node.worldPosition.x + dx, 5, node.worldPosition.z + dz);
        system.syncSceneToPhysics();
        system.step(1 / hz);
    };
    for (let i = 0; i < hz; i++) {
        reference.setLinearVelocity(new Vec3(18, 0, 0));
        move(18 / hz, 0);
        expect(node.worldPosition.x).toBeCloseTo(reference.node.worldPosition.x, 4);
        expect(node.worldPosition.x).toBeLessThan(-1.8);
    }
    expect(node.worldPosition.x).toBeLessThan(-2.1);
    expect(node.worldPosition.x).toBeGreaterThan(-2.3);
    for (let i = 0; i < hz; i++) move(18 / hz, 12 / hz);
    expect(node.worldPosition.x).toBeLessThan(-2.1);
    expect(node.worldPosition.z).toBeGreaterThan(1);
    move(-0.5, 0);
    expect(node.worldPosition.x).toBeLessThan(-2.6);
    const stopped = node.worldPosition.clone();
    step();
    expect(node.worldPosition.x).toBeCloseTo(stopped.x, 5);
    expect(node.worldPosition.z).toBeCloseTo(stopped.z, 5);
});

test.each([1, 20])('a node target moves through the solver at full linear damping (%i)', (damping) => {
    addBox(2, 0).size = new Vec3(1, 4, 10);
    const body = addBox(0, 0).node.addComponent(physics.RigidBody);
    body.useGravity = false;
    body.linearDamping = damping;
    body.linearFactor = new Vec3(1, 0, 0);
    const node = body.node;
    node.setWorldRotationFromEuler(0, 90, 0);
    node.setWorldPosition(0.25, 5, 0.1);
    step();
    expect(node.worldPosition.x).toBeCloseTo(0.25, 5);
    expect(node.worldPosition.z).toBeCloseTo(0, 5);
    for (let i = 0; i < 20; i++) {
        node.setWorldPosition(node.worldPosition.x + 0.25, 5, 0);
        step();
    }
    expect(node.worldPosition.x).toBeCloseTo(1, 1);
    node.setWorldPosition(0.5, 5, 0);
    step();
    expect(node.worldPosition.x).toBeCloseTo(0.5, 5);
    // A subsequent velocity-only step still uses the original full damping.
    body.setLinearVelocity(new Vec3(-10, 0, 0));
    step();
    expect(node.worldPosition.x).toBeCloseTo(0.5, 5);
    const velocity = new Vec3();
    body.getLinearVelocity(velocity);
    expect(velocity.x).toBeCloseTo(0, 5);
});

test('only an active node target bypasses full damping and pose listeners can change it', () => {
    const driven = addBox(0, 0).node.addComponent(physics.RigidBody);
    const passive = addBox(0, 4).node.addComponent(physics.RigidBody);
    passive.linearDamping = 1;
    passive.setLinearVelocity(new Vec3(6, 0, 0));
    driven.linearFactor = new Vec3(1, 0, 0);
    driven.node.setPosition(0.25, 5, 0.1);
    system.syncSceneToPhysics();
    driven.linearDamping = 20;
    const onPose = (): void => {
        driven.node.off(Node.EventType.TRANSFORM_CHANGED, onPose);
        driven.linearDamping = 0;
        driven.setLinearVelocity(new Vec3(6, 0, 0));
    };
    driven.node.on(Node.EventType.TRANSFORM_CHANGED, onPose);
    system.step(1 / 60);
    expect(driven.linearDamping).toBe(0);
    expect(passive.node.position.x).toBeCloseTo(0, 5);
    expect(driven.node.position.x).toBeCloseTo(0.25, 5);
    system.step(1 / 60);
    expect(driven.node.position.x).toBeCloseTo(0.35, 5);
});

test('node drive consumes the last target once and preserves prior velocity and height', () => {
    const body = addBox(0, 0).node.addComponent(physics.RigidBody);
    body.linearDamping = 0;
    const world = system.physicsWorld as Box2DWorld;
    expect(world.nodeDriveAsVelocity).toBe(true);
    body.setLinearVelocity(new Vec3(3, 0, 0));
    body.node.setPosition(0.2, 6, 0);
    system.syncSceneToPhysics();
    body.node.setPosition(0.4, 7, 0);
    system.syncSceneToPhysics();
    system.syncSceneToPhysics();
    system.step(1 / 30);
    expect(body.node.position.x).toBeCloseTo(0.4, 5);
    expect(body.node.position.y).toBe(7);
    const v = new Vec3();
    body.getLinearVelocity(v);
    expect(v.x).toBeCloseTo(3, 5);
    step();
    expect(body.node.position.x).toBeCloseTo(0.45, 5);
});

test('opt-out, explicit and large teleports preserve velocity and supersede queued targets', () => {
    const body = addBox(0, 0).node.addComponent(physics.RigidBody);
    const backend = body.body as Box2DRigidBody;
    body.linearDamping = 0;
    backend.nodeDriveAsVelocity = false;
    body.setLinearVelocity(new Vec3(6, 0, 0));
    body.node.setPosition(0.2, 5, 0);
    step();
    expect(body.node.position.x).toBeCloseTo(0.3, 5);
    backend.nodeDriveAsVelocity = undefined;
    body.node.setPosition(0.6, 5, 0);
    system.syncSceneToPhysics();
    backend.teleport(new Vec3(0.7, 5, 0));
    step();
    expect(body.node.position.x).toBeCloseTo(0.8, 5);
    body.node.setPosition(1.2, 5, 0);
    system.syncSceneToPhysics();
    body.node.setPosition(10, 5, 0);
    step();
    expect(body.node.position.x).toBeCloseTo(10.1, 5);
});

test('drive wakes a sleeping body, respects locks and cancels targets on type changes', () => {
    const body = addBox(0, 0).node.addComponent(physics.RigidBody);
    body.linearDamping = 0;
    body.linearFactor = new Vec3(0, 0, 1);
    body.sleep();
    body.node.setPosition(0.3, 5, 0.2);
    step();
    expect(body.node.position.x).toBeCloseTo(0, 5);
    expect(body.node.position.z).toBeCloseTo(0.2, 5);
    body.node.setPosition(0, 5, 0.5);
    system.syncSceneToPhysics();
    body.type = physics.RigidBody.Type.STATIC;
    body.type = physics.RigidBody.Type.DYNAMIC;
    system.step(1 / 60);
    const velocity = new Vec3();
    body.getLinearVelocity(velocity);
    expect(velocity.z).toBe(0);
    body.node.setPosition(0, 5, 0.2);
    step();
    expect(body.node.position.z).toBeCloseTo(0.2, 5);
});

test('a cancelled drive leaves no gap and each driven body restores its own latest velocity', () => {
    const bodies = [0, 4, 8].map((z) => {
        const body = addBox(0, z).node.addComponent(physics.RigidBody);
        body.linearDamping = 0;
        body.node.setPosition(0.25, 5, z);
        return body;
    });
    system.syncSceneToPhysics();
    (bodies[1].body as Box2DRigidBody).teleport(new Vec3(-2, 5, 4));
    // Changes after sync must be observed when the actual step starts.
    bodies[0].setLinearVelocity(new Vec3(3, 0, 0));
    bodies[2].setLinearVelocity(new Vec3(-6, 0, 0));
    system.step(1 / 60);
    const v = new Vec3();
    for (const [i, vx] of [3, 0, -6].entries()) {
        bodies[i].getLinearVelocity(v);
        expect(v.x).toBe(vx);
        expect(bodies[i].node.position.x).toBeCloseTo(i === 1 ? -2 : 0.25, 5);
    }
    system.step(1 / 60);
    expect(bodies[0].node.position.x).toBeCloseTo(0.3, 5);
    expect(bodies[2].node.position.x).toBeCloseTo(0.15, 5);
});

test.each([0, 20])('a transform listener can teleport a body awaiting pose publication to x=%i', (x) => {
    const bodies = [0, 4].map((z) => {
        const body = addBox(0, z).node.addComponent(physics.RigidBody);
        body.linearDamping = 0;
        body.setLinearVelocity(new Vec3(3, 0, 0));
        return body;
    });
    // Whichever transform is published first overrides the other body's pending pose.
    let target = -1;
    bodies.forEach((body, i) => {
        body.node.on(Node.EventType.TRANSFORM_CHANGED, () => {
            if (target !== -1) return;
            target = 1 - i;
            (bodies[target].body as Box2DRigidBody).teleport(new Vec3(x, 5, 4 * target));
        });
    });
    system.syncSceneToPhysics();
    system.step(1 / 60);
    expect(target).not.toBe(-1);
    expect(bodies[target].node.worldPosition.x).toBeCloseTo(x, 5);
    system.step(1 / 60);
    expect(bodies[target].node.worldPosition.x).toBeCloseTo(x + 0.05, 5);
});

test('node drive tracks the largest enabled XZ footprint as a compound changes', () => {
    const box = addBox(0, 0);
    const node = box.node;
    const body = node.addComponent(physics.RigidBody);
    body.linearFactor = new Vec3(0, 0, 1);
    // The X lock blocks a driven displacement, but a teleport bypasses it.
    const move = (dx: number, expectedX: number): void => {
        node.setPosition(node.position.x + dx, 5, 0);
        step();
        expect(node.position.x).toBeCloseTo(expectedX, 5);
    };
    move(1, 0);
    move(1.5, 1.5);
    const sphere = node.addComponent(physics.SphereCollider);
    sphere.radius = 1;
    move(1.5, 1.5);
    sphere.enabled = false;
    move(1.5, 3);
    sphere.enabled = true;
    move(1.5, 3);
    sphere.radius = 0.25;
    move(1.5, 4.5);
    node.setScale(1, 1, 2);
    move(2, 4.5);
    node.setScale(1, 1, 1);
    move(1.5, 6);
    box.enabled = false;
    sphere.enabled = false;
    move(0.5, 6);
    move(0.75, 6.75);
});

test('collision listeners can set the next velocity and resized bodies use the new drive limit', () => {
    const shape = addBox(-3, 0);
    const body = shape.node.addComponent(physics.RigidBody);
    body.linearDamping = 0;
    body.angularFactor = Vec3.ZERO;
    addBox(0, 0);
    let hits = 0;
    shape.on('onCollisionEnter', () => {
        hits++;
        body.setLinearVelocity(new Vec3(-6, 0, 0));
    });
    step();
    shape.size = new Vec3(2, 1, 1);
    body.node.setPosition(-1.5, 5, 0);
    step();
    if (!hits) {
        body.node.setPosition(-1.4, 5, 0);
        step();
    }
    expect(hits).toBe(1);
    const velocity = new Vec3();
    body.getLinearVelocity(velocity);
    expect(velocity.x).toBe(-6);
    const start = body.node.position.x;
    step();
    expect(body.node.position.x).toBeLessThan(start - 0.09);
});
