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

import { JSB } from 'internal:constants';
import type { Node } from '../../scene-graph/node';
import type { Graphics } from '../components/graphics';
import { NodeEventType } from '../../scene-graph/node-event';
import type { OffscreenTarget } from './ui-offscreen-renderer';
import { isRTContent, type RTNodeHook, setRTNodeHook, trackRTNode } from './rt-node-hook';

let observerCount = 0;
// Track only RT subtrees. Never cache a miss on a HUD or a 3D node.
const owners = new WeakMap<Node, RTContentObserver>();

function descendantChanged (node: Node): void {
    const owner = owners.get(node);
    if (owner && node !== owner.root) owner.changed();
}

const nodeChanges: RTNodeHook = {
    transform: descendantChanged,
    reparent (node: Node, parent: Node | null): void {
        const from = owners.get(node);
        // Moving the entire panel does not change its content or ownership.
        if (from?.root === node) return;
        const to = parent ? owners.get(parent) : undefined;
        from?.changed();
        if (from === to) return;
        if (to) {
            // A destroying native parent may not send CHILD_REMOVED. Release its transform listener.
            if (JSB) from?.track(node, false);
            to.track(node, true);
            to.changed();
        } else {
            from?.track(node, false);
        }
    },
    // JSB synchronizes the moved child, Web updates the parent's ordered list.
    reorder: JSB ? descendantChanged : invalidateRT,
};

nodeChanges.visibility = (node: Node): void => {
    const owner = owners.get(node);
    if (!owner || node === owner.root) return;
    // A hidden container will invalidate the panel when shown. A hidden
    // panel can reuse its texture on reveal, so keep edits pending there.
    if (node.parent?.visibleInHierarchy || !owner.root.visibleInHierarchy) owner.changed();
};

export function invalidateRT (node: Node): void {
    if (JSB ? observerCount : isRTContent(node)) owners.get(node)?.changed();
}

// A mask's model can miss the one-frame transform flag while its cached panel moves.
// Refresh its local uniform on the next draw, without redrawing on carrier motion.
export function syncRTGraphics (graphics: Graphics): void {
    const node = graphics.node;
    if (graphics._flagChangedVersion === node.flagChangedVersion) return;
    graphics._flagChangedVersion = node.flagChangedVersion;
    // A missed transform is stale even when the observer has already been released.
    if (!node.hasChangedFlags) graphics.model?.invalidateLocalData();
}

/** Observe local changes within one RT panel without a per-frame subtree walk. */
export class RTContentObserver {
    get root (): Node { return this._target.surface.root.node; }

    constructor (private readonly _target: OffscreenTarget) {
        if (++observerCount === 1) setRTNodeHook(nodeChanges);
        this.track(this.root, true);
    }

    destroy (): void {
        this.track(this.root, false);
        if (--observerCount === 0) setRTNodeHook(null);
    }

    changed (): void {
        this._target.markDirty();
    }

    track (node: Node, enable: boolean): void {
        if (node === this._target.surface.mesh?.node) return;
        if (enable) owners.set(node, this);
        else owners.delete(node);
        if (!JSB || node !== this.root) trackRTNode(node, enable);
        if (JSB && node !== this.root) {
            // Local transforms can originate in C++ without going through JS setters.
            if (enable) node.on(NodeEventType.TRANSFORM_CHANGED, this.changed, this);
            else node.off(NodeEventType.TRANSFORM_CHANGED, this.changed, this);
        }
        const children = node.children;
        for (let i = 0; i < children.length; ++i) {
            this.track(children[i], enable);
        }
    }
}
