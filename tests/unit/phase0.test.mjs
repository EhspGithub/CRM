// Unit tests for Phase 0 critical data-preservation & logic fixes:
// - LOGIC-001 (DB-007): loadDataFromIndexedDB must NOT overwrite visit.physician / recordedBy or patient.counselor
// - LOGIC-002: saveStaffMember must persist renamed psychologist to 'patients' store
// - LOGIC-003: buildLatestVisitMap / buildFirstVisitMap must pick the newest visit by date independent of array order
// - DB-006: migrateLegacyIdbToSqlite must sanitize missing IDs and must not lock idb_migrated when only default settings exist or when legacyIdb fails
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { SRC } from '../../scripts/build.mjs';

function loadClassicScripts(filePaths, sandboxOverrides = {}) {
    const windowObj = {
        patients: [],
        visits: [],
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
        settings: {},
        staff: { doctors: ['دکتر حسن‌پور'], psychologists: ['خانم ابراهیمی'], archivedDoctors: [], archivedPsychologists: [] },
        ...sandboxOverrides
    };
    const context = vm.createContext({
        window: windowObj,
        console,
        Date,
        Math,
        Map,
        Set,
        Array,
        Object,
        String,
        Number,
        Boolean,
        RegExp,
        JSON,
        Promise,
        setTimeout,
        clearTimeout,
        defaultSettings: { clinicName: 'نسیم رهایی', autoSyncEnabled: false },
        defaultStaff: { doctors: ['دکتر حسن‌پور'], psychologists: ['خانم ابراهیمی', 'آقای فتحی'], archivedDoctors: [], archivedPsychologists: [] },
        ...windowObj
    });
    // Keep global properties and window.* synchronized
    context.window = context;

    for (const rel of filePaths) {
        const code = readFileSync(join(SRC, rel), 'utf8');
        vm.runInContext(code, context, { filename: rel });
    }
    return context;
}

test('LOGIC-003: buildLatestVisitMap & buildFirstVisitMap always return the newest visit regardless of storage order', () => {
    const ctx = loadClassicScripts(['js/core/utils.js']);

    // Simulate SQLite `ORDER BY rowid ASC` where oldest visit comes FIRST in the array
    const visitsOldestFirst = [
        { id: 'v1', patientId: 'p1', date: '1403/01/15', newDrug: 'ش متادون' },
        { id: 'v2', patientId: 'p1', date: '1404/06/20', newDrug: 'ش متادون' },
        { id: 'v3', patientId: 'p1', date: '1405/08/01', newDrug: 'اپیوم' },
        { id: 'v4', patientId: 'p2', date: '1404/11/10', newDrug: 'بوپرنورفین' },
        { id: 'v5', patientId: 'p2', date: '1404/02/05', newDrug: 'بوپرنورفین' }
    ];

    const latestMap = ctx.buildLatestVisitMap(visitsOldestFirst);
    assert.equal(latestMap.get('p1').id, 'v3');
    assert.equal(latestMap.get('p1').date, '1405/08/01');
    assert.equal(latestMap.get('p2').id, 'v4');
    assert.equal(latestMap.get('p2').date, '1404/11/10');

    // Legacy alias buildFirstVisitMap must also return the latest visit
    const aliasMap = ctx.buildFirstVisitMap(visitsOldestFirst);
    assert.equal(aliasMap.get('p1').date, '1405/08/01');
    assert.equal(aliasMap.get('p2').date, '1404/11/10');
});

test('LOGIC-001 (DB-007): loadDataFromIndexedDB preserves custom doctors and psychologists without overwriting them', async () => {
    let replaceAllCalled = false;
    const mockStoreData = {
        patients: [
            {
                id: 'p1',
                code: 101,
                fullName: 'علی رضایی',
                nationalId: '0012345678',
                phone: '09121112233',
                counselor: 'خانم محمدی',
                initialDrug: 'ش متادون',
                currentDrug: 'ش متادون',
                initialDosage: 10,
                currentDosage: 10
            }
        ],
        visits: [
            {
                id: 'v1',
                patientId: 'p1',
                date: '1405/08/01',
                physician: 'دکتر علوی',
                recordedBy: 'دکتر علوی',
                prevDrug: 'ش متادون',
                newDrug: 'ش متادون'
            }
        ],
        settings: [{ id: 'main', data: { clinicName: 'نسیم رهایی', autoSyncEnabled: false } }],
        staff: [{
            id: 'main',
            data: {
                doctors: ['دکتر حسن‌پور', 'دکتر علوی'],
                psychologists: ['خانم ابراهیمی', 'خانم محمدی'],
                archivedDoctors: [],
                archivedPsychologists: [],
                updated_v2_ebrahimi: true
            }
        }]
    };

    const NRStore = {
        async getAll(store) {
            return mockStoreData[store] ? JSON.parse(JSON.stringify(mockStoreData[store])) : [];
        },
        async replaceAll() {
            replaceAllCalled = true;
        }
    };

    const ctx = loadClassicScripts(['js/core/utils.js', 'js/data/database.js'], { NRStore });
    await ctx.loadDataFromIndexedDB();

    assert.equal(ctx.patients[0].counselor, 'خانم محمدی', 'Custom counselor name must not be overwritten on startup');
    assert.equal(ctx.visits[0].physician, 'دکتر علوی', 'Custom visit physician must not be overwritten to دکتر حسن‌پور');
    assert.equal(ctx.visits[0].recordedBy, 'دکتر علوی', 'Custom visit recordedBy must not be overwritten to دکتر حسن‌پور');
    assert.equal(replaceAllCalled, false, 'Clean database should not trigger unnecessary full syncDatabase() on startup');
});

