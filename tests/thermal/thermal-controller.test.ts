import { director, DirectorEvent } from '../../cocos/game/director';
import { game } from '../../cocos/game';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import type { ThermalStrategyAction } from '../../cocos/thermal/core/types';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

describe('ThermalController', () => {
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

    const fire = (): void => {
        for (const { cb, thisArg } of listeners) {
            cb.call(thisArg);
        }
    };

    const makeSampler = (avgMs = 0, sampleCount = 100) => ({
        start: jest.fn(),
        stop: jest.fn(),
        getAverageFrameTimeMs: jest.fn(() => avgMs),
        getSampleCount: jest.fn(() => sampleCount),
        reset: jest.fn(),
        setFrameTimeCapMs: jest.fn(),
    });

    const makeStrategy = (action: 'NONE' | 'DOWN' = 'NONE') => ({
        update: jest.fn(() => action),
        setThreshold: jest.fn(),
        setCooldownSeconds: jest.fn(),
        reset: jest.fn(),
    });

    const makeFrameRateAction = (stepDownResult = true, stepUpResult = true) => ({
        stepDown: jest.fn(() => stepDownResult),
        stepUp: jest.fn(() => stepUpResult),
        restore: jest.fn(),
        getCurrent: jest.fn(() => 60),
        getTiers: jest.fn(() => [60, 30]),
    });

    test('窗口样本太少（<30）时不判定，避免单个异常帧把均值拉爆', () => {
        // 复现真机/开发者工具里看到的：reset 之后窗口只有一个 993ms 的"假帧"
        const sampler = makeSampler(993, 1);
        const strategy = makeStrategy('DOWN');
        const frameRateAction = makeFrameRateAction(true);
        const scaleAction = {
            stepDown: jest.fn(() => true),
            stepUp: jest.fn(() => true),
            restore: jest.fn(),
            getCurrent: jest.fn(() => 1.0),
            getTiers: jest.fn(() => [0.85, 0.7]),
        };

        let now = 0;
        const controller = new ThermalController(
            { warmupSeconds: 0 }, sampler, strategy, frameRateAction, scaleAction, () => 50, () => now,
        );
        controller.enable();

        fire();
        expect(scaleAction.stepDown).not.toHaveBeenCalled();
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();
        expect(strategy.update).not.toHaveBeenCalled();

        // 样本攒够之后才允许判定（跨过 1s 评估间隔）
        (sampler.getSampleCount as jest.Mock).mockReturnValue(100);
        now += 1000;
        fire();
        expect(strategy.update).toHaveBeenCalled();
        expect(frameRateAction.stepDown).toHaveBeenCalled();

        controller.disable();
    });

    test('DOWN 驱动帧率降档，且降档后 sampler.reset() 被调用', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('DOWN');
        let fps = 60;
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v) => { fps = v; });
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50);

        controller.enable();
        fire();

        expect(strategy.update).toHaveBeenCalledWith(20, 20); // targetMs = 1000/50
        expect(fps).toBe(30);
        expect(sampler.reset).toHaveBeenCalled();

        controller.disable();
    });

    test('帧率已到底时 DOWN 不再降、不 reset', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('DOWN');
        const frameRateAction = makeFrameRateAction(false); // stepDown 返回 false
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50);

        controller.enable();
        fire();

        expect(frameRateAction.stepDown).toHaveBeenCalled();
        expect(sampler.reset).not.toHaveBeenCalled();

        controller.disable();
    });

    test('enable 注册监听 + sampler.start()，disable 注销 + sampler.stop() + 还原', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('NONE');
        const frameRateAction = makeFrameRateAction();
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50);

        controller.enable();
        expect(listeners.length).toBe(1);
        expect(sampler.start).toHaveBeenCalled();

        controller.disable();
        expect(listeners.length).toBe(0);
        expect(sampler.stop).toHaveBeenCalled();
        expect(frameRateAction.restore).toHaveBeenCalled();
    });

    test('setThreshold 委托给 strategy，reset 委托给 sampler + strategy', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('NONE');
        const frameRateAction = makeFrameRateAction();
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50);

        controller.setThreshold(10);
        expect(strategy.setThreshold).toHaveBeenCalledWith(10);

        controller.reset();
        expect(sampler.reset).toHaveBeenCalled();
        expect(strategy.reset).toHaveBeenCalled();
    });

    test('E01：setScaleEnabled(false) 还原 scale 后，档位索引跟着回 0（不卡在 2）', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('NONE');
        let fps = 60;
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v) => { fps = v; });
        let scale = 1.0;
        const scaleAction = new ScaleAction(0.3, [0.85, 0.7], () => scale, (v) => { scale = v; });
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, scaleAction, () => fps);
        controller.enable();

        controller.stepDown();   // scale 1.0 -> 0.85
        controller.stepDown();   // scale 0.85 -> 0.7
        expect(controller.getTier()).toBe(2);

        controller.setScaleEnabled(false);   // 禁用一个杠杆 → scale 被还原

        expect(scale).toBeCloseTo(1.0, 6);
        expect(controller.getTier()).toBe(1);
    });

    test('默认降档阶梯固定 frameRate-first：60/1.00 → 30/1.00 → 20/1.00 → 20/0.70', () => {
        let fps = 60;
        let scale = 1.0;
        const frameRateAction = new FrameRateAction(20, [60, 30, 20], () => fps, (v) => { fps = v; });
        const scaleAction = new ScaleAction(0.7, [0.7], () => scale, (v) => { scale = v; });
        const controller = new ThermalController(
            { warmupSeconds: 0, minFrameRate: 20, minScale: 0.7 },
            makeSampler(20), makeStrategy('NONE'), frameRateAction, scaleAction, () => fps,
        );
        expect(controller.getDowngradeLadder().map((t) => [t.frameRate, t.scale])).toEqual([
            [60, 1], [30, 1], [20, 1], [20, 0.7],
        ]);
    });

    test('升档反向：从底部 stepUp 一次，先回分辨率、帧率不变', () => {
        let fps = 60;
        let scale = 1.0;
        const frameRateAction = new FrameRateAction(20, [60, 30, 20], () => fps, (v) => { fps = v; });
        const scaleAction = new ScaleAction(0.7, [0.7], () => scale, (v) => { scale = v; });
        const controller = new ThermalController(
            { warmupSeconds: 0, minFrameRate: 20, minScale: 0.7 },
            makeSampler(20), makeStrategy('NONE'), frameRateAction, scaleAction, () => fps,
        );
        controller.enable();
        controller.stepDown();
        controller.stepDown();
        controller.stepDown();
        expect(controller.getTier()).toBe(3);
        expect(controller.stepUp()).toBe(true);
        expect(scale).toBeCloseTo(1.0, 6);
        expect(fps).toBe(20);
    });

    test('N2：外部直接还原 scale 后，档位索引立刻回到 0（不需要外部再调接口）', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('NONE');
        let fps = 60;
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v) => { fps = v; });
        let scale = 1.0;
        const scaleAction = new ScaleAction(0.3, [0.85, 0.7], () => scale, (v) => { scale = v; });
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, scaleAction, () => fps);
        controller.enable();

        controller.stepDown();
        controller.stepDown();
        expect(controller.getTier()).toBe(2);

        // DRS / screen.resolutionScale / 用户手写 pipeline.shadingScale：绕过控制器直接还原
        scale = 1.0;

        expect(controller.getTier()).toBe(2);
        expect(controller.getState().shadingScale).toBeCloseTo(1.0, 6);
    });

    test('手动 stepDown/stepUp/restore 行为正确', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('NONE');
        let fps = 60;
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v) => { fps = v; });
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50);
        controller.enable();

        expect(controller.stepDown()).toBe(true);
        expect(fps).toBe(30);

        expect(controller.stepUp()).toBe(true);
        expect(fps).toBe(60);

        controller.restore();
        expect(sampler.reset).toHaveBeenCalled();
    });

    test('采样窗口为空时跳过判断', () => {
        const sampler = makeSampler(0); // avgMs = 0
        const strategy = makeStrategy('DOWN');
        const frameRateAction = makeFrameRateAction(true);
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50);

        controller.enable();
        fire();

        expect(strategy.update).not.toHaveBeenCalled();

        controller.disable();
    });

    test('主循环节流：1 秒内只判断一次', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('NONE');
        const frameRateAction = makeFrameRateAction();
        let now = 0;
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50, () => now);

        controller.enable();
        fire(); // now=0，第一次判断
        fire(); // now=0，被节流
        expect(strategy.update).toHaveBeenCalledTimes(1);

        now = 2000; // 推进 2 秒
        fire(); // 判断
        expect(strategy.update).toHaveBeenCalledTimes(2);

        controller.disable();
    });

    test('pause 后 disable 再 enable，温控能恢复工作', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('DOWN');
        const frameRateAction = makeFrameRateAction(true);
        let now = 0;
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50, () => now);

        controller.enable();
        controller.pause(); // _paused = true
        controller.disable(); // 复位 _paused
        controller.enable(); // 重新启用

        now = 2000; // 绕过节流
        fire();
        expect(strategy.update).toHaveBeenCalled(); // 判断执行，不被 _paused 挡住

        controller.disable();
    });

    test('warm-up 期间不动作；预热结束先清窗，下一次评估才动作', () => {
        let now = 0;
        const sampler = makeSampler(20);
        const strategy = makeStrategy('DOWN');
        const frameRateAction = makeFrameRateAction(true);
        const controller = new ThermalController({ warmupSeconds: 20 }, sampler, strategy, frameRateAction, undefined, () => 50, () => now);

        controller.enable();
        fire(); // t=0，预热中
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();
        expect(sampler.reset).not.toHaveBeenCalled();

        now = 10000;
        fire(); // t=10s，仍在预热
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();

        now = 20001;
        fire(); // 预热结束：清掉预热期样本（启动卡顿），本轮不动作
        expect(sampler.reset).toHaveBeenCalled();
        expect(strategy.update).not.toHaveBeenCalled();
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();

        now = 22000;
        fire(); // 清窗后的第一次评估：用预热结束之后的帧决策（需跨过 1s 评估节流）
        expect(frameRateAction.stepDown).toHaveBeenCalledTimes(1);

        controller.disable();
    });

    test('setThreshold 非法值（0 / 200 / NaN）静默回落 10，合法值透传', () => {
        const sampler = makeSampler(20);
        const strategy = makeStrategy('NONE');
        const frameRateAction = makeFrameRateAction();
        const controller = new ThermalController({ warmupSeconds: 0 }, sampler, strategy, frameRateAction, undefined, () => 50);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });

        controller.setThreshold(0);
        controller.setThreshold(200);
        controller.setThreshold(NaN);
        // P2-2：非法值静默回落 10，与 enable({triggerPercent}) / setAutoPolicy 同一契约。
        expect(strategy.setThreshold).toHaveBeenNthCalledWith(1, 10);
        expect(strategy.setThreshold).toHaveBeenNthCalledWith(2, 10);
        expect(strategy.setThreshold).toHaveBeenNthCalledWith(3, 10);
        expect(warn).not.toHaveBeenCalled();

        controller.setThreshold(25);
        expect(strategy.setThreshold).toHaveBeenLastCalledWith(25);

        warn.mockRestore();
    });

    test('resume 丢弃暂停前的窗口并重新预热（预热长度对齐采样窗 20s）', () => {
        let now = 0;
        const sampler = makeSampler(20);
        const strategy = makeStrategy('DOWN');
        const frameRateAction = makeFrameRateAction(true);
        const controller = new ThermalController({ warmupSeconds: 20 }, sampler, strategy, frameRateAction, undefined, () => 50, () => now);

        controller.enable();
        controller.pause();
        now = 10000;
        controller.resume();
        expect(sampler.reset).toHaveBeenCalled();

        fire(); // 仍被节流/预热挡住
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();

        now = 12000;
        fire(); // 预热中
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();

        now = 25000;
        fire(); // 仍在预热窗内：10s 恢复 + 20s 窗口 = 30s 才结束
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();

        now = 31000;
        fire(); // 预热结束：清窗，本轮不动作
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();

        now = 32000;
        fire(); // 清窗后的第一次评估才动作
        expect(frameRateAction.stepDown).toHaveBeenCalledTimes(1);

        controller.disable();
    });

    test('集成：真实策略 + 60/30 限帧特征，60 分钟内振荡被压到个位数量级', () => {
        let now = 0;
        let fps = 60;
        const config = {
            warmupSeconds: 0,
            recoveryProbeSeconds: 15,
            recoveryBackoffSeconds: 60,
            recoveryBackoffMaxSeconds: 600,
            triggerPercent: 15,
            cooldownSeconds: 5,
        };
        const sampler = {
            start: jest.fn(),
            stop: jest.fn(),
            reset: jest.fn(),
            // 第三轮实测特征：60 cap 段约 28.2ms，30 cap 段约 31.2ms。
            getAverageFrameTimeMs: jest.fn(() => (fps === 30 ? 31.2 : 28.2)),
        };
        const frameRateAction = {
            stepDown: jest.fn(() => {
                if (fps === 30) return false;
                fps = 30;
                return true;
            }),
            stepUp: jest.fn(() => {
                if (fps === 60) return false;
                fps = 60;
                return true;
            }),
            restore: jest.fn(() => { fps = 60; }),
            getCurrent: jest.fn(() => fps),
            getTiers: jest.fn(() => [60, 30]),
        };
        const strategy = new ThermalStrategy(config, () => now);
        const controller = new ThermalController(
            config, sampler, strategy, frameRateAction, undefined, () => fps, () => now,
        );

        controller.enable();
        for (let t = 0; t <= 3600; t += 1) {
            now = t;
            fire();
        }

        const transitions = frameRateAction.stepDown.mock.calls.length + frameRateAction.stepUp.mock.calls.length;
        // 旧逻辑按 15s 一个周期会到 ~480 次；新逻辑应远低于 40 次。
        expect(transitions).toBeLessThan(40);
        // 设备在该温度下跑不满 60；最终稳定在 30fps。
        expect(fps).toBe(30);

        controller.disable();
    });

    test('升降档触发 onAction，带方向/杠杆/前后值/原因', () => {
        let fps = 60;
        const frameRateAction = {
            stepDown: jest.fn(() => { fps = 30; return true; }),
            stepUp: jest.fn(() => { fps = 60; return true; }),
            restore: jest.fn(() => { fps = 60; }),
            getCurrent: jest.fn(() => fps),
            getTiers: jest.fn(() => [60, 30]),
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 },
            makeSampler(20), makeStrategy('NONE'), frameRateAction, undefined, () => fps,
        );
        const events: unknown[] = [];
        controller.onAction((e) => events.push(e));
        controller.enable();

        controller.stepDown();
        controller.stepUp();

        expect(events).toHaveLength(2);
        expect(events[0]).toMatchObject({ direction: 'DOWN', lever: 'frameRate', from: 60, to: 30, reason: 'manual' });
        expect(events[1]).toMatchObject({ direction: 'UP', lever: 'frameRate', from: 30, to: 60, reason: 'manual' });

        controller.disable();
    });

    test('getState 暴露当前帧率与分辨率档位', () => {
        const scaleAction = {
            stepDown: jest.fn(() => true),
            stepUp: jest.fn(() => true),
            restore: jest.fn(),
            getCurrent: jest.fn(() => 0.85),
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 },
            makeSampler(20), makeStrategy('NONE'), makeFrameRateAction(), scaleAction, () => 50,
        );

        controller.enable();
        expect(controller.getState()).toMatchObject({
            frameRate: 60,
            shadingScale: 0.85,
            enabled: true,
            paused: false,
        });
        controller.disable();
    });


    // ==================== 自动试探升档（probe-based recovery） ====================

    test('spikeCapFactor 配置生效：采样器上限 = 帧时间预算 × 5', () => {
        const sampler = makeSampler(20);
        const c = new ThermalController(
            { warmupSeconds: 0, spikeCapFactor: 5 }, sampler, makeStrategy(), makeFrameRateAction(),
            undefined, () => 60, () => 0,
        );
        c.enable();
        const target = 1000 / Math.max(1, Number(game.frameRate) || 60);
        expect(sampler.setFrameTimeCapMs).toHaveBeenCalledWith(target * 5);
        c.disable();
    });

    test('setAutoPolicy({ spikeCapFactor: 2 }) 覆盖 config 并立即刷新采样器', () => {
        const sampler = makeSampler(20);
        const c = new ThermalController(
            { warmupSeconds: 0, spikeCapFactor: 5 }, sampler, makeStrategy(), makeFrameRateAction(),
            undefined, () => 60, () => 0,
        );
        c.enable();
        sampler.setFrameTimeCapMs.mockClear();
        c.setAutoPolicy({ spikeCapFactor: 2 });
        const target = 1000 / Math.max(1, Number(game.frameRate) || 60);
        expect(sampler.setFrameTimeCapMs).toHaveBeenCalledWith(target * 2);
        c.disable();
    });

    test('spikeCapFactor 越界钳制：0/-1 → 1，99 → 10', () => {
        const target = 1000 / Math.max(1, Number(game.frameRate) || 60);
        const run = (value: number): number => {
            const sampler = makeSampler(20);
            const c = new ThermalController(
                { warmupSeconds: 0, spikeCapFactor: value }, sampler, makeStrategy(), makeFrameRateAction(),
                undefined, () => 60, () => 0,
            );
            c.enable();
            const calls = sampler.setFrameTimeCapMs.mock.calls;
            const last = calls.length ? calls[calls.length - 1][0] : NaN;
            c.disable();
            return last;
        };
        expect(run(0)).toBe(target + 4);
        expect(run(-1)).toBe(target + 4);
        expect(run(99)).toBe(target * 10);
    });
});

