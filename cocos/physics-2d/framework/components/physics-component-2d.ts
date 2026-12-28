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

import { ccclass } from 'cc.decorator';
import { Component } from '../../../scene-graph/component';
import { fixedUpdateKey } from '../../../scene-graph/component-scheduler';

/**
 * @en Base class for scripts that need a callback before each automatic 2D physics step.
 * No rigid body is required. Ordinary Component scripts keep their existing lifecycle.
 * @zh 需要在每个自动 2D 物理步之前执行逻辑的脚本基类。无需挂载刚体。普通 Component 保持原有生命周期。
 */
@ccclass('cc.PhysicsComponent2D')
export class PhysicsComponent2D extends Component {
    /**
     * @en Called after lateUpdate, once before each automatic 2D physics step.
     * A frame may have zero or multiple steps. Manual steps and 3D physics do not trigger this callback.
     * Use rigid body APIs to change velocity or apply forces. Dynamic body transforms sync back after all steps.
     * @zh 在 lateUpdate 之后、每个自动 2D 物理步之前调用。一帧可能执行零次或多次。
     * 手动步进和 3D 物理不会触发此回调。请通过刚体接口设置速度或施力，动态刚体变换在所有步完成后写回节点。
     * @param dt @en Fixed step duration in seconds. @zh 固定步长，单位为秒。
     */
    protected fixedUpdate? (dt: number): void;

    /** @engineInternal */
    public get [fixedUpdateKey] (): ((dt: number) => void) | undefined {
        return this.fixedUpdate;
    }
}
