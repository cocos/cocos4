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

/**
 * @en Feature unit of thermal-auto. It intentionally exports no new names: importing this unit only
 * evaluates `cocos/thermal/auto/index.ts`, which registers the thermal auto provider as a side effect.
 * The `thermal-auto` feature in cc.config.json lists both `thermal` and `thermal-auto` units, so
 * enabling thermal-auto always brings the core unit as well.
 * @zh thermal-auto 的可裁剪单元。它刻意不向 cc 命名空间新增名字：导入该单元只会求值
 * `cocos/thermal/auto/index.ts`，由后者在模块求值时自注册 thermal auto provider。
 * cc.config.json 的 thermal-auto feature 同时列出 `thermal` 与 `thermal-auto` 两个单元，
 * 因此只启用 thermal-auto 也会自动带上 core 单元。
 */
import '../cocos/thermal/auto';
