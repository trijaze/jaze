'use strict';

const assert = require('node:assert/strict');
const { execSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
    mergeCveLocalRecords,
    parseArgs: parseSyncArgs,
    selectPreferredCveRecord,
    syncV1tData
} = require('../scripts/sync-v1t-data');
const {
    fetchMitreRecordWithRetry,
    parseArgs: parseUpdateArgs,
    updateCves
} = require('../scripts/update-cves');
const {
    SYNC_GIT_PATHS,
    checkAndSyncCves,
    loadV1tData,
    parseArgs: parseCheckArgs
} = require('../scripts/check-and-sync-cves');

const projectRoot = path.resolve(__dirname, '..');

function makePublishedRecord(id, { datePublished = '2026-12-05T09:00:00Z', dateUpdated, adp = [] } = {}) {
    return {
        dataType: 'CVE_RECORD',
        dataVersion: '5.2',
        cveMetadata: {
            cveId: id,
            state: 'PUBLISHED',
            datePublished,
            ...(dateUpdated ? { dateUpdated } : {})
        },
        containers: {
            cna: {
                title: `${id} Advisory`,
                descriptions: [{ lang: 'en', value: 'Published test advisory.' }]
            },
            ...(adp.length ? { adp } : {})
        }
    };
}

function makeReservedRecord(id) {
    return {
        dataType: 'CVE_RECORD',
        dataVersion: '5.1',
        cveMetadata: { cveId: id, state: 'RESERVED' },
        containers: {}
    };
}

test('sync-v1t-data preserves hydrated local records when upstream V1T is still RESERVED and prefers newer updates', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jaze-merge-test-'));
    const sourceRoot = path.join(tmp, 'v1t');
    const sourceData = path.join(sourceRoot, 'assets', 'data');
    const targetData = path.join(tmp, 'jaze-data');
    fs.mkdirSync(sourceData, { recursive: true });
    fs.mkdirSync(targetData, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const members = [{ id: 'jaze', name: 'Jaze', aliases: ['jz'] }];
    const cveList = [{ ids: ['CVE-2026-10001', 'CVE-2026-10002', 'CVE-2026-10003'], finders: ['Jaze'] }];

    const hydrated10001 = makePublishedRecord('CVE-2026-10001');
    const older10002 = makePublishedRecord('CVE-2026-10002', { dateUpdated: '2026-12-05T10:00:00Z' });
    const newer10002 = makePublishedRecord('CVE-2026-10002', {
        dateUpdated: '2026-12-06T12:00:00Z',
        adp: [{ title: 'CISA ADP' }]
    });
    const reserved10003 = makeReservedRecord('CVE-2026-10003');
    const published10003 = makePublishedRecord('CVE-2026-10003');

    fs.writeFileSync(path.join(targetData, 'members.json'), JSON.stringify(members, null, 2));
    fs.writeFileSync(path.join(targetData, 'cves-list.json'), JSON.stringify(cveList, null, 2));
    fs.writeFileSync(path.join(targetData, 'cves-local.json'), `${JSON.stringify([
        hydrated10001,
        older10002,
        reserved10003
    ], null, 2)}\n`);

    fs.writeFileSync(path.join(sourceData, 'members.json'), JSON.stringify(members, null, 2));
    fs.writeFileSync(path.join(sourceData, 'cves-list.json'), JSON.stringify(cveList, null, 2));
    fs.writeFileSync(path.join(sourceData, 'cves-local.json'), `${JSON.stringify([
        makeReservedRecord('CVE-2026-10001'),
        newer10002,
        published10003
    ], null, 2)}\n`);

    const summary = await syncV1tData({ sourceRoot, targetRoot: targetData });
    assert.deepEqual(summary.changedFiles, ['cves-local.json']);

    const resultingLocal = JSON.parse(fs.readFileSync(path.join(targetData, 'cves-local.json'), 'utf8'));
    const byId = new Map(resultingLocal.map(rec => [rec.cveMetadata.cveId, rec]));

    assert.equal(byId.get('CVE-2026-10001').cveMetadata.state, 'PUBLISHED', 'Must not downgrade hydrated local record');
    assert.equal(byId.get('CVE-2026-10002').cveMetadata.dateUpdated, '2026-12-06T12:00:00Z', 'Must accept newer upstream update');
    assert.equal(byId.get('CVE-2026-10003').cveMetadata.state, 'PUBLISHED', 'Must upgrade local placeholder from upstream');

    // Second run must be a no-op with zero file writes
    const secondRun = await syncV1tData({ sourceRoot, targetRoot: targetData });
    assert.deepEqual(secondRun.changedFiles, []);

    const directPref = selectPreferredCveRecord(
        makePublishedRecord('CVE-2026-99999', { dateUpdated: '2026-12-06T15:00:00Z', adp: [{ title: 'A' }] }),
        makePublishedRecord('CVE-2026-99999', { dateUpdated: '2026-12-06T15:00:00Z' })
    );
    assert.equal(directPref.source, 'existing');
    assert.equal(parseSyncArgs(['--remote']).forceRemote, true);
    assert.equal(mergeCveLocalRecords([hydrated10001], [makeReservedRecord('CVE-2026-10001')]).preservedExistingCount, 1);
});

