import { director, game, Game } from '../../cocos/game';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import * as physics2d from '../../exports/physics-2d-framework';
import '../../exports/physics-2d-builtin';

// 真实注册一次 2D 物理系统，用来验证温控是通过 director 的系统表解析到它的
// （而不是只对测试替身生效）。director.getSystem('PHYSICS_2D') 拿到的是 PhysicsSystem2D 单例。
game.emit(Game.EVENT_PRE_SUBSYSTEM_INIT);
physics2d.PhysicsSystem2D.constructAndRegister();

describe('温控 · 真实 PhysicsSystem2D 的子步预算', () => {
    beforeEach(() => {
        game.frameRate = 60;
    });

    afterEach(() => {
        game.frameRate = 60;
        physics2d.PhysicsSystem2D.instance.maxSubSteps = 1;
    });

    test('director.getSystem("PHYSICS_2D") 能解析到真实系统，降帧时预算被抬到 2', () => {
        const sys = director.getSystem('PHYSICS_2D');
        expect(sys).toBe(physics2d.PhysicsSystem2D.instance);

        const action = new FrameRateAction(
            30, [60, 30], () => game.frameRate, (fps: number) => { game.frameRate = fps; },
        );

        expect(physics2d.PhysicsSystem2D.instance.maxSubSteps).toBe(1);
        expect(action.stepDown()).toBe(true);
        // 30fps → 33.3ms 帧间隔 / 16.7ms 固定步 = 2 步，否则 2D 刚体只有半速
        expect(physics2d.PhysicsSystem2D.instance.maxSubSteps).toBe(2);

        action.restore();
        expect(physics2d.PhysicsSystem2D.instance.maxSubSteps).toBe(1);
    });

    test('真实系统上，业务在温控写入之后改的值不会被 restore 覆盖', () => {
        const action = new FrameRateAction(
            30, [60, 30], () => game.frameRate, (fps: number) => { game.frameRate = fps; },
        );

        action.stepDown();
        expect(physics2d.PhysicsSystem2D.instance.maxSubSteps).toBe(2);

        physics2d.PhysicsSystem2D.instance.maxSubSteps = 3;   // 业务自己改
        action.restore();
        expect(physics2d.PhysicsSystem2D.instance.maxSubSteps).toBe(3);
    });
});
