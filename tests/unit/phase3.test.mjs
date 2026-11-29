import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();

function createSandbox(overrides = {}) {
    const context = {
        window: {},
        addEventListener: () => {},
        removeEventListener: () => {},
        document: {
            getElementById: () => ({ classList: { contains: () => true, add() {}, remove() {} } }),
            querySelectorAll: () => [],
            querySelector: () => null,
            createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
            body: { appendChild() {}, removeChild() {} }
        },
        localStorage: {
            _store: new Map(),
            getItem(k) { return this._store.has(k) ? this._store.get(k) : null; },
            setItem(k, v) { this._store.set(k, String(v)); },
            removeItem(k) { this._store.delete(k); }
        },
        crypto: {
            randomUUID: () => 'uuid-' + Math.random().toString(36).slice(2, 10)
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
        encodeURIComponent,
        setTimeout: (fn) => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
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

test('Phase 3 - DB-003: Sequential write queue serializes concurrent writes in FIFO order and recovers after errors', async () => {
    const executionOrder = [];
    const errorToasts = [];

    const ctx = createSandbox({
        showToast: (msg, type) => {
            if (type === 'error') errorToasts.push(msg);
        },
        NRStore: {
            put: async (store, item) => {
                if (item.id === 'fail-me') {
                    await new Promise(r => setTimeout(r, 15));
                    executionOrder.push(`fail:${item.id}`);
                    throw new Error('Simulated disk write failure');
                }
                const delay = item.id === 'first-slow' ? 30 : 5;
                await new Promise(r => setTimeout(r, delay));
                executionOrder.push(`put:${item.id}`);
            },
            putAll: async (store, items) => {
                await new Promise(r => setTimeout(r, 5));
                executionOrder.push(`putAll:${store}:${items.length}`);
            },
            delete: async (store, id) => {
                executionOrder.push(`delete:${id}`);
            }
        }
    });

    loadScript(ctx, 'src/js/data/database.js');

    // Fire 4 writes without awaiting each one first (simulating rapid UI clicks)
    const p1 = ctx.dbPutRecord('patients', { id: 'first-slow' });
    const p2 = ctx.dbPutRecord('patients', { id: 'fail-me' });
    const p3 = ctx.dbPutAll('patients', [{ id: 'a' }, { id: 'b' }]);
    const p4 = ctx.dbDeleteRecord('patients', 'first-slow');

    await Promise.allSettled([p1, p2, p3, p4]);
    await ctx.flushDbWriteQueue();

    // Even though 'first-slow' had a 30ms delay and 'fail-me' threw an error,
    // all 4 operations must execute strictly in FIFO order:
    assert.deepEqual(executionOrder, [
        'put:first-slow',
        'fail:fail-me',
        'putAll:patients:2',
        'delete:first-slow'
    ]);
    assert.equal(errorToasts.length, 1, 'Failed write must notify the user via error toast');
});

test('Phase 3 - DB-005: Rust SQLite backend configures busy_timeout, store/updated_at index, and WAL checkpoint on window close', () => {
    const rustCode = fs.readFileSync(path.join(ROOT, 'src-tauri/src/main.rs'), 'utf8');
    assert.ok(rustCode.includes('PRAGMA busy_timeout = 5000;'), 'SQLite must set busy_timeout');
    assert.ok(
        rustCode.includes('CREATE INDEX IF NOT EXISTS idx_records_store_updated ON records (store, updated_at);'),
        'SQLite must create composite index on (store, updated_at)'
    );
    assert.ok(
        rustCode.includes('PRAGMA wal_checkpoint(TRUNCATE);'),
        'Tauri window exit hook must checkpoint and truncate WAL file'
    );
});

test('Phase 3 - PERF-001: importCSV performs a single atomic dbPutAll batch write instead of N separate dbPutRecord calls', () => {
    let putRecordCalls = 0;
    let putAllCalls = 0;
    let putAllSnapshot = null;

    class MockFileReader {
        readAsText(file) {
            this.onload({ target: { result: file.content } });
        }
    }

    const ctx = createSandbox({
        FileReader: MockFileReader,
        patients: [{ id: 'existing-1', code: 1001, fullName: 'بیمار قبلی' }],
        staff: { psychologists: ['خانم ابراهیمی'], doctors: ['دکتر حسن‌پور'] },
        dbPutRecord: () => { putRecordCalls++; },
        dbPutAll: (store, items) => {
            if (store === 'patients') {
                putAllCalls++;
                putAllSnapshot = items;
            }
        },
        triggerBackupReminder: () => {},
        renderDashboard: () => {},
        renderPatientsList: () => {},
        showToast: () => {},
        showCustomAlert: () => {},
        getShamsiToday: () => '1404/09/09'
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/features/backup/import-export.js');

    const csvContent = [
        'کد پرونده,نام و نام خانوادگی,کد ملی,تاریخ تولد,شماره تماس,تاریخ پذیرش,درمان بدو ورود,درمان فعلی,دوز فعلی,جنسیت',
        '1002,علی رضایی,0123456789,1370/01/01,09121111111,1404/01/10,ش متادون,ش متادون,40,مرد',
        '1003,مریم احمدی,0123456780,1375/05/15,09122222222,1404/01/12,بوپرنورفین,بوپرنورفین,8,زن',
        '1001,تکراری نباید وارد شود,0123456781,1368/02/02,09123333333,1404/01/15,روان درمانی,روان درمانی,0,مرد'
    ].join('\n');

    ctx.importCSV({
        target: {
            files: [{ content: csvContent }],
            value: 'test.csv'
        }
    });

    assert.equal(putRecordCalls, 0, 'importCSV must not call dbPutRecord inside the row loop');
    assert.equal(putAllCalls, 1, 'importCSV must call dbPutAll once for the entire batch');
    assert.equal(putAllSnapshot.length, 3, '2 new rows + 1 existing row must be saved');
    const importedAli = putAllSnapshot.find(p => p.code === 1002);
    assert.ok(importedAli, 'New patient 1002 must be imported');
    assert.equal(importedAli.fileStatus, 'فعال', 'Imported active patient must have fileStatus set to فعال');
    assert.ok(typeof importedAli._updatedAt === 'number' && importedAli._updatedAt > 0, 'Imported patient must have _updatedAt timestamp');
});

test('Phase 3 - PERF-002: performAutoSync writes compact JSON and guards against overlapping concurrent writes', async () => {
    let writtenPayloads = [];
    let writeCount = 0;
    let rescheduleCalled = false;

    const ctx = createSandbox({
        settings: { autoSyncEnabled: true },
        showDirectoryPicker: () => {},
        buildBackupPayload: () => ({
            patients: [{ id: 'p1', fullName: 'بیمار تست' }],
            visits: [],
            exportedAt: '1404/09/09'
        }),
        getSavedBackupFolderHandle: async () => ({
            queryPermission: async () => 'granted',
            getFileHandle: async () => ({
                createWritable: async () => ({
                    write: async (str) => {
                        writeCount++;
                        // Simulate a new change arriving mid-write during the first sync
                        if (writeCount === 1) {
                            await ctx.performAutoSync(); // overlapping call must be blocked by autoSyncInProgress
                        }
                        writtenPayloads.push(str);
                    },
                    close: async () => {}
                })
            })
        }),
        setTimeout: (fn, ms) => {
            if (ms === 4000) rescheduleCalled = true;
            return 1;
        }
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/core/backup-status-audit.js');

    await ctx.performAutoSync();

    assert.equal(writeCount, 1, 'Concurrent performAutoSync call during active write must not trigger a second concurrent file write');
    assert.equal(writtenPayloads.length, 1);
    assert.ok(!writtenPayloads[0].includes('\n    '), 'Auto-sync payload must use compact JSON without 4-space indentation');
    assert.ok(rescheduleCalled, 'Changes arriving mid-write must re-schedule a follow-up debounced auto-sync');
});
