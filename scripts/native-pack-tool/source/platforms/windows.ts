import { CocosParams, NativePackTool } from "../base/default";
import * as fs from 'fs-extra';
import * as ps from 'path';
import * as os from 'os';
import { cchelper, toolHelper, Paths } from "../utils";
import { cocosConfig } from "../cocosConfig";

function readCachedCmakeGenerator(cachePath: string): string {
    try {
        const content = fs.readFileSync(cachePath, 'utf8');
        const matched = /^CMAKE_GENERATOR:INTERNAL=(.*)$/m.exec(content);
        return matched ? matched[1].trim() : '';
    } catch (e) {
        return '';
    }
}

// CMake writes the cache while it configures and the build system only once
// configure finished: a directory that holds CMakeCache.txt but no generated
// build system is left from a configure that failed (the NMake default the
// bundled CMake fell back to, for instance) and cannot be reused as it is.
function isIncompleteCmakeCache(nativePrjDir: string): boolean {
    let names: string[] = [];
    try {
        names = fs.readdirSync(nativePrjDir);
    } catch (e) {
        return false;
    }
    return !names.some((name) => name === 'Makefile' || name === 'build.ninja'
        || /^build-.*\.ninja$/.test(name) || /\.(sln|slnx|vcxproj)$/i.test(name));
}

export interface IWindowsParam {
    targetPlatform: 'x64';
    vsVersion: string;
}

export class WindowsPackTool extends NativePackTool {
    params!: CocosParams<IWindowsParam>;

    async create() {
        await this.copyCommonTemplate();
        await this.copyPlatformTemplate();
        await this.generateCMakeConfig();
        await this.executeCocosTemplateTask();

        await this.encryptScripts();
        return true;
    }

    async generate() {
        const nativePrjDir = this.paths.nativePrjDir;

        const cmakePath = ps.join(this.paths.platformTemplateDirInPrj, 'CMakeLists.txt');
        if (!fs.existsSync(cmakePath)) {
            throw new Error(`CMakeLists.txt not found in ${cmakePath}`);
        }

        if (!fs.existsSync(nativePrjDir)) {
            cchelper.makeDirectoryRecursive(nativePrjDir);
        }

        // CMake keeps the generator stored in the cache. A cache is reused as long
        // as its generator can still be used; it is dropped (and the generator
        // selected again) only when it is clearly stale: a configure that did not
        // finish, the Visual Studio release asked for does not match the cache, no
        // available CMake can load the generator, or the Visual Studio release it
        // belongs to has been removed. A complete cache with another generator the
        // user configured (Ninja for instance) is left alone.
        const cachePath = ps.join(nativePrjDir, 'CMakeCache.txt');
        let hasCache = fs.existsSync(cachePath);
        if (hasCache) {
            const cachedGenerator = readCachedCmakeGenerator(cachePath);
            const cachedConfig = cocosConfig.cmake.windows.generators.find((x) => x.G === cachedGenerator);
            const vsVersion = this.getCmakeGenerator();
            let unusable = '';
            if (!cachedGenerator) {
                unusable = 'does not name a generator';
            } else if (vsVersion && (!cachedConfig || cachedConfig.V !== vsVersion)) {
                unusable = `does not match the requested Visual Studio version ${vsVersion}`;
            } else if (isIncompleteCmakeCache(nativePrjDir)) {
                unusable = 'was left by a configure that did not finish';
            } else if (!toolHelper.selectCmakeForGenerator(cachedGenerator)) {
                unusable = 'no available CMake can load its generator';
            } else if (cachedConfig && toolHelper.visualStudioInstalledFor(cachedGenerator) === false) {
                unusable = `the Visual Studio ${cachedConfig.V} installation it belongs to is gone`;
            }
            if (unusable) {
                console.warn(`[windows] the existing CMake cache at ${cachePath} uses generator "${cachedGenerator || 'unknown'}" and ${unusable}; removing it and selecting the generator again`);
                fs.removeSync(cachePath);
                fs.removeSync(ps.join(nativePrjDir, 'CMakeFiles'));
                hasCache = false;
            }
        }

        let generateArgs: string[] = [];
        if (!hasCache) {
            const vsVersion = this.getCmakeGenerator();
            if (vsVersion) {
                const optlist = cocosConfig.cmake.windows.generators.filter((x) => x.V === vsVersion);
                if (optlist.length > 0) {
                    if (!toolHelper.selectCmakeForGenerator(optlist[0].G)) {
                        console.warn(`[windows] no available CMake knows the generator "${optlist[0].G}", using ${toolHelper.resolveCmakePath()}`);
                    }
                    generateArgs.push(`-G"${optlist[0].G}"`);
                }
                if (Number.parseInt(vsVersion) <= 2017) {
                    generateArgs.push('-A', this.params.platformParams.targetPlatform);
                }
            } else {
                generateArgs = generateArgs.concat(await this.windowsSelectCmakeGeneratorArgs());
            }
        }
        this.appendCmakeCommonArgs(generateArgs);
        await toolHelper.runCmake([`-S"${cchelper.fixPath(this.paths.platformTemplateDirInPrj)}"`, `-B"${cchelper.fixPath(this.paths.nativePrjDir)}"`].concat(generateArgs));
        return true;
    }

