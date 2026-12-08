import { director, DirectorEvent } from '../../cocos/game/director';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import { TierAction } from '../../cocos/thermal/core/actions/tier-action';
import type { ThermalActionEvent, ThermalConfig } from '../../cocos/thermal/core/types';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

describe('Thermal Step B · ① 阶梯是事实来源', () => {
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

    /** 帧末：控制器在这里统一应用 setTier 的目标档 */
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
        return {
            controller, strategy, sampler,
            read: () => ({ fps, scale }),
            setScale: (value: number): void => { scale = value; },
        };
    };

    test('阶梯驱动降档：stepDown() → getTier() === 1 且走 applyTier', () => {
        const { controller, read } = build();
        controller.enable();
        const spy = jest.spyOn(TierAction.prototype, 'applyTier');
        try {
            expect(controller.stepDown()).toBe(true);
            expect(spy).toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
        expect(controller.getTier()).toBe(1);
        expect(read()).toEqual({ fps: 30, scale: 1 });
        controller.disable();
    });

    test('多档连降：索引逐档递增，最终停在 ladder.length - 1，再降返回 false', () => {
        const { controller, read } = build();
        controller.enable();
        const last = controller.getDowngradeLadder().length - 1;
        const seen: number[] = [];
        while (controller.stepDown()) {
            seen.push(controller.getTier());
        }
        expect(seen).toEqual([1, 2, 3]);
        expect(seen.length).toBe(last);
        expect(controller.getTier()).toBe(last);
        expect(read()).toEqual({ fps: 30, scale: 0.7 });
        expect(controller.stepDown()).toBe(false);
        expect(controller.getTier()).toBe(last);
        controller.disable();
    });

    test('外部直改杠杆（DRS）单档漂移不校正（tolerance=1）', () => {
        const { controller, setScale } = build();
        controller.enable();
        controller.stepDown();
        controller.stepDown();
        expect(controller.getTier()).toBe(2);

        setScale(1.0);   // 绕过控制器直接改回 1.0（DRS / screen.resolutionScale）
        expect(controller.getTier()).toBe(2);
        controller.disable();
    });

    test('到底后 stepDown() 返回 false，索引不变', () => {
        const { controller } = build();
        controller.enable();
        const last = controller.getDowngradeLadder().length - 1;
        controller.setTier(last);
        fire();
        expect(controller.getTier()).toBe(last);
        expect(controller.stepDown()).toBe(false);
        expect(controller.getTier()).toBe(last);
        controller.disable();
    });

    test('不变量：restore() / setTier(0) 都回 base，索引 0', () => {
        const { controller, read } = build();
        controller.enable();
        controller.stepDown();
        controller.stepDown();
        expect(controller.getTier()).toBe(2);

        controller.restore();
        expect(controller.getTier()).toBe(0);
        expect(read()).toEqual({ fps: 60, scale: 1 });

        controller.stepDown();
        controller.setTier(0);
        fire();
        expect(controller.getTier()).toBe(0);
        expect(read()).toEqual({ fps: 60, scale: 1 });
        controller.disable();
    });

    test('不变量：手动连降不受冷却约束（cooldownSeconds=10 也立即生效）', () => {
        const { controller, read } = build({ cooldownSeconds: 10 });
        controller.enable();
        expect(controller.stepDown()).toBe(true);
        expect(controller.stepDown()).toBe(true);
        expect(read()).toEqual({ fps: 30, scale: 0.85 });
        expect(controller.getTier()).toBe(2);
        controller.disable();
    });

    test('显式数值 base：设表当下就落到杠杆（不再等下一次 apply）', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.7 }], { base: { scale: 0.85 } });
        expect(controller.getTier()).toBe(0);
        expect(controller.getBase()).toEqual({ frameRate: 60, scale: 0.85 });
        expect(read().scale).toBeCloseTo(0.85);
        controller.disable();
    });

    test('显式数值 base：restore() / disable() 回 base，而不是构造快照', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.7 }], { base: { scale: 0.85 } });
        expect(controller.stepDown()).toBe(true);
        expect(read().scale).toBeCloseTo(0.7);

        controller.restore();
        expect(controller.getTier()).toBe(0);
        expect(read().scale).toBeCloseTo(0.85);

        expect(controller.stepDown()).toBe(true);
        controller.disable();
        expect(read().scale).toBeCloseTo(0.85);
    });

    test('显式数值 base：索引已是 0 但杠杆被外部改走时，setTier(0) 会重新应用', () => {
        const { controller, read, setScale } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.7 }], { base: { scale: 0.85 } });
        expect(read().scale).toBeCloseTo(0.85);

        setScale(1.0);            // 外部 DRS / 手写 shadingScale 把画质改走
        expect(controller.getTier()).toBe(0);
        expect(controller.setTier(0)).toBe(true);
        fire();
        expect(read().scale).toBeCloseTo(0.85);
        controller.disable();
    });

    test('显式 base 自动进入杠杆梯度（一张表：不再落到 0.85）', () => {
        const { controller, read } = build();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            controller.enable();
            controller.setDowngradeLadder([{ scale: 0.7 }], { base: { scale: 0.9 } });
            // 0.9 现在也是杠杆档位，所以 base 精确落在 0.9
            expect(read().scale).toBeCloseTo(0.9);
            expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('unreachable'));
        } finally {
            warn.mockRestore();
        }
        controller.disable();
    });

    test('省略 base = 快照：设表与 restore 行为不变（回归）', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.7 }]);
        expect(read().scale).toBe(1);
        expect(controller.stepDown()).toBe(true);
        expect(read().scale).toBeCloseTo(0.7);
        controller.restore();
        expect(read().scale).toBe(1);
        controller.disable();
    });

    test('设表应用 base 后清空采样窗口：旧的高帧时间不会立刻触发降档', () => {
        let fps = 60;
        let avg = 30;
        let count = 100;
        const reset = jest.fn(() => { avg = 0; count = 0; });
        const sampler = {
            start: () => { /* noop */ },
            stop: () => { /* noop */ },
            reset,
            getAverageFrameTimeMs: () => avg,
            getSampleCount: () => count,
        };
        const strategy = {
            update: jest.fn(() => 'DOWN' as const),
            setThreshold: jest.fn(),
            setCooldownSeconds: jest.fn(),
            reset: jest.fn(),
        };
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
        const scaleAction = new ScaleAction(0.7, [0.85, 0.7], () => 1, () => { /* noop */ });
        const controller = new ThermalController(
            { warmupSeconds: 0, cooldownSeconds: 0 },
            sampler, strategy, frameRateAction, scaleAction, () => fps, () => 0,
        );
        controller.enable();
        reset.mockClear();

        controller.setDowngradeLadder([{ frameRate: 30 }], { base: { frameRate: 60 } });
        expect(reset).toHaveBeenCalledTimes(1);
        expect(avg).toBe(0);

        // 帧末评估：窗口已被清空，不能拿设表前的 30ms 旧样本立即降档
        controller.onAfterUpdate();
        expect(strategy.update).not.toHaveBeenCalled();
        expect(controller.getTier()).toBe(0);
        expect(fps).toBe(60);
        controller.disable();
    });

    test('未 enable 时设表不清采样窗口（采样器本来就没跑）', () => {
        const { controller, sampler } = build();
        controller.setDowngradeLadder([{ scale: 0.7 }]);
        expect(sampler.reset).not.toHaveBeenCalled();
    });
});

