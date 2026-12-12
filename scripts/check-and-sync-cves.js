'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { syncV1tData } = require('./sync-v1t-data');
const { updateCves } = require('./update-cves');
const { generateSite } = require('./generate-site');
const { filterCvesByFinder, hasUsableRecordData } = require('./cve-data');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_V1T_DIR = path.resolve(PROJECT_ROOT, '..', 'v1t');
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com/xuanlockun/v1t/refs/heads/main';
const SYNC_GIT_PATHS = Object.freeze([
    'assets/data',
    'assets/images/jaze_v1t.png',
    'favicon.ico',
    'index.html',
    'cves',
    'blog',
    '404.html',
    'feed.xml',
    'sitemap.xml'
]);

function parseArgs(argv) {
    let v1tPath = process.env.V1T_SOURCE_DIR || process.env.V1T_CVES_PATH || null;
    let prePush = argv.includes('--pre-push');
    let commit = argv.includes('--commit');
    let forceRemote = argv.includes('--remote');
    let forceLocal = argv.includes('--local');
    let refreshPublished = argv.includes('--refresh');

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--source') {
            const value = argv[index + 1];
            if (!value) throw new Error('--source requires a directory path.');
            v1tPath = value;
            index += 1;
        } else if (
            arg === '--pre-push'
            || arg === '--commit'
            || arg === '--remote'
            || arg === '--local'
            || arg === '--refresh'
        ) {
            continue;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    if (forceRemote && forceLocal) {
        throw new Error('Cannot specify both --remote and --local.');
    }

    return {
        v1tPath,
        prePush,
        commit,
        forceRemote,
        forceLocal,
        refreshPublished
    };
}

