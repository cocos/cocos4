import { AudioPlayer } from 'pal/audio';
import { assetManager } from '../../cocos/asset/asset-manager';
import { AudioClip } from '../../cocos/audio/audio-clip';
import { mockEnv } from '../utils/mock-cc-env';

test('mini-game AAC uses the adapter file cache for Web Audio and keeps the default streaming path', async () => {
    const env = mockEnv('SUDV2', true);
    const { downloader } = assetManager;
    const limited = downloader.limited;
    const player = jest.spyOn(AudioPlayer, 'load').mockResolvedValue({
        duration: 1, type: AudioClip.AudioType.WEB_AUDIO,
    } as AudioPlayer);
    try {
        assetManager.init();
        downloader.limited = false;
        require('../../cocos/audio/audio-downloader');
        const downloadM4a = jest.fn((url, _options, done) => done(null, 'cache/' + url.split('/').pop()));
        downloader.register('.m4a', downloadM4a);

        const load = (url: string, options: Record<string, unknown>) => new Promise<AudioClip>((resolve, reject) => {
            assetManager.loadRemote<AudioClip>(url, options, (err, clip) => err ? reject(err) : resolve(clip));
        });
        const mode = AudioClip.AudioType.WEB_AUDIO;
        const clip = await load('https://example.test/tone.aac', { audioLoadMode: mode });
        expect(clip._nativeAsset!.url).toBe('cache/tone.aac');
        expect(player).toHaveBeenCalledWith('cache/tone.aac', { audioLoadMode: mode });

        const bgm = 'https://example.test/music.aac';
        await load(bgm, {});
        expect(player).toHaveBeenCalledWith(bgm, { audioLoadMode: undefined });
        expect(downloadM4a).toHaveBeenCalledTimes(1);
    } finally {
        player.mockRestore();
        downloader.limited = limited;
        env.restore();
    }
});
