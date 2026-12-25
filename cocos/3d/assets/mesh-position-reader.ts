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

import type { Vec3 } from '../../core/math';
import { sys } from '../../core/platform/sys';
import { AttributeName, Format, FormatInfos } from '../../gfx/base/define';
import type { Mesh } from './mesh';

export interface MeshPositionLayout {
    readonly format: Format;
    readonly offset: number;
    readonly stride: number;
    readonly count: number;
}

/**
 * @engineInternal Locate the Float32 xyz portion of a vertex stream without decoding the mesh.
 * Offsets are relative to the mesh backing buffer, as in Mesh.readAttribute and Mesh.readIndices.
 */
export function getMeshPositionLayout (mesh: Mesh, primitive: Mesh.IStruct['primitives'][number]): MeshPositionLayout | null {
    for (const index of primitive.vertexBundelIndices) {
        const bundle = mesh.struct.vertexBundles[index];
        if (!bundle) continue;
        const attribute = bundle.attributes.findIndex(({ name }) => name === AttributeName.ATTR_POSITION);
        if (attribute < 0) continue;
        const { format } = bundle.attributes[attribute];
        if (format !== Format.RGB32F && format !== Format.RGBA32F) return null;
        const { stride, count } = bundle.view;
        let { offset } = bundle.view;
        for (let i = 0; i < attribute; ++i) {
            const info = FormatInfos[bundle.attributes[i].format];
            if (!info) return null;
            offset += info.size;
        }
        return { format, stride, count, offset };
    }
    return null;
}

/** @engineInternal Reuse this zero-copy view for the lifetime of the mesh buffer. Callers must bound the vertex index by count. */
export function createMeshPositionReader (
    buffer: ArrayBufferLike,
    { format, stride, count, offset }: MeshPositionLayout,
): (index: number, out: Vec3) => void {
    const bytesPerFloat = Float32Array.BYTES_PER_ELEMENT;
    const length = (count - 1) * stride + FormatInfos[format].size;
    if (offset % bytesPerFloat === 0 && stride % bytesPerFloat === 0) {
        const values = new Float32Array(buffer, offset, length / bytesPerFloat);
        const elementsPerVertex = stride / bytesPerFloat;
        return (index, out): void => {
            const start = index * elementsPerVertex;
            out.set(values[start], values[start + 1], values[start + 2]);
        };
    }
    const view = new DataView(buffer, offset, length);
    const { isLittleEndian } = sys;
    return (index, out): void => {
        const start = index * stride;
        out.set(
            view.getFloat32(start, isLittleEndian),
            view.getFloat32(start + bytesPerFloat, isLittleEndian),
            view.getFloat32(start + 2 * bytesPerFloat, isLittleEndian),
        );
    };
}
