import { geometry, Mat4, Vec3 } from '../../cocos/core';
import { getNeuralReceiverBox, makeNeuralBoxSamples } from '../../cocos/render-scene/scene/neural-box-sh';

const axes = ['x', 'y', 'z'] as const;
const bounds = new geometry.AABB(0.25, 0.6, -0.75, 1, 0.5, 1.5);

function makeBoxAttributes (): { positions: number[]; normals: number[] } {
    const positions: number[] = [];
    const normals: number[] = [];
    for (const [axis, key] of axes.entries()) {
        const uAxis = axes[(axis + 1) % 3];
        const vAxis = axes[(axis + 2) % 3];
        for (const sign of [-1, 1]) {
            for (const u of [-1, 1]) {
                for (const v of [-1, 1]) {
                    const position = bounds.center.clone();
                    position[key] += sign * bounds.halfExtents[key];
                    position[uAxis] += u * bounds.halfExtents[uAxis];
                    position[vAxis] += v * bounds.halfExtents[vAxis];
                    const normal = new Vec3();
                    normal[key] = sign;
                    positions.push(position.x, position.y, position.z);
                    normals.push(normal.x, normal.y, normal.z);
                }
            }
        }
    }
    return { positions, normals };
}

test('only accepts complete flat outward box faces', () => {
    const { positions, normals } = makeBoxAttributes();
    expect(getNeuralReceiverBox(bounds, positions, normals)).toEqual(bounds);
    expect(getNeuralReceiverBox(bounds, positions.slice(3), normals.slice(3))).toBeNull();

    const rounded = normals.slice();
    rounded[0] = -Math.SQRT1_2;
    rounded[1] = Math.SQRT1_2;
    expect(getNeuralReceiverBox(bounds, positions, rounded)).toBeNull();

    const irregular = positions.slice();
    irregular[0] += 0.25;
    expect(getNeuralReceiverBox(bounds, irregular, normals)).toBeNull();
    expect(getNeuralReceiverBox(bounds, positions, normals.map((value) => -value))).toBeNull();
});

test('biases each physical face outward under unequal scaling, shear and mirroring', () => {
    const world = new Mat4(-2, 0.3, 0.2, 0, 0.6, 1.4, -0.2, 0, 0.3, 0.5, 2, 0, 8, -3, 5, 1);
    const { projection, points } = makeNeuralBoxSamples(bounds, world)!;
    expect(points).toHaveLength(6);
    for (const [axis, key] of axes.entries()) {
        for (const [side, sign] of [-1, 1].entries()) {
            const local = bounds.center.clone();
            local[key] += sign * bounds.halfExtents[key];
            const worldFace = Vec3.transformMat4(new Vec3(), local, world);
            const bias = Vec3.subtract(new Vec3(), points[axis * 2 + side], worldFace);
            expect(bias.length()).toBeCloseTo(0.035);
            for (const [projectionAxis, projectionKey] of axes.entries()) {
                const offset = projectionAxis * 4;
                const row = new Vec3(projection[offset], projection[offset + 1], projection[offset + 2]);
                const normalizedFace = Vec3.dot(row, worldFace) + projection[offset + 3];
                expect(normalizedFace).toBeCloseTo(projectionAxis === axis ? side : 0.5);
                if (projectionAxis === axis) expect(Vec3.dot(row, bias) * sign).toBeGreaterThan(0);
                else {
                    const tangent = new Vec3();
                    tangent[projectionKey] = 1;
                    Vec3.transformMat4Normal(tangent, tangent, world);
                    expect(Vec3.dot(tangent, bias)).toBeCloseTo(0);
                }
            }
        }
    }
    expect(makeNeuralBoxSamples(bounds, Mat4.fromScaling(new Mat4(), new Vec3(1, 0, 1)))).toBeNull();
});
