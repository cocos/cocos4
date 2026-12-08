import { FrameRateAction, createDefaultLimiter } from '../../cocos/thermal/core/actions/frame-rate-action';
import { SoftwareFrameLimiter } from '../../cocos/thermal/core/software-frame-limiter';
import type { FrameTickTarget } from '../../cocos/thermal/core/software-frame-limiter';
import { game } from '../../cocos/game/game';
import { director } from '../../cocos/game/director';
import { cclegacy } from '../../cocos/core/global-exports';

describe('FrameRateAction', () => {
    test('档位序列：60 -> 30 -> 20 一档档降', () => {
        let current = 60;
        const written: number[] = [];
        const action = new FrameRateAction(20, [60, 30, 20], () => current, (fps) => { current = fps; written.push(fps); });

        expect(action.stepDown()).toBe(true); // 60 -> 30
        expect(written).toEqual([30]);
        expect(action.stepDown()).toBe(true); // 30 -> 20
        expect(written).toEqual([30, 20]);
        expect(action.stepDown()).toBe(false); // 到底
    });

    test('非整数分频的档位被拒绝：60Hz 下 45 不会进档位表', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            let current = 60;
            const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; });
            expect(action.getTiers()).toEqual([60, 30]);
            expect(action.getLevels()).toEqual([60, 30]);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('frameRate 45 rejected'));
        } finally {
            warn.mockRestore();
        }
    });

    test('E02：外部改了 game.frameRate 后，stepDown 以实时值为准', () => {
        let current = 60;
        const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; });

        // 外部（项目的 setFps、其他系统）把它改到 30
        current = 30;
        expect(action.stepDown()).toBe(false);      // 已经在地板，不能"降"成 60
        expect(current).toBe(30);

        // 外部改回 60：这一下应当真正降到 30
        current = 60;
        expect(action.stepDown()).toBe(true);
        expect(current).toBe(30);
    });

    test('E05：minFrameRate 等于原帧率 = 钉住（buildLevels 退化成单元素，stepDown 恒 false）', () => {
        let current = 60;
        const action = new FrameRateAction(60, [60, 30], () => current, (fps) => { current = fps; });

        expect(action.stepDown()).toBe(false);
        expect(action.stepUp()).toBe(false);
        expect(current).toBe(60);
    });

    test('N1：外部把帧率设成 120 时，第一档降到表内 top 档 60（不能一跳到底）', () => {
        let current = 60;
        const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; });

        current = 120;                              // 120Hz 设备把 game.frameRate 设成 120
        expect(action.stepDown()).toBe(true);
        expect(current).toBe(60);                   // 期望 60，而不是直接 30
    });

    test('到底不再降，stepDown 返回 false', () => {
        let current = 30;
        const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; });

        expect(action.stepDown()).toBe(false);
    });

    test('restore 还原到原帧率', () => {
        let current = 60;
        const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; });

        action.stepDown(); // 45
        action.stepDown(); // 30
        expect(current).toBe(30);
        action.restore();
        expect(current).toBe(60);
    });

    test('stepUp 一档档升，到原帧率封顶', () => {
        let current = 60;
        const action = new FrameRateAction(20, [60, 30, 20], () => current, (fps) => { current = fps; });

        action.stepDown(); // 30
        action.stepDown(); // 20
        expect(action.stepUp()).toBe(true); // 20 -> 30
        expect(action.stepUp()).toBe(true); // 30 -> 60
        expect(action.stepUp()).toBe(false); // 到顶
        expect(current).toBe(60);
    });

    test('原帧率 90：60 是 1.5 分频被拒，动态生成 45 / 30 两档', () => {
        let current = 90;
        const written: number[] = [];
        const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; written.push(fps); });

        expect(action.stepDown()).toBe(true); // 90 -> 45
        expect(action.stepDown()).toBe(true); // 45 -> 30
        expect(action.stepDown()).toBe(false); // 到底
        expect(written).toEqual([45, 30]);
        action.restore();
        expect(current).toBe(90);
    });

    test('原帧率低于地板时不降也不升', () => {
        let current = 25;
        const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; });

        expect(action.stepDown()).toBe(false);
        expect(action.stepUp()).toBe(false);
        expect(current).toBe(25); // 帧率始终不被改动
    });

    describe('软件限帧联动：只在温控自己把帧率压到 60 以下期间挂载', () => {
        const makeLimiter = (): { pacer: FrameTickTarget; limiter: SoftwareFrameLimiter } => {
            const pacer: FrameTickTarget = { onTick: (): void => { /* 原始回调 */ } };
            return { pacer, limiter: new SoftwareFrameLimiter(() => pacer, true) };
        };

        test('降到 60 以下时挂载，升回原帧率时卸载并还原 onTick', () => {
            let current = 60;
            const { pacer, limiter } = makeLimiter();
            const original = pacer.onTick;
            const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; }, limiter);

            expect(action.stepDown()).toBe(true);   // 60 -> 30
            expect(limiter.attached).toBe(true);
            expect(limiter.targetFrameRate).toBe(30);
            expect(pacer.onTick).not.toBe(original);

            expect(action.stepUp()).toBe(true);     // 30 -> 60
            expect(limiter.attached).toBe(false);
            expect(pacer.onTick).toBe(original);
        });

        test('项目原帧率本来就在 60 以下时不挂载（保持 v4.0.0 行为）', () => {
            let current = 30;
            const { pacer, limiter } = makeLimiter();
            const original = pacer.onTick;
            const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; }, limiter);

            expect(action.stepDown()).toBe(false);
            expect(limiter.attached).toBe(false);
            expect(pacer.onTick).toBe(original);
        });

        test('restore 卸载限帧并还原 onTick', () => {
            let current = 60;
            const { pacer, limiter } = makeLimiter();
            const original = pacer.onTick;
            const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; }, limiter);

            action.stepDown();
            expect(limiter.attached).toBe(true);
            action.restore();
            expect(current).toBe(60);
            expect(limiter.attached).toBe(false);
            expect(pacer.onTick).toBe(original);
        });

        test('setTiers 还原原帧率时同样卸载限帧', () => {
            let current = 60;
            const { limiter } = makeLimiter();
            const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; }, limiter);

            action.stepDown();
            expect(limiter.attached).toBe(true);
            action.setTiers([60, 45, 30]);
            expect(current).toBe(60);
            expect(limiter.attached).toBe(false);
        });

        test('业务把 game.frameRate 写回 60 后，stepUp 到顶也必须卸载旧的 30fps 限帧', () => {
            let current = 60;
            const { pacer, limiter } = makeLimiter();
            const original = pacer.onTick;
            const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; }, limiter);

            action.stepDown();
            expect(limiter.attached).toBe(true);

            current = 60; // 业务绕过温控写回 60
            expect(action.stepUp()).toBe(false); // 已经到顶，没有档位可升
            expect(limiter.attached).toBe(false);
            expect(pacer.onTick).toBe(original);
        });

        test('业务把 game.frameRate 写回 60 后，getCurrent 也会让旧限帧器停压', () => {
            let current = 60;
            const { pacer, limiter } = makeLimiter();
            const original = pacer.onTick;
            const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; }, limiter);

            action.stepDown();
            current = 60;
            expect(action.getCurrent()).toBe(60);
            expect(limiter.attached).toBe(false);
            expect(pacer.onTick).toBe(original);
        });

        test('业务写回 60 后再换表（keepCurrent）：不能把旧限帧器重新挂回 30', () => {
            let current = 60;
            const { limiter } = makeLimiter();
            const action = new FrameRateAction(30, [60, 30], () => current, (fps) => { current = fps; }, limiter);

            action.stepDown();
            expect(limiter.attached).toBe(true);

            current = 60;
            action.setTiers([60, 30], 30, true);
            expect(current).toBe(60); // 不闪回、也不写低档
            expect(limiter.attached).toBe(false);
        });
    });

    describe('默认限帧器的接缝', () => {
        test('解析到真实 game 的 pacer（Game 未暴露访问器，字段名一变就失效）', () => {
            const pacer = (game as unknown as { _pacer?: FrameTickTarget | null })._pacer;
            expect(pacer).toBeTruthy();
            expect(pacer?.onTick).toBeTruthy();

            const limiter = createDefaultLimiter();
            const getPacer = (limiter as unknown as { _getPacer: () => FrameTickTarget | null })._getPacer;
            expect(getPacer()).toBe(pacer);
        });
    });
});