test('update-cves retries transient MITRE failures, handles 404 reserved state, and supports --refresh', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jaze-mitre-retry-'));
    const listFile = path.join(tmp, 'cves-list.json');
    const localFile = path.join(tmp, 'cves-local.json');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    fs.writeFileSync(listFile, JSON.stringify([
        { ids: ['CVE-2026-20001', 'CVE-2026-20002', 'CVE-2026-20003'], finders: ['Jaze'] }
    ]));
    fs.writeFileSync(localFile, `${JSON.stringify([
        makeReservedRecord('CVE-2026-20001'),
        makePublishedRecord('CVE-2026-20002', { dateUpdated: '2026-12-01T00:00:00Z' }),
        makeReservedRecord('CVE-2026-20003')
    ], null, 2)}\n`);

    const attempts = new Map();
    const fakeFetch = async (url) => {
        const id = decodeURIComponent(url.split('/').pop());
        const count = (attempts.get(id) || 0) + 1;
        attempts.set(id, count);

        if (id === 'CVE-2026-20001') {
            if (count === 1) {
                return { ok: false, status: 503, statusText: 'Service Unavailable', async json() { return {}; } };
            }
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                async json() { return makePublishedRecord('CVE-2026-20001'); }
            };
        }

        if (id === 'CVE-2026-20002') {
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                async json() {
                    return makePublishedRecord('CVE-2026-20002', {
                        dateUpdated: '2026-12-07T00:00:00Z',
                        adp: [{ title: 'Enriched' }]
                    });
                }
            };
        }

        return { ok: false, status: 404, statusText: 'Not Found', async json() { return {}; } };
    };

    const rec = await fetchMitreRecordWithRetry('CVE-2026-20001', {
        fetchImpl: fakeFetch,
        retries: 1,
        retryDelayMs: 1
    });
    assert.equal(rec.cveMetadata.cveId, 'CVE-2026-20001');
    assert.equal(attempts.get('CVE-2026-20001'), 2);
    attempts.clear();

    // Default run updates reserved -> published, ignores already published 20002, handles 404 20003 without retries
    const firstSummary = await updateCves({
        listPath: listFile,
        outPath: localFile,
        fetchImpl: fakeFetch,
        retries: 2,
        retryDelayMs: 1,
        delayMs: 0
    });
    assert.equal(firstSummary.fetchedCount, 1);
    assert.equal(firstSummary.cachedCount, 1);
    assert.equal(firstSummary.reservedCount, 1);
    assert.equal(firstSummary.failedCount, 0);
    assert.equal(firstSummary.changed, true);
    assert.equal(attempts.get('CVE-2026-20002'), undefined);
    assert.equal(attempts.get('CVE-2026-20003'), 1);

    // Refresh run re-checks already published CVE-2026-20002 and updates newer metadata
    const refreshSummary = await updateCves({
        listPath: listFile,
        outPath: localFile,
        fetchImpl: fakeFetch,
        refreshPublished: true,
        retries: 1,
        retryDelayMs: 1,
        delayMs: 0
    });
    assert.equal(refreshSummary.updatedCount, 1);
    assert.equal(refreshSummary.changed, true);
    assert.deepEqual(parseUpdateArgs(['--refresh', '--finder', 'Jaze']), {
        finder: 'Jaze',
        refreshPublished: true
    });
});

