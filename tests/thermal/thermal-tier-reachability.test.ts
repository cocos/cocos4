import { director } from '../../cocos/game/director';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import type { ThermalTier } from '../../cocos/thermal/core/types';

/** 设表期可达性告警（"not an executable level"）的文案列表。 */
const setWarns = (warn: jest.SpyInstance): string[] => warn.mock.calls
    .map((a) => String(a[0]))
    .filter((m) => m.indexOf('not an executable level') >= 0);

/**
 * 阶梯值 vs 杠杆档位表：
 * 一张表（setDowngradeLadder 会把阶梯声明的取值同步进杠杆档位表）之后，声明值默认就是可执行值；
 * 只剩"低于地板"这类一张表也救不了的残余不可达。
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

    test('杠杆表里没有 0.85 时，设表会把它变成真档位（一张表）', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build([1.0, 0.7]);
        c.enable();
        c.setDowngradeLadder(LADDER(), { base: { frameRate: 60, scale: 1.0 } });

        // 关键：0.85 现在真的在杠杆档位表里，落点精确，不退到 0.7
        expect(c.stepDown()).toBe(true);
        expect(c.getTier()).toBe(1);
        expect(read().scale).toBeCloseTo(0.85, 6);
        c.disable();
    });

    test('低于地板的档位：设表期就告警，而不是等降档跑到一半', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build([0.85, 0.7]);
        c.enable();
        c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });

        const setWarn = warn.mock.calls.map((a) => String(a[0])).filter((m) => m.indexOf('not an executable level') >= 0);
        expect(setWarn.length).toBeGreaterThanOrEqual(1);
        c.disable();
    });

    test('仍不可达时：照常降档、告警一次、不来回震荡', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build([0.85, 0.7]);
        c.enable();
        c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });

        expect(c.stepDown()).toBe(true);
        expect(read().scale).toBeCloseTo(0.7, 6);   // 停在地板

        const applyWarn = (): string[] => warn.mock.calls
            .map((a) => String(a[0]))
            .filter((m) => m.indexOf('unreachable') >= 0);
        expect(applyWarn()).toHaveLength(1);

        // 回到 base 再降一次：按「档位 + 字段」去重，不刷屏
        c.restore();
        c.stepDown();
        expect(applyWarn()).toHaveLength(1);
        c.disable();
    });

    test('换表后同一索引上的新不可达值仍然告警（不能吞）', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build([0.85, 0.7]);
        c.enable();
        const setWarn = (): string[] => warn.mock.calls
            .map((a) => String(a[0]))
            .filter((m) => m.indexOf('not an executable level') >= 0);

        c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(setWarn()).toHaveLength(1);

        // 用户"改表"了，但 0.4 同样低于地板：索引相同、取值不同，必须再告警一次
        c.setDowngradeLadder([{ scale: 0.4 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(setWarn()).toHaveLength(2);
        expect(String(warn.mock.calls[warn.mock.calls.length - 1][0])).toContain('scale=0.4');
        c.disable();
    });

    test('同一张表重复设 20 次：设表期告警只出一次', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build([0.85, 0.7]);
        c.enable();
        for (let i = 0; i < 20; i++) {
            c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });
        }
        expect(setWarns(warn)).toHaveLength(1);
        c.disable();
    });

    test('同一张表上 setBase() 连调 10 次：不重复告警', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build([0.85, 0.7]);
        c.enable();
        c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(setWarns(warn)).toHaveLength(1);
        for (let i = 0; i < 10; i++) { c.setBase(); }
        expect(setWarns(warn)).toHaveLength(1);
        c.disable();
    });

    test('换表后的新不可达值再告警，文案带新值', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build([0.85, 0.7]);
        c.enable();
        c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(setWarns(warn)).toHaveLength(1);

        c.setDowngradeLadder([{ scale: 0.4 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(setWarns(warn)).toHaveLength(2);
        expect(setWarns(warn)[1]).toContain('scale=0.4');
        c.disable();
    });
});
