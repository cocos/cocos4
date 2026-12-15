/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

export const enum BodyProperty {
    AngularVelocity,
    LinearDamping,
    AngularDamping,
    GravityScale,
    Awake,
    AllowSleep,
    Bullet,
    FixedRotation,
    Mass,
    Inertia,
    Type,
    Enabled,
    SleepThreshold,
}

export const enum WorldProperty {
    AllowSleep,
    RestitutionThreshold,
    MaximumLinearSpeed,
    ContinuousCollision,
    WarmStarting,
    HitEventThreshold,
}

/** Internal ABI for the single-threaded Box2D v3 WASM build. Handles are scoped to this module. */
export type Box2D3Api = WebAssembly.Exports & {
    _initialize: () => void;
    memory: WebAssembly.Memory;
    b2v3_alloc (bytes: number): number;
    b2v3_free (ptr: number): void;
    b2v3_worldCreate (gx: number, gy: number, allowSleep: number): number;
    b2v3_worldDestroy (world: number): void;
    b2v3_worldStep (world: number, dt: number, subSteps: number): void;
    b2v3_worldTune (world: number, key: WorldProperty, value: number): void;
    b2v3_worldGravity (world: number, x: number, y: number): void;
    b2v3_worldContactTuning (world: number, hertz: number, damping: number, pushSpeed: number): void;
    b2v3_worldEventCount (world: number): number;
    b2v3_worldEvent (world: number, index: number, out: number): void;
    b2v3_worldContactHitCount (world: number): number;
    b2v3_worldReadContactHit (world: number, index: number, out: number): number;
    b2v3_worldJointEventCount (world: number): number;
    b2v3_worldJointEvent (world: number, index: number): number;
    b2v3_worldReadManifold (world: number, eventIndex: number, out: number): number;
    b2v3_worldRay (world: number, x: number, y: number, dx: number, dy: number, mask: number): void;
    b2v3_worldShapeCast (
        world: number, points: number, count: number, radius: number, x: number, y: number, dx: number, dy: number, mask: number,
    ): void;
    // Optional on external v4.0.0-11. The original entry points collect every hit.
    b2v3_worldRayWithMode? (world: number, x: number, y: number, dx: number, dy: number, mask: number, mode: number): void;
    b2v3_worldShapeCastWithMode? (
        world: number, points: number, count: number, radius: number, x: number, y: number, dx: number, dy: number, mask: number, mode: number,
    ): void;
    b2v3_worldOverlap (world: number, minX: number, minY: number, maxX: number, maxY: number, mask: number): void;
    b2v3_worldHitCount (world: number): number;
    b2v3_worldHit (world: number, index: number, out: number): void;
    b2v3_bodyCreate (world: number, type: number, x: number, y: number, angle: number): number;
    b2v3_bodyDestroy (body: number): void;
    b2v3_bodySetTransform (body: number, x: number, y: number, angle: number): void;
    b2v3_bodyReadTransform (body: number, out: number): void;
    b2v3_bodySetVelocity (body: number, x: number, y: number): void;
    b2v3_bodyReadVelocity (body: number, out: number): void;
    b2v3_bodySetFloat (body: number, key: BodyProperty, value: number): void;
    b2v3_bodySetTranslationLocks (body: number, lockX: number, lockY: number): void;
    b2v3_bodyGetFloat (body: number, key: BodyProperty): number;
    b2v3_bodyVector (body: number, op: number, x: number, y: number, px: number, py: number, wake: number): void;
    b2v3_bodyTorque (body: number, op: number, value: number, wake: number): void;
    b2v3_bodyReadCenter (body: number, isLocal: number, out: number): void;
    b2v3_shapeBox (
        body: number, cx: number, cy: number, halfWidth: number, halfHeight: number, angle: number,
        density: number, friction: number, restitution: number, sensor: number, category: number, mask: number,
    ): number;
    b2v3_shapeCircle (
        body: number, cx: number, cy: number, radius: number,
        density: number, friction: number, restitution: number, sensor: number, category: number, mask: number,
    ): number;
    b2v3_shapeCapsule (
        body: number, x1: number, y1: number, x2: number, y2: number, radius: number,
        density: number, friction: number, restitution: number, sensor: number, category: number, mask: number,
    ): number;
    b2v3_shapePolygon (
        body: number, vertices: number, count: number,
        density: number, friction: number, restitution: number, sensor: number, category: number, mask: number,
    ): number;
    b2v3_shapeSetMaterial (shape: number, rollingResistance: number, tangentSpeed: number, frictionCombine: number, restitutionCombine: number): void;
    b2v3_shapeReadPairMaterial (shapeA: number, shapeB: number, out: number): void;
    b2v3_shapeDestroy (shape: number): void;
    b2v3_shapeSetFilter (shape: number, category: number, mask: number): void;
    b2v3_shapeEnableHitEvents (shape: number, enabled: number): void;
    b2v3_shapeReadAABB (shape: number, out: number): void;
    b2v3_shapeTestPoint (shape: number, x: number, y: number): number;
    b2v3_jointCreate (
        kind: number, bodyA: number, bodyB: number, ax: number, ay: number,
        bx: number, by: number, angleA: number, angleB: number, collideConnected: number, params: number,
    ): number;
    b2v3_jointSetCollideConnected (joint: number, collide: number): void;
    b2v3_jointSetBreakThresholds (joint: number, force: number, torque: number): void;
    b2v3_jointDestroy (joint: number): void;
};

let api: Box2D3Api | undefined;

export function setBox2D3Api (value: Box2D3Api): void {
    api = value;
}

export function getBox2D3Api (): Box2D3Api {
    if (!api) {
        throw new Error('Box2D v3 is not initialized. Wait for the WASM module before creating a physics world.');
    }
    return api;
}
