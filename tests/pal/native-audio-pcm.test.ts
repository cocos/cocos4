import { AudioSource } from '../../cocos/audio/audio-source';
import { mockEnv } from '../utils/mock-cc-env';

test('native PCM queries wait for the worker and read the output rate without decoding', async () => {
    const env = mockEnv('JSB', true);
    const original = globalThis.jsb;
    let finish: (buffer?: ArrayBuffer) => void;
    const getPCMBufferAsync = jest.fn((_path, _channel, done) => { finish = done; });
    const getPCMOutputSampleRate = jest.fn(() => 48000);
    const source = Object.assign(new AudioSource(), {
        _player: {
            src: 'clip.aac',
            getPCMData: () => { throw new Error('Synchronous PCM read'); },
            get sampleRate () { throw new Error('Synchronous header read'); },
        },
    }) as AudioSource;
    try {
        Object.assign(globalThis, { jsb: { AudioEngine: { getPCMBufferAsync, getPCMOutputSampleRate } } });
        expect(await source.getSampleRate()).toBe(48000);
        expect(getPCMBufferAsync).not.toHaveBeenCalled();

        let settled = false;
        const pcm = source.getPCMData(1).then((view) => { settled = true; return view; });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(settled).toBe(false);
        expect(getPCMBufferAsync).toHaveBeenCalledWith('clip.aac', 1, expect.any(Function));
        finish!(new Int16Array([32767, 0]).buffer);
        const view = await pcm;
        expect(view?.length).toBe(2);
        expect(view?.getData(0)).toBe(1);

        const failed = source.getPCMData(0);
        finish!();
        expect(await failed).toBeUndefined();
    } finally {
        env.restore();
        Object.assign(globalThis, { jsb: original });
    }
});

test.each([false, true])('uses the existing player when the async native binding is unavailable (JSB=%s)', async (isNative) => {
    const env = mockEnv('JSB', isNative);
    const original = globalThis.jsb;
    const getPCMData = jest.fn(() => undefined);
    const source = Object.assign(new AudioSource(), { _player: { getPCMData, sampleRate: 44100 } }) as AudioSource;
    try {
        Object.assign(globalThis, { jsb: { AudioEngine: {} } });
        expect(await source.getSampleRate()).toBe(44100);
        expect(await source.getPCMData(0)).toBeUndefined();
        expect(getPCMData).toHaveBeenCalledWith(0);
    } finally {
        env.restore();
        Object.assign(globalThis, { jsb: original });
    }
});
