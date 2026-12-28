import { director, DirectorEvent } from '../../cocos/game/director';
import { FrameTimeSampler } from '../../cocos/thermal/auto/frame-time-sampler';
import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import type { ThermalConfig, ThermalTier } from '../../cocos/thermal/core/types';

interface Listener { cb: () => void; thisArg: unknown }

/**
 * 升档观察的两条回归：
 * 1) 切后台 25s 回来只有一两帧样本时不许结算（否则一帧唤醒慢就把 0.85 判失败退回 0.7）；
 * 2) 纯业务档位（只有 onApply、没动任何杠杆）的失败也要吃 recoveryBackoffSeconds 的退避。
 */
describe('升档观察：有效前台样本 + 纯业务档位退避', () => {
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
        ladder: ThermalTier[];
        base: ThermalTier;
        config?: Partial<ThermalConfig>;
        withScale?: boolean;
    }) => {
        let fps = 60;
        let scale = 1;
        const sampler = new FrameTimeSampler(20, () => now);
        const strategy = new ThermalStrategy(
            { triggerPercent: 10, cooldownSeconds: opts.config?.cooldownSeconds ?? 0 },
            () => now,
        );
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
        const scaleAction = opts.withScale
            ? new ScaleAction(0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; })
            : undefined;
        const controller = new ThermalAutoController(
            {
                warmupSeconds: 0,
                windowSeconds: 20,
                triggerPercent: 10,
                cooldownSeconds: 0,
                enableAutoUpgrade: true,
                recoveryProbeSeconds: 5,
                probeIntervalSeconds: 5,
                recoveryBackoffSeconds: 60,
                recoveryBackoffMaxSeconds: 600,
                ...opts.config,
            },
            sampler,
            strategy,
            frameRateAction,
            scaleAction,
            () => fps,
            () => now,
        );
        controller.enable();
        controller.setDowngradeLadder(opts.ladder, { base: opts.base });
        return { controller, ctrl: controller as any, fps: () => fps, scale: () => scale };
    };

    test('切后台 25s 后只有几帧样本：观察窗不结算，0.85 不会被误判失败退回 0.7', () => {
        const rig = makeRig({
            ladder: [{ scale: 0.85 }, { scale: 0.7 }],
            base: { frameRate: 60, scale: 1.0 },
            withScale: true,
        });

        // 先到 0.7（索引 2），等自动试探升到 0.85（索引 1），观察窗打开。
        // 用 stepDown() 落地：它会把自动试探重新排期（setTier 在没有观察窗时不会重排）。
        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.stepDown()).toBe(true);
        frame(16);
        expect(rig.controller.getTier()).toBe(2);
        expect(rig.scale()).toBeCloseTo(0.7, 5);

        for (let i = 0; i < 2000 && rig.controller.getTier() !== 1; i++) {
            frame(16);
        }
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.scale()).toBeCloseTo(0.85, 5);
        expect(rig.ctrl._upProbeLever).toEqual(['scale']);
        const upAt = now;

        // 切后台 25s：没有任何帧。回来第一帧的整段挂起间隔被采样器丢掉，
        // 之后只来了 5 帧、每帧 200ms（唤醒抖），窗口里远不够覆盖观察期。
        now += 25000;
        frame(16);          // 25s 的挂起间隔：丢弃
        for (let i = 0; i < 5; i++) {
            frame(200);     // 只有 5 个样本、覆盖 0.8s
        }

        // 旧实现：观察期到点就直接结算，avg=200ms 超触发线 → 判失败、退回 0.7。
        expect(rig.ctrl._scaleFailCount).toBe(0);
        expect(rig.ctrl._upProbeLever).not.toBeNull();
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.scale()).toBeCloseTo(0.85, 5);

        // 继续轻载：样本覆盖度还不到观察期的 90%，仍然不结算。
        for (let i = 0; i < 100; i++) {
            frame(16);      // +1.6s，累计覆盖 ~2.4s < 4.5s
        }
        expect(rig.ctrl._scaleFailCount).toBe(0);
        expect(rig.ctrl._upProbeLever).not.toBeNull();
        expect(rig.scale()).toBeCloseTo(0.85, 5);

        // 覆盖度够了才结算（这里那 5 个 200ms 慢帧仍会把它判失败，属于真实证据）；
        // 关键是不再"到点就结算"、不再用一帧唤醒数据判档。
        for (let i = 0; i < 2000 && rig.ctrl._upProbeLever !== null; i++) {
            frame(16);
        }
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(now - upAt).toBeGreaterThan(25000 + 4500);
    });

    test('手动 stepUp() 打开的观察窗同样受影响（默认 unset 态，自动状态机仍在跑）', () => {
        const rig = makeRig({
            ladder: [{ scale: 0.85 }, { scale: 0.7 }],
            base: { frameRate: 60, scale: 1.0 },
            withScale: true,
        });

        // 手动降到 0.7 再手动升回 0.85：stepUp 也会打开观察窗（_probeIsAuto = false）。
        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.stepDown()).toBe(true);
        frame(16);
        expect(rig.controller.getTier()).toBe(2);
        expect(rig.controller.stepUp()).toBe(true);
        expect(rig.ctrl._upProbeLever).toEqual(['scale']);

        // 同一个切后台场景：回来只有 5 个慢帧，不能据此把手动升的档降回去。
        now += 25000;
        frame(16);
        for (let i = 0; i < 5; i++) {
            frame(200);
        }

        expect(rig.ctrl._scaleFailCount).toBe(0);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.scale()).toBeCloseTo(0.85, 5);
    });

    test('纯业务档位（只有 onApply）升档失败：档位级退避生效，45s 内不再反复试探', () => {
        const applied: string[] = [];
        const rig = makeRig({
            // 索引 1 是帧率档（30fps），索引 2 是纯业务档位（只多一个开关阴影的 onApply，
            // 杠杆沿用索引 1 的 30fps）—— 升到它不会动任何杠杆。
            ladder: [{ frameRate: 30 }, { onApply: () => applied.push('biz') }],
            base: { frameRate: 60 },
            // 冷却 600s：让策略自己不再降档，失败只能由观察窗结算（而不是降档兜底）。
            config: { cooldownSeconds: 600 },
        });

        // 先停到 30fps（索引 1），再降到纯业务档（索引 2），后面自动试探会升回索引 1。
        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.stepDown()).toBe(true);
        frame(16);
        expect(rig.controller.getTier()).toBe(2);
        expect(rig.fps()).toBe(30);

        const stepUp = jest.spyOn(rig.ctrl, '_stepUpByLadder');
        // 40ms/帧：业务档不改变杠杆，帧率仍是 30fps，预算 33.3ms，触发线 36.7ms。
        for (let i = 0; i < 2000 && rig.ctrl._upProbeLever === null; i++) {
            frame(40);
        }
        expect(stepUp).toHaveBeenCalledTimes(1);
        expect(rig.controller.getTier()).toBe(1);
        expect(applied).toContain('biz');
        // 纯业务档位没有杠杆可观察：观察窗仍在（空数组），不是"没开窗"。
        expect(rig.ctrl._upProbeLever).toEqual([]);

        // 观察期到点：平均帧时间 40ms 超触发线 → 失败 + 立即降回一档。
        for (let i = 0; i < 500 && rig.ctrl._upProbeLever !== null; i++) {
            frame(40);
        }
        expect(rig.controller.getTier()).toBe(2);
        expect(rig.ctrl._tierFailCount).toBe(1);
        const failAt = now;

        // 配置了 60s 退避：45s 内不许再试探（旧实现没有杠杆可记 → 退避为 0，
        // 每 probeIntervalSeconds=5s 就再试一次，45s 里能试 3 次以上）。
        while (now < failAt + 45000) {
            frame(40);
        }
        expect(rig.ctrl._upProbeLever).toBeNull();
        expect(rig.ctrl._tierFailCount).toBe(1);
        expect(stepUp).toHaveBeenCalledTimes(1);
        expect(rig.controller.getTier()).toBe(2);

        // 退避到期（60s）后才允许再试。
        while (now < failAt + 61000) {
            frame(40);
        }
        expect(stepUp).toHaveBeenCalledTimes(2);
        expect(rig.ctrl._upProbeLever).toEqual([]);
    });

    test('切后台 12s（不到一个窗口）不算覆盖度：回前台 2s 内不结算', () => {
        const rig = makeRig({
            ladder: [{ scale: 0.85 }, { scale: 0.7 }],
            base: { frameRate: 60, scale: 1.0 },
            withScale: true,
            config: { recoveryProbeSeconds: 15 },
        });
        expect(rig.controller.stepDown()).toBe(true);
        expect(rig.controller.stepDown()).toBe(true);
        frame(16);
        expect(rig.controller.getTier()).toBe(2);
        expect(rig.scale()).toBeCloseTo(0.7, 5);

        expect(rig.controller.stepUp()).toBe(true);   // 手动升到 0.85，打开 15s 观察窗
        expect(rig.ctrl._upProbeLever).toEqual(['scale']);
        const upAt = now;

        for (let i = 0; i < 62; i++) {
            frame(16);                                // 升档后正常跑约 1s
        }
        now += 12000;
        frame(16);                                    // 切后台 12s：整段间隔被采样器丢掉
        for (let i = 0; i < 25; i++) {
            frame(100);                               // 回来 2.5s、10fps 的唤醒抖动
        }

        // 有效覆盖只有 1s + 2.5s；墙钟虽然早过了 15s，观察窗必须还开着
        expect(rig.ctrl._upProbeLever).not.toBeNull();
        expect(rig.ctrl._scaleFailCount).toBe(0);
        expect(rig.controller.getTier()).toBe(1);
        expect(rig.scale()).toBeCloseTo(0.85, 5);
        expect(now - upAt).toBeGreaterThan(15000);
    });
});
