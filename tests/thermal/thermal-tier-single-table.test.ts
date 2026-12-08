import { director } from '../../cocos/game/director';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';

/**
 * 「一张表」不变量（领导 12/7 意见 4）：
 * - 阶梯声明的取值就是杠杆可执行的档位；
 * - 非整数分频的帧率（60Hz 下的 45）设表期被拒绝；
 * - 回调同时给出声明值与真实落点，两者不再打架。
 */
describe('Thermal · 阶梯与杠杆一张表', () => {
    beforeEach(() => {
        jest.spyOn(director, 'on').mockImplementation((t: any, cb: any) => cb);
        jest.spyOn(director, 'off').mockImplementation((t: any, cb: any) => cb);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    const build = (opts: { minFrameRate?: number; frameRateTiers?: number[] } = {}) => {
        let fps = 60;
        let scale = 1;
        const minFrameRate = opts.minFrameRate ?? 30;
        const fr = new FrameRateAction(
            minFrameRate, opts.frameRateTiers ?? [60, 30], () => fps, (v: number) => { fps = v; },
        );
        const sa = new ScaleAction(0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; });
        const sampler = {
            start: () => { /* noop */ }, stop: () => { /* noop */ }, reset: jest.fn(),
            getAverageFrameTimeMs: () => 20, getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE' as const, setThreshold: jest.fn(), setRecoverThreshold: jest.fn(),
            setRecoverWindowSeconds: jest.fn(), setCooldownSeconds: jest.fn(), reset: jest.fn(),
        };
        const c = new ThermalController(
            { warmupSeconds: 0, minFrameRate: opts.minFrameRate }, sampler as any, strategy as any,
            fr as any, sa as any, () => fps, () => 0,
        );
        return { c, read: () => ({ fps, scale }) };
    };

    test('领导那条配置 45 / 0.8：45 被拒、0.8 精确生效，回调不再报假数', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build();
        const changes: any[] = [];
        c.onTierChange((index, tier, applied) => changes.push({ index, tier, applied }));

        c.enable();
        c.setDowngradeLadder([{ frameRate: 45, scale: 0.8 }], { base: { frameRate: 60, scale: 1.0 } });

        // 45 在设表期就被拒绝（继承 base 的 60），阶梯里留下的是可执行值
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('frameRate=45 rejected'));
        expect(c.getDowngradeLadder().map((t) => ({ fps: t.frameRate, scale: t.scale }))).toEqual([
            { fps: 60, scale: 1 },
            { fps: 60, scale: 0.8 },
        ]);

        expect(c.stepDown()).toBe(true);
        // 落点：60 / 0.8 —— 0.8 现在是真档位，不会越过去掉到 0.7
        expect(read()).toEqual({ fps: 60, scale: 0.8 });
        expect(c.getState()).toMatchObject({ frameRate: 60, shadingScale: 0.8 });

        // 回调：声明值 == 真实落点
        const last = changes[changes.length - 1];
        expect(last.index).toBe(1);
        expect(last.tier).toEqual({ frameRate: 60, scale: 0.8 });
        expect(last.applied).toEqual({ frameRate: 60, scale: 0.8 });
        c.disable();
    });

    test('阶梯写 30 / 0.8：两个字段都精确落地（一张表）', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build();
        const actions: any[] = [];
        c.onAction((e) => actions.push({ lever: e.lever, from: e.from, to: e.to }));

        c.enable();
        c.setDowngradeLadder([{ frameRate: 30, scale: 0.8 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(c.stepDown()).toBe(true);

        expect(read()).toEqual({ fps: 30, scale: 0.8 });
        // 0.8 是精确落点，不是越过去的 0.7
        expect(actions).toEqual([
            { lever: 'frameRate', from: 60, to: 30 },
            { lever: 'scale', from: 1, to: 0.8 },
        ]);
        c.disable();
    });

    test('onApply 的 ctx.applied 与 getState 同源', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build();
        const contexts: any[] = [];
        c.enable();
        c.setDowngradeLadder([
            { frameRate: 30, scale: 0.8, onApply: (ctx) => contexts.push(ctx) },
        ], { base: { frameRate: 60, scale: 1.0 } });

        expect(c.stepDown()).toBe(true);
        expect(contexts).toHaveLength(1);
        expect(contexts[0].applied).toEqual({ frameRate: 30, scale: 0.8 });
        expect(contexts[0].applied).toEqual({
            frameRate: c.getState().frameRate,
            scale: c.getState().shadingScale,
        });
        c.disable();
    });

    test('设表期就体检：低于地板的档位当场告警', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build();
        c.enable();
        c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('not an executable level'));
        c.disable();
    });

    test('业务档位（只有 onApply）不会顺手改掉另一根杠杆的表', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build();
        const applied: string[] = [];
        c.enable();
        c.setDowngradeLadder([{ onApply: () => applied.push('tier1') }], { base: { frameRate: 60, scale: 1.0 } });
        expect(c.stepDown()).toBe(true);
        expect(applied).toEqual(['tier1']);
        // 没有声明任何帧率/分辨率取值，杠杆表保持默认
        expect(c.getState()).toMatchObject({ frameRate: 60, shadingScale: 1 });
        c.disable();
    });

    test('分频判据用杠杆的天花板，不用声明的 base：base=30 时 20fps 仍然可执行', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        // 引擎 60Hz、地板 20（60 的 1/3，合法）；设备分档把"正常画质"声明成 30fps
        const { c, read } = build({ minFrameRate: 20, frameRateTiers: [60, 30, 20] });
        c.enable();
        c.setDowngradeLadder([{ frameRate: 20 }], { base: { frameRate: 30 } });

        // 20 是 60 的分频、也在杠杆档位表里：不许被 base=30 误判成"非整数分频"而改成死档
        expect(c.getDowngradeLadder().map((t) => t.frameRate)).toEqual([30, 20]);
        expect(c.stepDown()).toBe(true);
        expect(read().fps).toBe(20);
        c.disable();
    });

    test('降档期 unreachable 告警按声明值去重：换表后的新值会再告警', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c } = build();
        const unreachable = (): string[] => warn.mock.calls
            .map((a) => String(a[0]))
            .filter((m) => m.indexOf('unreachable') >= 0);
        c.enable();

        // 地板 0.7、声明 0.5：能降档，但落不到声明值。
        c.setDowngradeLadder([{ scale: 0.5 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(c.stepDown()).toBe(true);
        expect(unreachable()).toHaveLength(1);
        expect(unreachable()[0]).toContain('scale=0.5');

        // 换表成另一个仍不可达的值：同一索引、同一字段，必须再告警。
        c.setDowngradeLadder([{ scale: 0.4 }], { base: { frameRate: 60, scale: 1.0 } });
        expect(c.stepDown()).toBe(true);
        expect(unreachable()).toHaveLength(2);
        expect(unreachable()[1]).toContain('scale=0.4');
        c.disable();
    });

    test('纯业务阶梯：base 20fps / 0.8 可达（并进档位表，默认档位不丢）', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build({ minFrameRate: 15 });
        c.enable();
        // 每一档都只有 onApply，数值只在 base 声明：旧实现因为"字段只有一个取值"跳过同步，
        // 20fps / 0.8 不在杠杆表里，落成地板 15fps / 0.7。
        c.setDowngradeLadder([{ onApply: () => { /* biz */ } }], { base: { frameRate: 20, scale: 0.8 } });

        expect(read()).toEqual({ fps: 20, scale: 0.8 });
        expect(c.getState()).toMatchObject({ frameRate: 20, shadingScale: 0.8 });
        expect(c.getTier()).toBe(0);
        expect(c.getDowngradeLadder()[0]).toEqual({ frameRate: 20, scale: 0.8 });
        // 合并而不是整表替换：杠杆自己的默认档位还在
        expect(c.getFrameRateTiers()).toContain(30);
        expect(c.getScaleTiers()).toContain(0.85);
        c.disable();
    });

    test('setBase 到 20 / 0.8：换 base 后当前档重放到 20 / 0.8', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build({ minFrameRate: 15 });
        c.enable();
        c.setDowngradeLadder([{ onApply: () => { /* biz */ } }], { base: { frameRate: 60, scale: 1.0 } });
        expect(read()).toEqual({ fps: 60, scale: 1 });

        c.setBase({ frameRate: 20, scale: 0.8 });
        expect(read()).toEqual({ fps: 20, scale: 0.8 });
        expect(c.getTier()).toBe(0);
        c.disable();
    });

    test('轴展开阶梯：setBase 20 / 0.8 也能落地（base 先并进杠杆档位表）', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
        const { c, read } = build({ minFrameRate: 15 });
        c.enable();
        // 没有用户阶梯：走两轴展开路径，base 20/0.8 一样不能落到地板。
        c.setBase({ frameRate: 20, scale: 0.8 });
        expect(read()).toEqual({ fps: 20, scale: 0.8 });
        expect(c.getTier()).toBe(0);
        c.disable();
    });
});
