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

export type ProbePoint = [number, number, number];

export type ProbeLightKind = 'omni' | 'spot' | 'directional';

/** Per-pose finite spot emitter, separate from the model's eight training features. */
export interface ProbeSpotAperture {
    /** Source radius squared divided by the cone's fraction of a sphere. */
    readonly radiusSquared: number;
    /** Undo the range-averaged correction already applied to the exposed tint. */
    readonly normalization: number;
}

export interface ProbeBounds {
    min: ProbePoint;
    max: ProbePoint;
}

export interface ProbeSceneSnapshot {
    /** Surface-area weighted diffuse reflectance. Optional for pre-metering assets. */
    diffuseReflectance?: number;
    positions: Float32Array;
    albedos: Float32Array;
    twoSided: Uint8Array;
    lightDomain: ProbeBounds;
}

export interface ProbePlacement extends ProbeBounds {
    count: number;
}

export type ProbeLightTrainingPath = ReadonlyMap<ProbeLightKind, readonly number[][]>;