describe('Thermal Step B · ② 一档改多项（一字段一事件）', () => {
    let listeners: Listener[];

    beforeEach(() => {
        listeners = [];
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
            listeners.push({ cb, thisArg });
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation(() => { /* noop */ });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const fire = (): void => {
        for (const { cb, thisArg } of listeners.slice()) {
            cb.call(thisArg);
        }
    };

    const build = () => {
        let fps = 60;
        let scale = 1;
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
        const scaleAction = new ScaleAction(0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; });
        const sampler = {
            start: () => { /* noop */ }, stop: () => { /* noop */ }, reset: jest.fn(),
            getAverageFrameTimeMs: () => 20, getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE' as const, setThreshold: jest.fn(), setRecoverThreshold: jest.fn(),
            setRecoverWindowSeconds: jest.fn(), setCooldownSeconds: jest.fn(), reset: jest.fn(),
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 },
            sampler, strategy, frameRateAction, scaleAction, () => fps, () => 0,
        );
        return { controller, read: () => ({ fps, scale }) };
    };

    test('单档改两项：{ frameRate: 30, scale: 0.7 } 两个都应用', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30, scale: 0.7 }]);
        expect(controller.getDowngradeLadder()).toHaveLength(2);
        expect(controller.stepDown()).toBe(true);
        expect(read()).toEqual({ fps: 30, scale: 0.7 });
        expect(controller.getTier()).toBe(1);
        controller.disable();
    });

    test('发两条事件：onAction 每字段一条，lever 分别是 frameRate / scale', () => {
        const { controller } = build();
        controller.enable();
        const events: ThermalActionEvent[] = [];
        controller.onAction((event) => events.push(event));
        controller.setDowngradeLadder([{ frameRate: 30, scale: 0.7 }]);
        controller.stepDown();
        expect(events).toHaveLength(2);
        expect(events[0]).toMatchObject({ direction: 'DOWN', lever: 'frameRate', from: 60, to: 30 });
        expect(events[1]).toMatchObject({ direction: 'DOWN', lever: 'scale', from: 1, to: 0.7 });
        controller.disable();
    });

    test('部分不可达：enableScale=false 时同一档只动帧率，仍返回 true', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setScaleEnabled(false);
        controller.setDowngradeLadder([{ frameRate: 30, scale: 0.7 }]);
        expect(controller.stepDown()).toBe(true);
        expect(read()).toEqual({ fps: 30, scale: 1 });
        expect(controller.getTier()).toBe(1);
        controller.disable();
    });

    test('两项都不可达：两个杠杆都禁用 → 返回 false，索引不变', () => {
        const { controller } = build();
        controller.enable();
        controller.setScaleEnabled(false);
        controller.setFrameRateEnabled(false);
        controller.setDowngradeLadder([{ frameRate: 30, scale: 0.7 }]);
        expect(controller.stepDown()).toBe(false);
        expect(controller.getTier()).toBe(0);
        controller.disable();
    });

    test('setTier 跳两档时同样一字段一事件（不是每档一条）', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.85 }, { scale: 0.7 }, { frameRate: 30 }]);
        const events: ThermalActionEvent[] = [];
        controller.onAction((event) => events.push(event));
        controller.setTier(3);
        fire();
        expect(read()).toEqual({ fps: 30, scale: 0.7 });
        expect(events.map((e) => e.lever)).toEqual(['frameRate', 'scale']);
        expect(controller.getTier()).toBe(3);
        controller.disable();
    });
});

