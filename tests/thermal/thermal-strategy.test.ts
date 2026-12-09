import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';

describe('ThermalStrategy', () => {
    const makeClock = (start = 0) => {
        let t = start;
        return {
            now: (): number => t,
            advance: (ms: number): void => { t += ms; },
        };
    };

    // 默认：trigger 10%，cooldown 10s。targetMs = 100 时 diff >= +10% 才降档。

    test('默认 10% 触发，冷却 10s 内不重复动作', () => {
        const clock = makeClock(0);
        const s = new ThermalStrategy({}, clock.now);
        expect(s.update(110, 100)).toBe('DOWN'); // 恰好 10%
        clock.advance(1000);
        expect(s.update(150, 100)).toBe('NONE'); // 冷却期内
        clock.advance(9000); // 累计 10s
        expect(s.update(110, 100)).toBe('DOWN'); // 冷却结束
    });

    test('边界：9% 不触发，10% 触发', () => {
        const clock = makeClock(0);
        const s = new ThermalStrategy({}, clock.now);
        expect(s.update(109, 100)).toBe('NONE');
        expect(s.update(110, 100)).toBe('DOWN');
    });

    test('帧时间低于预算也永远不升档（只降不升）', () => {
        const clock = makeClock(0);
        const s = new ThermalStrategy({}, clock.now);
        for (let i = 0; i < 30; i++) {
            expect(s.update(50, 100)).toBe('NONE');
            clock.advance(1000);
        }
    });

    test('reset 只清冷却，下一次超阈值立即可降档', () => {
        const clock = makeClock(0);
        const s = new ThermalStrategy({}, clock.now);
        expect(s.update(110, 100)).toBe('DOWN');
        s.reset();
        expect(s.update(110, 100)).toBe('DOWN');
    });

    test('换阈值立即生效', () => {
        const clock = makeClock(0);
        const s = new ThermalStrategy({}, clock.now);
        expect(s.update(105, 100)).toBe('NONE'); // 5% < 10%
        s.setThreshold(5);
        expect(s.update(105, 100)).toBe('DOWN'); // 5% >= 5%
    });

    test('目标帧时间跟着当前帧率走（不缓存）', () => {
        const clock = makeClock(0);
        const s = new ThermalStrategy({}, clock.now);
        expect(s.update(20, 16.67)).toBe('DOWN'); // 60fps 预算：+20%
        clock.advance(10000); // 过冷却
        expect(s.update(20, 33.33)).toBe('NONE'); // 30fps 预算：-40%，但不升档
    });
});