async function fetchRemoteJson(fileName, fetchImpl = globalThis.fetch) {
    const url = `${GITHUB_RAW_BASE}/assets/data/${fileName}`;
    const response = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Jaze-CVE-Checker/1.0' },
        cache: 'no-store'
    });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${url}`);
    }
    return await response.json();
}

function readLocalV1tSnapshot(v1tPath) {
    const isLocalDir = fs.existsSync(v1tPath) && fs.statSync(v1tPath).isDirectory();
    const sourceRoot = isLocalDir ? v1tPath : path.dirname(path.dirname(v1tPath));
    const localListFile = isLocalDir ? path.join(v1tPath, 'assets', 'data', 'cves-list.json') : v1tPath;
    const localLocalFile = isLocalDir
        ? path.join(v1tPath, 'assets', 'data', 'cves-local.json')
        : path.join(path.dirname(v1tPath), 'cves-local.json');

    if (!fs.existsSync(localListFile) || !fs.existsSync(localLocalFile)) {
        return null;
    }

    return {
        sourceType: 'local',
        forceRemote: false,
        sourceRoot,
        cveList: JSON.parse(fs.readFileSync(localListFile, 'utf8')),
        cveLocal: JSON.parse(fs.readFileSync(localLocalFile, 'utf8'))
    };
}

async function loadV1tData(v1tPath, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const hasExplicitOverride = Boolean(options.explicitV1tPath);
    const localPathToCheck = v1tPath || DEFAULT_V1T_DIR;
    const localSnapshot = !options.forceRemote ? readLocalV1tSnapshot(localPathToCheck) : null;

    if (hasExplicitOverride && !options.forceRemote) {
        if (localSnapshot) return localSnapshot;
        throw new Error(`Explicit V1T path is missing CVE data files: ${localPathToCheck}`);
    }

    if (options.forceLocal) {
        if (localSnapshot) return localSnapshot;
        throw new Error(`Local V1T files not found at ${localPathToCheck}`);
    }

    let remoteSnapshot = null;
    let remoteError = null;
    if (typeof fetchImpl === 'function') {
        try {
            const [cveList, cveLocal] = await Promise.all([
                fetchRemoteJson('cves-list.json', fetchImpl),
                fetchRemoteJson('cves-local.json', fetchImpl)
            ]);
            remoteSnapshot = {
                sourceType: 'remote',
                forceRemote: true,
                sourceRoot: DEFAULT_V1T_DIR,
                cveList,
                cveLocal
            };
        } catch (err) {
            remoteError = err;
        }
    }

    if (remoteSnapshot && localSnapshot && !options.forceRemote) {
        // Prefer local V1T only when it contains Jaze CVE IDs not yet pushed to remote GitHub.
        const remoteIds = new Set(filterCvesByFinder(remoteSnapshot.cveList, 'jaze').map(it => it.id));
        const localOnlyIds = filterCvesByFinder(localSnapshot.cveList, 'jaze')
            .map(it => it.id)
            .filter(id => !remoteIds.has(id));
        if (localOnlyIds.length > 0) {
            console.log(
                `[CVE Checker] Local V1T has unpushed Jaze CVE(s) (${localOnlyIds.join(', ')}); using local snapshot.`
            );
            return localSnapshot;
        }
        return remoteSnapshot;
    }

    if (remoteSnapshot) return remoteSnapshot;
    if (localSnapshot) {
        console.warn(
            `[CVE Checker] Remote V1T check failed (${remoteError ? remoteError.message : 'unavailable'}); falling back to local ${localSnapshot.sourceRoot}.`
        );
        return localSnapshot;
    }

    throw new Error(
        `Unable to load V1T source data (remote or local): ${remoteError ? remoteError.message : 'missing local files'}`
    );
}

function runGit(args, options = {}) {
    const cwd = options.cwd || PROJECT_ROOT;
    const runner = options.spawnGit || spawnSync;
    const result = runner('git', args, {
        cwd,
        encoding: 'utf8',
        env: options.env || process.env
    });
    if (result.error) throw result.error;
    if (result.status !== 0 && !options.allowNonZero) {
        const stderr = (result.stderr || '').trim();
        const stdout = (result.stdout || '').trim();
        throw new Error(`git ${args.join(' ')} failed (exit ${result.status}): ${stderr || stdout || 'unknown error'}`);
    }
    return result;
}

function resolveExistingSyncPaths(projectRoot = PROJECT_ROOT) {
    return SYNC_GIT_PATHS.filter(relPath => fs.existsSync(path.join(projectRoot, relPath)));
}

function getSyncGitStatus(projectRoot = PROJECT_ROOT, spawnGit = spawnSync) {
    const existingPaths = resolveExistingSyncPaths(projectRoot);
    if (!existingPaths.length) return '';
    const res = runGit(['status', '--porcelain', '--', ...existingPaths], {
        cwd: projectRoot,
        spawnGit
    });
    return (res.stdout || '').trim();
}

function summarizeCveChanges(v1tData, jazeList, jazeLocal) {
    const v1tJazeItems = filterCvesByFinder(v1tData.cveList, 'jaze');
    const jazeItems = filterCvesByFinder(jazeList, 'jaze');
    const jazeIdSet = new Set(jazeItems.map(it => it.id));
    const newCveIds = v1tJazeItems.map(it => it.id).filter(id => !jazeIdSet.has(id));

    const jazeLocalMap = new Map();
    jazeLocal.forEach(rec => {
        const id = rec?.cveMetadata?.cveId || rec?.id;
        if (id) jazeLocalMap.set(id, rec);
    });

    const statusUpdates = [];
    v1tData.cveLocal.forEach(v1tRec => {
        const id = v1tRec?.cveMetadata?.cveId || v1tRec?.id;
        if (!id || !jazeIdSet.has(id)) return;
        const jazeRec = jazeLocalMap.get(id);
        const v1tState = v1tRec?.cveMetadata?.state || '';
        const jazeState = jazeRec?.cveMetadata?.state || '';

        if (v1tState === 'PUBLISHED' && jazeState !== 'PUBLISHED') {
            statusUpdates.push({ id, from: jazeState || 'missing', to: v1tState });
        } else if (hasUsableRecordData(v1tRec) && !hasUsableRecordData(jazeRec)) {
            statusUpdates.push({ id, from: 'placeholder', to: 'cna-advisory' });
        }
    });

    return { v1tJazeItems, jazeItems, newCveIds, statusUpdates };
}

async function checkAndSyncCves(options = {}) {
    const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
    const jazeListPath = options.jazeListPath || path.join(projectRoot, 'assets', 'data', 'cves-list.json');
    const jazeLocalPath = options.jazeLocalPath || path.join(projectRoot, 'assets', 'data', 'cves-local.json');
    const dataRoot = options.dataRoot || path.join(projectRoot, 'assets', 'data');
    const isPrePush = Boolean(options.prePush || process.argv.includes('--pre-push'));
    const shouldCommit = Boolean(options.commit || isPrePush || process.argv.includes('--commit'));
    const explicitV1tPath = options.v1tPath || process.env.V1T_SOURCE_DIR || process.env.V1T_CVES_PATH || null;
    const syncV1tFn = options.syncV1tData || syncV1tData;
    const updateCvesFn = options.updateCves || updateCves;
    const generateSiteFn = options.generateSite || generateSite;
    const spawnGit = options.spawnGit || spawnSync;
    const fetchImpl = options.fetchImpl || globalThis.fetch;

    let preSyncDirtyStatus = '';
    if (shouldCommit && !process.env.AUTO_SYNCING_PUSH) {
        preSyncDirtyStatus = getSyncGitStatus(projectRoot, spawnGit);
    }

    console.log('[CVE Checker] Evaluating upstream V1T data...');
    let v1tData = null;
    let newCveIds = [];
    let statusUpdates = [];
    let changed = false;

    try {
        v1tData = await loadV1tData(explicitV1tPath, {
            explicitV1tPath: Boolean(explicitV1tPath),
            forceRemote: Boolean(options.forceRemote),
            forceLocal: Boolean(options.forceLocal),
            fetchImpl
        });

        const jazeList = JSON.parse(fs.readFileSync(jazeListPath, 'utf8'));
        const jazeLocal = JSON.parse(fs.readFileSync(jazeLocalPath, 'utf8'));
        const summary = summarizeCveChanges(v1tData, jazeList, jazeLocal);
        newCveIds = summary.newCveIds;
        statusUpdates = summary.statusUpdates;

        console.log(
            `[CVE Checker] Upstream V1T (${v1tData.sourceType}) Jaze CVEs: ${summary.v1tJazeItems.length} | Local Jaze CVEs: ${summary.jazeItems.length}`
        );
        if (newCveIds.length > 0) {
            console.log(`[CVE Checker] New CVE ID(s) detected: ${newCveIds.join(', ')}`);
        }
        if (statusUpdates.length > 0) {
            console.log(
                `[CVE Checker] Advisory update(s) detected: ${statusUpdates.map(u => `${u.id} (${u.from} -> ${u.to})`).join(', ')}`
            );
        }

        const syncSummary = await syncV1tFn({
            sourceRoot: v1tData.sourceRoot,
            targetRoot: dataRoot,
            forceRemote: v1tData.forceRemote,
            fetchImpl
        });
        if (syncSummary.changedFiles && syncSummary.changedFiles.length > 0) {
            changed = true;
            console.log(`[CVE Checker] Synced data files: ${syncSummary.changedFiles.join(', ')}`);
        }
        if (syncSummary.changedAssets && syncSummary.changedAssets.length > 0) {
            changed = true;
            console.log(`[CVE Checker] Synced static assets: ${syncSummary.changedAssets.join(', ')}`);
        }
    } catch (err) {
        console.warn(`[CVE Checker] Upstream V1T check notice: ${err.message}. Continuing to direct MITRE check...`);
    }

    // Always poll MITRE directly for any unpublished/RESERVED official CVEs
    console.log('[CVE Checker] Live-checking MITRE for reserved CVE updates...');
    const mitreSummary = await updateCvesFn({
        finder: 'jaze',
        listPath: jazeListPath,
        outPath: jazeLocalPath,
        refreshPublished: Boolean(options.refreshPublished),
        fetchImpl
    });
    if (mitreSummary.changed) {
        changed = true;
        console.log(
            `[CVE Checker] MITRE live check updated local cache (${mitreSummary.fetchedCount} fetched, ${mitreSummary.updatedCount || 0} refreshed).`
        );
    }
    if (mitreSummary.failedCount > 0) {
        console.warn(
            `[CVE Checker] Warning: ${mitreSummary.failedCount} MITRE lookup(s) failed due to network or upstream errors.`
        );
    }

    const updatedJazeList = JSON.parse(fs.readFileSync(jazeListPath, 'utf8'));
    const updatedJazeItems = filterCvesByFinder(updatedJazeList, 'jaze');

    if (changed) {
        console.log('[CVE Checker] Rebuilding Jaze site with fresh CVE records...');
        const buildOptions = options.distRoot ? { distRoot: options.distRoot } : undefined;
        const buildSummary = await generateSiteFn(buildOptions);
        console.log(
            `[CVE Checker] Generated ${buildSummary.fileCount} files (${buildSummary.htmlCount} HTML pages) successfully.`
        );
    } else {
        console.log(`[CVE Checker] Local Jaze CVE archive is up to date (${updatedJazeItems.length} CVEs).`);
    }

    if (isPrePush && preSyncDirtyStatus && !changed) {
        console.warn('[CVE Checker] Uncommitted changes exist in CVE data or generated site files:');
        console.warn(preSyncDirtyStatus);
        console.warn('[CVE Checker] Commit or stash them before pushing (or set SKIP_PRE_PUSH=1).');
        const exitError = new Error('Uncommitted CVE/generated files must be committed before pushing.');
        exitError.exitCode = 1;
        throw exitError;
    }

    let committedHash = null;
    if (shouldCommit && changed && !process.env.AUTO_SYNCING_PUSH) {
        if (preSyncDirtyStatus) {
            const err = new Error(
                'Cannot auto-commit synced CVE data because CVE/generated paths already had uncommitted local edits. Please commit or stash them first.'
            );
            err.exitCode = 1;
            throw err;
        }

        const existingPaths = resolveExistingSyncPaths(projectRoot);
        const postSyncStatus = getSyncGitStatus(projectRoot, spawnGit);
        if (postSyncStatus) {
            console.log('[CVE Checker] Staging updated CVE data and rebuilt static pages...');
            runGit(['add', '-A', '--', ...existingPaths], { cwd: projectRoot, spawnGit });

            const diffCached = runGit(['diff', '--cached', '--quiet'], {
                cwd: projectRoot,
                spawnGit,
                allowNonZero: true
            });
            if (diffCached.status !== 0) {
                const commitMsg = `chore(cve): auto-sync ${newCveIds.length ? `${newCveIds.length} new CVE(s)` : 'published advisories'} from upstream`;
                runGit(['commit', '-m', commitMsg], { cwd: projectRoot, spawnGit });
                committedHash = runGit(['rev-parse', '--short', 'HEAD'], { cwd: projectRoot, spawnGit }).stdout.trim();
                console.log(`[CVE Checker] Created commit ${committedHash}: ${commitMsg}`);

                if (isPrePush) {
                    // Abort the in-flight git push cleanly because Git already resolved the pre-hook HEAD SHA.
                    // The very next `git push` sees no CVE diff and pushes the auto-sync commit cleanly.
                    console.log(
                        `[CVE Checker] Auto-synced CVE updates into commit ${committedHash}. Re-run "git push" now to push all commits.`
                    );
                    return {
                        inSync: false,
                        count: updatedJazeItems.length,
                        newCount: newCveIds.length,
                        changed: true,
                        committedHash,
                        requiresPushRetry: true
                    };
                }
            }
        }
    }

    return {
        inSync: !changed,
        count: updatedJazeItems.length,
        newCount: newCveIds.length,
        changed,
        committedHash,
        requiresPushRetry: false
    };
}

if (require.main === module) {
    const cliOptions = parseArgs(process.argv.slice(2));
    checkAndSyncCves(cliOptions)
        .then(result => {
            if (result && result.requiresPushRetry) {
                process.exitCode = 1;
            }
        })
        .catch(error => {
            console.error(`[CVE Checker] Error: ${error.message}`);
            process.exitCode = error.exitCode || 1;
        });
}

module.exports = Object.freeze({
    DEFAULT_V1T_DIR,
    SYNC_GIT_PATHS,
    checkAndSyncCves,
    getSyncGitStatus,
    loadV1tData,
    parseArgs,
    resolveExistingSyncPaths,
    summarizeCveChanges
});
