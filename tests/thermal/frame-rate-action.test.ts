import { FrameRateAction, createDefaultLimiter } from '../../cocos/thermal/core/actions/frame-rate-action';
import { SoftwareFrameLimiter } from '../../cocos/thermal/core/software-frame-limiter';
import type { FrameTickTarget } from '../../cocos/thermal/core/software-frame-limiter';
import { game } from '../../cocos/game/game';
import { cclegacy } from '../../cocos/core/global-exports';

describe('FrameRateAction', () => {
    test('档位序列：60 -> 45 -> 30 一档档降', () => {
        let current = 60;
        const written: number[] = [];
        const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; written.push(fps); });

        expect(action.stepDown()).toBe(true); // 60 -> 45
        expect(written).toEqual([45]);
        expect(action.stepDown()).toBe(true); // 45 -> 30
        expect(written).toEqual([45, 30]);
        expect(action.stepDown()).toBe(false); // 到底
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
        const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; });

        action.stepDown(); // 45
        action.stepDown(); // 30
        expect(action.stepUp()).toBe(true); // 30 -> 45
        expect(action.stepUp()).toBe(true); // 45 -> 60
        expect(action.stepUp()).toBe(false); // 到顶
        expect(current).toBe(60);
    });

    test('原帧率不在标准档位里（如 90），动态生成阶梯', () => {
        let current = 90;
        const written: number[] = [];
        const action = new FrameRateAction(30, [60, 45, 30], () => current, (fps) => { current = fps; written.push(fps); });

        expect(action.stepDown()).toBe(true); // 90 -> 60
        expect(action.stepDown()).toBe(true); // 60 -> 45
        expect(action.stepDown()).toBe(true); // 45 -> 30
        expect(action.stepDown()).toBe(false); // 到底
        expect(written).toEqual([60, 45, 30]);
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

describe('物理子步：降帧时保证 PhysicsSystem 的 maxSubSteps 够用', () => {
    let savedPhysics: unknown;

    beforeEach(() => {
        savedPhysics = cclegacy.PhysicsSystem;
        game.frameRate = 60;
    });

    afterEach(() => {
        if (savedPhysics === undefined) {
            delete cclegacy.PhysicsSystem;
        } else {
            cclegacy.PhysicsSystem = savedPhysics;
        }
        game.frameRate = 60;
    });

    const makeAction = (): FrameRateAction => new FrameRateAction(
        30, [60, 30], () => game.frameRate, (fps: number) => { game.frameRate = fps; },
    );

    test('降帧到 30 时 maxSubSteps 提到 2，restore 回到 1', () => {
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

    test('没有 PhysicsSystem 时降帧不抛错', () => {
        delete cclegacy.PhysicsSystem;
        const action = makeAction();
        expect(() => action.stepDown()).not.toThrow();
        expect(game.frameRate).toBe(30);
    });

    test('restore does not clobber a maxSubSteps changed by the app after our write', () => {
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

    test('物理未启用/已经够用时不改写 maxSubSteps', () => {
        const sys = { fixedTimeStep: 1 / 60, maxSubSteps: 3 };
        cclegacy.PhysicsSystem = { instance: sys };

        const action = makeAction();
        expect(action.stepDown()).toBe(true);
        expect(sys.maxSubSteps).toBe(3);
    });
});
