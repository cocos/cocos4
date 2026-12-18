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

import { Enum, Vec2 } from '../../core';
import { Collider2D } from './components/colliders/collider-2d';

/**
 * @en Solver options for the current 2D physics backend. Omitted options retain their current values.
 * @zh 当前 2D 物理后端的求解选项。省略的选项沿用当前值。
 */
export interface IPhysics2DSolverOptions {
    /**
     * @en Box2D v2 velocity solver iterations.
     * @zh Box2D v2 速度求解迭代次数。
     */
    velocityIterations?: number;
    /**
     * @en Box2D v2 position solver iterations.
     * @zh Box2D v2 位置求解迭代次数。
     */
    positionIterations?: number;
    /**
     * @en Enable continuous collision detection for fast-moving bodies when supported.
     * @zh 在后端支持时启用高速运动刚体的连续碰撞检测。
     */
    continuousCollision?: boolean;
    /**
     * @en Reuse impulses from the previous step as initial values for the solver when supported.
     * @zh 在后端支持时复用前一步的冲量作为求解初值。
     */
    warmStarting?: boolean;
}

export enum ERigidBody2DType {
    /**
     * @en
     * zero mass, zero velocity, may be manually moved.
     * @zh
     * 零质量，零速度，可以手动移动。
     */
    Static = 0,
    /**
     * @en
     * zero mass, non-zero velocity set by user.
     * @zh
     * 零质量，可以被设置速度。
     */
    Kinematic = 1,
    /**
     * @en
     * positive mass, non-zero velocity determined by forces.
     * @zh
     * 有质量，可以设置速度，力等。
     */
    Dynamic = 2,
    /**
     * @en
     * An extension of Kinematic type, can be animated by Animation.
     * @zh
     * Kinematic 类型的扩展，可以被动画控制动画效果。
     */
    Animated = 3
}
Enum(ERigidBody2DType);

export enum ECollider2DType {
    None,
    BOX,
    CIRCLE,
    POLYGON,
}
Enum(ECollider2DType);

export enum EJoint2DType {
    None,
    DISTANCE,
    SPRING,
    WHEEL,
    MOUSE,
    FIXED,
    SLIDER,
    RELATIVE,
    HINGE,
}
Enum(EJoint2DType);

export enum PhysicsGroup2D {
    DEFAULT = 1,
}
Enum(PhysicsGroup2D);

// To keep the compatibility, don't use it internally, otherwise, enum value may be inlined to wrong value.
// Use PhysicsGroup2D instead.
export const PhysicsGroup = PhysicsGroup2D;

/**
 * @en Enum for ERaycast2DType.
 * @zh 射线检测类型。
 * @enum ERaycast2DType.
 */
export enum ERaycast2DType {
    /**
     * @en
     * Detects closest collider on the raycast path.
     * @zh
     * 检测射线路径上最近的碰撞体。
     */
    Closest,
    /**
     * @en
     * Detects any collider on the raycast path.
     * Once detects a collider, will stop the searching process.
     * @zh
     * 检测射线路径上任意的碰撞体。
     * 一旦检测到任何碰撞体，将立刻结束检测其他的碰撞体。
     */
    Any,
    /**
     * @en
     * Detects all colliders on the raycast path.
     * One collider may return several collision points(because one collider may have several fixtures,
     * one fixture will return one point, the point may inside collider), AllClosest will return the closest one.
     * @zh
     * 检测射线路径上所有的碰撞体。
     * 同一个碰撞体上有可能会返回多个碰撞点(因为一个碰撞体可能由多个夹具组成，每一个夹具会返回一个碰撞点，碰撞点有可能在碰撞体内部)，AllClosest 删选同一个碰撞体上最近的哪一个碰撞点。
     */
    AllClosest,

    /**
     * @en
     * Detects all colliders on the raycast path.
     * One collider may return several collision points, All will return all these points.
     * @zh
     * 检测射线路径上所有的碰撞体。
     * 同一个碰撞体上有可能会返回多个碰撞点，All 将返回所有这些碰撞点。
     */
    All
}

export const Contact2DType = {
    None: 'none-contact',
    BEGIN_CONTACT: 'begin-contact',
    END_CONTACT: 'end-contact',
    PRE_SOLVE: 'pre-solve',
    POST_SOLVE: 'post-solve',
};

export interface RaycastResult2D {
    collider: Collider2D,
    fixtureIndex: number,
    point: Vec2,
    normal: Vec2,
    fraction: number
}

export enum EPhysics2DDrawFlags {
    None = 0,
    Shape = 0x0001, /// < draw shapes
    Joint = 0x0002, /// < draw joint connections
    Aabb = 0x0004, /// < draw axis aligned bounding boxes
    Pair = 0x0008, /// < draw broad-phase pairs
    CenterOfMass = 0x0010, /// < draw center of mass frame
    // #if B2_ENABLE_PARTICLE
    Particle = 0x0020, /// < draw particles
    // #endif
    // #if B2_ENABLE_CONTROLLER
    Controller = 0x0040, /// @see b2Controller list
    // #endif
    All = 0x003f,
}

export const PHYSICS_2D_PTM_RATIO = 32;

/**
 * @en An intersection of two collider boundaries in world coordinates.
 * @zh 两个碰撞体轮廓在世界坐标中的交点。
 */
export interface IColliderIntersectionPoint2D {
    readonly point: Readonly<Vec2>;
    /** @en Unit tangents on the first boundary, including both incident edges at a corner. @zh 第一个轮廓的单位切线，拐角处包含两条边。 */
    readonly tangentsA: readonly Readonly<Vec2>[];
    /** @en Unit tangents on the second boundary, including both incident edges at a corner. @zh 第二个轮廓的单位切线，拐角处包含两条边。 */
    readonly tangentsB: readonly Readonly<Vec2>[];
}

/**
 * @en A shared section of two straight edges in world coordinates. Endpoints follow the first edge.
 * @zh 两条直边的世界坐标共边段，起点和终点沿第一条边的方向排列。
 */
export interface IColliderIntersectionSegment2D {
    readonly start: Readonly<Vec2>;
    readonly end: Readonly<Vec2>;
    readonly tangentA: Readonly<Vec2>;
    readonly tangentB: Readonly<Vec2>;
}

/**
 * @en An independent snapshot of the geometric overlap of two Builtin colliders.
 * @zh 两个 Builtin 碰撞体的几何重叠查询结果快照。
 */
export interface IColliderIntersection2D {
    /** @en Includes boundary contact and full containment. @zh 包含边界接触和完全包含的情况。 */
    readonly overlaps: boolean;
    /** @en Distinct boundary intersections, including endpoints of shared segments. @zh 去重后的边界交点，包含共边段的端点。 */
    readonly points: readonly IColliderIntersectionPoint2D[];
    readonly segments: readonly IColliderIntersectionSegment2D[];
    /**
     * @en True for fully coincident circular outlines, whose continuous intersection is represented by this flag.
     * @zh 圆形轮廓完全重合时为 true，此标记表示整条重合圆周。
     */
    readonly coincidentBoundary: boolean;
}
