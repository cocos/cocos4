import type { PointLight } from '../../../3d/lights/point-light-component';
import type { Vec3 } from '../../../core';

export interface PointShadowBounds {
    readonly min: Readonly<Vec3>;
    readonly max: Readonly<Vec3>;
}

/** A direct point-light shadow field prepared from static opaque meshes with Cast Shadow enabled. @experimental */
export interface GeometryPointShadowField {
    readonly available: boolean;
    readonly result: { readonly position: readonly number[]; readonly milliseconds: number } | null;
    setLight(light: PointLight | null): void;
    dispose(): void;
}
