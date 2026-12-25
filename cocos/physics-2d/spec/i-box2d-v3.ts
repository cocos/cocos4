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

import type { IVec2Like } from '../../core';
import type { ERaycast2DType, RaycastResult2D, ShapeCastGeometry2D } from '../framework/physics-types';
import type { IPhysicsWorld } from './i-physics-world';
import type { IRigidBody2D } from './i-rigid-body';
import type { IJoint2D } from './i-physics-joint';
import type { IBaseShape } from './i-physics-shape';

// Keep v3 hooks out of the legacy structural contracts. Third-party adapters
// can already have unrelated methods with these names and different signatures.
export interface IBox2D3World extends IPhysicsWorld {
    readonly supportsSurfaceMaterial: boolean;
    readonly supportsMotionLocks: boolean;
    readonly supportsJointBreakEvents: boolean;
    setRestitutionThreshold (speed: number): void;
    setHitEventThreshold (speed: number): void;
    setMaximumLinearSpeed (speed: number): void;
    setSolverSubStepCount (count: number): void;
    setContactTuning (hertz: number, dampingRatio: number, pushSpeed: number): void;
    shapeCast (shape: ShapeCastGeometry2D, start: IVec2Like, end: IVec2Like, type: ERaycast2DType, mask: number): RaycastResult2D[];
}

export interface IBox2D3Body extends IRigidBody2D {
    setTranslationLocks (lockX: boolean, lockY: boolean): void;
    getSleepThreshold (): number;
    setSleepThreshold (speed: number): void;
}

export interface IBox2D3Shape extends IBaseShape {
    onHitEventsChanged (): void;
}

export interface IBox2D3Joint extends IJoint2D {
    setBreakThresholds (): void;
}
