import { director, DirectorEvent } from '../../cocos/game/director';
import { FrameTimeSampler } from '../../cocos/thermal/auto/frame-time-sampler';
import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import type { ThermalTier } from '../../cocos/thermal/core/types';

interface Listener { cb: () => void; thisArg: unknown }

/**
 * 升档观察期用升档后的实际帧时间判成败：
 * - 平均帧时间没有超过触发线 = 升档成功；
 * - 超过了 = 升档失败，记失败并立即降回一档，不等降档门槛。
 * 降档门槛（半个/整个采样窗）只服务降档，不参与升档判成败。
 */
describe('升档观察期：用自己的平均帧时间判成败', () => {
    let listeners: Map<unknown, Listener[]>;
    let now = 0;

    beforeEach(() => {
        now = 0;
        listeners = new Map();
        jest.spyOn(director, 'on').mockImplementation((type: unknown, cb: () => void, thisArg?: unknown) => {
            const list = listeners.get(type) ?? [];
            list.push({ cb, thisArg });
            listeners.set(type, list);
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation((type: unknown, cb?: () => void, thisArg?: unknown) => {
            const list = listeners.get(type);
            if (!list || !cb) {
                return;
            }
            const idx = list.findIndex((l) => l.cb === cb && l.thisArg === thisArg);
            if (idx >= 0) {
                list.splice(idx, 1);
            }
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const fire = (type: unknown): void => {
        for (const { cb, thisArg } of (listeners.get(type) ?? []).slice()) {
            cb.call(thisArg);
        }
    };

    const frame = (dtMs: number): void => {
        now += dtMs;
        fire(DirectorEvent.BEFORE_UPDATE);
        fire(DirectorEvent.AFTER_UPDATE);
    };

    const makeRig = (opts: {
        windowSeconds?: number;
        probeSeconds?: number;
        minFrameRate?: number;
        frameRateTiers?: number[];
        ladder?: ThermalTier[];
    } = {}) => {
        let fps = 60;
        const windowSeconds = opts.windowSeconds ?? 20;
        const sampler = new FrameTimeSampler(windowSeconds, () => now);
        const strategy = new ThermalStrategy({ triggerPercent: 10, cooldownSeconds: 0 }, () => now);
        const frameRateAction = new FrameRateAction(
            opts.minFrameRate ?? 30, opts.frameRateTiers ?? [60, 30], () => fps, (v: number) => { fps = v; },
        );
        const controller = new ThermalAutoController(
            {
                warmupSeconds: 0,
                windowSeconds,
                triggerPercent: 10,
                cooldownSeconds: 0,
                enableAutoUpgrade: true,
                recoveryProbeSeconds: opts.probeSeconds ?? 5,
                probeIntervalSeconds: 5,
            },
            sampler,
            strategy,
            frameRateAction,
            undefined,
            () => fps,
            () => now,
        );
        controller.enable();
        controller.setDowngradeLadder(opts.ladder ?? [{ frameRate: 30 }], { base: { frameRate: 60 } });
        return { controller, sampler, ctrl: controller as any };
    };

    /** 先超载降一档，再恢复平稳让自动试探升回 base；返回升档发生的时刻。 */
    const upshift = (rig: ReturnType<typeof makeRig>): number => {
        for (let i = 0; i < 3000 && rig.controller.getTier() === 0; i++) {
            frame(40);
        }
        expect(rig.controller.getTier()).toBe(1);
        for (let i = 0; i < 3000 && rig.controller.getTier() === 1; i++) {
            frame(16);
        }
        expect(rig.controller.getTier()).toBe(0);
        return now;
    };

    test('20s 窗 + 5s 观察期：坏升档 5 秒判失败并立即降回，不等 10s 降档门槛', () => {
        const rig = makeRig();
        const upAt = upshift(rig);

        // 升档其实是坏的：立刻回到超载，等观察期到点。
        while (rig.controller.getTier() === 0 && now < upAt + 15000) {
            frame(40);
        }
        const downAt = now;

        expect(rig.controller.getTier()).toBe(1);
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.ctrl._frameRateFailCount).toBe(1);
        // 降回发生在观察期之后、降档门槛（半个 20s 窗）之前。
        expect(downAt - upAt).toBeGreaterThanOrEqual(5000);
        expect(downAt - upAt).toBeLessThan(10000);
    });

    test('20s 窗 + 5s 观察期：好升档 5 秒判成功', () => {
        const rig = makeRig();
        const upAt = upshift(rig);

        while (rig.ctrl._upProbeLever !== null && now < upAt + 15000) {
            frame(16);
        }

        expect(rig.controller.getTier()).toBe(0);
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.ctrl._frameRateFailCount).toBe(0);
        expect(now - upAt).toBeLessThan(8000);
    });

    test('观察期内先发生自动降档：也算升档失败（兜底）', () => {
        // 采样窗 5s、观察期 15s：降档门槛（2.5s）比观察期先到。
        const rig = makeRig({ windowSeconds: 5, probeSeconds: 15 });
        const upAt = upshift(rig);

        while (rig.controller.getTier() === 0 && now < upAt + 15000) {
            frame(40);
        }

        expect(rig.controller.getTier()).toBe(1);
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.ctrl._frameRateFailCount).toBe(1);
    });

    test('观察期内显式 setTier()：旧窗作废，不会把用户选的档位再降一档', () => {
        let fps = 60;
        const sampler = new FrameTimeSampler(20, () => now);
        // 冷却 600s：策略自己绝不会降档；probeInterval 600s：不会在用例窗口内再试探一次。
        const strategy = new ThermalStrategy({ triggerPercent: 10, cooldownSeconds: 600 }, () => now);
        const frameRateAction = new FrameRateAction(20, [60, 30, 20], () => fps, (v: number) => { fps = v; });
        const controller = new ThermalAutoController(
            {
                warmupSeconds: 0,
                windowSeconds: 20,
                triggerPercent: 10,
                cooldownSeconds: 600,
                enableAutoUpgrade: true,
                recoveryProbeSeconds: 5,
                probeIntervalSeconds: 600,
            },
            sampler,
            strategy,
            frameRateAction,
            undefined,
            () => fps,
            () => now,
        );
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30 }, { frameRate: 20 }], { base: { frameRate: 60 } });

        // 到 20fps，再手动升到 30fps：打开观察窗
        controller.setTier(2);
        frame(16);
        expect(controller.getTier()).toBe(2);
        expect(controller.stepUp()).toBe(true);
        expect(controller.getTier()).toBe(1);
        expect((controller as any)._upProbeLever).not.toBeNull();

        // 业务改主意，显式回到 base（60fps）：旧窗必须作废
        controller.setTier(0);
        frame(16);
        expect(controller.getTier()).toBe(0);
        expect((controller as any)._upProbeLever).toBeNull();
        // 而且自动升档要重新排期，否则探针启动时清零的 _nextAutoProbeAt 会让升档永久停摆
        expect((controller as any)._nextAutoProbeAt).toBeGreaterThan(now);

        // 超载跑过观察期：陈旧窗若还在，会把用户显式选的 base 再降回 1
        for (let i = 0; i < 200; i++) {
            frame(40);
        }
        expect(controller.getTier()).toBe(0);
        expect((controller as any)._frameRateFailCount).toBe(0);
    });

    test('自动探针开着时手动 stepDown()：窗作废、不记失败、重排，轻载后能自动升回去', () => {
        const rig = makeRig();
        // 自动降一档再自动升回 base：探针开着，_nextAutoProbeAt 已被探针启动清零。
        upshift(rig);
        expect(rig.ctrl._upProbeLever).not.toBeNull();
        expect(rig.ctrl._nextAutoProbeAt).toBe(0);

        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.ctrl._frameRateFailCount).toBe(0);
        expect(rig.ctrl._nextAutoProbeAt).toBeGreaterThan(now);

        // 轻载 soak：到点后自动试探把档位升回 base（改前排期停在 0，永远停在低档）。
        for (let i = 0; i < 2000 && rig.controller.getTier() !== 0; i++) { frame(16); }
        expect(rig.controller.getTier()).toBe(0);
    });

    test('手动 stepUp()（排期为 0）也会重排，新窗照常打开', () => {
        const rig = makeRig();
        rig.controller.setTier(1);
        frame(16);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.ctrl._nextAutoProbeAt).toBe(0);

        expect(rig.controller.stepUp()).toBe(true);
        expect(rig.controller.getTier()).toBe(0);
        expect(rig.ctrl._upProbeLever).not.toBeNull();
        expect(rig.ctrl._nextAutoProbeAt).toBeGreaterThan(now);
    });

    test('手动 stepDown 之后自动降档仍只排一次 now + probeInterval（不翻倍）', () => {
        const rig = makeRig({
            minFrameRate: 20,
            frameRateTiers: [60, 30, 20],
            ladder: [{ frameRate: 30 }, { frameRate: 20 }],
        });
        // 手动降到 30fps，再手动升回 60：打开一个新窗（同时把排期排上）。
        rig.controller.setTier(1);
        frame(16);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.controller.stepUp()).toBe(true);
        expect(rig.controller.getTier()).toBe(0);
        expect(rig.ctrl._upProbeLever).not.toBeNull();

        // 手动降档：窗作废、不记失败，排期保持一次 now + probeInterval。
        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.ctrl._frameRateFailCount).toBe(0);
        expect(rig.ctrl._nextAutoProbeAt).toBe(now + 5000);

        // 超载触发一次自动 DOWN（1 → 2）：排期仍是一次 now + probeInterval。
        for (let i = 0; i < 3000 && rig.controller.getTier() !== 2; i++) { frame(40); }
        expect(rig.controller.getTier()).toBe(2);
        expect(rig.ctrl._nextAutoProbeAt).toBe(now + 5000);
    });

    test('手动 stepDown（当时没有观察窗）：排期也要重排，轻载后自动升回 base', () => {
        const rig = makeRig();
        // 首个自动试探之前：没有窗，排期为 0。旧实现只在“关窗”时重排，这条路径会永久停摆。
        expect(rig.ctrl._nextAutoProbeAt).toBe(0);
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.ctrl._nextAutoProbeAt).toBeGreaterThan(now);

        for (let i = 0; i < 2000 && rig.controller.getTier() !== 0; i++) {
            frame(16);
        }
        expect(rig.controller.getTier()).toBe(0);
        expect(rig.ctrl._frameRateFailCount).toBe(0);
    });

    /** 同时有帧率 / 分辨率两根杠杆：一次升档会把两根都记进观察窗。 */
    const makeDualRig = () => {
        let fps = 60;
        let scale = 1;
        const sampler = new FrameTimeSampler(20, () => now);
        // 冷却 600s：陈旧窗若还在，探针自己结算就会绕过正常降档门槛/冷却降一档。
        const strategy = new ThermalStrategy({ triggerPercent: 10, cooldownSeconds: 600 }, () => now);
        const frameRateAction = new FrameRateAction(20, [60, 30, 20], () => fps, (v: number) => { fps = v; });
        const scaleAction = new ScaleAction(0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; });
        const controller = new ThermalAutoController(
            {
                warmupSeconds: 0,
                windowSeconds: 20,
                triggerPercent: 10,
                cooldownSeconds: 600,
                enableAutoUpgrade: true,
                recoveryProbeSeconds: 5,
                probeIntervalSeconds: 600,
            },
            sampler,
            strategy,
            frameRateAction,
            scaleAction,
            () => fps,
            () => now,
        );
        controller.enable();
        controller.setDowngradeLadder(
            [{ frameRate: 30, scale: 0.7 }],
            { base: { frameRate: 60, scale: 1.0 } },
        );
        return { controller, ctrl: controller as any, fps: () => fps, scale: () => scale };
    };

    const openDualWindow = (rig: ReturnType<typeof makeDualRig>): void => {
        rig.controller.setTier(1);
        frame(16);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.controller.stepUp()).toBe(true);
        expect(rig.ctrl._upProbeLever).toEqual(['scale', 'frameRate']);
    };

    test('观察窗开着时 setScaleEnabled(false)：作废窗、不记失败，超载也不再降档', () => {
        const rig = makeDualRig();
        openDualWindow(rig);

        rig.controller.setScaleEnabled(false);
        expect(rig.controller.isScaleEnabled()).toBe(false);
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.ctrl._frameRateFailCount).toBe(0);
        expect(rig.ctrl._scaleFailCount).toBe(0);
        expect(rig.ctrl._nextAutoProbeAt).toBeGreaterThan(now);

        // 8s 超载：5s 观察期已过，但 10s 覆盖度门槛未到 —— 陈旧窗若还在，会在此刻降一档。
        for (let i = 0; i < 200; i++) {
            frame(40);
        }
        expect(rig.controller.getTier()).toBe(0);
        expect(rig.fps()).toBe(60);
        expect(rig.scale()).toBe(1);
    });

    test('观察窗开着时重复 setScaleEnabled(true)（值没变）：不动观察窗', () => {
        const rig = makeDualRig();
        openDualWindow(rig);

        rig.controller.setScaleEnabled(true);
        expect(rig.ctrl._upProbeLever).not.toBeNull();
    });

    test('观察窗开着时 setFrameRateEnabled(false)：作废窗、不记失败', () => {
        const rig = makeRig();
        upshift(rig);
        expect(rig.ctrl._upProbeLever).not.toBeNull();
        expect(rig.ctrl._nextAutoProbeAt).toBe(0);

        rig.controller.setFrameRateEnabled(false);
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.ctrl._frameRateFailCount).toBe(0);
        expect(rig.ctrl._nextAutoProbeAt).toBeGreaterThan(now);
        expect(rig.controller.getState().frameRate).toBe(60);
    });

    test('reset() 之后要重排自动试探：否则低档位 + 轻载永久停摆', () => {
        const rig = makeRig();
        // 先手动降一档，此时排期已被重排（上一轮修的那个）
        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.ctrl._nextAutoProbeAt).toBeGreaterThan(0);

        // reset 会经 _resetTransientState 把排期清零
        rig.controller.reset();
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.controller.getTier()).toBe(1);
        // 但 reset 之后必须重新排期，否则轻载场景没有 DOWN 再来调度
        expect(rig.ctrl._nextAutoProbeAt).toBeGreaterThan(now);

        // 轻载：自动试探应把它升回 base
        for (let i = 0; i < 3000 && rig.controller.getTier() === 1; i++) {
            frame(16);
        }
        expect(rig.controller.getTier()).toBe(0);
    });
});