describe('物理子步预算：3D / 2D 两套系统都要够用', () => {
    let savedPhysics: unknown;

    beforeEach(() => {
        savedPhysics = cclegacy.PhysicsSystem;
        game.frameRate = 60;
        // 默认没有 2D 物理：避免本组用例碰到真实注册的 PhysicsSystem2D 单例。
        jest.spyOn(director, 'getSystem').mockReturnValue(undefined);
    });

    afterEach(() => {
        if (savedPhysics === undefined) {
            delete cclegacy.PhysicsSystem;
        } else {
            cclegacy.PhysicsSystem = savedPhysics;
        }
        game.frameRate = 60;
        jest.restoreAllMocks();
    });

    const makeAction = (tiers: number[] = [60, 30], floor = 30): FrameRateAction => new FrameRateAction(
        floor, tiers, () => game.frameRate, (fps: number) => { game.frameRate = fps; },
    );

    /** 让 director.getSystem('PHYSICS_2D') 返回给的 2D 系统（字符串 ID 与引擎一致）。 */
    const register2D = (sys: { fixedTimeStep: number, maxSubSteps: number } | null): void => {
        (director.getSystem as jest.Mock).mockImplementation(
            (name: string) => (name === 'PHYSICS_2D' ? sys ?? undefined : undefined),
        );
    };

    test('3D：降帧到 30 时 maxSubSteps 提到 2，restore 回到 1', () => {
        const sys = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        cclegacy.PhysicsSystem = { instance: sys };

        const action = makeAction();
        expect(action.stepDown()).toBe(true);
        expect(game.frameRate).toBe(30);
        expect(sys.maxSubSteps).toBe(2);

        action.restore();
        expect(game.frameRate).toBe(60);
        expect(sys.maxSubSteps).toBe(1);
    });

    test('2D：降帧到 30 时 PhysicsSystem2D.maxSubSteps 也要提到 2（半速主因）', () => {
        const sys2D = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        register2D(sys2D);

        const action = makeAction();
        expect(action.stepDown()).toBe(true);
        expect(sys2D.maxSubSteps).toBe(2);

        action.restore();
        expect(sys2D.maxSubSteps).toBe(1);
    });

    test('3D 与 2D 同时启用时两套都要补偿、也都要还原', () => {
        const sys3D = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        const sys2D = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        cclegacy.PhysicsSystem = { instance: sys3D };
        register2D(sys2D);

        const action = makeAction([60, 30, 15], 15);
        action.stepDown();                     // 60 -> 30
        expect(sys3D.maxSubSteps).toBe(2);
        expect(sys2D.maxSubSteps).toBe(2);

        action.stepDown();                     // 30 -> 15，需要 4 步
        expect(sys3D.maxSubSteps).toBe(4);
        expect(sys2D.maxSubSteps).toBe(4);

        action.restore();
        expect(sys3D.maxSubSteps).toBe(1);
        expect(sys2D.maxSubSteps).toBe(1);
    });

    test('2D 物理的 fixedTimeStep 是 1/120 时按 4 步补偿（不是写死 2）', () => {
        const sys2D = { fixedTimeStep: 1 / 120, maxSubSteps: 1 };
        register2D(sys2D);

        const action = makeAction();
        action.stepDown();                     // 30fps，间隔 33.3ms / 8.33ms = 4 步
        expect(sys2D.maxSubSteps).toBe(4);
    });

    test('没有 3D / 2D 物理时降帧不抛错', () => {
        delete cclegacy.PhysicsSystem;
        register2D(null);
        const action = makeAction();
        expect(() => action.stepDown()).not.toThrow();
        expect(game.frameRate).toBe(30);
    });

    test('restore 不覆盖业务在我们写入之后改的值（3D）', () => {
        const sys = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        cclegacy.PhysicsSystem = { instance: sys };
        const action = makeAction();

        expect(action.stepDown()).toBe(true);
        expect(sys.maxSubSteps).toBe(2);
        // 应用在温控运行期间自己改成了 4（不是温控写的值）
        sys.maxSubSteps = 4;

        action.restore();
        expect(sys.maxSubSteps).toBe(4);
    });

    test('restore 不覆盖业务在我们写入之后改的值（2D）', () => {
        const sys2D = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        register2D(sys2D);
        const action = makeAction();

        action.stepDown();
        expect(sys2D.maxSubSteps).toBe(2);
        sys2D.maxSubSteps = 5;

        action.restore();
        expect(sys2D.maxSubSteps).toBe(5);
    });

    test('业务在两次降档之间改过值时，restore 回到业务的值而不是最初的值', () => {
        const sys = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        cclegacy.PhysicsSystem = { instance: sys };
        const action = makeAction([60, 30, 15], 15);

        action.stepDown();                     // 60 -> 30：温控写 2（基线 1）
        expect(sys.maxSubSteps).toBe(2);
        sys.maxSubSteps = 3;                   // 业务随后改成 3

        action.stepDown();                     // 30 -> 15：温控写 4
        expect(sys.maxSubSteps).toBe(4);

        action.restore();
        expect(sys.maxSubSteps).toBe(3);       // 不能覆盖成最初的 1，也不能留 4
    });

    test('业务连改两次：再次接管时以最终业务值为基线，不被旧基线覆盖', () => {
        const sys = { fixedTimeStep: 1 / 60, maxSubSteps: 1 };
        cclegacy.PhysicsSystem = { instance: sys };
        const action = makeAction([60, 30, 10], 10);

        action.stepDown();                     // 60 -> 30：温控写 2（基线 1）
        expect(sys.maxSubSteps).toBe(2);
        sys.maxSubSteps = 3;                   // 业务第一次改：3
        action.stepUp();                       // 30 -> 60：需要 1 ≤ 3，不写；基线应刷成 3
        expect(sys.maxSubSteps).toBe(3);

        sys.maxSubSteps = 5;                   // 业务第二次改：5（温控此时没在写）
        action.stepDown();                     // 60 -> 30：需要 2 ≤ 5，不写；基线应刷成 5
        expect(sys.maxSubSteps).toBe(5);
        action.stepDown();                     // 30 -> 10：需要 6 > 5，写 6
        expect(sys.maxSubSteps).toBe(6);

        action.restore();
        expect(sys.maxSubSteps).toBe(5);       // 不是旧基线 3
    });

    test('物理已经够用时不改写 maxSubSteps', () => {
        const sys = { fixedTimeStep: 1 / 60, maxSubSteps: 3 };
        cclegacy.PhysicsSystem = { instance: sys };

        const action = makeAction();
        expect(action.stepDown()).toBe(true);
        expect(sys.maxSubSteps).toBe(3);
    });
});
