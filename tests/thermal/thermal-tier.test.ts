import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { ThermalController as CoreThermalController } from '../../cocos/thermal/core/thermal-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import { TierAction } from '../../cocos/thermal/core/actions/tier-action';
import type { ThermalConfig, ThermalTier } from '../../cocos/thermal/core/types';

const makeSampler = (): any => ({
    start: () => { /* noop */ },
    stop: () => { /* noop */ },
    reset: jest.fn(),
    getAverageFrameTimeMs: () => 20,
    getSampleCount: () => 100,
});

const makeStrategy = (): any => ({
    update: () => 'NONE',
    setThreshold: () => { /* noop */ },
    setRecoverThreshold: () => { /* noop */ },
    setRecoverWindowSeconds: () => { /* noop */ },
    setCooldownSeconds: () => { /* noop */ },
    reset: () => { /* noop */ },
});

/**
 * 用真实的两轴动作搭一个控制器（enable() 之前，动作的当前值就是原始值 = base）。
 * 注意 minFrameRate / minScale 同时喂给动作和 config —— 门面（thermal.ts）真实链路就是这么做的：
 * 校验后的地板写回 config，控制器据此生成阶梯。
 */
const build = (config: ThermalConfig = {}) => {
    let fps = 60;
    let scale = 1;
    const frameRateAction = new FrameRateAction(
        config.minFrameRate ?? 30, [60, 30], () => fps, (v: number) => { fps = v; },
    );
    const scaleAction = new ScaleAction(
        config.minScale ?? 0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; },
    );
    const controller = new ThermalController(
        { warmupSeconds: 0, ...config },
        makeSampler(), makeStrategy(), frameRateAction, scaleAction, () => fps, () => 0,
    );
    return { controller, read: () => ({ fps, scale }) };
};

const scales = (ladder: ThermalTier[]): Array<number | undefined> => ladder.map((t) => t.scale);
const frameRates = (ladder: ThermalTier[]): Array<number | undefined> => ladder.map((t) => t.frameRate);


// 业务档位（business: true）的回归用例：只改业务负载、不动杠杆，因此相邻档位的
// frameRate/scale 完全相同。此时"从杠杆反推档位"必然多解 —— 必须保留当前索引，
// 否则 getTier() 会一路取到最深一档（表现为 enable 完就显示"已降到最低"）。
describe('thermal-controller · 业务档位的档位反查', () => {
    test('杠杆值全相同时，getTier() 保持当前索引而不是推成最深一档', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder(
            [
                { business: true as const, onApply: () => { /* noop */ } },
                { business: true as const, onApply: () => { /* noop */ } },
            ],
            { base: { frameRate: 60, scale: 1 } },
        );
        expect(controller.getDowngradeLadder()).toHaveLength(3);
        expect(controller.getTier()).toBe(0);
    });
});

