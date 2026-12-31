// b2StoreBodyId and b2StoreShapeId expose two words. The revision contains
// both the world and the generation of the slot.
export interface BodyId { index1: number; revision: number }
export type ShapeId = BodyId;
export type WorldId = number;

export function idKey (id: ShapeId): string {
    return `${id.index1}_${id.revision}`;
}

export enum B2BodyType {
    Static = 0,
    Kinematic = 1,
    Dynamic = 2,
}

export interface BodyCreateOpts {
    linearDamping: number;
    angularDamping: number;
    gravityScale: number;
    fixedRotation: boolean;
    lockX: boolean;
    lockY: boolean;
    bullet: boolean;
    allowSleep: boolean;
}

export interface ShapeCreateOpts {
    friction: number;
    restitution: number;
    isSensor: boolean;
    categoryBits: number;
    maskBits: number;
    enableContactEvents: boolean;
}

export interface ContactId { index1: number; world0: number; generation: number }

export interface ContactPair {
    shapeA: ShapeId;
    shapeB: ShapeId;
    contactId?: ContactId;
}

export interface ContactManifold {
    normalX: number;
    normalY: number;
    points: { ax: number; ay: number; bx: number; by: number }[];
}

export interface RayHit {
    shape: ShapeId;
    pointX: number;
    pointY: number;
    normalX: number;
    normalY: number;
    fraction: number;
}

export interface SweepProxy {
    points: Float32Array;
    count: number;
    radius: number;
}