test('LOGIC-002: saveStaffMember persists renamed psychologist to patients store via dbPutRecord', async () => {
    const persistedPatients = [];
    const persistedVisits = [];
    const persistedStaff = [];

    const NRStore = {
        async put(store, item) {
            if (store === 'patients') persistedPatients.push(JSON.parse(JSON.stringify(item)));
            if (store === 'visits') persistedVisits.push(JSON.parse(JSON.stringify(item)));
            if (store === 'staff') persistedStaff.push(JSON.parse(JSON.stringify(item)));
        }
    };

    const mockElements = {
        'input-edit-psychologists-0': { value: 'خانم دکتر ابراهیمی (جدید)' },
        'input-edit-doctors-1': { value: 'دکتر رضایی (جدید)' }
    };

    const ctx = loadClassicScripts(['js/core/utils.js', 'js/data/database.js', 'js/features/settings.js'], {
        NRStore,
        patients: [
            { id: 'p1', fullName: 'بیمار اول', counselor: 'خانم ابراهیمی' },
            { id: 'p2', fullName: 'بیمار دوم', counselor: 'آقای فتحی' }
        ],
        visits: [
            { id: 'v1', patientId: 'p1', physician: 'دکتر رضایی', recordedBy: 'دکتر رضایی' }
        ],
        staff: {
            doctors: ['دکتر حسن‌پور', 'دکتر رضایی'],
            psychologists: ['خانم ابراهیمی', 'آقای فتحی'],
            archivedDoctors: [],
            archivedPsychologists: []
        },
        document: {
            getElementById(id) { return mockElements[id] || null; },
            querySelectorAll() { return []; }
        },
        applySettings() {},
        setSidebarBackupStatus() {},
        showToast() {},
        showCustomAlert() {}
    });

    // 1. Rename psychologist 0 ('خانم ابراهیمی' -> 'خانم دکتر ابراهیمی (جدید)')
    ctx.saveStaffMember('psychologists', 0);
    if (typeof ctx.flushDbWriteQueue === 'function') await ctx.flushDbWriteQueue();

    assert.equal(ctx.patients[0].counselor, 'خانم دکتر ابراهیمی (جدید)');
    assert.equal(ctx.patients[1].counselor, 'آقای فتحی');
    assert.equal(persistedPatients.length, 1, 'Renamed counselor must be persisted to patients store');
    assert.equal(persistedPatients[0].id, 'p1');
    assert.equal(persistedPatients[0].counselor, 'خانم دکتر ابراهیمی (جدید)');

    // 2. Rename doctor 1 ('دکتر رضایی' -> 'دکتر رضایی (جدید)')
    ctx.saveStaffMember('doctors', 1);
    if (typeof ctx.flushDbWriteQueue === 'function') await ctx.flushDbWriteQueue();

    assert.equal(ctx.visits[0].physician, 'دکتر رضایی (جدید)');
    assert.equal(ctx.visits[0].recordedBy, 'دکتر رضایی (جدید)');
    assert.equal(persistedVisits.length, 1, 'Visit with both physician and recordedBy changed should be persisted once');
});

test('DB-006: migrateLegacyIdbToSqlite assigns fallback IDs to malformed records and retries if migration fails', async () => {
    const meta = {};
    let replacedPayload = null;
    let shouldFailReplace = true;

    const mockTauriInvoke = async (cmd, args) => {
        if (cmd === 'db_info') return { path: 'mock.db' };
        if (cmd === 'db_get_meta') return meta[args.key] || null;
        if (cmd === 'db_set_meta') { meta[args.key] = args.value; return null; }
        if (cmd === 'db_counts') {
            // Even if settings has 1 row, real data stores are 0 so migration must still run
            return { settings: 1, patients: 0, visits: 0 };
        }
        if (cmd === 'db_replace_all') {
            if (shouldFailReplace) throw new Error('Simulated disk error');
            replacedPayload = args.entries;
            return null;
        }
        return null;
    };

    // Mock legacy IndexedDB containing a record without `id`
    const mockIdb = {
        objectStoreNames: { contains: () => true },
        transaction: (storeName) => ({
            objectStore: () => ({
                getAll: () => {
                    const req = {};
                    setTimeout(() => {
                        if (storeName === 'patients') {
                            req.result = [{ code: 1001, fullName: 'بیمار بدون شناسه' }]; // missing id!
                        } else {
                            req.result = [];
                        }
                        if (req.onsuccess) req.onsuccess();
                    }, 0);
                    return req;
                }
            })
        })
    };

    const indexedDBMock = {
        open() {
            const req = {};
            setTimeout(() => {
                req.result = mockIdb;
                if (req.onsuccess) req.onsuccess();
            }, 0);
            return req;
        }
    };

    const ctx = loadClassicScripts(['js/data/indexeddb-store.js'], {
        __TAURI__: { core: { invoke: mockTauriInvoke } },
        indexedDB: indexedDBMock
    });

    // Attempt 1: replaceAll throws an error -> idb_migrated must NOT be set to '1'
    await ctx.NRIDB.open();
    assert.notEqual(meta.idb_migrated, '1', 'idb_migrated must not be set when replaceAll fails');

    // Attempt 2: replaceAll succeeds -> record without id gets a fallback id and idb_migrated becomes '1'
    shouldFailReplace = false;
    await ctx.NRIDB.open();
    assert.equal(meta.idb_migrated, '1', 'idb_migrated must be set after successful migration');
    assert.ok(Array.isArray(replacedPayload), 'replaceAll should receive migrated entries');
    const patientsEntry = replacedPayload.find(e => e.store === 'patients');
    assert.ok(patientsEntry && patientsEntry.records.length === 1);
    assert.ok(patientsEntry.records[0].id.startsWith('legacy_patients_'), 'Missing id should receive fallback id');
});
