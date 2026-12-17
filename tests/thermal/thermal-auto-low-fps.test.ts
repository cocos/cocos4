import { director, DirectorEvent } from '../../cocos/game/director';
import { FrameTimeSampler } from '../../cocos/thermal/auto/frame-time-sampler';
import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';

interface Listener { cb: () => void; thisArg: unknown }

/**
 * 低帧率设备仍要能降档：覆盖度必须用**未钳制**的原始帧间隔。
 * 单帧钳制是为了挡尖刺，不是把慢机器的帧"压扁"；用钳制值累加覆盖度时，
 * 8fps 每秒只攒 cap(50ms) × 8 = 400ms，永远够不到半个窗口，温控一档都不降。
 */
describe('低帧率设备仍会降档（覆盖度用原始帧间隔）', () => {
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

    const build = (opts: { triggerPercent?: number; spikeCapFactor?: number } = {}) => {
        let fps = 60;
        const triggerPercent = opts.triggerPercent ?? 10;
        const sampler = new FrameTimeSampler(20, () => now);
        const strategy = new ThermalStrategy({ triggerPercent, cooldownSeconds: 0 }, () => now);
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
        const controller = new ThermalAutoController(
            {
                warmupSeconds: 0,
                windowSeconds: 20,
                triggerPercent,
                cooldownSeconds: 0,
                spikeCapFactor: opts.spikeCapFactor ?? 3,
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
        return { controller, sampler };
    };

    test('启动即 8fps：约 10s 有效覆盖后降档，而不是永远停在基准档', () => {
        const { controller } = build();
        for (let i = 0; i < 96; i++) {
            frame(125);   // 12s @ 8fps，帧间隔远超 50ms 的钳制上限
        }
        expect(controller.getTier()).toBeGreaterThanOrEqual(1);
    });

    test('spikeCapFactor=1 + 20fps + trigger=20%：覆盖度不再被钳制压住，仍能降档', () => {
        const { controller } = build({ triggerPercent: 20, spikeCapFactor: 1 });
        for (let i = 0; i < 240; i++) {
            frame(50);    // 12s @ 20fps，钳制上限约 21ms
        }
        expect(controller.getTier()).toBeGreaterThanOrEqual(1);
    });

    test('采样器：覆盖度用原始间隔，均值仍用钳制值', () => {
        const sampler = new FrameTimeSampler(20, () => now);
        sampler.start();
        sampler.setFrameTimeCapMs(50);
        for (let i = 0; i < 80; i++) {
            now += 125;
            fire(DirectorEvent.BEFORE_UPDATE);
        }
        // 80 帧 × 125ms = 10s 真实覆盖；均值仍是钳制后的 50ms
        expect(sampler.getCoverageMs()).toBeCloseTo(10000, 0);
        expect(sampler.getAverageFrameTimeMs()).toBeCloseTo(50, 1);
        sampler.stop();
    });
});
