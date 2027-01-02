/*
 Copyright (c) 2021-2023 Xiamen Yaji Software Co., Ltd.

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
import {
    getBindingFromHandle, getOffsetFromHandle, getTypeFromHandle, MacroRecord, MaterialProperty, type2validator, type2writer,
} from './pass-utils';
import { EffectAsset } from '../../asset/assets/effect-asset';
import type { Pass as JsbPass } from './pass';
import { bits, Mat3, Mat4, Quat, Vec2, Vec3, Vec4, warnID } from '../../core';
import { MathType } from '../../core/math/math-native-ext';
import { GetTypeSize, Type } from '../../gfx';

declare const jsb: any;

export interface IPassInfoFull extends EffectAsset.IPassStates {
    // generated part
    passIndex: number;
    defines: MacroRecord;
    stateOverrides?: PassOverrides;
}
export type PassOverrides = RecursivePartial<EffectAsset.IPassStates>;

export interface IMacroPatch {
    name: string;
    value: boolean | number | string;
}

export enum BatchingSchemes {
    NONE = 0,
    INSTANCING = 1,
}

export const Pass: typeof JsbPass = jsb.Pass;
export type Pass = JsbPass;

const proto = Pass.prototype;
const nativeInitialize = proto.initialize;
const nativeSetUniform = proto.setUniform;
const nativeSetUniformArray = proto.setUniformArray;

proto.initialize = function (info): void {
    // 原生 Pass 重新分配缓冲区时，丢弃 blocks 访问器缓存的旧视图。
    (this as any)._blocks = undefined;
    nativeInitialize.call(this, info);
};

function getUniformBlocks (pass: Pass): Float32Array[] | undefined {
    // 原生 blocks 访问器会在首次调用时缓存视图。借用其他 Pass 数据的对象没有自己的根缓冲区。
    const native = pass as any;
    return native._blocks ?? (native.getRootBlock() && pass.blocks);
}

function canWriteUniform (type: number, value: MaterialProperty): boolean {
    // JSB 会先将整数转为 int32，负零和超出范围的数值保留原生转换。
    if (type === Type.FLOAT) {
        return typeof value === 'number' && value >= bits.INT_MIN && value <= bits.INT_MAX && !Object.is(value, -0);
    }
    const validate = type2validator[type];
    return type > Type.FLOAT && !!validate && validate(value);
}

proto.setUniform = function (handle, value): void {
    const type = getTypeFromHandle(handle);
    const blocks = canWriteUniform(type, value) && getUniformBlocks(this);
    if (!blocks) {
        return nativeSetUniform.call(this, handle, value);
    }
    const block = blocks[getBindingFromHandle(handle)];
    const offset = getOffsetFromHandle(handle);
    if (!block || offset + (GetTypeSize(type) >> 2) > block.length) {
        return warnID(12010, offset);
    }
    type2writer[type](block, value, offset);
    // 直接标脏，避免在上传后的首次写入时跨 JSB 先读再写。
    this.setRootBufferDirty(true);
};

proto.setUniformArray = function (handle, values): void {
    const type = getTypeFromHandle(handle);
    const write = type2writer[type];
    const blocks = type >= Type.FLOAT && write && Array.isArray(values) && getUniformBlocks(this);
    if (!blocks) {
        return nativeSetUniformArray.call(this, handle, values);
    }
    const block = blocks[getBindingFromHandle(handle)];
    const stride = GetTypeSize(type) >> 2;
    const offset = getOffsetFromHandle(handle);
    if (!block || offset + stride * values.length > block.length) {
        return warnID(12010, offset);
    }
    // 先检查整个数组，避免回退到原生路径时已写入部分数据。
    for (let i = 0; i < values.length; ++i) {
        if (values[i] != null && !canWriteUniform(type, values[i])) {
            return nativeSetUniformArray.call(this, handle, values);
        }
    }
    for (let i = 0; i < values.length; ++i) {
        if (values[i] != null) { write(block, values[i], offset + i * stride); }
    }
    this.setRootBufferDirty(true);
};

proto.getUniform = function getUniform<T extends MaterialProperty>(handle: number, out: T): T {
    const val = (this as any)._getUniform(handle);
    
    if (typeof val === 'object') {
        if (val.type) {
            switch (val.type) {
                case MathType.VEC2:
                    Vec2.copy(out, val);
                    break;
                case MathType.VEC3:
                    Vec3.copy(out as Vec3, val);
                    break;
                case MathType.VEC4:
                    Vec4.copy(out, val);
                    break;
                case MathType.COLOR:
                    (out as any).x = val.x;
                    (out as any).y = val.y;
                    (out as any).z = val.z;
                    (out as any).w = val.w;
                    break;
                case MathType.MAT3:
                    Mat3.copy(out, val);
                    break;
                case MathType.MAT4:
                    Mat4.copy(out, val);
                    break;
                case MathType.QUATERNION:
                    Quat.copy(out as Quat, val);
                    break;
                default:
                    console.error(`getUniform, unknown object type: ${val.type}`);
                    break;
            }
        } else {
            console.error(`getUniform, unknown object: ${val}`);
        }
    } else if (typeof val === 'number') {
        (out as number) = val;
    } else {
        console.error(`getUniform, not supported: ${val}`);
    }

    return out;
}