describe('thermal-controller · 内部表示换成 base + 阶梯', () => {
    test('默认两轴：阶梯 = base + §8 楼梯展开，索引 0 就是 base', () => {
        const { controller, read } = build();
        expect(controller.getDowngradeLadder()).toEqual([
            { frameRate: 60, scale: 1 },
            { frameRate: 30, scale: 1 },
            { frameRate: 30, scale: 0.85 },
            { frameRate: 30, scale: 0.7 },
        ]);
        expect(controller.getTier()).toBe(0);
        expect(read()).toEqual({ fps: 60, scale: 1 });

        // 没有 executor（core-only）：现在也会真的应用档位字段，不再有 "thermal-auto is not enabled" 告警。
        const applied = jest.fn();
        let coreFps = 60;
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const coreOnly = new CoreThermalController(
            { warmupSeconds: 0 },
            makeSampler(), makeStrategy(),
            new FrameRateAction(30, [60, 30], () => coreFps, (v: number) => { coreFps = v; }),
            undefined, () => 60, () => 0,
        );
        coreOnly.setDowngradeLadder([{ frameRate: 30, onApply: applied }], { base: { frameRate: 60 } });
        coreOnly.enable();
        expect(coreOnly.setTier(1)).toBe(true);
        (coreOnly as any)._flushPendingTier();
        expect(coreFps).toBe(30);
        expect(applied).toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('thermal-auto is not enabled'));
        warn.mockRestore();
    });

    test('降档确实由阶梯驱动（applyTier 被调用），且落到同一档位', () => {
        const spy = jest.spyOn(TierAction.prototype, 'applyTier');
        const { controller, read } = build();
        controller.enable();
        try {
            expect(controller.stepDown()).toBe(true);
            expect(spy).toHaveBeenCalled();
            expect(read()).toEqual({ fps: 30, scale: 1 });
            expect(controller.getTier()).toBe(1);
        } finally {
            spy.mockRestore();
        }
    });

    test('地板档必须出现在阶梯里：minScale=0.6 时是 4 级分辨率而不是 3 级', () => {
        const { controller } = build({ minScale: 0.6 });
        const ladder = controller.getDowngradeLadder();
        expect(scales(ladder)).toEqual([1, 1, 0.85, 0.7, 0.6]);
        expect(ladder[4].scale).toBe(0.6); // 索引 4 = 地板，不再越界
        expect(ladder).toHaveLength(5);
    });

    test('minScale=0.6 时降到地板：索引与阶梯对齐（不会因为索引 ≥ 长度而掉回旧路径）', () => {
        const { controller, read } = build({ minScale: 0.6 });
        controller.enable();
        expect(controller.stepDown()).toBe(true); // frameRate 60 -> 30
        expect(controller.stepDown()).toBe(true); // scale 1.0 -> 0.85
        expect(controller.stepDown()).toBe(true); // 0.85 -> 0.70
        expect(controller.stepDown()).toBe(true); // 0.70 -> 0.60（地板档）
        expect(read().scale).toBe(0.6);
        expect(controller.getTier()).toBe(4);
        expect(controller.getTier()).toBe(controller.getDowngradeLadder().length - 1);
    });

    test('钉住帧率（minFrameRate ≥ 天花板）：阶梯里不该出现降不动的帧率档', () => {
        const { controller } = build({ minFrameRate: 60 });
        const ladder = controller.getDowngradeLadder();
        expect(frameRates(ladder).every((v) => v === 60)).toBe(true);
        expect(frameRates(ladder)).not.toContain(30);
    });

    test('帧率地板也必须是阶梯的一档：minFrameRate=15 时 15fps 出现在表里', () => {
        const { controller, read } = build({ minFrameRate: 15 });
        controller.enable();
        const ladder = controller.getDowngradeLadder();
        expect(frameRates(ladder)).toEqual([60, 30, 15, 15, 15]);
        expect(ladder).toHaveLength(5);
        for (let i = 0; i < ladder.length - 1; i++) {
            expect(controller.stepDown()).toBe(true);
        }
        expect(read().fps).toBe(15);
        expect(controller.getTier()).toBe(ladder.length - 1);
    });

    test('restore() 回 base：索引 0、值回到基准', () => {
        const { controller, read } = build();
        controller.enable();
        controller.stepDown();
        controller.stepDown();
        expect(controller.getTier()).toBe(2);
        controller.restore();
        expect(controller.getTier()).toBe(0);
        expect(read()).toEqual({ fps: 60, scale: 1 });
    });

    test('外部直改杠杆（DRS）后索引按真实状态校正，降档仍只降一格', () => {
        const { controller, read } = build();
        controller.enable();
        controller.stepDown();
        controller.stepDown();
        expect(controller.getTier()).toBe(2);
        controller.setScaleEnabled(false); // 杠杆被禁用 → scale 被还原
        expect(controller.getTier()).toBe(1);
        // 下一档只动 scale，但 scale 已被禁用：阶梯不能跳过它，直接返回 false。
        expect(controller.stepDown()).toBe(false);
        expect(read()).toEqual({ fps: 30, scale: 1 });
    });

    test('setScaleTiers 换表：阶梯按新表重建，索引按当前帧率校正', () => {
        const { controller } = build();
        controller.enable();
        controller.stepDown();
        controller.setScaleTiers([0.9, 0.8, 0.7]);
        expect(scales(controller.getDowngradeLadder())).toEqual([1, 1, 0.9, 0.8, 0.7]);
        expect(controller.getTier()).toBe(1);
    });

});
