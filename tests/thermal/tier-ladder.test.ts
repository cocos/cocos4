import {
    clampTierValue,
    expandLadder,
    ladderFromAxes,
    resolveBase,
    validateLadder,
} from '../../cocos/thermal/core/tier-ladder';
import type { ThermalTier } from '../../cocos/thermal/core/types';

const BASE: ThermalTier = { frameRate: 60, scale: 1.0 };

describe('tier-ladder · expandLadder（§4.1 索引 / §4.2 缺省继承）', () => {
    test('索引 0 恒等于 base，其余按数组顺序', () => {
        const flat = expandLadder([{ scale: 0.85 }, { frameRate: 30 }], BASE);
        expect(flat).toEqual([
            { frameRate: 60, scale: 1 },
            { frameRate: 60, scale: 0.85 },
            { frameRate: 30, scale: 0.85 },
        ]);
    });

    test('缺省字段沿用上一档：增量写法与全量写法完全等价', () => {
        const incremental = expandLadder([{ scale: 0.85 }, { scale: 0.7 }, { frameRate: 30 }], BASE);
        const explicit = expandLadder([
            { scale: 0.85, frameRate: 60 },
            { scale: 0.7, frameRate: 60 },
            { scale: 0.7, frameRate: 30 },
        ], BASE);
        expect(incremental).toEqual(explicit);
        expect(incremental).toHaveLength(4);
    });

    test('NaN / Infinity 按未提供处理（沿用上一档），不污染表', () => {
        const flat = expandLadder([{ scale: NaN, frameRate: 30 }], BASE);
        expect(flat[1]).toEqual({ frameRate: 30, scale: 1 });
        expect(flat[1].scale).toBe(1);
    });

    test('空表 = 只有 base', () => {
        expect(expandLadder([], BASE)).toEqual([BASE]);
    });

    test('返回副本：改结果不会污染 base', () => {
        const flat = expandLadder([{ scale: 0.85 }], BASE);
        flat[0].scale = 0.1;
        expect(BASE.scale).toBe(1);
    });

    test('越界值被静默钳制', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const flat = expandLadder([{ scale: 5 }, { frameRate: 10 }], BASE);
        expect(flat[1].scale).toBe(1);
        expect(flat[2].frameRate).toBe(15);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });
});

