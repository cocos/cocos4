import { Box2D3, BoxCollider2D, Collider2D, Contact2DType, ECollider2DType, HingeJoint2D, RigidBody2D, selector } from 'cc';
import type { IBox2D3SolverOptions, IPhysics2DSolverOptions, PhysicsSystem2D } from 'cc';

// All projects consume the same declaration bundle, including Builtin and Box2D v2.
const labels: Record<ECollider2DType, string> = {
    [ECollider2DType.None]: 'none',
    [ECollider2DType.BOX]: 'box',
    [ECollider2DType.CIRCLE]: 'circle',
    [ECollider2DType.POLYGON]: 'polygon',
};

// Adding a v3 event to the shared object would make it mandatory in legacy contact maps.
export const contacts: Record<keyof typeof Contact2DType, string> = {
    None: 'none',
    BEGIN_CONTACT: 'begin',
    END_CONTACT: 'end',
    PRE_SOLVE: 'before',
    POST_SOLVE: 'after',
};

export function colliderLabel (collider: Collider2D): string {
    const kind = collider.TYPE;
    switch (kind) {
    case ECollider2DType.None:
    case ECollider2DType.BOX:
    case ECollider2DType.CIRCLE:
    case ECollider2DType.POLYGON:
        return labels[kind];
    default: {
        const exhaustive: never = kind;
        return exhaustive;
    }
    }
}

// A complete v2 configuration and code reflecting on the last overload still have exactly four options.
const defaults: Required<IPhysics2DSolverOptions> = {
    velocityIterations: 10,
    positionIterations: 10,
    continuousCollision: true,
    warmStarting: true,
};
export const solverDefaults: Required<Parameters<PhysicsSystem2D['configureSolver']>[0]> = defaults;
export const solverLabels: Record<Parameters<PhysicsSystem2D['supportsSolverOption']>[0], string> = {
    velocityIterations: 'velocity',
    positionIterations: 'position',
    continuousCollision: 'continuous',
    warmStarting: 'warm',
};

export function readSolverOption (options: IPhysics2DSolverOptions, key: keyof IPhysics2DSolverOptions): number | boolean | undefined {
    return options[key];
}

export function configureSolver (system: PhysicsSystem2D): void {
    const tuned: IBox2D3SolverOptions = {
        continuousCollision: true,
        warmStarting: true,
        solverSubStepCount: 4,
        contactTuning: { hertz: 30, dampingRatio: 1, pushSpeed: 10 },
    };
    if (system.supportsSolverOption('solverSubStepCount')) system.configureSolver(tuned);
    else system.configureSolver(defaults);
    // @ts-expect-error The same solver cannot use v2 iterations and v3 substeps.
    system.configureSolver({ velocityIterations: 3, solverSubStepCount: 2 });
}

// Third-party backends may already have their own unrelated destroy signature.
type World = PhysicsSystem2D['physicsWorld'];
export function adaptWorld (world: World, destroy: (force: boolean) => void): World {
    const adapter = { ...world, destroy, shapeCast (vertices: number[], mask: number): number[] { return vertices.slice(mask); } };
    return adapter;
}

type Body = NonNullable<RigidBody2D['impl']>;
type Shape = NonNullable<BoxCollider2D['impl']>;
type Joint = NonNullable<HingeJoint2D['impl']>;
export function adaptComponents (body: Body, shape: Shape, joint: Joint): [Body, Shape, Joint] {
    const customBody = { ...body, setSleepThreshold (linear: number, angular: number): number { return linear + angular; } };
    const customShape = { ...shape, onHitEventsChanged: (enabled: boolean): boolean => enabled };
    const customJoint = { ...joint, setBreakThresholds: (force: number): number => force };
    return [customBody, customShape, customJoint];
}

// Old projects are free to use their own event, lock and material properties.
export class LegacyHinge extends HingeJoint2D {
    static readonly EventType = { OPENED: 'opened' } as const;
    breakForce = 50;
    on (type: string, handler: () => void): void { this.node.on(type, handler); }
}

export class LegacyBody extends RigidBody2D {
    lockPositionY = true;
}

export class LegacyBelt extends BoxCollider2D {
    tangentSpeed = 'fast';
}

export function registerCustomBackend (): void {
    class CustomCapsule { constructor (public radius: number) {} }
    const wrapper = { PhysicsWorld: class {}, CapsuleShape: CustomCapsule };
    selector.register('custom', wrapper);
}

export function useV3Settings (body: LegacyBody, belt: LegacyBelt, joint: LegacyHinge): void {
    Box2D3.body(body).lockPositionY = false;
    Box2D3.collider(belt).tangentSpeed = 2;
    Box2D3.joint(joint).breakForce = 10;
}
