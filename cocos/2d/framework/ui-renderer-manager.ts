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

import { DEBUG, JSB } from 'internal:constants';
import { assert, js } from '../../core';
import type { UIMesh, UIMeshRenderer } from '../components';
import type { UIRenderer } from './ui-renderer';
import { invalidateRT } from '../world-ui/rt-dirty';

type Renderer = UIRenderer | UIMeshRenderer;

/** @mangle */
export class UIRendererManager {
    public readonly nativeMeshes: UIMesh[] = [];
    public readonly _allRenderers: Renderer[] = [];
    private _dirtyRenderers: (Renderer | null)[] = [];
    private _dirtyVersion = 0;
    private _updating = false;

    public addRenderer (uiRenderer: Renderer): void {
        if (uiRenderer._internalId === -1) {
            uiRenderer._internalId = this._allRenderers.length;
            this._allRenderers.push(uiRenderer);
        }
    }

    public removeRenderer (uiRenderer: Renderer): void {
        if (uiRenderer._internalId !== -1) {
            if (DEBUG) {
                assert(this._allRenderers[uiRenderer._internalId] === uiRenderer);
            }
            const id = uiRenderer._internalId;
            this._allRenderers[this._allRenderers.length - 1]._internalId = id;
            js.array.fastRemoveAt(this._allRenderers, id);
            uiRenderer._internalId = -1;
            invalidateRT?.(uiRenderer.node);
            if (uiRenderer._dirtyVersion === this._dirtyVersion) {
                if (this._updating) {
                    // Swapping in the last renderer here could move pending work
                    // behind the loop cursor. Leave the slot empty until the pass ends.
                    const index = this._dirtyRenderers.indexOf(uiRenderer);
                    if (index !== -1) this._dirtyRenderers[index] = null;
                } else {
                    js.array.fastRemove(this._dirtyRenderers, uiRenderer);
                }
                uiRenderer._dirtyVersion = -1;
            }
        }
    }

    public markDirtyRenderer (uiRenderer: Renderer): void {
        if (uiRenderer._dirtyVersion !== this._dirtyVersion && uiRenderer._internalId !== -1) {
            this._dirtyRenderers.push(uiRenderer);
            uiRenderer._dirtyVersion = this._dirtyVersion;
        }
    }

    public updateAllDirtyRenderers (): void {
        const dirtyRenderers = this._dirtyRenderers;
        this._updating = true;
        try {
            for (let i = 0; i < dirtyRenderers.length; i++) {
                const renderer = dirtyRenderers[i];
                if (!renderer) continue;
                if (DEBUG) {
                    assert(renderer._internalId !== -1);
                }
                invalidateRT?.(renderer.node);
                renderer.updateRenderer();
            }
        } finally {
            this._updating = false;
        }

        this._dirtyRenderers.length = 0;
        this._dirtyVersion++;

        // Append indices once in registration order so dirty updates cannot split batches.
        if (JSB) {
            for (const mesh of this.nativeMeshes) mesh._submitNative();
        }
    }
}

export const uiRendererManager = new UIRendererManager();