describe('tier-ladder · validateLadder（§4.3② 单调性 / §4.5 设表校验）', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
        warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
    });

    afterEach(() => {
        warn.mockRestore();
    });

    test('空表 → 只有 base', () => {
        const flat = validateLadder([], BASE);
        expect(flat).toEqual([BASE]);
    });

    test('空对象档 → 保留（不再丢弃），也不告警', () => {
        const flat = validateLadder([{} as ThermalTier, { scale: 0.85 }], BASE);
        expect(flat).toHaveLength(3);
        expect(flat[1]).toEqual({ frameRate: 60, scale: 1 });   // 空档 = 全继承 base
        expect(warn).not.toHaveBeenCalled();
    });

    test('未知字段 → 忽略，阶梯结构仍可扩展', () => {
        const flat = validateLadder([
            { scale: 0.85, bloom: 1 } as unknown as ThermalTier,
            { scale: 0.7, shadow: 1 } as unknown as ThermalTier,
        ], BASE);
        expect(flat).toHaveLength(3);
        expect(flat[1]).toEqual({ frameRate: 60, scale: 0.85 });
        expect(flat[2]).toEqual({ frameRate: 60, scale: 0.7 });
        expect(warn).not.toHaveBeenCalled();
    });

    test('顺序写反 → 不改用户数据，该档原样保留', () => {
        const flat = validateLadder([{ scale: 0.7 }, { scale: 0.85 }, { frameRate: 30 }], BASE);
        expect(flat).toHaveLength(4);
        expect(flat.map((t) => t.scale)).toEqual([1, 0.7, 0.85, 0.85]);
        expect(flat[3].frameRate).toBe(30);
        expect(warn).not.toHaveBeenCalled();
    });

    test('相同档（没降任何一项）→ 保留', () => {
        const flat = validateLadder([{ scale: 0.85 }, { scale: 0.85 }], BASE);
        expect(flat).toHaveLength(3);
        expect(warn).not.toHaveBeenCalled();
    });

    test('超过 32 项 → warn 并截断（唯一会丢数据的路径，必告警）', () => {
        const many: ThermalTier[] = [];
        for (let i = 0; i < 40; i++) {
            many.push({ scale: 1 - (i + 1) * 0.01 });
        }
        const flat = validateLadder(many, BASE);
        expect(flat).toHaveLength(33); // base + 32
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('truncated'));
    });

    test('越界值按 §5.3 钳制（scale<0.3 → 0.3，frameRate<15 → 15）', () => {
        const flat = validateLadder([{ scale: 0.1, frameRate: 5 }], BASE);
        expect(flat[1]).toEqual({ frameRate: 15, scale: 0.3 });
    });

    test('非数字字段 → 按未提供处理（档位保留）', () => {
        const flat = validateLadder([{ scale: '0.85' as unknown as number }], BASE);
        expect(flat).toHaveLength(2);
        expect(flat[1]).toEqual({ frameRate: 60, scale: 1 });
    });

    test('只带 onApply 的业务档 → 保留，且不触发任何告警', () => {
        const f = jest.fn();
        const g = jest.fn();
        const flat = validateLadder([{ onApply: f }, { onApply: g }], { frameRate: 60 });
        expect(flat).toHaveLength(3);
        expect(flat[1].onApply).toBe(f);
        expect(flat[2].onApply).toBe(g);
        expect(warn).not.toHaveBeenCalled();
    });

    test('业务档与杠杆档可以混排（都不丢）', () => {
        const f = jest.fn();
        const flat = validateLadder([{ scale: 0.85 }, { onApply: f }, { frameRate: 30 }], BASE);
        expect(flat).toHaveLength(4);
        expect(flat[1].scale).toBe(0.85);
        expect(flat[2].onApply).toBe(f);
        expect(flat[2].scale).toBe(0.85);   // 业务档继承上一档的 scale
        expect(flat[3].frameRate).toBe(30);
    });

    test('已移除的 business 字段 → 忽略，档位保留', () => {
        const flat = validateLadder([{ business: true } as unknown as ThermalTier], { frameRate: 60 });
        expect(flat).toHaveLength(2);
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('tier-ladder · ladderFromAxes（§8 两轴兼容展开）', () => {
    test('默认 frameRate-first：60/1.00 → 30/1.00 → 30/0.85 → 30/0.70', () => {
        const flat = ladderFromAxes({ scale: [1.0, 0.85, 0.7], frameRate: [60, 30] }, BASE);
        expect(flat).toEqual([
            { frameRate: 60, scale: 1 },
            { frameRate: 30, scale: 1 },
            { frameRate: 30, scale: 0.85 },
            { frameRate: 30, scale: 0.7 },
        ]);
    });

    test('地板档必须成为阶梯的一档（minScale=0.6：杠杆走得到 0.60，阶梯也要有）', () => {
        const flat = ladderFromAxes({ scale: [1.0, 0.85, 0.7, 0.6], frameRate: [60, 30] }, BASE);
        expect(flat.map((t) => t.scale)).toEqual([1, 1, 0.85, 0.7, 0.6]);
        expect(flat[3].scale).toBe(0.7);
        expect(flat).toHaveLength(5);
    });

    test('优于 / 等于 base 的档被过滤（不会出现"升档"台阶）', () => {
        const flat = ladderFromAxes({ scale: [1.0, 0.85], frameRate: [120, 60, 30] }, BASE);
        expect(flat.map((t) => t.frameRate)).toEqual([60, 30, 30]);
        expect(flat.map((t) => t.scale)).toEqual([1, 1, 0.85]);
    });

    test('空两轴 = 只有 base', () => {
        expect(ladderFromAxes({}, BASE)).toEqual([BASE]);
    });
});


describe('tier-ladder · resolveBase / clampTierValue（§3.2 / §5.3）', () => {
    const snapshot = (): ThermalTier => ({ frameRate: 60, scale: 1 });

    test('不传 base = 运行时快照', () => {
        expect(resolveBase(undefined, snapshot)).toEqual({ frameRate: 60, scale: 1 });
    });

    test('显式 base 逐字段优先，缺省字段沿用快照', () => {
        expect(resolveBase({ base: { scale: 0.9 } }, snapshot)).toEqual({ frameRate: 60, scale: 0.9 });
        expect(resolveBase({ base: { frameRate: 30 } }, snapshot)).toEqual({ frameRate: 30, scale: 1 });
    });

    test('显式 base 的越界值同样被钳制（否则索引 0 会是超采样）', () => {
        expect(resolveBase({ base: { scale: 5 } }, snapshot).scale).toBe(1);
        expect(resolveBase({ base: { frameRate: 5 } }, snapshot).frameRate).toBe(15);
    });

    test('非数字 base 值按未提供处理（沿用快照）', () => {
        expect(resolveBase({ base: { scale: NaN, frameRate: Infinity } }, snapshot)).toEqual({ frameRate: 60, scale: 1 });
    });

    test('clampTierValue：NaN / Infinity 视为未提供；越界静默钳制', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        expect(clampTierValue('scale', NaN)).toBeUndefined();
        expect(clampTierValue('scale', Infinity)).toBeUndefined();
        expect(clampTierValue('scale', 5)).toBe(1);
        expect(clampTierValue('frameRate', 5)).toBe(15);
        expect(clampTierValue('scale', 9)).toBe(1);
        expect(clampTierValue('frameRate', 1)).toBe(15);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });
});
