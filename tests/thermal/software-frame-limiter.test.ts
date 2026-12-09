import {
    SOFTWARE_FRAME_LIMIT_THRESHOLD,
    SoftwareFrameLimiter,
    defaultSoftwareFrameLimitEnabled,
    shouldRenderFrame,
} from '../../cocos/thermal/core/software-frame-limiter';
import type { FrameLimiterState, FrameTickTarget } from '../../cocos/thermal/core/software-frame-limiter';

describe('thermal software frame limiter', () => {
    const newState = (): FrameLimiterState => ({ accumulator: 0, lastTime: 0 });

    test('targetFrameRate=60 时每帧都渲染（零回归）', () => {
        const state = newState();
        for (let i = 0; i < 100; i++) {
            expect(shouldRenderFrame(state, i * 16.7, 60)).toBe(true);
        }
    });

    test('targetFrameRate=0 时恒 true（不设限）', () => {
        const state = newState();
        for (let i = 0; i < 100; i++) {
            expect(shouldRenderFrame(state, i * 16.7, 0)).toBe(true);
        }
    });

    test('targetFrameRate=30 时，16.7ms 递增的时间序列下渲染帧间隔约 33.4ms', () => {
        const state = newState();
        const renderTimes: number[] = [];
        for (let i = 0; i < 200; i++) {
            const now = i * 16.7;
            if (shouldRenderFrame(state, now, 30)) {
                renderTimes.push(now);
            }
        }
        // 渲染帧间隔应为 2 个 16.7ms
        expect(renderTimes.length).toBeGreaterThan(1);
        for (let j = 1; j < renderTimes.length; j++) {
            expect(renderTimes[j] - renderTimes[j - 1]).toBeCloseTo(33.4, 1);
        }
    });

    test('累加器余数正确：3 次 16.7ms 回调渲染 1 次，余数约 16.7ms', () => {
        const state = newState();
        let rendered = 0;
        rendered += shouldRenderFrame(state, 16.7, 30) ? 1 : 0;
        rendered += shouldRenderFrame(state, 33.4, 30) ? 1 : 0;
        rendered += shouldRenderFrame(state, 50.1, 30) ? 1 : 0;
        expect(rendered).toBe(1);
        expect(state.accumulator).toBeGreaterThan(16);
        expect(state.accumulator).toBeLessThan(18);
    });

    test('暂停/初始化后大时间跳变最多连发几帧，随后恢复隔帧节奏', () => {
        const state = newState();
        shouldRenderFrame(state, 0, 30); // 初始化
        // 模拟暂停后恢复：时间跳变 10 秒
        let consecutiveRenders = 0;
        let maxConsecutive = 0;
        for (let i = 0; i < 30; i++) {
            const now = 10000 + i * 16.7;
            if (shouldRenderFrame(state, now, 30)) {
                consecutiveRenders++;
                maxConsecutive = Math.max(maxConsecutive, consecutiveRenders);
            } else {
                consecutiveRenders = 0;
            }
        }
        // 整段欠账被丢弃，只保留最多一个间隔的信用：最多连发 3 帧就回到隔帧节奏。
        // 不丢弃欠账时会连续渲染几百帧。
        expect(maxConsecutive).toBeLessThanOrEqual(3);
    });

    test('默认门控：只在小游戏平台开启', () => {
        expect(defaultSoftwareFrameLimitEnabled(false, false)).toBe(false); // web / native
        expect(defaultSoftwareFrameLimitEnabled(true, false)).toBe(true);   // 任意小游戏（微信/抖音/支付宝/淘宝/OPPO/vivo/华为…）
        expect(defaultSoftwareFrameLimitEnabled(false, true)).toBe(true);   // 微信小程序
        expect(defaultSoftwareFrameLimitEnabled(true, true)).toBe(true);    // 两者都算
    });

    test('60 是"无需软件限帧"的门槛', () => {
        expect(SOFTWARE_FRAME_LIMIT_THRESHOLD).toBe(60);
    });

    describe('pacer 接缝：挂在 onTick 上、退场后逐帧放行', () => {
        let now = 0;
        let original: jest.Mock;
        let pacer: FrameTickTarget;

        const makeLimiter = (platformEnabled = true): SoftwareFrameLimiter => {
            original = jest.fn();
            pacer = { onTick: original };
            return new SoftwareFrameLimiter(() => pacer, platformEnabled);
        };

        beforeEach(() => {
            now = 0;
            jest.spyOn(performance, 'now').mockImplementation(() => now);
        });

        afterEach(() => {
            jest.restoreAllMocks();
        });

        test('target=30 且平台需要时：每两帧只放行一次', () => {
            const limiter = makeLimiter(true);
            limiter.setTarget(30);
            now = 0;
            expect(limiter.attach()).toBe(true);
            const tick = pacer.onTick as () => void;
            tick();                     // t=0
            now = 16.7; tick();         // 累计 16.7 < 33.3 → 跳过
            now = 33.4; tick();         // 累计 33.4 ≥ 33.3 → 放行
            now = 50.1; tick();         // 又跳过
            now = 66.8; tick();         // 放行
            expect(original).toHaveBeenCalledTimes(2);
        });

        test('detach 精确还原原始 onTick，之后逐帧放行', () => {
            const limiter = makeLimiter(true);
            limiter.setTarget(30);
            limiter.attach();
            expect(pacer.onTick).not.toBe(original);
            limiter.detach();
            expect(limiter.attached).toBe(false);
            expect(pacer.onTick).toBe(original);
            const tick = pacer.onTick as () => void;
            for (let i = 0; i < 5; i++) {
                now = i * 16.7;
                tick();
            }
            expect(original).toHaveBeenCalledTimes(5);
        });

        test('平台不需要软件限帧（Web/Native）时从不挂载，逐帧放行（零双重节流）', () => {
            const limiter = makeLimiter(false);
            limiter.setTarget(30);
            expect(limiter.attach()).toBe(false);
            expect(limiter.attached).toBe(false);
            expect(pacer.onTick).toBe(original);
            const tick = pacer.onTick as () => void;
            for (let i = 0; i < 5; i++) {
                now = i * 16.7;
                tick();
            }
            expect(original).toHaveBeenCalledTimes(5);
        });

        test('重复 attach 幂等，不会叠加包装', () => {
            const limiter = makeLimiter(true);
            limiter.setTarget(30);
            now = 0;
            expect(limiter.attach()).toBe(true);
            const wrapped = pacer.onTick;
            expect(limiter.attach()).toBe(false);
            expect(pacer.onTick).toBe(wrapped);
            const tick = pacer.onTick as () => void;
            tick();
            now = 16.7; tick();
            now = 33.4; tick();
            now = 50.1; tick();
            now = 66.8; tick();
            expect(original).toHaveBeenCalledTimes(2);
        });

        test('目标回到 60 后即使仍挂载，也逐帧放行', () => {
            const limiter = makeLimiter(true);
            limiter.setTarget(30);
            limiter.attach();
            limiter.setTarget(60);
            const tick = pacer.onTick as () => void;
            for (let i = 0; i < 5; i++) {
                now = i * 16.7;
                tick();
            }
            expect(original).toHaveBeenCalledTimes(5);
        });

        test('宿主 20fps 一分钟 → 恢复 60fps 的第一秒仍按 30fps 放行（丢掉错过的帧预算）', () => {
            const limiter = makeLimiter(true);
            limiter.setTarget(30);
            now = 0;
            limiter.attach();
            const tick = pacer.onTick as () => void;

            // 宿主只能按 20fps 回调，目标 30：每一帧都该放行，但不应攒下预算。
            for (let i = 0; i < 60 * 20; i++) {
                now += 50;
                tick();
            }
            expect(original).toHaveBeenCalledTimes(60 * 20);

            // 宿主恢复 60fps 后的第一秒：只应有约 30 帧，而不是把一分钟的欠账一次性补成 60 帧。
            original.mockClear();
            for (let i = 0; i < 60; i++) {
                now += 16.7;
                tick();
            }
            expect(original.mock.calls.length).toBeGreaterThanOrEqual(28);
            expect(original.mock.calls.length).toBeLessThanOrEqual(32);
        });

        test('宿主已按目标帧率回调（48/52ms 交替）：不因正常抖动再砍一半', () => {
            const limiter = makeLimiter(true);
            limiter.setTarget(20);            // 50ms 一帧
            now = 0;
            limiter.attach();
            const tick = pacer.onTick as () => void;

            // 6 秒 120 次回调，平均正好 50ms：除第一次不足一帧外应逐帧放行（约 119 帧）。
            // 取余实现会把"第二个 50ms 间隔"丢掉，只放行 60 帧。
            for (let i = 0; i < 120; i++) {
                now += i % 2 === 0 ? 48 : 52;
                tick();
            }
            expect(original.mock.calls.length).toBeGreaterThanOrEqual(118);
            expect(original.mock.calls.length).toBeLessThanOrEqual(120);
        });

        test('联合验收：慢宿主恢复不补帧，恢复后 48/52ms 抖动也不再被砍一半', () => {
            const limiter = makeLimiter(true);
            limiter.setTarget(20);            // 50ms 一帧
            now = 0;
            limiter.attach();
            const tick = pacer.onTick as () => void;

            // 一段慢宿主：10fps 回调（100ms）跑 30 秒，目标一直是 20fps。
            for (let i = 0; i < 300; i++) {
                now += 100;
                tick();
            }
            expect(original).toHaveBeenCalledTimes(300);

            // 宿主恢复到 60fps 的第一秒：按 20fps 放行，最多多 1 帧（保留的那一个间隔的信用），
            // 不能把慢的那 30 秒补回来。取余实现是 20 帧，这里允许 21 帧。
            original.mockClear();
            for (let i = 0; i < 60; i++) {
                now += 16.7;
                tick();
            }
            expect(original.mock.calls.length).toBeGreaterThanOrEqual(20);
            expect(original.mock.calls.length).toBeLessThanOrEqual(21);

            // 同一目标下，宿主按 48/52ms 交替回调：除第一个 48ms 外都应逐帧放行。
            // 两个场景必须在同一只限帧器上一起过：修取余是 60 帧，修恢复却会留下可回放欠账。
            original.mockClear();
            for (let i = 0; i < 120; i++) {
                now += i % 2 === 0 ? 48 : 52;
                tick();
            }
            expect(original.mock.calls.length).toBeGreaterThanOrEqual(118);
            expect(original.mock.calls.length).toBeLessThanOrEqual(120);
        });

        test('业务把 game.frameRate 写回 60：下一 tick 自动卸载限帧器并逐帧放行', () => {
            let live = 30;
            original = jest.fn();
            pacer = { onTick: original };
            const limiter = new SoftwareFrameLimiter(() => pacer, true, () => live);
            limiter.setTarget(30);
            now = 0;
            limiter.attach();
            const tick = pacer.onTick as () => void;

            // 温控压在 30：每两帧放行一次。
            now = 16.7; tick();
            now = 33.4; tick();
            expect(original).toHaveBeenCalledTimes(1);

            live = 60; // 业务绕过温控把目标写回 60
            now = 50.1; tick();
            expect(pacer.onTick).toBe(original);
            expect(limiter.attached).toBe(false);

            original.mockClear();
            const afterDetach = pacer.onTick as () => void;
            for (let i = 0; i < 5; i++) {
                now += 16.7;
                afterDetach();
            }
            expect(original).toHaveBeenCalledTimes(5);
        });

        test('业务把目标改成另一个低于 60 的值：限帧器跟随新目标', () => {
            let live = 30;
            original = jest.fn();
            pacer = { onTick: original };
            const limiter = new SoftwareFrameLimiter(() => pacer, true, () => live);
            limiter.setTarget(30);
            now = 0;
            limiter.attach();
            const tick = pacer.onTick as () => void;

            live = 20;
            now = 16.7; tick();
            expect(limiter.attached).toBe(true);
            expect(limiter.targetFrameRate).toBe(20);

            // 目标 20fps = 每 50ms 一帧：此后 500ms 只应有约 10 帧。
            original.mockClear();
            for (let i = 0; i < 30; i++) {
                now += 16.7;
                tick();
            }
            expect(original.mock.calls.length).toBeGreaterThanOrEqual(9);
            expect(original.mock.calls.length).toBeLessThanOrEqual(11);
        });
    });
});
