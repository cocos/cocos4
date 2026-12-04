import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { runInNewContext } from 'vm';
import * as ts from 'typescript';
import { AudioPlayer } from 'pal/audio';
import { AudioClip } from '../../cocos/audio/audio-clip';
import { assetManager } from '../../cocos/asset/asset-manager';
import { captureErrors } from '../utils/log-capture';
import { mockEnv } from '../utils/mock-cc-env';

function load (url: string): Promise<AudioClip> {
    return new Promise((resolve, reject) => {
        assetManager.loadRemote<AudioClip>(url, { maxRetryCount: 0 }, (err, clip) => err ? reject(err) : resolve(clip));
    });
}

type DownloadFile = (url: string, file: string, header: unknown, progress: unknown, done: (error: Error | null, file?: string) => void) => void;
type AdapterModule = [(requireHost: (name: string) => unknown) => void, Record<string, number>];

// The platform package ships Browserify bundles. Run its jsb-loader with filesystem/network host services.
function installNativeLoader (cacheDir: string, downloadFile: DownloadFile): void {
    const filename = require.resolve('@cocos/engine-platforms/bin/adapter/native/engine-adapter.js');
    const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
    let expression = (source.statements[0] as ts.ExpressionStatement).expression;
    while (ts.isParenthesizedExpression(expression)) {
        expression = expression.expression;
    }
    const table = (expression as ts.CallExpression).arguments[0].getText(source);
    const { downloader, parser } = assetManager;
    const cc = { AudioPlayer, path: path.posix, assetManager: { downloader, parser, presets: { preload: {}, scene: {}, bundle: {} } } };
    const modules: Record<number, AdapterModule> = runInNewContext(`(${table})`, { cc, window: { oh: {} }, CC_BUILD: false });
    const cache = new Map<string, string>();
    const host: Record<string, unknown> = {
        '../jsbWindow': {},
        './jsb-fs-utils': { downloadFile },
        './jsb-cache-manager': {
            cacheDir,
            getCache: (url: string) => cache.get(url),
            updateLastTime: () => {},
            cacheFile: (url: string, relative: string) => cache.set(url, path.join(cacheDir, relative)),
        },
    };
    const entry = Object.values(modules).find(([, imports]) => './jsb-loader.js' in imports);
    if (!entry) {
        throw new Error('Native adapter bundle is missing jsb-loader.js');
    }
    modules[entry[1]['./jsb-loader.js']][0]((name: string) => host[name]);
}

test('native loadRemote caches HTTP AAC before the audio player opens it', async () => {
    assetManager.init();
    const env = mockEnv('JSB', true);
    require('../../cocos/audio/audio-downloader');
    const { downloader } = assetManager;
    const limited = downloader.limited;
    downloader.limited = false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-http-aac-'));
    // Two silent AAC-LC frames in ADTS.
    const sample = Buffer.from('//FQQAF//AEYIAf/8VBAAX/8ARggBw==', 'base64');
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
        requests.push(req.url!);
        res.writeHead(req.url === '/tone.aac' ? 200 : 404);
        res.end(sample);
    });
    const preload = jest.spyOn(AudioPlayer, 'load').mockImplementation(async (file) => {
        expect(fs.readFileSync(file)).toEqual(sample);
        return { duration: 1, type: 1 } as AudioPlayer;
    });
    try {
        installNativeLoader(dir, (url, file, _header, _progress, done) => {
            http.get(url, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('error', done);
                res.on('end', () => {
                    if (res.statusCode !== 200) {
                        done(new Error(`HTTP ${res.statusCode}`));
                    } else {
                        fs.writeFile(file, Buffer.concat(chunks), (err) => done(err, file));
                    }
                });
            }).on('error', done);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const url = `${base}/tone.aac`;
        const clip = await load(url);
        expect(clip).toBeInstanceOf(AudioClip);
        const file = clip._nativeAsset!.url;
        expect(path.dirname(path.resolve(file))).toBe(dir);
        assetManager.assets.remove(url);
        const second = await load(url);
        expect(path.resolve(second._nativeAsset!.url)).toBe(path.resolve(file));
        const errors = captureErrors();
        await expect(load(`${base}/missing.aac`)).rejects.toThrow('HTTP 404');
        errors.stop();
        expect(requests).toEqual(['/tone.aac', '/missing.aac']);
        expect(preload).toHaveBeenCalledTimes(2);
    } finally {
        env.restore();
        preload.mockRestore();
        downloader.limited = limited;
        if (server.listening) {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('loadRemote honors explicitly registered AAC handlers', async () => {
    require('../../cocos/audio/audio-downloader');
    assetManager.init();
    const { downloader, parser } = assetManager;
    downloader.register('.aac', (_url, _opts, done) => done(null, 'custom file'));
    parser.register('.aac', (file, _opts, done) => done(null, { url: file, duration: 2 }));
    const custom = await load('https://example.test/custom.aac');
    expect(custom._nativeAsset?.url).toBe('custom file');
    expect(custom.getDuration()).toBe(2);
});
