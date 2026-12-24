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

import { ccclass, editable, serializable } from 'cc.decorator';

/**
 * Install both halves of the optional property before ccclass collects metadata.
 * Call only inside the feature guard, so neither the accessor nor its serialized
 * backing field is emitted for projects without the corresponding RTL feature.
 */
export function withRTL<T> (changed: (component: T) => void): (name: string) => ClassDecorator {
    return (name) => (ctor) => {
        const proto = ctor.prototype as { _rtl: boolean };
        const descriptor = {
            configurable: true,
            get: function get (this: T & { _rtl: boolean }): boolean { return this._rtl; },
            set: function set (this: T & { _rtl: boolean }, value: boolean): void {
                if (value === this._rtl) return;
                this._rtl = value;
                changed(this);
            },
        };
        proto._rtl = false;
        serializable(proto, '_rtl', () => false);
        Object.defineProperty(proto, 'rtl', descriptor);
        editable(proto, 'rtl', descriptor);
        return ccclass(name)(ctor);
    };
}
