import { Framebuffer, Rect, RenderPass } from '../../cocos/gfx';
import * as commands from '../../cocos/gfx/webgl2/webgl2-commands';
import { WebGL2DeviceManager } from '../../cocos/gfx/webgl2/webgl2-define';
import { WebGL2PrimaryCommandBuffer } from '../../cocos/gfx/webgl2/webgl2-primary-command-buffer';

describe('WebGL2 implicit MSAA resolve', () => {
    afterEach(() => { jest.restoreAllMocks(); });

    test.each([new Rect(0, 0, 960, 720), new Rect(200, 100, 600, 400)])(
        'resolves the original render area %j regardless of the last draw scissor', (area) => {
            const scissor = jest.fn();
            const cache = { scissorRect: new Rect().copy(area) };
            const device = { gl: { scissor }, getStateCache: () => cache };
            jest.spyOn(WebGL2DeviceManager, 'instance', 'get').mockReturnValue(device as unknown as typeof WebGL2DeviceManager.instance);
            jest.spyOn(commands, 'WebGL2CmdFuncBeginRenderPass').mockImplementation(() => {});
            const resolved: Rect[] = [];
            jest.spyOn(commands, 'WebGL2CmdFuncBlitTexture').mockImplementation(() => {
                resolved.push(new Rect().copy(cache.scissorRect));
            });
            const framebuffer = {
                getGpuFramebuffer: () => ({
                    width: 960, height: 720, gpuColorViews: [{ gpuTexture: { resolveTex: {} } }],
                }),
            } as unknown as Framebuffer;
            const pass = { getGpuRenderPass: () => ({}) } as unknown as RenderPass;
            const cmd = new WebGL2PrimaryCommandBuffer();
            const renderArea = new Rect().copy(area);
            cmd.beginRenderPass(pass, framebuffer, renderArea, [], 1, 0);
            // The executor reuses mutable rectangles between commands.
            renderArea.width = 1;
            cmd.setScissor(new Rect(area.x, area.y, area.width / 2, area.height));
            cmd.endRenderPass();
            expect(resolved).toEqual([area]);
            expect(scissor).toHaveBeenLastCalledWith(area.x, area.y, area.width, area.height);
        },
    );
});
