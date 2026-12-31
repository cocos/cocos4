import { systemInfo } from 'pal/system-info';
import { Game, game } from '../../cocos/game/game';
import { mockEnv } from '../utils/mock-cc-env';

describe.each([true, false])('game.end() (NATIVE=%s)', (native) => {
    let env: ReturnType<typeof mockEnv>;

    beforeEach(() => {
        env = mockEnv('NATIVE', native);
    });

    afterEach(() => {
        env.restore();
        jest.restoreAllMocks();
    });

    test('notifies close listeners before exiting the platform', () => {
        const calls: string[] = [];
        jest.spyOn(systemInfo, 'exit').mockImplementation(() => {
            calls.push('exit');
        });
        game.once(Game.EVENT_CLOSE, () => {
            calls.push('close');
        });

        game.end();

        expect(calls).toEqual(['close', 'exit']);
    });

    test('propagates a synchronous close listener error and only requests exit on native platforms', () => {
        const exit = jest.spyOn(systemInfo, 'exit').mockImplementation(() => {});
        const error = new Error('close listener failed');
        game.once(Game.EVENT_CLOSE, () => {
            throw error;
        });

        expect(() => game.end()).toThrow(error);
        expect(exit).toHaveBeenCalledTimes(native ? 1 : 0);
    });
});