    // In a fresh process the generator probe of generate() has not run: ask the
    // cache which generator the project was configured with and pick a CMake that
    // can load it.
    private selectCmakeForCache(nativePrjDir: string): void {
        const cachePath = ps.join(nativePrjDir, 'CMakeCache.txt');
        if (!fs.existsSync(cachePath)) {
            return;
        }
        const generator = readCachedCmakeGenerator(cachePath);
        if (generator) {
            toolHelper.selectCmakeForGenerator(generator);
        }
    }

    async make() {
        const nativePrjDir = this.paths.nativePrjDir;
        this.selectCmakeForCache(nativePrjDir);
        await toolHelper.runCmake(['--build', `"${cchelper.fixPath(nativePrjDir)}"`, '--config', this.params.debug ? 'Debug' : 'Release', '--', '-verbosity:quiet']);
        return true;
    }

    static async openWithIDE(projPath: string) {
        const cachePath = ps.join(projPath, 'CMakeCache.txt');
        if (fs.existsSync(cachePath)) {
            const generator = readCachedCmakeGenerator(cachePath);
            if (generator) {
                toolHelper.selectCmakeForGenerator(generator);
            }
        }
        await toolHelper.runCmake(['--open', `"${cchelper.fixPath(projPath)}"`]);
        return true;
    }

    async windowsSelectCmakeGeneratorArgs(): Promise<string[]> {

        console.log(`selecting visual studio generator ...`);
        const visualstudioGenerators = cocosConfig.cmake.windows.generators;
        const cmakeCandidates = toolHelper.cmakeCandidates();
        if (cmakeCandidates.length === 0) {
            console.warn('no CMake executable was found -- falling back to the CMake default generator');
            return [];
        }

        const testProjDir = await fs.mkdtemp(ps.join(os.tmpdir(), 'cmakeTest_'));
        const testCmakeListsPath = ps.join(testProjDir, 'CMakeLists.txt');
        const testCppFile = ps.join(testProjDir, 'test.cpp');
        {
            const cmakeContent = `
            cmake_minimum_required(VERSION 3.8)
            set(APP_NAME test-cmake)
            project(\${APP_NAME} CXX)
            add_library(\${APP_NAME} test.cpp)
            `;
            const cppSrc = `
            #include<iostream>
            int main(int argc, char **argv)
            {
                std::cout << "Hello World" << std::endl;
                return 0;
            }
            `;
            await fs.writeFile(testCmakeListsPath, cmakeContent);
            await fs.writeFile(testCppFile, cppSrc);
        }

        // Generators are tried from the newest to the oldest, and for each generator
        // the CMakes in their preference order. The bundled CMake is among them, so a
        // VS 2019 / 2022 machine still ends up with it and its generator as before; a
        // CMake that knows a newer generator (CMake 4.2+ for Visual Studio 2026, or
        // the one brought by Visual Studio) is only used for the generators the
        // bundled CMake does not know.
        let chosen: { cmake: string; generator: string } | null = null;
        for (const cfg of visualstudioGenerators) {
            if (toolHelper.visualStudioInstalledFor(cfg.G) === false) {
                // vswhere reports Visual Studio 2017 and later: skip a release that is gone
                continue;
            }
            const capableCmake = cmakeCandidates.filter((cmake) => toolHelper.cmakeSupportsGenerator(cmake, cfg.G));
            for (const cmake of capableCmake) {
                const probeDir = ps.join(testProjDir, `build_${cfg.G.replace(/ /g, '_')}`);
                const args: string[] = [`-S"${testProjDir}"`, `-G"${cfg.G}"`, `-B"${probeDir}"`, '-A', this.params.platformParams.targetPlatform];
                await fs.mkdir(probeDir);
                try {
                    await toolHelper.runCmakeWith(cmake, args, probeDir);
                    chosen = { cmake, generator: cfg.G };
                } catch (error) {
                    console.debug(error);
                }
                await cchelper.removeDirectoryRecursive(probeDir);
                if (chosen) {
                    break;
                }
            }
            if (chosen) {
                break;
            }
        }
        await cchelper.removeDirectoryRecursive(testProjDir);

        const ret: string[] = [];
        if (!chosen) {
            // The silent fallback here once read as "generator trouble" three
            // steps later, as a project() error from CMake's default (NMake).
            console.warn('no Visual Studio generator was usable -- falling back to the CMake default generator; install VS with the C++ workload or point COCOS_CMAKE_PATH at a CMake that knows it');
            return []; // use cmake default option -G
        }
        // configure and build have to run with the CMake that handled the generator
        toolHelper.setCmakePath(chosen.cmake);
        // The probe's result has to reach the real configure: CMake's default
        // generator is the newest one ITS version knows, which is how the
        // editor's bundled CMake silently fell back to NMake.
        ret.push(`-G"${chosen.generator}"`);
        ret.push('-A', this.params.platformParams.targetPlatform);
        console.log(` using ${chosen.generator} with ${chosen.cmake}`);
        return ret;
    }

    getCmakeGenerator() {
        return this.params.platformParams.vsVersion || '';
    }

    async run(): Promise<boolean> {
        const executableDir = ps.join(this.paths.nativePrjDir, this.params.debug ? 'Debug' : 'Release')
        const targetFile = this.getExecutableNameOrDefault();
        const executableFile = ps.join(executableDir, targetFile + '.exe');
        if (!executableFile || !fs.existsSync(executableFile)) {
            throw new Error(`[windows run] '${targetFile}' is not found within ' + ${executableDir}!`);
        }
        await cchelper.runCmd(ps.basename(executableFile), [], false, executableDir);
        return true;
    }
}
