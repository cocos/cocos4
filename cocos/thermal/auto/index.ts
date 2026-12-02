/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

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

import { registerThermalAutoProvider } from '../core/thermal';
import { FrameRateAction } from './actions/frame-rate-action';
import { ScaleAction } from './actions/scale-action';
import { MultiCameraDrsGuard } from './multi-camera-drs-guard';
import { ThermalAutoController } from './thermal-auto-controller';

registerThermalAutoProvider({
    createController: (args) => {
        const frameRateAction = new FrameRateAction(args.minFrameRate, [60, 30]);
        // 只读的多相机守卫：同窗口多台完整管线 3D 相机时禁止把分辨率降到 1.0 以下。
        const drsGuard = new MultiCameraDrsGuard();
        const scaleAction = new ScaleAction(args.minScale, undefined, undefined, undefined);
        scaleAction.setDownscaleGuard?.((): boolean => drsGuard.allowsDownscale());
        scaleAction.setEnabled?.(args.config.enableScale !== false);
        return new ThermalAutoController(
            args.config,
            args.sampler,
            args.strategy,
            frameRateAction,
            scaleAction,
            undefined,
            undefined,
            args.guard,
            args.fsr,
            drsGuard,
        );
    },
});

export * from './thermal-auto-controller';
export * from './actions';
