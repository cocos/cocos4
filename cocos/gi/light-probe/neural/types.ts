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

import type { ProbeBounds, ProbeLightKind, ProbePoint } from '../runtime/types';

export type { ProbeBounds, ProbeLightKind, ProbeLightTrainingPath, ProbePlacement, ProbePoint,
    ProbeSceneSnapshot, ProbeSpotAperture } from '../runtime/types';

export interface ProbeTrainingSampleCache {
    version: 2;
    lightKind: ProbeLightKind;
    positions: ProbePoint[];
    poses: number[][];
    targets: Float32Array;
    heldoutPoses: number[][];
    heldoutTargets: Float32Array;
    localSampling?: {
        surfaceSamples: number;
        refinedSamples: number;
        highErrorPoses: number;
    };
    recipe: {
        seed: number;
        baselineCount: number;
        localSamplingRevision?: number;
        maximumBounces?: number;
        adaptiveSampling: boolean;
        patchCount: number;
    };
}

export interface ProbeModel {
    format: string;
    lightKind?: ProbeLightKind;
    /** Fingerprint of the training input and recipe. Older saved models omit it. */
    sourceKey?: string;
    activation: string;
    output: string;
    weights: Float32Array;
    layers: [number, number, number, number];
    probeCount: number;
    probeStride: number;
    inputCenter: number[];
    inputScale: number[];
    lightDomain: ProbeBounds;
    placement: {
        positions: ProbePoint[];
        placementMs: number;
        stats: { candidates: number; pilotCount: number; validation: number; learnedError: number; baselineError: number };
    };
    training: {
        samples: number;
        heldout: number;
        epochs: number;
        bounces?: number;
        fitEpochs?: number;
        spotQuadrature?: number;
        planeVisibility?: number;
        bestEpoch?: number;
        calibrationPoses?: number;
        patchCount: number;
        adaptiveSampling?: boolean;
        sampleBudget?: number;
        calibrationSamples?: number;
        refinedSamples?: number;
        surfaceSamples?: number;
        highErrorPoses?: number;
        calibrationRelativeL2?: number;
        reusedSamples?: number;
        newSamples?: number;
        previousHeldoutDiffuseRelativeL2?: number | null;
        previousHeldoutDiffuseRmse?: number | null;
    };
    geometry: { triangles: number; patches: number; diffuseReflectance?: number };
    validation: { position: number[]; expected: Float32Array }[];
    metrics: {
        heldoutRelativeL2: number | null;
        heldoutDiffuseRelativeL2: number | null;
        heldoutDiffuseRmse?: number;
        heldoutWorstDiffusePose?: number[] | null;
        heldoutWorstDiffuseErrorShare?: number;
        heldoutExcessDiffuseErrorShare?: number;
    };
    timings: { proxyMs: number; transportMs: number; teacherMs: number; fitMs: number; totalMs: number };
}
