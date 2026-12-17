import type { Color, Vec3 } from '../../core';
import type { GeometryRenderer } from '../../rendering/geometry-renderer';

/** Scene View markers remain readable through walls. This submits no scene models. */
export function drawProbePositionGizmos (renderer: GeometryRenderer, positions: readonly Vec3[], color: Color, extent: number): void {
    const radius = Math.max(0.025, Math.min(0.32, extent * 0.008));
    for (const point of positions) renderer.addOctahedron(point, radius, color, false, false, true);
}
