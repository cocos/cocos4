import { director, DirectorEvent } from '../../cocos/game/director';
import { FrameTimeSampler } from '../../cocos/thermal/auto/frame-time-sampler';
import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';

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

    const makeRig = (opts: { windowSeconds?: number; probeSeconds?: number } = {}) => {
        let fps = 60;
        const windowSeconds = opts.windowSeconds ?? 20;
        const sampler = new FrameTimeSampler(windowSeconds, () => now);
        const strategy = new ThermalStrategy({ triggerPercent: 10, cooldownSeconds: 0 }, () => now);
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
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
        controller.setDowngradeLadder([{ frameRate: 30 }], { base: { frameRate: 60 } });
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
});
