import type { IQuatLike, IVec3Like } from '../../core';
import type { SweepProxy } from './box2d-types';

// Box2D computes the convex hull of the projected support points during a shape cast.
export class SweepFootprint implements SweepProxy {
    readonly points = new Float32Array(16);
    count = 0;
    radius = 0;

    sphere (radius: number): this {
        this.radius = radius;
        this.count = 1;
        this.points[0] = this.points[1] = 0;
        return this;
    }

    capsule (radius: number, height: number, q: IQuatLike): this {
        // Capsule height is the distance between the centers of the two end caps.
        const x = height * (q.x * q.y - q.w * q.z);
        const z = height * (q.y * q.z + q.w * q.x);
        if (x === 0 && z === 0) return this.sphere(radius);
        this.radius = radius;
        this.count = 2;
        this.points[0] = -x;
        this.points[1] = -z;
        this.points[2] = x;
        this.points[3] = z;
        return this;
    }

    box (half: IVec3Like, q: IQuatLike): this {
        // Tilted boxes need the corners of both faces.
        const xx = half.x * (1 - 2 * (q.y * q.y + q.z * q.z));
        const xz = half.x * 2 * (q.x * q.z - q.w * q.y);
        const yx = half.y * 2 * (q.x * q.y - q.w * q.z);
        const yz = half.y * 2 * (q.y * q.z + q.w * q.x);
        const zx = half.z * 2 * (q.x * q.z + q.w * q.y);
        const zz = half.z * (1 - 2 * (q.x * q.x + q.y * q.y));
        this.radius = 0;
        this.count = yx === 0 && yz === 0 ? 4 : 8;
        for (let i = 0; i < this.count; i++) {
            this.points[2 * i] = (i & 1 ? xx : -xx) + (i & 2 ? zx : -zx) + (i & 4 ? yx : -yx);
            this.points[2 * i + 1] = (i & 1 ? xz : -xz) + (i & 2 ? zz : -zz) + (i & 4 ? yz : -yz);
        }
        return this;
    }
}
