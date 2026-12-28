import { SpriteFrame } from '../../cocos/2d';
import { MeshRenderData } from '../../cocos/2d/renderer/render-data';
import { CCObject } from '../../cocos/core/data/object';
import { ParticleSystem2D } from '../../cocos/particle-2d';
import { Node, Vec2 } from '../../exports/base';

test('粒子死亡、数量回升和重新播放时复用四边形索引，只补写超出峰值的部分', () => {
    const node = new Node();
    const system = node.addComponent(ParticleSystem2D);
    system.emissionRate = 0;
    system.__preload();
    const simulator = system._simulator;
    const data = simulator.renderData!;
    const indices = data.iData;
    let writes = 0;
    // 统计实际写入次数，避免重复写入相同数值时漏检。
    data.iData = new Proxy(indices, {
        get: (target, key): unknown => Reflect.get(target, key),
        set (target, key, value): boolean {
            ++writes;
            return Reflect.set(target, key, value);
        },
    });
    const frame = new SpriteFrame();
    try {
        simulator.emitParticle(Vec2.ZERO);
        simulator.emitParticle(Vec2.ZERO);
        simulator.step(0);
        expect(writes).toBe(12);
        expect(Array.from(indices.subarray(0, 12))).toEqual([0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);

        simulator.step(0);
        simulator.particles[0].timeToLive = 0;
        simulator.step(0);
        expect(data.indexRange).toBe(6);
        // 粒子较少时刷新贴图，只应改变 UV 的有效范围。
        frame.uv = [0, 1, 1, 1, 0, 0, 1, 0];
        system._renderSpriteFrame = frame;
        simulator.updateUVs(true);
        expect(simulator.uvFilled).toBe(1);
        simulator.step(0);
        simulator.emitParticle(Vec2.ZERO);
        simulator.step(0);
        expect(data.indexRange).toBe(12);
        expect(simulator.uvFilled).toBe(2);
        expect(writes).toBe(12);

        system.resetSystem();
        simulator.step(0);
        expect(data.indexRange).toBe(0);
        for (let i = 0; i < 3; ++i) simulator.emitParticle(Vec2.ZERO);
        simulator.step(0);
        expect(data.indexRange).toBe(18);
        expect(writes).toBe(18);
        expect(Array.from(indices.subarray(12, 18))).toEqual([8, 9, 10, 9, 11, 10]);

        system.destroyRenderData();
        expect(simulator.renderData).toBeNull();
        expect(simulator.uvFilled).toBe(0);
        system.__preload();
        simulator.emitParticle(Vec2.ZERO);
        simulator.step(0);
        expect(Array.from(simulator.renderData!.iData.subarray(0, 6))).toEqual([0, 1, 2, 1, 3, 2]);
    } finally {
        system.destroyRenderData();
        node.destroy();
        frame.destroy();
        CCObject._deferredDestroy();
    }
});

test('索引扩容时保留已填部分，清空或更换渲染数据后重新填充', () => {
    const simulator = new ParticleSystem2D()._simulator;
    const data = MeshRenderData.add();
    simulator.renderData = data;
    const capacity = data.iData.length / 6;
    simulator.requestData(capacity * 4, capacity * 6);
    const original = data.iData;
    // 标记旧索引，确保扩容复制后不会重新生成。
    original[0] = 0xffff;
    data.reset();
    simulator.requestData((capacity + 1) * 4, (capacity + 1) * 6);
    expect(data.iData).not.toBe(original);
    expect(data.iData[0]).toBe(0xffff);
    const vertex = capacity * 4;
    expect(Array.from(data.iData.subarray(capacity * 6, data.indexCount))).toEqual([
        vertex, vertex + 1, vertex + 2, vertex + 1, vertex + 3, vertex + 2,
    ]);
    data.reset();
    simulator.requestData(4, 6);
    expect(data.iData[0]).toBe(0xffff);

    data.clear();
    simulator.requestData(4, 6);
    expect(Array.from(data.iData.subarray(0, 6))).toEqual([0, 1, 2, 1, 3, 2]);
    simulator.renderData = MeshRenderData.add();
    simulator.requestData(4, 6);
    expect(Array.from(simulator.renderData.iData.subarray(0, 6))).toEqual([0, 1, 2, 1, 3, 2]);
});
