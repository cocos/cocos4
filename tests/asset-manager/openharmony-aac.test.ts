import { loadAudioPlayer } from '../../cocos/audio/audio-downloader';
import { AudioClip } from '../../cocos/audio/audio-clip';
import { assetManager } from '../../cocos/asset/asset-manager';

test('loadRemote supports registered AAC download and parse handlers on OpenHarmony', async () => {
    assetManager.init();
    const { downloader, parser } = assetManager;
    expect(downloader.handlers['.aac']).toBe(loadAudioPlayer);
    const localFile = '/cache/tone.aac';
    downloader.limited = false;
    downloader.register('.aac', (_url, _opts, done) => done(null, localFile));
    parser.register('.aac', (file, _opts, done) => done(null, { url: file, duration: 1 }));

    function load (url: string): Promise<AudioClip> {
        return new Promise((resolve, reject) => {
            assetManager.loadRemote<AudioClip>(url, { maxRetryCount: 0 }, (err, clip) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(clip);
                }
            });
        });
    }

    const clip = await load('https://example.test/tone.aac');
    expect(clip).toBeInstanceOf(AudioClip);
    expect(clip._nativeAsset?.url).toBe(localFile);

    downloader.register('.aac', (_url, _opts, done) => done(null, 'custom file'));
    parser.register('.aac', (file, _opts, done) => done(null, { url: file, duration: 2 }));
    const custom = await load('https://example.test/custom.aac');
    expect(custom._nativeAsset?.url).toBe('custom file');
    expect(custom.getDuration()).toBe(2);
});
