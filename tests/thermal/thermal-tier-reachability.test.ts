import { director } from '../../cocos/game/director';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/auto/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/auto/actions/scale-action';
import type { ThermalTier } from '../../cocos/thermal/core/types';

/**
 * 阶梯值 vs 杠杆档位梯度：
 * 阶梯声明"这一档降到 0.85"，但杠杆只认识 1.00 / 0.70 时会发生什么。
 */
describe('Thermal · 阶梯值可达性', () => {
    beforeEach(() => {
        jest.spyOn(director, 'on').mockImplementation((t: any, cb: any) => cb);
        jest.spyOn(director, 'off').mockImplementation((t: any, cb: any) => cb);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    const build = (scaleTiers: number[]) => {
        let fps = 60;
        let scale = 1;
        const fr = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
        const sa = new ScaleAction(0.7, scaleTiers, () => scale, (v: number) => { scale = v; });
        const sampler = {
            start: () => { /* noop */ }, stop: () => { /* noop */ }, reset: jest.fn(),
            getAverageFrameTimeMs: () => 20, getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE' as const, setThreshold: jest.fn(), setRecoverThreshold: jest.fn(),
            setRecoverWindowSeconds: jest.fn(), setCooldownSeconds: jest.fn(), reset: jest.fn(),
        };
        const c = new ThermalController(
            { warmupSeconds: 0 }, sampler as any, strategy as any,
            fr as any, sa as any, () => fps, () => 0,
        );
        return { c, read: () => ({ fps, scale }) };
    };

    const LADDER = (): ThermalTier[] => [{ scale: 0.85 }, { frameRate: 30, scale: 0.70 }];

    test('可达时：落点精确等于声明值，不告警', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build([0.85, 0.7]);
        c.enable();
        c.setDowngradeLadder(LADDER(), { base: { frameRate: 60, scale: 1.0 } });
        expect(c.stepDown()).toBe(true);
        expect(c.getTier()).toBe(1);
        expect(read().scale).toBeCloseTo(0.85, 6);
        expect(warn.mock.calls.map((a) => String(a[0])).filter((m) => m.indexOf('unreachable') >= 0)).toHaveLength(0);
        c.disable();
    });

    test('不可达时：仍然降档成功，停在最近一档，并告警一次', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build([1.0, 0.7]);
        c.enable();
        c.setDowngradeLadder(LADDER(), { base: { frameRate: 60, scale: 1.0 } });

        expect(c.stepDown()).toBe(true);            // 关键：不再返回 false
        expect(c.getTier()).toBe(1);
        expect(read().scale).toBeCloseTo(0.7, 6);   // 停在最近的一档，而不是回到 1.0

        // 应用时告警一次
        const applyWarn = warn.mock.calls.map((a) => String(a[0])).filter((m) => m.indexOf('unreachable') >= 0);
        expect(applyWarn).toHaveLength(1);
        c.disable();
    });

    test('不可达时不会来回震荡：渲染参数只被改一次', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build([1.0, 0.7]);
        c.enable();
        c.setDowngradeLadder(LADDER(), { base: { frameRate: 60, scale: 1.0 } });
        const seen: number[] = [];
        const sa: any = (c as any)._scaleAction;
        const origStepDown = sa.stepDown.bind(sa);
        const origStepUp = sa.stepUp.bind(sa);
        sa.stepDown = () => { const ok = origStepDown(); seen.push(read().scale); return ok; };
        sa.stepUp = () => { const ok = origStepUp(); seen.push(read().scale); return ok; };

        c.stepDown();

        // 允许 1 次向下（1.0 → 0.7），不允许再来回跳
        expect(seen.length).toBeLessThanOrEqual(1);
        expect(read().scale).toBeCloseTo(0.7, 6);
        c.disable();
    });

    test('不可达告警按「档位 + 字段」去重：重复降档不再刷屏', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build([1.0, 0.7]);
        c.enable();
        c.setDowngradeLadder(LADDER(), { base: { frameRate: 60, scale: 1.0 } });
        c.stepDown();
        c.restore();
        c.stepDown();
        const applyWarn = warn.mock.calls.map((a) => String(a[0])).filter((m) => m.indexOf('unreachable') >= 0);
        expect(applyWarn).toHaveLength(1);
        c.disable();
    });
});