test('check-and-sync-cves prefers remote V1T over stale local checkout, keeps unpushed local CVEs, and falls back offline', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jaze-source-pref-'));
    const localV1tDir = path.join(tmp, 'v1t');
    fs.mkdirSync(path.join(localV1tDir, 'assets', 'data'), { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const localList = [{ ids: ['CVE-2026-30001'], finders: ['Jaze'] }];
    const remoteList = [{ ids: ['CVE-2026-30001', 'CVE-2026-30002'], finders: ['Jaze'] }];
    fs.writeFileSync(path.join(localV1tDir, 'assets', 'data', 'cves-list.json'), JSON.stringify(localList));
    fs.writeFileSync(path.join(localV1tDir, 'assets', 'data', 'cves-local.json'), JSON.stringify([makeReservedRecord('CVE-2026-30001')]));

    const remoteFetch = async (url) => {
        if (url.endsWith('cves-list.json')) {
            return { ok: true, async json() { return remoteList; } };
        }
        return {
            ok: true,
            async json() { return [makePublishedRecord('CVE-2026-30001'), makeReservedRecord('CVE-2026-30002')]; }
        };
    };

    const chosenRemote = await loadV1tData(localV1tDir, { fetchImpl: remoteFetch });
    assert.equal(chosenRemote.sourceType, 'remote');
    assert.equal(chosenRemote.forceRemote, true);

    // If local V1T has an unpushed new CVE ID not on remote, local must win
    const unpushedList = [{ ids: ['CVE-2026-30001', 'CVE-2026-30002', 'CVE-2026-39999'], finders: ['Jaze'] }];
    fs.writeFileSync(path.join(localV1tDir, 'assets', 'data', 'cves-list.json'), JSON.stringify(unpushedList));
    const chosenLocal = await loadV1tData(localV1tDir, { fetchImpl: remoteFetch });
    assert.equal(chosenLocal.sourceType, 'local');
    assert.equal(chosenLocal.forceRemote, false);

    // If remote is offline, fallback to local V1T cleanly
    const offlineFetch = async () => { throw new Error('network down'); };
    const fallbackLocal = await loadV1tData(localV1tDir, { fetchImpl: offlineFetch });
    assert.equal(fallbackLocal.sourceType, 'local');
});

test('pre-push automation commits updated CVE files + rebuilt root pages without touching gitignored dist and enables clean push', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jaze-prepush-e2e-'));
    const bareRemote = path.join(tmp, 'remote.git');
    const workRepo = path.join(tmp, 'jaze-work');
    const v1tSource = path.join(tmp, 'v1t-src');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Prepare bare remote + local working clone
    execSync(`git init --bare "${bareRemote}"`, { stdio: 'pipe' });
    execSync(`git clone "${bareRemote}" "${workRepo}"`, { stdio: 'pipe' });
    execSync('git config user.name "Jaze Test"', { cwd: workRepo });
    execSync('git config user.email "jaze-test@example.com"', { cwd: workRepo });

    // Seed repository layout matching jaze (including gitignored dist/)
    fs.mkdirSync(path.join(workRepo, 'assets', 'data'), { recursive: true });
    fs.mkdirSync(path.join(workRepo, 'assets', 'images'), { recursive: true });
    fs.mkdirSync(path.join(workRepo, 'cves', 'CVE-2026-40001'), { recursive: true });
    fs.mkdirSync(path.join(workRepo, 'blog'), { recursive: true });
    fs.mkdirSync(path.join(workRepo, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(v1tSource, 'assets', 'data'), { recursive: true });
    fs.mkdirSync(path.join(v1tSource, 'assets', 'images'), { recursive: true });

    const members = [{ id: 'jaze', name: 'Jaze', aliases: ['jz'] }];
    const oldList = [{ id: 'CVE-2026-40001', finders: ['Jaze'] }];
    const oldLocal = [makeReservedRecord('CVE-2026-40001')];
    const newList = [{ ids: ['CVE-2026-40001', 'CVE-2026-40002'], finders: ['Jaze'] }];
    const newLocal = [makePublishedRecord('CVE-2026-40001'), makePublishedRecord('CVE-2026-40002')];

    fs.writeFileSync(path.join(workRepo, '.gitignore'), 'dist/\nvendor/\n');
    fs.writeFileSync(path.join(workRepo, 'assets', 'data', 'members.json'), `${JSON.stringify(members, null, 2)}\n`);
    fs.writeFileSync(path.join(workRepo, 'assets', 'data', 'cves-list.json'), `${JSON.stringify(oldList, null, 2)}\n`);
    fs.writeFileSync(path.join(workRepo, 'assets', 'data', 'cves-local.json'), `${JSON.stringify(oldLocal, null, 2)}\n`);
    fs.writeFileSync(path.join(workRepo, 'index.html'), '<h1>old</h1>\n');
    fs.writeFileSync(path.join(workRepo, 'cves', 'index.html'), '<h1>cves old</h1>\n');
    fs.writeFileSync(path.join(workRepo, 'cves', 'CVE-2026-40001', 'index.html'), '<p>reserved</p>\n');
    fs.writeFileSync(path.join(workRepo, 'blog', 'index.html'), '<p>blog</p>\n');
    fs.writeFileSync(path.join(workRepo, '404.html'), '<p>404</p>\n');
    fs.writeFileSync(path.join(workRepo, 'feed.xml'), '<rss/>\n');
    fs.writeFileSync(path.join(workRepo, 'sitemap.xml'), '<urlset>old</urlset>\n');
    fs.writeFileSync(path.join(workRepo, 'dist', 'index.html'), '<h1>gitignored dist</h1>\n');

    execSync('git add -A && git commit -m "init" && git branch -M main && git push -u origin main', {
        cwd: workRepo,
        stdio: 'pipe'
    });

    // Upstream V1T now receives published CVE-2026-40001 + new CVE-2026-40002
    fs.writeFileSync(path.join(v1tSource, 'assets', 'data', 'members.json'), `${JSON.stringify(members, null, 2)}\n`);
    fs.writeFileSync(path.join(v1tSource, 'assets', 'data', 'cves-list.json'), `${JSON.stringify(newList, null, 2)}\n`);
    fs.writeFileSync(path.join(v1tSource, 'assets', 'data', 'cves-local.json'), `${JSON.stringify(newLocal, null, 2)}\n`);

    const fakeBuild = async () => {
        // Simulate generateSite updating BOTH ignored dist/ and tracked root files
        fs.writeFileSync(path.join(workRepo, 'dist', 'index.html'), '<h1>new dist</h1>\n');
        fs.writeFileSync(path.join(workRepo, 'index.html'), '<h1>updated with CVE-2026-40002</h1>\n');
        fs.writeFileSync(path.join(workRepo, 'cves', 'CVE-2026-40001', 'index.html'), '<p>published</p>\n');
        fs.mkdirSync(path.join(workRepo, 'cves', 'CVE-2026-40002'), { recursive: true });
        fs.writeFileSync(path.join(workRepo, 'cves', 'CVE-2026-40002', 'index.html'), '<p>published 2</p>\n');
        fs.writeFileSync(path.join(workRepo, 'sitemap.xml'), '<urlset>updated</urlset>\n');
        return { fileCount: 10, htmlCount: 5 };
    };

    const mitreFetch = async () => ({ ok: false, status: 404, statusText: 'Not Found', async json() { return {}; } });

    // First pre-push check detects upstream update, builds, commits cleanly without failing on dist/, and asks to retry push
    const firstResult = await checkAndSyncCves({
        projectRoot: workRepo,
        dataRoot: path.join(workRepo, 'assets', 'data'),
        jazeListPath: path.join(workRepo, 'assets', 'data', 'cves-list.json'),
        jazeLocalPath: path.join(workRepo, 'assets', 'data', 'cves-local.json'),
        v1tPath: v1tSource,
        prePush: true,
        commit: true,
        generateSite: fakeBuild,
        fetchImpl: mitreFetch
    });

    assert.equal(firstResult.changed, true);
    assert.equal(firstResult.requiresPushRetry, true);
    assert.ok(firstResult.committedHash);
    assert.equal(execSync('git status --porcelain', { cwd: workRepo, encoding: 'utf8' }).trim(), '');

    const committedFiles = execSync('git show --name-only --pretty="" HEAD', {
        cwd: workRepo,
        encoding: 'utf8'
    }).trim().split(/\r?\n/);
    assert.ok(committedFiles.includes('assets/data/cves-list.json'));
    assert.ok(committedFiles.includes('assets/data/cves-local.json'));
    assert.ok(committedFiles.includes('index.html'));
    assert.ok(committedFiles.includes('sitemap.xml'));
    assert.ok(committedFiles.includes('cves/CVE-2026-40001/index.html'));
    assert.ok(committedFiles.includes('cves/CVE-2026-40002/index.html'));
    assert.ok(!committedFiles.some(file => file.startsWith('dist/')), 'dist/ must remain untracked');

    // Second pre-push check finds nothing changed and lets git push complete cleanly
    const secondResult = await checkAndSyncCves({
        projectRoot: workRepo,
        dataRoot: path.join(workRepo, 'assets', 'data'),
        jazeListPath: path.join(workRepo, 'assets', 'data', 'cves-list.json'),
        jazeLocalPath: path.join(workRepo, 'assets', 'data', 'cves-local.json'),
        v1tPath: v1tSource,
        prePush: true,
        commit: true,
        generateSite: fakeBuild,
        fetchImpl: mitreFetch
    });
    assert.equal(secondResult.changed, false);
    assert.equal(secondResult.requiresPushRetry, false);
    assert.equal(secondResult.inSync, true);

    execSync('git push origin main --no-verify', { cwd: workRepo, stdio: 'pipe' });
    const remoteCommit = execSync('git rev-parse --short main', { cwd: bareRemote, encoding: 'utf8' }).trim();
    assert.equal(remoteCommit, firstResult.committedHash);

    // Dirty check: uncommitted edits in SYNC_GIT_PATHS must block push cleanly BEFORE overwriting working tree
    fs.writeFileSync(path.join(workRepo, 'index.html'), '<h1>uncommitted manual edit</h1>\n');
    await assert.rejects(
        () => checkAndSyncCves({
            projectRoot: workRepo,
            dataRoot: path.join(workRepo, 'assets', 'data'),
            jazeListPath: path.join(workRepo, 'assets', 'data', 'cves-list.json'),
            jazeLocalPath: path.join(workRepo, 'assets', 'data', 'cves-local.json'),
            v1tPath: v1tSource,
            prePush: true,
            commit: true,
            generateSite: fakeBuild,
            fetchImpl: mitreFetch
        }),
        /Uncommitted CVE\/generated files/
    );
    assert.equal(
        fs.readFileSync(path.join(workRepo, 'index.html'), 'utf8'),
        '<h1>uncommitted manual edit</h1>\n',
        'Dirty check must fail before modifying working tree files'
    );
});

test('pre-push fast-forwards cleanly behind origin/main, rebases diverged manual commits, and protects merge conflicts', async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jaze-divergence-guard-'));
    const bareRemote = path.join(tmp, 'remote.git');
    const localRepo = path.join(tmp, 'local');
    const botRepo = path.join(tmp, 'bot');
    const v1tSource = path.join(tmp, 'v1t-src');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    execSync(`git init --bare "${bareRemote}"`, { stdio: 'pipe' });
    execSync(`git clone "${bareRemote}" "${localRepo}"`, { stdio: 'pipe' });
    execSync('git config user.name "Jaze Test"', { cwd: localRepo });
    execSync('git config user.email "jaze-test@example.com"', { cwd: localRepo });

    fs.mkdirSync(path.join(localRepo, 'assets', 'data'), { recursive: true });
    fs.mkdirSync(path.join(localRepo, 'assets', 'css'), { recursive: true });
    fs.mkdirSync(path.join(localRepo, 'cves', 'CVE-2026-50001'), { recursive: true });
    fs.mkdirSync(path.join(localRepo, 'blog'), { recursive: true });
    fs.mkdirSync(path.join(v1tSource, 'assets', 'data'), { recursive: true });

    const members = [{ id: 'jaze', name: 'Jaze', aliases: ['jz'] }];
    const baseList = [{ id: 'CVE-2026-50001', finders: ['Jaze'] }];
    const reservedLocal = [makeReservedRecord('CVE-2026-50001')];
    const publishedLocal = [makePublishedRecord('CVE-2026-50001')];

    fs.writeFileSync(path.join(localRepo, '.gitattributes'), '* text=auto eol=lf\n');
    fs.writeFileSync(path.join(localRepo, 'assets', 'data', 'members.json'), `${JSON.stringify(members, null, 2)}\n`);
    fs.writeFileSync(path.join(localRepo, 'assets', 'data', 'cves-list.json'), `${JSON.stringify(baseList, null, 2)}\n`);
    fs.writeFileSync(path.join(localRepo, 'assets', 'data', 'cves-local.json'), `${JSON.stringify(reservedLocal, null, 2)}\n`);
    fs.writeFileSync(path.join(localRepo, 'assets', 'css', 'cves.css'), '.cve-id { color: #fff; }\n');
    fs.writeFileSync(path.join(localRepo, 'index.html'), '<h1>base</h1>\n');
    fs.writeFileSync(path.join(localRepo, 'cves', 'index.html'), '<h1>cves base</h1>\n');
    fs.writeFileSync(path.join(localRepo, 'cves', 'CVE-2026-50001', 'index.html'), '<p>reserved</p>\n');
    fs.writeFileSync(path.join(localRepo, 'blog', 'index.html'), '<p>blog</p>\n');
    fs.writeFileSync(path.join(localRepo, '404.html'), '<p>404</p>\n');
    fs.writeFileSync(path.join(localRepo, 'feed.xml'), '<rss/>\n');
    fs.writeFileSync(path.join(localRepo, 'sitemap.xml'), '<urlset>base</urlset>\n');
    execSync('git add -A && git commit -m "init" && git branch -M main && git push -u origin main', {
        cwd: localRepo,
        stdio: 'pipe'
    });

    // Separate bot clone pushes remote CVE update (simulating GitHub Actions Sync CVE data)
    execSync(`git clone -b main "${bareRemote}" "${botRepo}"`, { stdio: 'pipe' });
    execSync('git config user.name "github-actions[bot]"', { cwd: botRepo });
    execSync('git config user.email "bot@example.com"', { cwd: botRepo });
    fs.writeFileSync(path.join(botRepo, 'assets', 'data', 'cves-local.json'), `${JSON.stringify(publishedLocal, null, 2)}\n`);
    fs.writeFileSync(path.join(botRepo, 'index.html'), '<h1>bot published 50001</h1>\n');
    fs.writeFileSync(path.join(botRepo, 'cves', 'CVE-2026-50001', 'index.html'), '<p>published 50001</p>\n');
    execSync('git add -A && git commit -m "chore(cve): sync validated V1T and MITRE data" && git push origin main', {
        cwd: botRepo,
        stdio: 'pipe'
    });
    const botSha = execSync('git rev-parse --short HEAD', { cwd: botRepo, encoding: 'utf8' }).trim();

    // Local is behind origin/main (0 ahead, 1 behind), while V1T adds new CVE-2026-50002
    const expandedList = [{ ids: ['CVE-2026-50001', 'CVE-2026-50002'], finders: ['Jaze'] }];
    const expandedLocal = [makePublishedRecord('CVE-2026-50001'), makeReservedRecord('CVE-2026-50002')];
    fs.writeFileSync(path.join(v1tSource, 'assets', 'data', 'members.json'), `${JSON.stringify(members, null, 2)}\n`);
    fs.writeFileSync(path.join(v1tSource, 'assets', 'data', 'cves-list.json'), `${JSON.stringify(expandedList, null, 2)}\n`);
    fs.writeFileSync(path.join(v1tSource, 'assets', 'data', 'cves-local.json'), `${JSON.stringify(expandedLocal, null, 2)}\n`);

    const fakeBuild = async () => {
        fs.writeFileSync(path.join(localRepo, 'index.html'), '<h1>includes 50001 and 50002</h1>\n');
        fs.mkdirSync(path.join(localRepo, 'cves', 'CVE-2026-50002'), { recursive: true });
        fs.writeFileSync(path.join(localRepo, 'cves', 'CVE-2026-50002', 'index.html'), '<p>reserved 50002</p>\n');
        fs.writeFileSync(path.join(localRepo, 'sitemap.xml'), '<urlset>50002</urlset>\n');
        return { fileCount: 11, htmlCount: 6 };
    };
    const mitreFetch = async () => ({ ok: false, status: 404, statusText: 'Not Found', async json() { return {}; } });

    const caughtUpResult = await checkAndSyncCves({
        projectRoot: localRepo,
        dataRoot: path.join(localRepo, 'assets', 'data'),
        jazeListPath: path.join(localRepo, 'assets', 'data', 'cves-list.json'),
        jazeLocalPath: path.join(localRepo, 'assets', 'data', 'cves-local.json'),
        v1tPath: v1tSource,
        prePush: true,
        commit: true,
        generateSite: fakeBuild,
        fetchImpl: mitreFetch
    });

    assert.equal(caughtUpResult.branchUpdated, true);
    assert.equal(caughtUpResult.changed, true);
    assert.equal(caughtUpResult.requiresPushRetry, true);

    // Verify zero divergence: botSha is now an ancestor of local HEAD
    const linearParent = execSync('git rev-parse --short HEAD~1', { cwd: localRepo, encoding: 'utf8' }).trim();
    assert.equal(linearParent, botSha, 'Auto-sync commit must sit linearly on top of remote bot commit');
    execSync('git push origin main --no-verify', { cwd: localRepo, stdio: 'pipe' });

    // Bot pushes another CVE sync while local has an unpushed CSS commit (1 ahead, 1 behind, non-overlapping)
    const cssUpdated = '.cve-id { color: #00ff41; }\n';
    fs.writeFileSync(path.join(localRepo, 'assets', 'css', 'cves.css'), cssUpdated);
    execSync('git add assets/css/cves.css && git commit -m "style: highlight cve id"', { cwd: localRepo, stdio: 'pipe' });

    fs.writeFileSync(path.join(botRepo, 'cves', 'CVE-2026-50001', 'index.html'), '<p>adp enriched</p>\n');
    execSync('git pull && git add -A && git commit -m "chore(cve): sync validated V1T and MITRE data" && git push origin main', {
        cwd: botRepo,
        stdio: 'pipe'
    });
    const botSha2 = execSync('git rev-parse --short HEAD', { cwd: botRepo, encoding: 'utf8' }).trim();

    const rebasedResult = await checkAndSyncCves({
        projectRoot: localRepo,
        dataRoot: path.join(localRepo, 'assets', 'data'),
        jazeListPath: path.join(localRepo, 'assets', 'data', 'cves-list.json'),
        jazeLocalPath: path.join(localRepo, 'assets', 'data', 'cves-local.json'),
        v1tPath: v1tSource,
        prePush: true,
        commit: true,
        generateSite: fakeBuild,
        fetchImpl: mitreFetch
    });
    assert.equal(rebasedResult.branchUpdated, true);
    assert.equal(rebasedResult.requiresPushRetry, true);
    assert.equal(execSync('git rev-parse --short HEAD~1', { cwd: localRepo, encoding: 'utf8' }).trim(), botSha2);
    assert.equal(fs.readFileSync(path.join(localRepo, 'assets', 'css', 'cves.css'), 'utf8'), cssUpdated);
    execSync('git push origin main --no-verify', { cwd: localRepo, stdio: 'pipe' });

    // Conflicting divergence: bot and local modify the same file differently -> rebase aborts cleanly leaving zero conflict markers
    fs.writeFileSync(path.join(localRepo, 'assets', 'css', 'cves.css'), '.cve-id { color: #ff0000; }\n');
    execSync('git add assets/css/cves.css && git commit -m "style: red cve"', { cwd: localRepo, stdio: 'pipe' });

    execSync('git pull', { cwd: botRepo, stdio: 'pipe' });
    fs.writeFileSync(path.join(botRepo, 'assets', 'css', 'cves.css'), '.cve-id { color: #0000ff; }\n');
    execSync('git add assets/css/cves.css && git commit -m "style: blue cve" && git push origin main', {
        cwd: botRepo,
        stdio: 'pipe'
    });

    await assert.rejects(
        () => checkAndSyncCves({
            projectRoot: localRepo,
            dataRoot: path.join(localRepo, 'assets', 'data'),
            jazeListPath: path.join(localRepo, 'assets', 'data', 'cves-list.json'),
            jazeLocalPath: path.join(localRepo, 'assets', 'data', 'cves-local.json'),
            v1tPath: v1tSource,
            prePush: true,
            commit: true,
            generateSite: fakeBuild,
            fetchImpl: mitreFetch
        }),
        /auto-rebase stopped cleanly due to conflicts/
    );
    assert.equal(fs.existsSync(path.join(localRepo, '.git', 'REBASE_HEAD')), false);
    assert.equal(fs.existsSync(path.join(localRepo, '.git', 'rebase-merge')), false);
    assert.equal(execSync('git status --porcelain', { cwd: localRepo, encoding: 'utf8' }).trim(), '');

    // Simulated unfinished merge conflict (MERGE_HEAD): check must abort immediately without touching index.html
    fs.writeFileSync(path.join(localRepo, '.git', 'MERGE_HEAD'), `${botSha2}\n`);
    const sentinel = '<<<<<<< HEAD\nmanual\n=======\nremote\n>>>>>>>\n';
    fs.writeFileSync(path.join(localRepo, 'index.html'), sentinel);
    await assert.rejects(
        () => checkAndSyncCves({
            projectRoot: localRepo,
            dataRoot: path.join(localRepo, 'assets', 'data'),
            jazeListPath: path.join(localRepo, 'assets', 'data', 'cves-list.json'),
            jazeLocalPath: path.join(localRepo, 'assets', 'data', 'cves-local.json'),
            v1tPath: v1tSource,
            prePush: true,
            commit: true,
            generateSite: fakeBuild,
            fetchImpl: mitreFetch
        }),
        /unfinished Git merge/
    );
    assert.equal(fs.readFileSync(path.join(localRepo, 'index.html'), 'utf8'), sentinel, 'Must not overwrite conflicted files');
    fs.unlinkSync(path.join(localRepo, '.git', 'MERGE_HEAD'));
});

