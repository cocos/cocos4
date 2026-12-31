/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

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

import type { Node } from '../../scene-graph/node';

// Node reserves bits 0 and 1 for transform and active events. Bit 2 is an
// internal membership flag shared with native Node::setVisible, not an event.
export const RT_CONTENT = 1 << 2;

export interface RTNodeHook {
    visibility?(node: Node): void;
    transform(node: Node): void;
    reparent(node: Node, parent: Node | null): void;
    reorder(node: Node): void;
    layer?(node: Node): void;
}

// A live binding lets ordinary nodes bypass the hook without a function call.
// Only the RT backend sets it, while at least one panel needs observation.
// eslint-disable-next-line import/no-mutable-exports
export let rtNodeHook: RTNodeHook | null = null;

export function setRTNodeHook (hook: RTNodeHook | null): void {
    rtNodeHook = hook;
}

interface NodeFlags { _eventMask: number }

export function isRTContent (node: Node): boolean {
    return !!(node && ((node as unknown as NodeFlags)._eventMask & RT_CONTENT));
}

export function trackRTNode (node: Node, enable: boolean): void {
    const flags = node as unknown as NodeFlags;
    if (enable) flags._eventMask |= RT_CONTENT;
    else flags._eventMask &= ~RT_CONTENT;
}
