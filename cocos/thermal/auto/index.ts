/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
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
import { FrameTimeSampler } from './frame-time-sampler';
import { ThermalStrategy } from './thermal-strategy';
import { ThermalAutoController } from './thermal-auto-controller';

/**
 * @en Registers the automatic state machine. The engine levers (frame rate / shading scale),
 * the software frame limiter and the multi-camera DRS guard all live in the `thermal` unit now;
 * this unit only adds "the engine decides when to downgrade" on top of them — including the
 * sampler and the strategy, which only the automatic mode needs.
 * @zh 注册自动状态机。引擎杠杆（帧率 / 分辨率）、软件限帧器与多相机 DRS 守卫都已在 `thermal`
 * 单元里；本单元只在其上增加"引擎自己决定何时降档"——包括只有自动模式才需要的采样器与策略。
 */
registerThermalAutoProvider({
    createController: (args) => new ThermalAutoController(
        args.config,
        new FrameTimeSampler(args.config.windowSeconds ?? 20),
        new ThermalStrategy(args.config),
        args.frameRateAction,
        args.scaleAction,
        undefined,
        undefined,
        args.guard,
        args.fsr,
        args.drsGuard,
    ),
});

export * from './thermal-auto-controller';
export * from './frame-time-sampler';
export * from './thermal-strategy';
