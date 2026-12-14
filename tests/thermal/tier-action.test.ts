import { TIER_APPLIERS, TierAction } from '../../cocos/thermal/core/actions/tier-action';
import { ladderFromAxes } from '../../cocos/thermal/core/tier-ladder';
import type { ThermalTier } from '../../cocos/thermal/core/types';

/** 最小杠杆替身：记录当前档位，与真实动作的 stepDown/stepUp 语义一致 */
const makeLever = (levels: number[]): any => {
    let i = 0;
    return {
        levels,
        stepDown: jest.fn(() => {
            if (i >= levels.length - 1) {
                return false;
            }
            i += 1;
            return true;
        }),
        stepUp: jest.fn(() => {
            if (i <= 0) {
                return false;
            }
            i -= 1;
            return true;
        }),
        restore: jest.fn(() => { i = 0; }),
        getCurrent: jest.fn(() => levels[i]),
    };
};

const BASE: ThermalTier = { frameRate: 60, scale: 1.0 };
const LADDER = ladderFromAxes({ scale: [1.0, 0.85, 0.7], frameRate: [60, 30] }, BASE);

const build = (ladder: ThermalTier[] = LADDER) => {
    const scaleAction = makeLever([1, 0.85, 0.7]);
    const frameRateAction = makeLever([60, 30]);
    const action = new TierAction(ladder, { frameRateAction, scaleAction });
    return { action, scaleAction, frameRateAction };
};

describe('tier-action · TIER_APPLIERS 注册表（§4.4）', () => {
    test('一期只注册 frameRate / scale 两个字段', () => {
        expect(Object.keys(TIER_APPLIERS)).toEqual(['frameRate', 'scale']);
    });

    test('加字段只加一项：未注册的键不会被执行', () => {
        expect(TIER_APPLIERS.bloom).toBeUndefined();
    });
});

describe('tier-action · applyTier', () => {
    test('索引 0 = base：在 base 上 apply 不产生任何动作', () => {
        const { action, scaleAction, frameRateAction } = build();
        expect(action.getCurrent()).toBe(0);
        expect(action.applyTier(0)).toBe(false);
        expect(scaleAction.stepDown).not.toHaveBeenCalled();
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();
    });

    test('任意跳档：逐字段走到目标值，索引随之更新', () => {
        const { action, scaleAction, frameRateAction } = build();
        expect(action.applyTier(3)).toBe(true);
        expect(action.getCurrent()).toBe(3);
        expect(scaleAction.getCurrent()).toBe(0.7);
        expect(frameRateAction.getCurrent()).toBe(30);
        expect(action.applyTier(0)).toBe(true);
        expect(scaleAction.getCurrent()).toBe(1);
        expect(frameRateAction.getCurrent()).toBe(60);
    });

    test('一档改两项：applyTier 会把两个字段都应用（执行器本身支持，限制只在状态机的单步判定）', () => {
        const both = ladderFromAxes({ scale: [1.0, 0.7], frameRate: [60, 30] }, BASE);
        const single: ThermalTier[] = [both[0], { frameRate: 30, scale: 0.7 }];
        const { action, scaleAction, frameRateAction } = build(single);
        expect(action.applyTier(1)).toBe(true);
        expect(scaleAction.getCurrent()).toBe(0.7);
        expect(frameRateAction.getCurrent()).toBe(30);
    });

    test('fields 过滤 + stepLimit=1：只动指定的一个字段、只走一档', () => {
        const { action, scaleAction, frameRateAction } = build();
        expect(action.applyTier(2, { fields: ['scale'], stepLimit: 1 })).toBe(true);
        expect(scaleAction.getCurrent()).toBe(0.85);
        expect(frameRateAction.getCurrent()).toBe(60);
        expect(scaleAction.stepDown).toHaveBeenCalledTimes(1);
    });

    test('目标不可达（杠杆到底）时不打转、返回 false', () => {
        const scaleAction = makeLever([1, 0.85, 0.7]);
        const frameRateAction = makeLever([30]);
        const action = new TierAction(LADDER, { frameRateAction, scaleAction });
        scaleAction.stepDown = jest.fn(() => false);
        expect(action.applyTier(2, { fields: ['scale'] })).toBe(false);
        expect(scaleAction.stepDown).toHaveBeenCalledTimes(1);
    });

    test('杠杆"返回成功但值没变"时立即停（防止替身打转）', () => {
        const stuck = {
            stepDown: jest.fn(() => true),
            stepUp: jest.fn(() => true),
            restore: jest.fn(),
            getCurrent: jest.fn(() => 1.0),
        };
        const action = new TierAction(LADDER, { scaleAction: stuck });
        expect(action.applyTier(2, { fields: ['scale'] })).toBe(true);
        expect(stuck.stepDown).toHaveBeenCalledTimes(1);
    });

    test('越界索引钳到 [0, N-1]（静默）', () => {
        const { action } = build();
        expect(action.applyTier(99)).toBe(true);
        expect(action.getCurrent()).toBe(3);
        expect(action.applyTier(-100)).toBe(true);
        expect(action.getCurrent()).toBe(0);
    });
});

describe('tier-action · 阶梯与索引管理', () => {
    test('getLadder 返回副本', () => {
        const { action } = build();
        const ladder = action.getLadder();
        ladder[1].scale = 0.1;
        expect(action.getLadder()[1].scale).toBe(1);
    });

    test('setLadder 把越界索引钳进新表', () => {
        const { action } = build();
        action.setCurrent(3);
        action.setLadder([BASE, { scale: 0.85 }]);
        expect(action.getCurrent()).toBe(1);
    });

    test('空阶梯时 applyTier 是 no-op', () => {
        const action = new TierAction([], {});
        expect(action.applyTier(1)).toBe(false);
    });

    test('getTier 返回目标档的副本（越界返回 null）', () => {
        const { action } = build();
        expect(action.getTier(1)).toEqual({ frameRate: 30, scale: 1 });
        expect(action.getTier(99)).toEqual({ frameRate: 30, scale: 0.7 });
        expect(new TierAction([], {}).getTier(0)).toBeNull();
    });
});
