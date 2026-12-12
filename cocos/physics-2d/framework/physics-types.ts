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
import type { ISizeLike } from '../../core';
import { Collider2D } from './components/colliders/collider-2d';

/**
 * @en How Box2D v3 combines a pair of friction or restitution coefficients. When two
 * surfaces use different modes, the mode with the larger value takes precedence.
 * @zh Box2D v3 合并两个表面的摩擦或反弹系数的方式。两个表面选择不同时，枚举值较大的方式优先。
 */
export enum EPhysicsMaterialCombine2D {
    /** @en Geometric mean for friction and maximum for restitution. @zh 摩擦取几何平均值，反弹取最大值。 */
    Default = 0,
    /** @en Arithmetic mean. @zh 算术平均值。 */
    Average = 1,
    /** @en Smaller coefficient. @zh 较小的系数。 */
    Minimum = 2,
    /** @en Product of the two coefficients. @zh 两个系数的乘积。 */
    Multiply = 3,
    /** @en Larger coefficient. @zh 较大的系数。 */
    Maximum = 4,
}
Enum(EPhysicsMaterialCombine2D);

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

/**
 * @en Contact solver parameters for Box2D v3.
 * @zh Box2D v3 的接触求解参数。
 */
export interface IPhysics2DContactTuning {
    /**
     * @en Contact stiffness frequency in hertz.
     * @zh 接触约束刚度频率，单位为赫兹。
     */
    hertz: number;
    /**
     * @en Dimensionless damping ratio. A value of 1 is critical damping.
     * @zh 无量纲的接触阻尼比，1 表示临界阻尼。
     */
    dampingRatio: number;
    /**
     * @en Maximum separation speed used to resolve penetration, in meters per second.
     * @zh 修正穿透时的最大分离速度，单位为米每秒。
     */
    pushSpeed: number;
}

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
     * @en Solver substeps within a single fixed physics tick. Supported by Box2D v3.
     * @zh 每次固定物理步内的求解子步数。Box2D v3 支持此选项。
     */
    solverSubStepCount?: number;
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
    /**
     * @en Minimum approach speed along the contact normal for restitution, in meters per second. Supported by Box2D v3.
     * @zh 产生反弹所需的最小接触法线接近速度，单位为米每秒。Box2D v3 支持此选项。
     */
    restitutionThreshold?: number;
    /**
     * @en Minimum approach speed for hit events, in meters per second. Supported by Box2D v3.
     * @zh 产生撞击事件所需的最小接近速度，单位为米每秒。Box2D v3 支持此选项。
     */
    hitEventThreshold?: number;
    /**
     * @en Maximum linear velocity in meters per second. Supported by Box2D v3.
     * @zh 最大线速度，单位为米每秒。Box2D v3 支持此选项。
     */
    maximumLinearSpeed?: number;
    /**
     * @en Contact solver tuning for Box2D v3.
     * @zh Box2D v3 接触求解调节参数。
     */
    contactTuning?: IPhysics2DContactTuning;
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
    CAPSULE,
}
Enum(ECollider2DType);

/**
 * @en The axis of a 2D capsule in local space.
 * @zh 2D 胶囊在本地空间中的轴向。
 */
export enum ECapsuleDirection2D {
    HORIZONTAL,
    VERTICAL,
}
Enum(ECapsuleDirection2D);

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
    HIT: 'hit',
};

/**
 * @en A hit snapshot reported by Box2D v3 as `(self, other, hit)` after a physics tick.
 * The normal points from the first collider to the second.
 * @zh Box2D v3 在物理步结束后派发的撞击数据，回调参数为 `(self, other, hit)`。
 * 法线从第一个碰撞体指向第二个碰撞体。
 */
export interface IPhysics2DHitEvent {
    /** @en World point in scene units. @zh 以场景单位表示的世界坐标命中点。 */
    readonly point: Readonly<Vec2>;
    /** @en World unit normal. @zh 世界空间单位法线。 */
    readonly normal: Readonly<Vec2>;
    /** @en Incoming speed along the normal in meters per second. @zh 沿法线的接近速度，单位为米每秒。 */
    readonly approachSpeed: number;
}

export interface RaycastResult2D {
    collider: Collider2D,
    fixtureIndex: number,
    point: Vec2,
    normal: Vec2,
    fraction: number
}

/**
 * @en Geometry for a 2D sweep, centered at its starting point. Dimensions are in scene units.
 * Box and capsule angles are counterclockwise in degrees, with an upright capsule at zero.
 * Capsule height includes both caps. When height is no greater than the diameter, the shape is a circle.
 * @zh 2D 扫掠的形状，中心位于起点。尺寸使用场景单位。
 * 盒形和胶囊的角度为逆时针角度，单位为度。胶囊角度为零时竖直。
 * 胶囊高度含两端圆弧，高度小于或等于直径时使用圆形。
 */
export type ShapeCastGeometry2D =
    | { readonly type: 'circle'; readonly radius: number }
    | { readonly type: 'box'; readonly size: ISizeLike; readonly angle?: number }
    | { readonly type: 'capsule'; readonly radius: number; readonly height: number; readonly angle?: number };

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
