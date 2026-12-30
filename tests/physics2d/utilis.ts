import { Vec2, IVec2Like } from "../../cocos/core";
import * as physics2d from "../../exports/physics-2d-framework";

/**
 * This function is used to test physics2d utils
 */
export default function () {
    const inPolygon = [new Vec2(417, -312), new Vec2(600, -312), new Vec2(600, 200), new Vec2(554.25, 208.20101039203263), new Vec2(508.5, 228), new Vec2(462.75, 247.79898960796737), new Vec2(417, 256)];
    const expectedConvexPolygons = [[new Vec2(554.25, 208.20101039203263), new Vec2(462.75, 247.79898960796737), new Vec2(417, 256), new Vec2(417, -312), new Vec2(600, -312)], [new Vec2(554.25, 208.20101039203263), new Vec2(600, -312), new Vec2(600, 200)]];
    const { PolygonPartition, PolygonSeparator } = physics2d.Physics2DUtils;
    expect(PolygonPartition.ConvexPartition(inPolygon)).toEqual(expectedConvexPolygons);

    const convex = [new Vec2(0, 0), new Vec2(4, 0), new Vec2(4, 4), new Vec2(0, 4)];
    const clockwise = convex.slice().reverse();
    expect(PolygonSeparator.IsCounterClockWise(convex)).toBe(true);
    expect(PolygonSeparator.IsCounterClockWise(clockwise)).toBe(false);
    expect(PolygonSeparator.IsCounterClockWise(clockwise.slice(0, 2))).toBe(true);
    PolygonSeparator.ForceCounterClockWise(clockwise);
    expect(clockwise).toEqual(convex);
    PolygonSeparator.ForceCounterClockWise(clockwise);
    expect(clockwise).toEqual(convex);
    expect(PolygonSeparator.ConvexPartition(convex)).toEqual([convex]);

    const concave = [new Vec2(0, 0), new Vec2(4, 0), new Vec2(4, 4), new Vec2(2, 2), new Vec2(0, 4)];
    const pieces = PolygonSeparator.ConvexPartition(concave.slice().reverse());
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
        expect(PolygonSeparator.IsCounterClockWise(piece)).toBe(true);
        for (let i = 0; i < piece.length; ++i) {
            const a = piece[i];
            const b = piece[(i + 1) % piece.length];
            const c = piece[(i + 2) % piece.length];
            const turn = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
            expect(turn).toBeGreaterThanOrEqual(0);
        }
    }
    expect(pieces.reduce((sum, piece) => sum + signedArea(piece), 0)).toBeCloseTo(signedArea(concave));
}

function signedArea (polygon: IVec2Like[]): number {
    return polygon.reduce((sum, point, index) => {
        const next = polygon[(index + 1) % polygon.length];
        return sum + point.x * next.y - point.y * next.x;
    }, 0) / 2;
}
