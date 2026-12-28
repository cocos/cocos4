'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sensitiveFile, sensitiveText } = require('./sensitive.cjs');

test('credential paths are excluded before and after a rename, even without a patch', () => {
    for (const filename of [
        '.env', 'config/.ENV.production', 'prod.env', '.docker/config.json', '.npmrc', '.netrc', 'deploy/id_ed25519', 'keys/signing.p12',
        'config/prod-credentials.json', 'build/service_account.json', 'private.pem.bak', 'secrets/app.json',
        'cocos/ghp_' + 'x'.repeat(36) + '.ts',
    ]) {
        assert.equal(sensitiveFile({ filename }), true, filename);
        assert.equal(sensitiveFile({ filename: 'cocos/ok.ts', previous_filename: filename }), true, filename);
    }
});

test('screen added, deleted and context lines even outside the excerpt', () => {
    for (const line of ['+const API_KEY = "demo";', '-"clientSecret": "demo"', ' password: demo', '+const secret: string = "demo";']) {
        assert.equal(sensitiveFile({ filename: 'cocos/gfx.ts', patch: 'a'.repeat(2000) + '\n' + line + '\n' + 'b'.repeat(2000) }), true);
    }
});

test('detect credentials in code and generated explanations', () => {
    for (const text of [
        '-----BEGIN OPENSSH PRIVATE KEY-----', '-----END PRIVATE KEY-----',
        '示例配置值 DEMO-CONFIG-VALUE', '将口令改为“demo_test”',
        'https://user:demo@example.test', 'Bearer test-token', 'Basic dXNlcjpwYXNz', 'Basic dXNlcjpwYXNzMQ==', '授权密钥为 demo', '设置 accessToken: "demo"',
        'ghs_' + 'x'.repeat(36), 'github_pat_' + 'x'.repeat(80), 'AKIA' + 'X'.repeat(16),
        'eyJ' + 'x'.repeat(8) + '.testdata.signature', '密文 ' + 'AbC9dEf1GhI2Jkl3'.repeat(2),
    ]) assert.equal(sensitiveText(text), true, text);
});

test('ordinary diffs, rule labels and commit SHAs are retained', () => {
    for (const filename of ['@types/pal/env.d.ts', 'cocos/physics/bullet/bullet-env.ts', 'mask-render-component.ts']) {
        assert.equal(sensitiveFile({ filename, patch: '+if (token === current) return token;' }), false);
    }
    for (const text of [
        '+function fragmentText (stringToken: string, allWidth: number) {}', 'token: string', 'secret: boolean',
        '+declare private _token: never;', 'this.splitLongStringApproximatelyIn2048(value);',
        '调整密钥管理中的验证逻辑', 'Basic rendering pipeline', 'Basic Operations', 'Update getDefaultRenderingPipelineController()',
        'revision ' + '0aBcDeF123'.repeat(4), 'sha256 ' + '1234abcd'.repeat(8), 'eyJ'.repeat(4096),
    ]) assert.equal(sensitiveText(text), false);
});
