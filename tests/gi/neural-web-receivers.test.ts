import { BufferAsset } from '../../cocos/asset/assets/buffer-asset';
import { prepareReceiverVisibility } from '../../cocos/gi/light-probe/receivers/receiver-visibility';
import { Vec3 } from '../../cocos/core';

test('synchronous receivers skip table transfer and keep testing the actual triangle', async () => {
    const asset = new BufferAsset();
    const available = jest.spyOn(asset, 'validate').mockReturnValue(true);
    const client = { decodeReceiverVisibilityCache: jest.fn() };
    const occluders = {
        bounds: new Float32Array([-1, -1, 3, 1, 1, 3]),
        links: new Int32Array([0, 1, -1, -1]),
        triangles: new Float32Array([-1, -1, 3, 2, 0, 0, 1, 2, 0]),
        surfaceBias: 0.001,
    };
    const query = await prepareReceiverVisibility([new Vec3()], { occluders }, client, asset, () => true);
    expect(available).not.toHaveBeenCalled();
    expect(client.decodeReceiverVisibilityCache).not.toHaveBeenCalled();
    expect(query!(0, new Vec3(0, 0, 2))).toBe(true);
    expect(query!(0, new Vec3(0, 0, 6))).toBe(false);
    asset.destroy();
});
