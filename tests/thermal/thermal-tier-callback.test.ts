import { director, DirectorEvent } from '../../cocos/game/director';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import { expandLadder, validateLadder } from '../../cocos/thermal/core/tier-ladder';
import type { ThermalConfig, ThermalTier, ThermalTierApplyContext } from '../../cocos/thermal/core/types';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

describe('Thermal · 档位回调 onApply', () => {
    let listeners: Listener[];

    beforeEach(() => {
        listeners = [];
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
            expect(type).toBe(DirectorEvent.AFTER_UPDATE);
            listeners.push({ cb, thisArg });
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation((type: string | number, cb?: () => void, thisArg?: unknown) => {
            expect(type).toBe(DirectorEvent.AFTER_UPDATE);
            if (cb) {
                const idx = listeners.findIndex((l) => l.cb === cb && l.thisArg === thisArg);
                if (idx >= 0) {
                    listeners.splice(idx, 1);
                }
            }
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    /** 帧末：setTier 的目标档在这里应用 */
    const fire = (): void => {
        for (const { cb, thisArg } of listeners.slice()) {
            cb.call(thisArg);
        }
    };

    const build = (config: ThermalConfig = {}) => {
        let fps = 60;
        let scale = 1;
        const frameRateAction = new FrameRateAction(
            config.minFrameRate ?? 30, [60, 30], () => fps, (v: number) => { fps = v; },
        );
        const scaleAction = new ScaleAction(
            config.minScale ?? 0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; },
        );
        const sampler = {
            start: () => { /* noop */ },
            stop: () => { /* noop */ },
            reset: jest.fn(),
            getAverageFrameTimeMs: () => 20,
            getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE' as const,
            setThreshold: jest.fn(),
            setRecoverThreshold: jest.fn(),
            setRecoverWindowSeconds: jest.fn(),
            setCooldownSeconds: jest.fn(),
            reset: jest.fn(),
        };
        const controller = new ThermalController(
            { warmupSeconds: 0, ...config },
            sampler, strategy, frameRateAction, scaleAction, () => fps, () => 0,
        );
        return { controller };
    };

    /**
     * 用户数组是「base 之后的档」，索引 1 起（索引 0 恒等于 base）。
     * 所以这里给 2 个用户档 + 1 个带回调的 base，一共 3 档（0 / 1 / 2）。
     */
    const makeLadder = () => {
        const calls: Array<{ tier: number; ctx: ThermalTierApplyContext }> = [];
        const base: ThermalTier = {
            frameRate: 60, scale: 1.00, onApply: (ctx) => { calls.push({ tier: 0, ctx }); },
        };
        const tiers: ThermalTier[] = [
            { scale: 0.85, onApply: (ctx) => { calls.push({ tier: 1, ctx }); } },
            { frameRate: 30, scale: 0.70, onApply: (ctx) => { calls.push({ tier: 2, ctx }); } },
        ];
        return { tiers, base, calls };
    };

    test('手动降档：onApply 收到 index / previous / reason=manual', () => {
        const { tiers, base, calls } = makeLadder();
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder(tiers, { base });
        calls.length = 0;

        expect(controller.stepDown()).toBe(true);

        expect(calls).toHaveLength(1);
        expect(calls[0].tier).toBe(1);
        expect(calls[0].ctx.index).toBe(1);
        expect(calls[0].ctx.previous).toBe(0);
        expect(calls[0].ctx.reason).toBe('manual');
        // 引擎字段已经应用完才回调
        expect(calls[0].ctx.tier.scale).toBe(0.85);
        controller.disable();
    });

    test('继续降档：previous 跟着走（1 → 2）', () => {
        const { tiers, base, calls } = makeLadder();
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder(tiers, { base });
        calls.length = 0;

        controller.stepDown();
        controller.stepDown();

        expect(calls.map((c) => c.tier)).toEqual([1, 2]);
        expect(calls[1].ctx.previous).toBe(1);
        controller.disable();
    });

    test('restore()：回到 base，reason=restore 且 previous 是原档位', () => {
        const { tiers, base, calls } = makeLadder();
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder(tiers, { base });
        controller.stepDown();
        controller.stepDown();
        calls.length = 0;

        controller.restore();

        expect(calls).toHaveLength(1);
        expect(calls[0].tier).toBe(0);
        expect(calls[0].ctx.index).toBe(0);
        expect(calls[0].ctx.previous).toBe(2);
        expect(calls[0].ctx.reason).toBe('restore');
        controller.disable();
    });

    test('回调抛异常不影响状态机：降档照样成功，异常不向外冒', () => {
        const tiers: ThermalTier[] = [
            { frameRate: 60, scale: 1.00 },
            { scale: 0.85, onApply: () => { throw new Error('boom'); } },
            { frameRate: 30, scale: 0.70 },
        ];
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder(tiers, { base: { frameRate: 60, scale: 1 } });

        expect(() => controller.stepDown()).not.toThrow();
        expect(controller.getTier()).toBe(1);
        // 还能继续降：状态机没有被卡住
        expect(controller.stepDown()).toBe(true);
        expect(controller.getTier()).toBe(2);
        controller.disable();
    });

    test('没有 onApply 的档位不会报错', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder(
            [{ frameRate: 60, scale: 1 }, { scale: 0.85 }, { frameRate: 30, scale: 0.7 }],
            { base: { frameRate: 60, scale: 1 } },
        );
        expect(() => controller.stepDown()).not.toThrow();
    });

    test('validateLadder 不会把 onApply 当成未知字段丢掉', () => {
        const fn = jest.fn();
        const flat = validateLadder(
            [{ scale: 0.85, onApply: fn } as ThermalTier],
            { frameRate: 60, scale: 1 },
        );
        expect(flat[1].onApply).toBe(fn);
    });

    test('expandLadder 不继承回调：只有本档自己写的那一档才有', () => {
        const onApply = jest.fn();
        const flat = expandLadder(
            [{ scale: 0.85, onApply }, { frameRate: 30 }] as ThermalTier[],
            { frameRate: 60, scale: 1 },
        );
        expect(flat[1].onApply).toBe(onApply);
        expect(flat[2].onApply).toBeUndefined();   // 不继承第 1 档的
        expect(flat[0].onApply).toBeUndefined();
    });

    test('onApply 写了但不是函数：按未提供处理，不崩', () => {
        const flat = validateLadder(
            [{ scale: 0.85, onApply: 'nope' } as unknown as ThermalTier],
            { frameRate: 60, scale: 1 },
        );
        expect(flat[1].onApply).toBeUndefined();
        expect(flat[1].scale).toBe(0.85);
    });
});