describe('按杠杆隔离（A/B 实验用）', () => {
    // 杠杆用真实的最小替身：记录当前档位与降了几档，够验证"哪个杠杆动了"
    const makeLever = (levels: number[]) => {
        let i = 0;
        let enabled = true;
        return {
            stepDown: () => { if (!enabled) return false; if (i >= levels.length - 1) return false; i++; return true; },
            stepUp: () => { if (i <= 0) return false; i--; return true; },
            restore: () => { i = 0; },
            getCurrent: () => levels[i],
            getTiers: () => levels.slice(1),
            setEnabled: (v: boolean) => { enabled = v; if (!v) { i = 0; } },
            isEnabled: () => enabled,
        };
    };
    const sampler = () => ({
        start: () => { /* noop */ }, stop: () => { /* noop */ }, reset: () => { /* noop */ },
        getAverageFrameTimeMs: () => 20, getSampleCount: () => 100,
        setFrameTimeCapMs: jest.fn(),
    });
    const strategy = () => ({
        update: () => 'NONE', setThreshold: () => { /* noop */ }, setCooldownSeconds: () => { /* noop */ }, reset: () => { /* noop */ },
    });


    test('setScaleTiers 换梯度：杠杆回到最高档、新梯度生效', () => {
        // 用真实 ScaleAction，才验证得了 buildLevels 的重建。
        // 读写都要接同一个可变值：ScaleAction 每次决策前会 _syncCurrent() 读实时值，
        // 用 () => 1 会把刚写下的档位又"读"回 1。
        let current = 1;
        const scale = new ScaleAction(0.6, [0.85, 0.7], () => current, (v: number) => { current = v; });
        const fps = makeLever([60, 30]);
        const c = new ThermalController({ warmupSeconds: 0 }, sampler(), strategy(), fps, scale, () => 1) as any;
        c.enable();
        c.setFrameRateEnabled(false);       // 这组只测 setScaleTiers，先隔离帧率杠杆

        c.stepDown();                       // 0.85
        expect(scale.getCurrent()).toBeCloseTo(0.85, 5);

        c.setScaleTiers([0.9, 0.8, 0.7]);   // 换梯度
        expect(scale.getCurrent()).toBeCloseTo(1.0, 5);   // 回到最高档
        expect(scale.getTiers()).toEqual([0.9, 0.8, 0.7]);

        c.stepDown();
        expect(scale.getCurrent()).toBeCloseTo(0.9, 5);   // 第一步走新梯度
    });


    test('setFrameRateEnabled(false) 后只动分辨率杠杆（帧率保持 60）', () => {
        const scale = makeLever([1, 0.85, 0.7]);
        const fps = makeLever([60, 30]);
        const c = new ThermalController({ warmupSeconds: 0 }, sampler(), strategy(), fps, scale, () => 1) as any;
        c.enable();

        c.setFrameRateEnabled(false);
        expect(c.isFrameRateEnabled()).toBe(false);

        c.stepDown();
        c.stepDown();
        expect(fps.getCurrent()).toBe(60);        // 帧率杠杆被禁用
        expect(scale.getCurrent()).toBeLessThan(1); // 分辨率动了
    });


    test('setFrameRateEnabled(false) 后升档也只动分辨率（升降对称）', () => {
        const scale = makeLever([1, 0.85, 0.7]);
        const fps = makeLever([60, 30]);
        const c = new ThermalController({ warmupSeconds: 0 }, sampler(), strategy(), fps, scale, () => 1) as any;
        c.enable();

        c.setFrameRateEnabled(false);
        c.stepDown();   // 只降分辨率
        c.stepDown();   // 0.70
        expect(scale.getCurrent()).toBe(0.7);
        expect(fps.getCurrent()).toBe(60);

        // 手动升档（frameRate-first）：帧率杠杆被禁用，只能回升分辨率
        expect(c.stepUp()).toBe(true);
        expect(fps.getCurrent()).toBe(60);     // ★ 帧率没被升
        expect(scale.getCurrent()).toBe(0.85); // 分辨率回来了
    });

    test('setScaleEnabled(false) 后只动帧率杠杆（分辨率保持 1.00）', () => {
        const scale = makeLever([1, 0.85, 0.7]);
        const fps = makeLever([60, 30]);
        const c = new ThermalController({ warmupSeconds: 0 }, sampler(), strategy(), fps, scale, () => 1) as any;
        c.enable();

        c.setScaleEnabled(false);
        c.stepDown();
        expect(scale.getCurrent()).toBe(1);
        expect(fps.getCurrent()).toBe(30);
    });

    test('spikeCapFactor 配置生效：采样器上限 = 帧时间预算 × 5', () => {
        const s = sampler();
        const c = new ThermalController(
            { warmupSeconds: 0, spikeCapFactor: 5 }, s, strategy(), makeLever([60, 30]),
            undefined, () => 60, () => 0,
        );
        c.enable();
        const target = 1000 / Math.max(1, Number(game.frameRate) || 60);
        expect(s.setFrameTimeCapMs).toHaveBeenCalledWith(target * 5);
        c.disable();
    });

    test('setAutoPolicy({ spikeCapFactor: 2 }) 覆盖 config 并立即刷新采样器', () => {
        const s = sampler();
        const c = new ThermalController(
            { warmupSeconds: 0, spikeCapFactor: 5 }, s, strategy(), makeLever([60, 30]),
            undefined, () => 60, () => 0,
        );
        c.enable();
        s.setFrameTimeCapMs.mockClear();

        c.setAutoPolicy({ spikeCapFactor: 2 });
        const target = 1000 / Math.max(1, Number(game.frameRate) || 60);
        expect(s.setFrameTimeCapMs).toHaveBeenCalledWith(target * 2);
        c.disable();
    });

    test('spikeCapFactor 越界钳制：0/-1 → 1，99 → 10', () => {
        const target = 1000 / Math.max(1, Number(game.frameRate) || 60);
        const run = (value: number): number => {
            const s = sampler();
            const c = new ThermalController(
                { warmupSeconds: 0, spikeCapFactor: value }, s, strategy(), makeLever([60, 30]),
                undefined, () => 60, () => 0,
            );
            c.enable();
            const calls = s.setFrameTimeCapMs.mock.calls;
            const last = calls.length ? calls[calls.length - 1][0] : NaN;
            c.disable();
            return last;
        };
        expect(run(0)).toBe(target + 4);
        expect(run(-1)).toBe(target + 4);
        expect(run(99)).toBe(target * 10);
    });
});