describe('Thermal Step B · ③ 对外 API + 自动模式禁用清单', () => {
    let listeners: Listener[];

    beforeEach(() => {
        listeners = [];
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
            listeners.push({ cb, thisArg });
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation(() => { /* noop */ });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const fire = (): void => {
        for (const { cb, thisArg } of listeners.slice()) {
            cb.call(thisArg);
        }
    };

    const build = () => {
        let fps = 60;
        let scale = 1;
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
        const scaleAction = new ScaleAction(0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; });
        const sampler = {
            start: () => { /* noop */ }, stop: () => { /* noop */ }, reset: jest.fn(),
            getAverageFrameTimeMs: () => 20, getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE' as const, setThreshold: jest.fn(), setRecoverThreshold: jest.fn(),
            setRecoverWindowSeconds: jest.fn(), setCooldownSeconds: jest.fn(), reset: jest.fn(),
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 },
            sampler, strategy, frameRateAction, scaleAction, () => fps, () => 0,
        );
        return { controller, read: () => ({ fps, scale }) };
    };

    test('设表后 getTier() 归 0（索引 0 恒等于 base）', () => {
        const { controller } = build();
        controller.enable();
        controller.stepDown();
        controller.stepDown();
        expect(controller.getTier()).toBe(2);
        // 显式 base：省略 base 时按 §3.2 是"设表那一刻的快照"，此处杠杆已降到 0.70，不利于断言
        controller.setDowngradeLadder([{ scale: 0.85 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(controller.getTier()).toBe(0);
        expect(controller.getDowngradeLadder()[0]).toEqual({ frameRate: 60, scale: 1 });
        controller.disable();
    });

    test('跳档：setTier(2) 帧末生效', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.85 }, { scale: 0.7 }, { frameRate: 30 }]);
        expect(controller.getTier()).toBe(0);
        expect(controller.setTier(2)).toBe(true);
        expect(controller.getTier()).toBe(0);   // 只记录，不立即应用
        fire();
        expect(controller.getTier()).toBe(2);
        expect(read()).toEqual({ fps: 60, scale: 0.7 });
        controller.disable();
    });

    test('同帧多次：最后一次说了算，applyTier 只调一次', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.85 }, { scale: 0.7 }, { frameRate: 30 }]);
        const spy = jest.spyOn(TierAction.prototype, 'applyTier');
        try {
            controller.setTier(1);
            controller.setTier(2);
            fire();
            expect(controller.getTier()).toBe(2);
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
        controller.disable();
    });

    test('同值跳过：已在 2 档再 setTier(2) 返回 true 且不 apply', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.85 }, { scale: 0.7 }, { frameRate: 30 }]);
        controller.setTier(2);
        fire();
        expect(controller.getTier()).toBe(2);
        const spy = jest.spyOn(TierAction.prototype, 'applyTier');
        try {
            expect(controller.setTier(2)).toBe(true);
            fire();
            expect(spy).not.toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
        controller.disable();
    });

    test('越界钳制（静默）：setTier(-100) → 0，setTier(99) → 末档', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.85 }, { scale: 0.7 }]);
        const last = controller.getDowngradeLadder().length - 1;

        expect(controller.setTier(-100)).toBe(true);
        fire();
        expect(controller.getTier()).toBe(0);
        expect(controller.setTier(99)).toBe(true);
        fire();
        expect(controller.getTier()).toBe(last);
        controller.disable();
    });

    test('自动模式禁用：setTier / stepDown / stepUp 都是 no-op + warn，不隐式切手动', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setAutoMode(true);
        expect(controller.isAutoMode()).toBe(true);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            expect(controller.setTier(2)).toBe(false);
            fire();
            expect(controller.getTier()).toBe(0);
            expect(controller.stepDown()).toBe(false);
            expect(controller.stepUp()).toBe(false);
            expect(read()).toEqual({ fps: 60, scale: 1 });
            expect(warn).toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
        // 不隐式切手动：模式仍然是自动
        expect(controller.isAutoMode()).toBe(true);
        controller.setAutoMode(false);
        expect(controller.stepDown()).toBe(true);
        controller.disable();
    });

    test('降档会清 _probeIsAuto；手动 stepUp 不会被当成自动试探', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30 }]);
        controller.stepDown();                                  // 0 -> 1
        expect((controller as any)._probeIsAuto).toBe(false);

        (controller as any)._probeIsAuto = true;
        controller.stepUp();                                    // 1 -> 0，手动升档成功
        expect((controller as any)._probeIsAuto).toBe(false);

        controller.stepDown();                                  // 0 -> 1
        (controller as any)._probeIsAuto = true;
        controller.stepDown();                                  // 已到底：仍走 _doStepDown，清标记
        expect((controller as any)._probeIsAuto).toBe(false);
        controller.disable();
    });

    test('旧配置被忽略：设表之后 setScaleTiers / setFrameRateTiers 不重建阶梯', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.85 }]);
        const before = controller.getDowngradeLadder();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            controller.setScaleTiers([0.5]);
            controller.setFrameRateTiers([30]);
            expect(controller.getDowngradeLadder()).toEqual(before);
            expect(warn).toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
        controller.disable();
    });

    test('onTierChange：setTier 生效后收到一次 (index, tier, applied)', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder([{ scale: 0.85 }, { scale: 0.7 }]);
        const cb = jest.fn();
        controller.onTierChange(cb);
        controller.setTier(1);
        fire();
        expect(cb).toHaveBeenCalledTimes(1);
        // 第三参是杠杆真实落点；可达档位上与声明值一致。
        expect(cb).toHaveBeenCalledWith(1, { frameRate: 60, scale: 0.85 }, { frameRate: 60, scale: 0.85 });
        controller.disable();
    });

    test('setBase 重新 apply 当前档（缺省字段从新 base 继承）', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30 }], { base: { frameRate: 60, scale: 1.0 } });
        controller.setTier(1);
        fire();
        expect(read()).toEqual({ fps: 30, scale: 1 });

        const spy = jest.spyOn(TierAction.prototype, 'applyTier');
        try {
            controller.setBase({ frameRate: 60, scale: 0.85 });
            expect(spy).toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
        expect(controller.getBase()).toEqual({ frameRate: 60, scale: 0.85 });
        // 阶梯第 1 档的 scale 现在从新 base 继承 = 0.85，当前档被重新应用过去
        expect(controller.getDowngradeLadder()[1]).toEqual({ frameRate: 30, scale: 0.85 });
        expect(read().scale).toBe(0.85);
        controller.disable();
    });

    test('getBase 返回副本，外部改动不影响内部', () => {
        const { controller } = build();
        controller.enable();
        const base = controller.getBase();
        base.scale = 0.5;
        expect(controller.getBase().scale).toBe(1);
        controller.disable();
    });

    test('disable 后 stepDown/stepUp 不再写引擎，且每个入口只告警一次', () => {
        const { controller, read } = build();
        const applied = jest.fn();
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30, onApply: applied }]);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            controller.disable();
            const before = read();
            applied.mockClear();

            expect(controller.stepDown()).toBe(false);
            expect(controller.stepDown()).toBe(false);
            expect(controller.stepUp()).toBe(false);
            expect(read()).toEqual(before);
            expect(applied).not.toHaveBeenCalled();
            expect(warn.mock.calls.filter((c) => String(c[0]).includes('stepDown()'))).toHaveLength(1);
            expect(warn.mock.calls.filter((c) => String(c[0]).includes('stepUp()'))).toHaveLength(1);
        } finally {
            warn.mockRestore();
        }
    });

    test('disable 后 setBase 只更新表（不写引擎），enable 后落地', () => {
        const { controller, read } = build();
        controller.enable();
        controller.disable();
        controller.setBase({ scale: 0.85 });
        expect(controller.getBase()).toEqual({ frameRate: 60, scale: 0.85 });
        expect(read().scale).toBe(1);

        controller.enable();
        expect(read().scale).toBeCloseTo(0.85);
        controller.disable();
        expect(read().scale).toBeCloseTo(0.85);
    });

    test('setTier(0) 回 base：base 档 onApply 收到的 reason 是 restore', () => {
        const { controller, read } = build();
        const reasons: string[] = [];
        controller.enable();
        controller.setDowngradeLadder(
            [{ frameRate: 30 }],
            { base: { frameRate: 60, scale: 1.0, onApply: (ctx) => reasons.push(ctx.reason) } },
        );
        expect(controller.stepDown()).toBe(true);
        expect(read().fps).toBe(30);
        reasons.length = 0;

        expect(controller.setTier(0)).toBe(true);
        fire();

        // 契约（types.ts）：'restore' 包含 restore() / disable() / setTier(0)
        expect(reasons).toEqual(['restore']);
        controller.disable();
    });

    test('同帧 setTier 后 setBase：旧请求被作废，不会被帧末覆盖', () => {
        const { controller, read } = build();
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30 }], { base: { frameRate: 60, scale: 1.0 } });

        expect(controller.setTier(1)).toBe(true);              // 请求 30fps 档
        controller.setBase({ scale: 0.85 });                    // 同帧换 base，当前档按新 base 重放
        expect(read()).toEqual({ fps: 60, scale: 0.85 });

        fire();
        expect(controller.getTier()).toBe(0);                   // 旧 setTier(1) 不许再落盘
        expect(read()).toEqual({ fps: 60, scale: 0.85 });
        controller.disable();
    });
});
