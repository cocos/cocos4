import { director, DirectorEvent } from '../../cocos/game/director';
import { FrameTimeSampler } from '../../cocos/thermal/auto/frame-time-sampler';
import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

describe('FrameTimeSampler', () => {
    let listeners: Listener[];

    beforeEach(() => {
        listeners = [];
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
            expect(type).toBe(DirectorEvent.BEFORE_UPDATE);
            listeners.push({ cb, thisArg });
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation((type: string | number, cb?: () => void, thisArg?: unknown) => {
            expect(type).toBe(DirectorEvent.BEFORE_UPDATE);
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

    test('时间窗内的平均帧时间', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(10, () => now);
        sampler.start();
        now = 10; fire(); // 10
        now = 20; fire(); // 10
        now = 35; fire(); // 15
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(35 / 3, 10);

        sampler.stop();
    });

    test('窗口按时间开窗，旧样本按时间戳滑出', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(1, () => now); // 1 秒窗口
        sampler.start();
        now = 100; fire(); // frameTime 100, time 100
        now = 200; fire(); // frameTime 100, time 200
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(100, 10);

        // 推进到 1200ms，窗口截止 1200-1000=200，time=100 的样本滑出
        now = 1200; fire(); // frameTime 1000, time 1200
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo((100 + 1000) / 2, 10);

        sampler.stop();
    });

    test('reset 清空窗口', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(10, () => now);
        sampler.start();
        now = 10; fire();
        now = 20; fire();
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(10, 10);

        sampler.reset();
        expect(sampler.getAverageFrameTimeMs()).toBe(0);

        now = 35; fire(); // reset 后从 20 起算，frameTime 15
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(15, 10);

        sampler.stop();
    });

    test('E03：切后台的超长间隔不计入窗口（不会一次把均值拉到几十毫秒）', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(20, () => now);
        sampler.start();

        // 600 帧 16.67ms 的稳态
        for (let i = 0; i < 600; i++) {
            now += 16.67;
            fire();
        }
        const before = sampler.getAverageFrameTimeMs();
        expect(before).toBeCloseTo(16.67, 1);

        // 模拟切后台 30 秒后回来
        now += 30000;
        fire();

        // 这个 30s 的"帧"必须被丢弃：均值不能被拉高
        const after = sampler.getAverageFrameTimeMs();
        expect(after).toBeCloseTo(before, 1);
        expect(after).toBeLessThan(100);

        // 恢复后的一帧仍然正常计入
        now += 16.67;
        fire();
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(16.67, 1);

        sampler.stop();
    });

    test('单帧钳制：超过上限的间隔按上限记入，尖刺不再按原长度拉高均值', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(20, () => now);
        sampler.setFrameTimeCapMs(50); // 60fps 预算 16.67 × 3
        sampler.start();

        // 600 帧 16.67ms 的稳态
        for (let i = 0; i < 600; i++) {
            now += 16.67;
            fire();
        }
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(16.67, 1);

        // 一次 300ms 的顿帧：钳制后按 50ms 记
        now += 300;
        fire();
        const capped = sampler.getAverageFrameTimeMs();
        // 未钳制时应为 (600*16.67 + 300) / 601 ≈ 17.14；钳制后 ≈ 16.72
        expect(capped).toBeLessThan(17.0);
        expect(sampler.frameTimeCapMs).toBe(50);

        sampler.stop();
    });

    test('单帧钳制：连续 20 个尖刺不会越过 10% 触发线（不钳制时会被越过）', () => {
        const run = (capMs: number): number => {
            let now = 0;
            const sampler = new FrameTimeSampler(20, () => now);
            if (capMs > 0) {
                sampler.setFrameTimeCapMs(capMs);
            }
            sampler.start();
            for (let i = 0; i < 1200; i++) {
                now += 16.67;
                fire();
            }
            for (let i = 0; i < 20; i++) {
                now += 300;
                fire();
            }
            const avg = sampler.getAverageFrameTimeMs();
            sampler.stop();
            return avg / 16.67 - 1;
        };

        const unclamped = run(0);
        const clamped = run(50); // 60fps 预算 16.67 × 3

        // 不钳制：20 个 300ms 的顿帧足以越过 10% 触发线 → 误降档
        expect(unclamped).toBeGreaterThan(0.10);
        // 钳制后：同样这一串尖刺落在触发线以内
        expect(clamped).toBeLessThan(0.10);
        expect(clamped).toBeLessThan(unclamped / 3);
    });

    test('单帧钳制：真实的高负载段（每帧都慢）仍然会抬高均值', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(20, () => now);
        sampler.setFrameTimeCapMs(50);
        sampler.start();

        // 整段掉到 25fps（40ms/帧），低于 50ms 的上限：必须完全按原值计入
        for (let i = 0; i < 120; i++) {
            now += 40;
            fire();
        }
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(40, 1);

        sampler.stop();
    });

    test('单帧钳制：传 0 或负数表示不启用', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(20, () => now);
        sampler.start();

        now += 300; fire();
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(300, 1);

        sampler.setFrameTimeCapMs(0);
        expect(sampler.frameTimeCapMs).toBe(0);
        now += 300; fire();
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(300, 1);

        sampler.stop();
    });

    test('start/stop 后不再计数（零开销红线）', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(10, () => now);
        expect(listeners.length).toBe(0);

        sampler.start();
        expect(listeners.length).toBe(1);

        sampler.start(); // 重复 start 不重复注册
        expect(listeners.length).toBe(1);

        now = 10; fire();
        now = 20; fire();
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(10, 10);

        sampler.stop();
        expect(listeners.length).toBe(0);

        const avgAfterStop = sampler.getAverageFrameTimeMs();
        now = 100; fire();
        now = 200; fire();
        expect(sampler.getAverageFrameTimeMs()).toBe(avgAfterStop);
    });

    test('spikeCapFactor=1 的 cap = 预算 + 4ms：持续 50ms 帧仍判定 DOWN', () => {
        let now = 0;
        const sampler = new FrameTimeSampler(20, () => now);
        const budget = 1000 / 60;
        // controller 的 _syncFrameTimeCap(1) 现在给的是 max(预算, 预算 + 4)
        sampler.setFrameTimeCapMs(Math.max(budget, budget + 4));
        sampler.start();
        for (let i = 0; i < 120; i++) {
            now += 50;   // 持续 20fps，远超预算
            fire();
        }
        sampler.stop();

        const avg = sampler.getAverageFrameTimeMs();
        expect(avg).toBeCloseTo(budget + 4, 1);
        const strategy = new ThermalStrategy({ triggerPercent: 10, cooldownSeconds: 0 }, () => now);
        expect(strategy.update(avg, budget)).toBe('DOWN');
    });
});