test('local .git/hooks/pre-push skips cleanly on branch deletion and parses CLI flags', t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jaze-hook-delete-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const hookPath = path.join(projectRoot, '.git', 'hooks', 'pre-push');
    if (fs.existsSync(hookPath)) {
        const hookContent = fs.readFileSync(hookPath, 'utf8');
        assert.doesNotMatch(hookContent, /\r\n/, '.git/hooks/pre-push must use LF line endings');
        const deleteRefInput = 'refs/heads/tmp-branch 0000000000000000000000000000000000000000 refs/heads/tmp-branch 1111111111111111111111111111111111111111\n';
        const res = spawnSync('sh', [hookPath, 'origin', 'https://example.com/repo.git'], {
            cwd: projectRoot,
            input: deleteRefInput,
            encoding: 'utf8'
        });
        assert.equal(res.status, 0);
    }

    assert.ok(!SYNC_GIT_PATHS.includes('dist'));
    assert.throws(() => parseCheckArgs(['--remote', '--local']), /Cannot specify both/);
    assert.equal(parseCheckArgs(['--no-remote-sync']).noRemoteSync, true);
    assert.equal(fs.existsSync(path.join(projectRoot, '.gitattributes')), true);
});

test('GitHub Actions workflows satisfy direct-to-main zero-touch automation contract', () => {
    const syncWorkflow = fs.readFileSync(path.join(projectRoot, '.github', 'workflows', 'sync-cves.yml'), 'utf8');
    const deployWorkflow = fs.readFileSync(path.join(projectRoot, '.github', 'workflows', 'deploy-pages.yml'), 'utf8');
    const validateWorkflow = fs.readFileSync(path.join(projectRoot, '.github', 'workflows', 'validate.yml'), 'utf8');

    for (const [name, content] of [
        ['sync-cves.yml', syncWorkflow],
        ['deploy-pages.yml', deployWorkflow],
        ['validate.yml', validateWorkflow]
    ]) {
        assert.doesNotMatch(content, /\r\n/, `${name} must use LF line endings`);
        assert.doesNotMatch(content, /@v[1-4]\b/, `${name} should use Node 24-native action versions (@v5/@v7)`);
    }

    assert.doesNotMatch(syncWorkflow, /create-pull-request|pull-requests:/, 'Must not rely on blocked PR creation');
    assert.match(syncWorkflow, /contents:\s*write/);
    assert.match(syncWorkflow, /actions:\s*write/);
    assert.match(syncWorkflow, /gh workflow run deploy-pages\.yml --ref "\$DEFAULT_BRANCH"/);
    assert.match(syncWorkflow, /gh workflow run validate\.yml --ref "\$DEFAULT_BRANCH"/);
    assert.match(syncWorkflow, /git reset --hard "origin\/\$\{DEFAULT_BRANCH\}"/);
    assert.match(deployWorkflow, /include-hidden-files:\s*true/);
    assert.match(deployWorkflow, /workflow_dispatch:/);
});
