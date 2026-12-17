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

const IN_PROGRESS_GIT_MARKERS = Object.freeze([
    { marker: 'MERGE_HEAD', kind: 'merge', abortHint: 'git merge --abort' },
    { marker: 'REBASE_HEAD', kind: 'rebase', abortHint: 'git rebase --abort' },
    { marker: 'rebase-merge', kind: 'rebase', abortHint: 'git rebase --abort' },
    { marker: 'rebase-apply', kind: 'rebase', abortHint: 'git rebase --abort' },
    { marker: 'CHERRY_PICK_HEAD', kind: 'cherry-pick', abortHint: 'git cherry-pick --abort' },
    { marker: 'REVERT_HEAD', kind: 'revert', abortHint: 'git revert --abort' }
]);

function parseArgs(argv) {
    let v1tPath = process.env.V1T_SOURCE_DIR || process.env.V1T_CVES_PATH || null;
    const prePush = argv.includes('--pre-push');
    const commit = argv.includes('--commit');
    const forceRemote = argv.includes('--remote');
    const forceLocal = argv.includes('--local');
    const refreshPublished = argv.includes('--refresh');
    const noRemoteSync = argv.includes('--no-remote-sync');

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
            || arg === '--no-remote-sync'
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
        refreshPublished,
        noRemoteSync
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

function inspectGitRepositoryState(projectRoot = PROJECT_ROOT, spawnGit = spawnSync) {
    const gitDirResult = runGit(['rev-parse', '--git-dir'], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    if (gitDirResult.status !== 0) {
        return {
            isGitRepo: false,
            gitDir: null,
            inProgress: null,
            unmergedPaths: [],
            allDirtyStatus: '',
            syncDirtyStatus: ''
        };
    }

    const rawGitDir = (gitDirResult.stdout || '').trim();
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(projectRoot, rawGitDir);

    let inProgress = null;
    for (const candidate of IN_PROGRESS_GIT_MARKERS) {
        if (fs.existsSync(path.join(gitDir, candidate.marker))) {
            inProgress = candidate;
            break;
        }
    }

    const unmergedResult = runGit(['ls-files', '--unmerged'], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    const unmergedPaths = [...new Set(
        (unmergedResult.stdout || '')
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean)
            .map(line => line.split(/\t+/).pop())
            .filter(Boolean)
    )];

    const allDirtyResult = runGit(['status', '--porcelain'], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });

    return {
        isGitRepo: true,
        gitDir,
        inProgress,
        unmergedPaths,
        allDirtyStatus: (allDirtyResult.stdout || '').trim(),
        syncDirtyStatus: getSyncGitStatus(projectRoot, spawnGit)
    };
}

function getUpstreamTrackingInfo(projectRoot = PROJECT_ROOT, spawnGit = spawnSync) {
    const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    if (branchRes.status !== 0) return null;
    const branch = (branchRes.stdout || '').trim();
    if (!branch || branch === 'HEAD') return null;

    const upstreamRes = runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    if (upstreamRes.status !== 0) return null;

    const upstream = (upstreamRes.stdout || '').trim();
    if (!upstream) return null;

    const remoteCfg = runGit(['config', `branch.${branch}.remote`], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    const configuredRemote = (remoteCfg.stdout || '').trim();
    const slashIndex = upstream.indexOf('/');
    const remote = configuredRemote || (slashIndex > 0 ? upstream.slice(0, slashIndex) : 'origin');
    const remoteBranch = upstream.startsWith(`${remote}/`)
        ? upstream.slice(remote.length + 1)
        : (slashIndex > 0 ? upstream.slice(slashIndex + 1) : branch);

    return { branch, upstream, remote, remoteBranch };
}

function getAheadBehindCounts(projectRoot, upstream, spawnGit = spawnSync) {
    const revListRes = runGit(['rev-list', '--left-right', '--count', `HEAD...${upstream}`], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    if (revListRes.status !== 0) return null;
    const parts = (revListRes.stdout || '').trim().split(/\s+/);
    if (parts.length < 2) return null;
    const aheadCount = Number.parseInt(parts[0], 10);
    const behindCount = Number.parseInt(parts[1], 10);
    if (!Number.isFinite(aheadCount) || !Number.isFinite(behindCount)) return null;
    return { aheadCount, behindCount };
}

function hasOnlyAutoSyncCommits(projectRoot, upstream, spawnGit = spawnSync) {
    const subjectsRes = runGit(['log', '--format=%s', `${upstream}..HEAD`], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    if (subjectsRes.status !== 0) return false;
    const subjects = (subjectsRes.stdout || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
    return subjects.length > 0 && subjects.every(subject => /^chore\(cve\): auto-sync\b/.test(subject));
}

function syncLocalBranchWithRemote(projectRoot, repoState, options = {}) {
    const spawnGit = options.spawnGit || spawnSync;
    const tracking = getUpstreamTrackingInfo(projectRoot, spawnGit);
    if (!tracking) {
        return { checked: false, updated: false, aheadCount: 0, behindCount: 0, reason: 'no-upstream' };
    }

    if (!options.skipFetch) {
        let fetchRes = runGit(['fetch', tracking.remote, tracking.remoteBranch], {
            cwd: projectRoot,
            spawnGit,
            allowNonZero: true
        });
        if (fetchRes.status !== 0) {
            fetchRes = runGit(['fetch', tracking.remote], {
                cwd: projectRoot,
                spawnGit,
                allowNonZero: true
            });
        }
        if (fetchRes.status !== 0) {
            const msg = (fetchRes.stderr || fetchRes.stdout || '').trim();
            console.warn(
                `[CVE Checker] Remote sync check skipped (unable to fetch ${tracking.remote}: ${msg || 'offline'}).`
            );
            return { checked: false, updated: false, aheadCount: 0, behindCount: 0, reason: 'fetch-failed' };
        }
    }

    const counts = getAheadBehindCounts(projectRoot, tracking.upstream, spawnGit);
    if (!counts) {
        return { checked: false, updated: false, aheadCount: 0, behindCount: 0, reason: 'count-unavailable' };
    }

    const { aheadCount, behindCount } = counts;
    if (behindCount === 0) {
        return {
            checked: true,
            updated: false,
            aheadCount,
            behindCount,
            upstream: tracking.upstream,
            reason: 'up-to-date'
        };
    }

    if (aheadCount === 0) {
        const ffRes = runGit(['merge', '--ff-only', tracking.upstream], {
            cwd: projectRoot,
            spawnGit,
            allowNonZero: true
        });
        if (ffRes.status !== 0) {
            const detail = (ffRes.stderr || ffRes.stdout || '').trim();
            const err = new Error(
                `Local branch is ${behindCount} commit(s) behind ${tracking.upstream} and could not fast-forward (${detail}). Commit or stash local changes and run "git pull --rebase".`
            );
            err.exitCode = 1;
            throw err;
        }

        const headSha = runGit(['rev-parse', '--short', 'HEAD'], { cwd: projectRoot, spawnGit }).stdout.trim();
        console.log(
            `[CVE Checker] Fast-forwarded local branch to ${tracking.upstream} (${headSha}, ${behindCount} commit(s) synced).`
        );
        return {
            checked: true,
            updated: true,
            method: 'ff-only',
            aheadCount: 0,
            behindCount: 0,
            upstream: tracking.upstream,
            headSha
        };
    }

    if (repoState.allDirtyStatus) {
        const err = new Error(
            `Local branch diverged (${aheadCount} ahead, ${behindCount} behind ${tracking.upstream}) and has uncommitted edits. Commit or stash your edits, then run "git pull --rebase" before pushing.`
        );
        err.exitCode = 1;
        throw err;
    }

    const rebaseRes = runGit(['rebase', tracking.upstream], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    if (rebaseRes.status === 0) {
        const postCounts = getAheadBehindCounts(projectRoot, tracking.upstream, spawnGit);
        const headSha = runGit(['rev-parse', '--short', 'HEAD'], { cwd: projectRoot, spawnGit }).stdout.trim();
        console.log(
            `[CVE Checker] Rebased local commits cleanly onto ${tracking.upstream} (${headSha}).`
        );
        return {
            checked: true,
            updated: true,
            method: 'rebase',
            aheadCount: postCounts ? postCounts.aheadCount : aheadCount,
            behindCount: postCounts ? postCounts.behindCount : 0,
            upstream: tracking.upstream,
            headSha
        };
    }

    const conflictFilesRes = runGit(['diff', '--name-only', '--diff-filter=U'], {
        cwd: projectRoot,
        spawnGit,
        allowNonZero: true
    });
    const conflictFiles = (conflictFilesRes.stdout || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);

    runGit(['rebase', '--abort'], { cwd: projectRoot, spawnGit, allowNonZero: true });

    const conflictSummary = conflictFiles.length ? ` on ${conflictFiles.join(', ')}` : '';
    const onlyAutoSync = hasOnlyAutoSyncCommits(projectRoot, tracking.upstream, spawnGit);
    const hint = onlyAutoSync
        ? `Your unpushed commits are auto-sync CVE commits that collided with ${tracking.upstream}. Run "git reset --hard ${tracking.upstream} && npm run sync" then "git push".`
        : `Resolve conflicts manually by running "git pull --rebase" before pushing.`;
    const err = new Error(
        `Local branch diverged (${aheadCount} ahead, ${behindCount} behind ${tracking.upstream}) and auto-rebase stopped cleanly due to conflicts${conflictSummary}. ${hint}`
    );
    err.exitCode = 1;
    throw err;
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

function assertCleanGitPreconditions(repoState, { shouldCommit, isPrePush }) {
    if (!repoState.isGitRepo) return;

    if (repoState.inProgress || repoState.unmergedPaths.length > 0) {
        const actionDesc = repoState.inProgress
            ? `an unfinished Git ${repoState.inProgress.kind} (${repoState.inProgress.marker})`
            : 'unmerged conflict paths';
        const abortHint = repoState.inProgress
            ? repoState.inProgress.abortHint
            : 'resolve conflicts or run "git merge --abort"';
        const details = repoState.unmergedPaths.length
            ? ` Unmerged file(s): ${repoState.unmergedPaths.join(', ')}.`
            : '';
        const err = new Error(
            `Repository has ${actionDesc}.${details} Finish it or run "${abortHint}" before syncing/pushing.`
        );
        err.exitCode = 1;
        throw err;
    }

    if (shouldCommit && !process.env.AUTO_SYNCING_PUSH && repoState.syncDirtyStatus) {
        console.warn('[CVE Checker] Uncommitted changes exist in CVE data or generated site files:');
        console.warn(repoState.syncDirtyStatus);
        if (isPrePush) {
            console.warn('[CVE Checker] Commit or stash them before pushing (or set SKIP_PRE_PUSH=1).');
        }
        const err = new Error(
            'Uncommitted CVE/generated files must be committed or stashed before auto-syncing.'
        );
        err.exitCode = 1;
        throw err;
    }
}

async function checkAndSyncCves(options = {}) {
    const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
    const jazeListPath = options.jazeListPath || path.join(projectRoot, 'assets', 'data', 'cves-list.json');
    const jazeLocalPath = options.jazeLocalPath || path.join(projectRoot, 'assets', 'data', 'cves-local.json');
    const dataRoot = options.dataRoot || path.join(projectRoot, 'assets', 'data');
    const isPrePush = Boolean(options.prePush || process.argv.includes('--pre-push'));
    const shouldCommit = Boolean(options.commit || isPrePush || process.argv.includes('--commit'));
    const skipRemoteSync = Boolean(
        options.noRemoteSync
        || process.argv.includes('--no-remote-sync')
        || process.env.SKIP_REMOTE_SYNC === '1'
    );
    const explicitV1tPath = options.v1tPath || process.env.V1T_SOURCE_DIR || process.env.V1T_CVES_PATH || null;
    const syncV1tFn = options.syncV1tData || syncV1tData;
    const updateCvesFn = options.updateCves || updateCves;
    const generateSiteFn = options.generateSite || generateSite;
    const spawnGit = options.spawnGit || spawnSync;
    const fetchImpl = options.fetchImpl || globalThis.fetch;

    const repoState = inspectGitRepositoryState(projectRoot, spawnGit);
    assertCleanGitPreconditions(repoState, { shouldCommit, isPrePush });

    let remoteSyncResult = { checked: false, updated: false, aheadCount: 0, behindCount: 0 };
    if (shouldCommit && repoState.isGitRepo && !skipRemoteSync && !process.env.AUTO_SYNCING_PUSH) {
        remoteSyncResult = syncLocalBranchWithRemote(projectRoot, repoState, {
            spawnGit,
            skipFetch: Boolean(options.skipFetch)
        });
    }

    console.log('[CVE Checker] Evaluating upstream V1T data...');
    let newCveIds = [];
    let changed = false;

    try {
        const v1tData = await loadV1tData(explicitV1tPath, {
            explicitV1tPath: Boolean(explicitV1tPath),
            forceRemote: Boolean(options.forceRemote),
            forceLocal: Boolean(options.forceLocal),
            fetchImpl
        });

        const jazeList = JSON.parse(fs.readFileSync(jazeListPath, 'utf8'));
        const jazeLocal = JSON.parse(fs.readFileSync(jazeLocalPath, 'utf8'));
        const summary = summarizeCveChanges(v1tData, jazeList, jazeLocal);
        newCveIds = summary.newCveIds;

        console.log(
            `[CVE Checker] Upstream V1T (${v1tData.sourceType}) Jaze CVEs: ${summary.v1tJazeItems.length} | Local Jaze CVEs: ${summary.jazeItems.length}`
        );
        if (newCveIds.length > 0) {
            console.log(`[CVE Checker] New CVE ID(s) detected: ${newCveIds.join(', ')}`);
        }
        if (summary.statusUpdates.length > 0) {
            console.log(
                `[CVE Checker] Advisory update(s) detected: ${summary.statusUpdates.map(u => `${u.id} (${u.from} -> ${u.to})`).join(', ')}`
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

    let committedHash = null;
    if (shouldCommit && changed && !process.env.AUTO_SYNCING_PUSH) {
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
            }
        }
    }

    const headMovedDuringHook = Boolean(isPrePush && (committedHash || remoteSyncResult.updated));
    if (headMovedDuringHook) {
        if (committedHash) {
            console.log(
                `[CVE Checker] Auto-synced CVE updates into commit ${committedHash}. Re-run "git push" now to push cleanly.`
            );
        } else if (remoteSyncResult.aheadCount > 0) {
            console.log(
                `[CVE Checker] Rebased local commits onto ${remoteSyncResult.upstream} (${remoteSyncResult.headSha}). Re-run "git push" now to push the updated commits.`
            );
        } else {
            console.log(
                `[CVE Checker] Local branch caught up to ${remoteSyncResult.upstream} (${remoteSyncResult.headSha}) and is already 100% in sync with GitHub.`
            );
        }

        return {
            inSync: !changed && !remoteSyncResult.updated,
            count: updatedJazeItems.length,
            newCount: newCveIds.length,
            changed,
            branchUpdated: remoteSyncResult.updated,
            committedHash,
            requiresPushRetry: true
        };
    }

    return {
        inSync: !changed,
        count: updatedJazeItems.length,
        newCount: newCveIds.length,
        changed,
        branchUpdated: remoteSyncResult.updated,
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
    assertCleanGitPreconditions,
    checkAndSyncCves,
    getSyncGitStatus,
    getUpstreamTrackingInfo,
    inspectGitRepositoryState,
    loadV1tData,
    parseArgs,
    resolveExistingSyncPaths,
    summarizeCveChanges,
    syncLocalBranchWithRemote
});
