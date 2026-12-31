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

import type { ProbeInference } from './inference';
import { localTransportFormat, predictLocalTransport } from './local-transport';
import type { ProbeModel } from './types';

/**
 * Evaluate a small probe model on the CPU without a GPU readback.
 * The weight layout and per-layer precision match the worker's CPU reference.
 */
export function createCPUProbeInference (model: ProbeModel): ProbeInference {
    function cpu (runSync: NonNullable<ProbeInference['runSync']>): ProbeInference {
        return {
            backend: 'cpu',
            runSync,
            run (inputs, validate, ranges, apertures): Promise<Float32Array[]> {
                const outputs = runSync(inputs, ranges, apertures);
                validate?.(outputs);
                return Promise.resolve(outputs);
            },
            destroy (): void {},
        };
    }

    if (model.format === localTransportFormat) {
        // Validation fixtures describe unit emitters without a finite range.
        return cpu((inputs, ranges, apertures) => inputs.map(
            (input, i) => predictLocalTransport(model, input, ranges?.[i] ?? Infinity, apertures?.[i]),
        ));
    }

    const [inputWidth, firstWidth, secondWidth, outputWidth] = model.layers;
    const { weights, inputCenter, inputScale } = model;
    const input = new Float32Array(inputWidth);
    const first = new Float32Array(firstWidth);
    const second = new Float32Array(secondWidth);
    const secondOffset = (inputWidth + 1) * firstWidth;
    const outputOffset = secondOffset + (firstWidth + 1) * secondWidth;

    function evaluateLayer (previous: Float32Array, next: Float32Array, offset: number, hidden: boolean): void {
        const bias = offset + previous.length * next.length;
        for (let row = 0; row < next.length; ++row) {
            const start = offset + row * previous.length;
            let sum = weights[bias + row];
            for (let column = 0; column < previous.length; ++column) {
                sum += weights[start + column] * previous[column];
            }
            next[row] = hidden ? Math.tanh(sum) : sum;
        }
    }

    return cpu((inputs) => {
        const values = new Float32Array(outputWidth * inputs.length);
        return inputs.map((features, sample) => {
            for (let i = 0; i < inputWidth; ++i) input[i] = (features[i] - inputCenter[i]) / inputScale[i];
            evaluateLayer(input, first, 0, true);
            evaluateLayer(first, second, secondOffset, true);
            const output = values.subarray(sample * outputWidth, (sample + 1) * outputWidth);
            evaluateLayer(second, output, outputOffset, false);
            return output;
        });
    });
}
