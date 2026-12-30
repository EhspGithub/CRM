import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();

test('Tauri auto-backup uses native storage, preserves dirty state on failure and recovers', async () => {
    const writes = [];
    let selected = null;
    let locked = false;
    const ctx = createAutoSyncSandbox({
        settings: { autoSyncEnabled: false, autoSyncIntervalMinutes: 5 },
        dbPutRecord: async () => {},
        showToast: () => {},
        buildBackupPayload: () => ({ patients: [{ name: 'آزمایشی' }], visits: [], settings: {} }),
        __TAURI__: { core: { invoke: async (command, args) => {
            if (command === 'backup_folder') return selected;
            if (command === 'choose_backup_folder') return selected = 'D:/نسیم';
            assert.equal(command, 'write_auto_backup');
            assert.deepEqual(Object.keys(args), ['data']);
            if (locked) throw new Error('فایل قفل است');
            writes.push(JSON.parse(args.data));
        } } }
    });
    loadScript(ctx, 'src/js/core/backup-status-audit.js');
    assert.equal(await ctx.activateAutoSyncFromPopup(), true);
    assert.equal(writes[0].patients[0].name, 'آزمایشی');
    assert.equal(ctx.document.getElementById('native-backup-path').textContent, selected);
    locked = true;
    assert.equal(await ctx.performAutoSync(), false);
    assert.equal(vm.runInContext('autoSyncDirty', ctx), true);
    assert.match(ctx.document.getElementById('autosync-status-text').textContent, /قفل/);
    assert.ok(![...ctx.__activeTimeouts.values()].some(timer => timer.ms === 4000));
    locked = false;
    await ctx.reactivateAutoSync();
    assert.equal(writes.length, 2);
    assert.equal(vm.runInContext('autoSyncDirty', ctx), false);
});

test('Tauri folder cancellation leaves auto-backup off and starts no timer', async () => {
    const ctx = createAutoSyncSandbox({
        settings: { autoSyncEnabled: false }, dbPutRecord: async () => {},
        __TAURI__: { core: { invoke: async () => null } }
    });
    loadScript(ctx, 'src/js/core/backup-status-audit.js');
    assert.equal(await ctx.activateAutoSyncFromPopup(), false);
    assert.equal(ctx.settings.autoSyncEnabled, false);
    assert.equal(ctx.__activeIntervals.size, 0);
});

