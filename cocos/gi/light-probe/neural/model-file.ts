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

import { BufferAsset } from '../../../asset/assets/buffer-asset';
import JsonAsset from '../../../asset/assets/json-asset';
import { binaryProbeJSON } from './model-asset';

/** Return the original data, including its identity for async staleness checks. */
export function probeModelContents (asset: JsonAsset | BufferAsset | null): ArrayBuffer | JsonAsset['json'] {
    if (asset instanceof BufferAsset) return asset.validate() ? asset.buffer() : null;
    return asset?.json ?? null;
}

// Do not allocate a JSON copy during loading, runtime inference, or ordinary Inspector updates.
let views: WeakMap<BufferAsset, JsonAsset> | undefined;
let files: WeakMap<JsonAsset, BufferAsset> | undefined;

export function legacyModelView (file: JsonAsset | BufferAsset | null): JsonAsset | null {
    if (!(file instanceof BufferAsset)) return file;
    const existing = views?.get(file);
    if (existing) return existing;

    const view = new JsonAsset(file.name);
    view._uuid = file.uuid;
    let previous: ArrayBuffer | null = null;
    let json: JsonAsset['json'] = null;
    Object.defineProperty(view, 'json', {
        get (): JsonAsset['json'] {
            const bytes = file.validate() ? file.buffer() : null;
            if (previous !== bytes) {
                json = bytes ? binaryProbeJSON(bytes) : null;
                previous = bytes;
            }
            return json;
        },
    });
    (views ??= new WeakMap()).set(file, view);
    (files ??= new WeakMap()).set(view, file);
    return view;
}

export function restoreModelFile (asset: JsonAsset | null): BufferAsset | JsonAsset | null {
    return asset ? (files?.get(asset) ?? asset) : null;
}
