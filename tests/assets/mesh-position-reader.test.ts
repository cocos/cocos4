import { Mesh } from '../../cocos/3d/assets/mesh';
import { createMeshPositionReader, getMeshPositionLayout } from '../../cocos/3d/assets/mesh-position-reader';
import { sys, Vec3 } from '../../cocos/core';
import { Attribute, AttributeName, Format, PrimitiveMode } from '../../cocos/gfx';

test.each([false, true])('read positions directly from a second interleaved stream (unaligned %s)', (unaligned) => {
    const mesh = new Mesh();
    const prefix = unaligned ? 1 : 4;
    const stride = prefix + 16;
    const data = new Uint8Array(8 + 2 * stride);
    const primitive = { primitiveMode: PrimitiveMode.LINE_LIST, vertexBundelIndices: [0, 1] };
    mesh.reset({
        data,
        struct: {
            vertexBundles: [{
                view: { offset: 0, length: 8, count: 2, stride: 4 },
                attributes: [new Attribute(AttributeName.ATTR_COLOR, Format.RGBA8)],
            }, {
                view: { offset: 8, length: stride * 2, count: 2, stride },
                attributes: [
                    new Attribute(AttributeName.ATTR_TEX_COORD, unaligned ? Format.R8UI : Format.RGBA8),
                    new Attribute(AttributeName.ATTR_POSITION, Format.RGBA32F),
                ],
            }],
            primitives: [primitive],
        },
    });
    try {
        expect(getMeshPositionLayout(mesh, { ...primitive, vertexBundelIndices: [0] })).toBeNull();
        const layout = getMeshPositionLayout(mesh, primitive)!;
        expect(layout.count).toBe(2);
        const read = createMeshPositionReader(data.buffer, layout);
        const position = new Vec3();
        const bytes = new DataView(data.buffer);
        // Change the data after creating the reader to ensure no full-attribute copy was made.
        for (const [i, component] of [1.25, 2.5, 3.75, 4].entries()) {
            bytes.setFloat32(8 + prefix + stride + i * 4, component, sys.isLittleEndian);
        }
        read(1, position);
        expect(position).toEqual(new Vec3(1.25, 2.5, 3.75));
        read(0, position);
        expect(position).toEqual(new Vec3());
    } finally {
        mesh.destroy();
    }
});