function createAutoSyncSandbox(overrides = {}) {
    const elements = new Map();
    function getOrCreateEl(id) {
        if (!elements.has(id)) {
            const classes = new Set();
            if (id === 'autosync-startup-popup' || id === 'btn-autosync-reactivate') {
                classes.add('hidden');
            }
            elements.set(id, {
                id,
                value: '5',
                checked: false,
                textContent: '',
                innerText: '',
                className: '',
                title: '',
                classList: {
                    add: (...cls) => cls.forEach(c => classes.add(c)),
                    remove: (...cls) => cls.forEach(c => classes.delete(c)),
                    contains: (c) => classes.has(c)
                }
            });
        }
        return elements.get(id);
    }

    const activeIntervals = new Map();
    let nextIntervalId = 100;
    const activeTimeouts = new Map();
    let nextTimeoutId = 200;

    const context = {
        window: {},
        __elements: elements,
        __activeIntervals: activeIntervals,
        __activeTimeouts: activeTimeouts,
        addEventListener: () => {},
        removeEventListener: () => {},
        document: {
            getElementById: (id) => getOrCreateEl(id),
            querySelectorAll: () => [],
            querySelector: () => null
        },
        console,
        Date,
        Intl,
        Math,
        JSON,
        Array,
        Object,
        String,
        Number,
        Boolean,
        RegExp,
        Map,
        Set,
        Promise,
        Error,
        parseInt,
        parseFloat,
        isNaN,
        setInterval: (fn, ms) => {
            const id = ++nextIntervalId;
            activeIntervals.set(id, { fn, ms });
            return id;
        },
        clearInterval: (id) => {
            activeIntervals.delete(id);
        },
        setTimeout: (fn, ms) => {
            const id = ++nextTimeoutId;
            activeTimeouts.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => {
            activeTimeouts.delete(id);
        },
        __overrides: overrides,
        ...overrides
    };
    context.window = context;
    context.globalThis = context;
    return vm.createContext(context);
}

function loadScript(ctx, relPath) {
    const fullPath = path.join(ROOT, relPath);
    const code = fs.readFileSync(fullPath, 'utf8');
    vm.runInContext(code, ctx, { filename: relPath });
    vm.runInContext(`
        for (const [k, v] of Object.entries(__overrides)) {
            window[k] = v;
        }
    `, ctx);
}

test('Auto-Sync Scenario 1, 2 & Validation: Input validation rejects 0, negative, decimal, and invalid values; accepts 1 minute and custom intervals (including Persian digits)', async () => {
    const savedSettings = [];
    const alerts = [];

    const ctx = createAutoSyncSandbox({
        settings: { autoSyncEnabled: false, autoSyncIntervalMinutes: 5 },
        showDirectoryPicker: async () => ({ name: 'BackupDir' }),
        dbPutRecord: async (store, rec) => {
            if (store === 'settings') savedSettings.push(JSON.parse(JSON.stringify(rec.data)));
        },
        getSavedBackupFolderHandle: async () => ({
            name: 'ClinicBackups',
            queryPermission: async () => 'granted',
            getFileHandle: async () => ({
                createWritable: async () => ({
                    write: async () => {},
                    close: async () => {}
                })
            })
        }),
        verifyDirectoryPermission: async () => true,
        buildBackupPayload: () => ({ patients: [], visits: [], exportedAt: '1404/09/09' }),
        showCustomAlert: (title, msg) => alerts.push({ title, msg }),
        showToast: () => {}
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/core/backup-status-audit.js');

    // Invalid inputs: 0, negative, decimal, non-numeric
    for (const badVal of ['0', '-5', '2.5', '۳.۵', 'abc', '']) {
        const res = ctx.validateAutoSyncIntervalInput(badVal);
        assert.equal(res.valid, false, `Expected "${badVal}" to be rejected`);
    }

    // Scenario 1: Activate from startup popup with 1 minute
    ctx.initAutoSyncOnStartup();
    const popupEl = ctx.document.getElementById('autosync-startup-popup');
    assert.equal(popupEl.classList.contains('hidden'), false, 'Startup popup must be visible on boot');

    const popupInput = ctx.document.getElementById('autosync-popup-interval');
    popupInput.value = '1';

    const ok1 = await ctx.activateAutoSyncFromPopup();
    assert.equal(ok1, true);
    assert.equal(ctx.settings.autoSyncEnabled, true);
    assert.equal(ctx.settings.autoSyncIntervalMinutes, 1);
    assert.equal(ctx.__activeIntervals.size, 1, 'Exactly one timer must be active');
    const [timer1] = ctx.__activeIntervals.values();
    assert.equal(timer1.ms, 60 * 1000, '1 minute interval must schedule 60,000ms timer');
    assert.equal(popupEl.classList.contains('hidden'), true, 'Popup must close after activation');

    // Scenario 2: Activate with a different interval in Persian digits (۱۵ دقیقه)
    popupInput.value = '۱۵';
    const ok15 = await ctx.activateAutoSyncFromPopup();
    assert.equal(ok15, true);
    assert.equal(ctx.settings.autoSyncIntervalMinutes, 15);
    assert.equal(ctx.__activeIntervals.size, 1, 'Previous timer must be stopped and replaced');
    const [timer15] = ctx.__activeIntervals.values();
    assert.equal(timer15.ms, 15 * 60 * 1000, '15 minute interval must schedule 900,000ms timer');
});

test('Auto-Sync Scenario 3, 4, 5 & 6: Changing interval in settings restarts timer, closing/dismissing popup does not auto-enable, and interval persists across app restart', async () => {
    let persistedSettingsRecord = {
        id: 'main',
        data: { autoSyncEnabled: true, autoSyncIntervalMinutes: 5 }
    };

    const ctx = createAutoSyncSandbox({
        settings: persistedSettingsRecord.data,
        showDirectoryPicker: async () => ({ name: 'BackupDir' }),
        dbPutRecord: async (store, rec) => {
            if (store === 'settings') {
                persistedSettingsRecord = JSON.parse(JSON.stringify(rec));
            }
        },
        getSavedBackupFolderHandle: async () => ({
            name: 'ClinicBackups',
            queryPermission: async () => 'granted',
            getFileHandle: async () => ({
                createWritable: async () => ({
                    write: async () => {},
                    close: async () => {}
                })
            })
        }),
        verifyDirectoryPermission: async () => true,
        buildBackupPayload: () => ({ patients: [], visits: [], exportedAt: '1404/09/09' }),
        showCustomAlert: () => {},
        showToast: () => {}
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/core/backup-status-audit.js');

    // Scenario 4 & 5: On app startup, popup is shown and timer is NOT started without explicit user choice
    ctx.initAutoSyncOnStartup();
    assert.equal(ctx.__activeIntervals.size, 0, 'Startup must not start timer before user interacts with popup');

    // User changes interval in settings to 10 minutes while enabled
    await ctx.activateAutoSyncFromPopup();
    assert.equal(ctx.__activeIntervals.size, 1);

    const settingsInput = ctx.document.getElementById('autosync-interval-input');
    settingsInput.value = '10';
    const saved = await ctx.saveAutoSyncIntervalFromSettings();
    assert.equal(saved, true);
    assert.equal(persistedSettingsRecord.data.autoSyncIntervalMinutes, 10);
    assert.equal(ctx.__activeIntervals.size, 1, 'Scenario 6: Must never create duplicate timers when changing interval');
    const [activeTimer] = ctx.__activeIntervals.values();
    assert.equal(activeTimer.ms, 10 * 60 * 1000, 'Scenario 3: Timer must immediately update to 10 minutes');

    // Scenario 5: Disable from startup popup while keeping the chosen interval (e.g. 12 minutes)
    ctx.showAutoSyncStartupPopup();
    ctx.document.getElementById('autosync-popup-interval').value = '12';
    await ctx.disableAutoSyncFromPopup();

    assert.equal(persistedSettingsRecord.data.autoSyncEnabled, false, 'Auto-sync must be disabled');
    assert.equal(persistedSettingsRecord.data.autoSyncIntervalMinutes, 12, 'Selected interval must be preserved when disabled');
    assert.equal(ctx.__activeIntervals.size, 0, 'Active timer must be stopped when disabled');

    // Scenario 4: Simulate app close and fresh restart loading from persisted settings
    const ctxRestart = createAutoSyncSandbox({
        settings: JSON.parse(JSON.stringify(persistedSettingsRecord.data)),
        getSavedBackupFolderHandle: async () => null
    });
    loadScript(ctxRestart, 'src/js/core/utils.js');
    loadScript(ctxRestart, 'src/js/core/backup-status-audit.js');
    ctxRestart.initAutoSyncOnStartup();

    assert.equal(
        ctxRestart.document.getElementById('autosync-popup-interval').value,
        '12',
        'Persisted 12-minute interval must populate startup popup on next launch'
    );
    assert.equal(
        ctxRestart.document.getElementById('autosync-interval-input').value,
        '12',
        'Persisted 12-minute interval must populate settings field on next launch'
    );

    // Closing popup with (X) must not activate auto-sync
    ctxRestart.closeAutoSyncStartupPopup();
    assert.equal(ctxRestart.settings.autoSyncEnabled, false);
    assert.equal(ctxRestart.__activeIntervals.size, 0);
});

test('Auto-Sync Scenario 7, 8, 9 & 10: Overwrites single file without duplicates, restores valid data, handles permission loss and disk write errors without losing data', async () => {
    const filesWritten = new Map();
    let permissionState = 'granted';
    let simulateWriteError = false;
    const samplePatients = [
        { id: 'p-101', code: 101, fullName: 'احمد محمدی', nationalId: '0012345678', status: 'فعال' }
    ];

    const ctx = createAutoSyncSandbox({
        patients: JSON.parse(JSON.stringify(samplePatients)),
        visits: [{ id: 'v-1', patientId: 'p-101', date: '1404/09/09', drug: 'ش متادون', dosage: '40' }],
        contactLogs: [],
        insuranceHistory: [],
        auditLogs: [],
        backupHistory: [],
        patientReviews: [],
        mergeConflictLog: [],
        opiumMembers: [],
        opiumPlans: [],
        opiumDeliveries: [],
        opiumPeriods: [],
        settings: { autoSyncEnabled: true, autoSyncIntervalMinutes: 3 },
        staff: { doctors: ['دکتر حسن‌پور'], psychologists: ['خانم ابراهیمی'] },
        showDirectoryPicker: async () => ({ name: 'ClinicBackups' }),
        dbPutRecord: async () => {},
        getSavedBackupFolderHandle: async () => ({
            name: 'ClinicBackups',
            queryPermission: async () => permissionState,
            getFileHandle: async (fileName) => ({
                name: fileName,
                createWritable: async () => ({
                    write: async (dataStr) => {
                        if (simulateWriteError) {
                            throw new Error('Disk full or file locked');
                        }
                        filesWritten.set(fileName, dataStr);
                    },
                    close: async () => {}
                })
            })
        }),
        highlightBackupButton: () => {},
        setSidebarBackupStatus: () => {},
        showToast: () => {}
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/features/backup/import-export.js');
    loadScript(ctx, 'src/js/core/backup-status-audit.js');

    // Scenario 8 & 9: Multiple auto-sync runs write to the exact same file (no duplicate files) and produce valid restorable JSON
    await ctx.performAutoSync();
    ctx.patients.push({ id: 'p-102', code: 102, fullName: 'سارا کریمی', nationalId: '0012345679', status: 'فعال' });
    await ctx.performAutoSync();

    assert.equal(filesWritten.size, 1, 'Scenario 9: Must overwrite the single nasim_rahayi_autosync.json file without creating duplicates');
    assert.ok(filesWritten.has('nasim_rahayi_autosync.json'));

    const savedJson = JSON.parse(filesWritten.get('nasim_rahayi_autosync.json'));
    assert.doesNotThrow(() => ctx.validateBackupData(savedJson), 'Scenario 8: Auto-synced file must pass backup restore validation');
    assert.equal(savedJson.patients.length, 2, 'Scenario 8: Latest patient data must be present in the auto-synced file');

    // Scenario 7: Permission lost mid-session
    permissionState = 'prompt';
    const syncWhenPermLost = await ctx.performAutoSync();
    assert.equal(syncWhenPermLost, false);
    assert.ok(
        ctx.document.getElementById('autosync-status-text').textContent.includes('منقضی'),
        'Scenario 7: Status text must inform user when folder permission is lost'
    );
    assert.equal(
        ctx.document.getElementById('btn-autosync-reactivate').classList.contains('hidden'),
        false,
        'Scenario 7: Reactivate button must appear when permission is needed'
    );

    // Scenario 10: Disk write error preserves user data and last good file
    permissionState = 'granted';
    simulateWriteError = true;
    const syncOnError = await ctx.performAutoSync();
    assert.equal(syncOnError, false);
    assert.equal(ctx.patients.length, 2, 'Scenario 10: In-memory patient records must remain intact on disk error');
    assert.ok(
        ctx.document.getElementById('autosync-status-text').textContent.includes('خطا'),
        'Scenario 10: Error status must be displayed on write failure'
    );
});
