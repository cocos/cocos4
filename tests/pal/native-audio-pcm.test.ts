import { AudioSource } from '../../cocos/audio/audio-source';
import { Node } from '../../cocos/scene-graph';
import { AudioPCMDataView } from '../../pal/audio/type';
import { mockEnv } from '../utils/mock-cc-env';

test.each(['clip.aac', 'clip.mp3', 'clip.m4a', 'clip.ogg', 'clip.wav'])(
    'native PCM and sample rate are read synchronously from the loaded player for %s',
    async (src) => {
        const env = mockEnv('JSB', true);
        const original = globalThis.jsb;
        // A project can still run against a native binary that exposes the old async bindings.
        const getPCMBufferAsync = jest.fn();
        const getPCMOutputSampleRate = jest.fn(() => 48000);
        const view = new AudioPCMDataView(new Int16Array([32767]), 1 / 32767);
        const getPCMData = jest.fn(() => view);
        const getRate = jest.fn(() => 44100);
        const player = { src, getPCMData, get sampleRate () { return getRate(); } };
        const source = Object.assign(new AudioSource(), { _player: player }) as AudioSource;
        try {
            Object.assign(globalThis, { jsb: { AudioEngine: { getPCMBufferAsync, getPCMOutputSampleRate } } });
            const pcm = source.getPCMData(1);
            const rate = source.getSampleRate();
            expect(getPCMData).toHaveBeenCalledWith(1);
            expect(getRate).toHaveBeenCalledTimes(1);
            expect(getPCMBufferAsync).not.toHaveBeenCalled();
            expect(getPCMOutputSampleRate).not.toHaveBeenCalled();
            await expect(pcm).resolves.toBe(view);
            await expect(rate).resolves.toBe(44100);
        } finally {
            env.restore();
            Object.assign(globalThis, { jsb: original });
        }
    },
);

test('queries before loading read the player as soon as the audio source is loaded', async () => {
    const node = new Node();
    const source = node.addComponent(AudioSource);
    const getPCMData = jest.fn(() => undefined);
    try {
        const pcm = source.getPCMData(0);
        const rate = source.getSampleRate();
        Object.assign(source, { _player: { src: 'clip.aac', getPCMData, sampleRate: 44100 } });
        node.emit('audiosource-loaded');
        expect(getPCMData).toHaveBeenCalledWith(0);
        await expect(pcm).resolves.toBeUndefined();
        await expect(rate).resolves.toBe(44100);
    } finally {
        Object.assign(source, { _player: null });
        node._destroyImmediate();
    }
});
