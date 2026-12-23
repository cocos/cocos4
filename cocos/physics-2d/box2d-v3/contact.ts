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

import { Collider2D } from '../framework';
import type { IPhysics2DContact, IPhysics2DWorldManifold } from '../spec/i-physics-contact';

/**
 * @en Additional events available when the Box2D v3 backend is selected.
 * @zh 选择 Box2D v3 后端时提供的扩展事件。
 */
export const Physics2DEventType = {
    /**
     * @en Emitted on a collider and PhysicsSystem2D after a hit. Arguments are (self, other, hit).
     * @zh 撞击后由碰撞体和 PhysicsSystem2D 派发，参数为 (self, other, hit)。
     */
    HIT: 'hit',
    /**
     * @en Emitted on Box2D3.joint(joint) and PhysicsSystem2D after a joint breaks.
     * @zh 关节断裂后，由 Box2D3.joint(joint) 和 PhysicsSystem2D 派发，参数为已禁用的关节。
     */
    JOINT_BREAK: 'joint-break',
} as const;

export interface Box2D3ContactMaterial {
    readonly friction: number;
    readonly restitution: number;
    readonly tangentSpeed: number;
}

/** Box2D v3 contact events report snapshots after the solver has finished. */
export class Box2D3Contact implements IPhysics2DContact {
    constructor (
        readonly colliderA: Collider2D,
        readonly colliderB: Collider2D,
        private readonly _touching: boolean,
        private readonly _worldManifold: IPhysics2DWorldManifold,
        private readonly _material: Box2D3ContactMaterial,
    ) {}

    get disabled (): boolean { return false; }
    set disabled (value: boolean) { if (value) this._unsupported(); }
    get disabledOnce (): boolean { return false; }
    set disabledOnce (value: boolean) { if (value) this._unsupported(); }

    isTouching (): boolean { return this._touching; }
    getWorldManifold (): IPhysics2DWorldManifold { return this._worldManifold; }
    getManifold (): never {
        throw new Error('The Box2D v2 local manifold representation is unavailable in Box2D v3. Use getWorldManifold().');
    }

    getImpulse (): null { return null; }
    getFriction (): number { return this._material.friction; }
    getRestitution (): number { return this._material.restitution; }
    getTangentSpeed (): number { return this._material.tangentSpeed; }
    setTangentSpeed (): never { return this._unsupported(); }
    setFriction (): never { return this._unsupported(); }
    setRestitution (): never { return this._unsupported(); }

    private _unsupported (): never {
        throw new Error('Box2D v3 contact events are read-only after each step. Use a legacy Box2D backend to modify contacts in callbacks.');
    }
}
