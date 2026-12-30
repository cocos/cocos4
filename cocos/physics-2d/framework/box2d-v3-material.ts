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

import { Enum } from '../../core';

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
