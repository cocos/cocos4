import {
    SOFTWARE_FRAME_LIMIT_THRESHOLD,
    SoftwareFrameLimiter,
    defaultSoftwareFrameLimitEnabled,
    shouldRenderFrame,
} from '../../cocos/thermal/auto/software-frame-limiter';
import type { FrameLimiterState, FrameTickTarget } from '../../cocos/thermal/auto/software-frame-limiter';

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

    test('暂停/初始化后大时间跳变被封顶，快速恢复隔帧节奏', () => {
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
        // 封顶 100ms 后，最多连续渲染约 5 帧就回到隔帧节奏（不封顶时会连续渲染几十帧）
        expect(maxConsecutive).toBeLessThanOrEqual(5);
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
    });
});
