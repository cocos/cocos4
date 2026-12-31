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

import { Label, CacheMode } from '../../components/label';
import { uiRendererManager } from '../../framework/ui-renderer-manager';
import { dynamicAtlasManager } from './atlas-manager';

// Find packed BITMAP labels before reset restores their source textures.
// A frame may have become unpackable since it was added to the atlas.
dynamicAtlasManager._onAtlasChange = (enabling): void => {
    for (const renderer of uiRendererManager._allRenderers) {
        if (!(renderer instanceof Label) || renderer.cacheMode !== CacheMode.BITMAP) continue;
        const frame = renderer.ttfSpriteFrame;
        if (!frame || frame !== renderer.spriteFrame) continue;
        const data = renderer.renderData;
        if (data && (enabling ? frame.packable : frame.original)) {
            data.textureDirty = true;
            uiRendererManager.markDirtyRenderer(renderer);
        }
    }
};
