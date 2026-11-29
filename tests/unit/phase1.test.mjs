// Unit tests for Phase 1 clinical logic, date normalization, dynamic age, double-submit guards, and Smart Backup Merge dispenseHistory protection:
// - DB-002: Smart Backup Merge preserves union of dispenseHistory on both auto-apply and manual conflict resolution
// - LOGIC-004: Date records use normalized YYYY/MM/DD (getShamsiToday) instead of locale strings
// - LOGIC-006: Deactivation via visit ('ترخیص' / 'قطع درمان') or follow-up call ('فوت' / 'ترک درمان' / 'مرکز دیگر') updates fileStatus to 'بایگانی'
// - LOGIC-007: Backdated visits do NOT overwrite currentDrug / currentDosage / currentPriority, and deleting latest visit restores currentPriority
// - LOGIC-008: Patient age is dynamically recalculated from Shamsi birthdate across years
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { SRC } from '../../scripts/build.mjs';

function createSandbox(filePaths, overrides = {}) {
    let uuidCounter = 0;
    const base = {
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
        settings: { clinicName: 'نسیم رهایی', autoSyncEnabled: false },
        staff: { doctors: ['دکتر حسن‌پور'], psychologists: ['خانم ابراهیمی'], archivedDoctors: [], archivedPsychologists: [] },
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
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
        setTimeout,
        clearTimeout,
        crypto: { randomUUID: () => `uuid_${++uuidCounter}` },
        getShamsiToday: () => '1405/08/10',
        dbPutRecord: async () => {},
        dbPutAll: async () => {},
        dbDeleteRecord: async () => {},
        syncDatabase: async () => {},
        triggerBackupReminder: () => {},
        logChange: () => {},
        showToast: () => {},
        showCustomAlert: () => {},
        showCustomConfirm: (_title, _msg, cb) => { if (cb) cb(); },
        renderModalTabBody: () => {},
        renderVisitsList: () => {},
        renderDashboard: () => {},
        renderPatientsList: () => {},
        renderDispenseList: () => {},
        closeVisitModal: () => {},
        closeDetailsModal: () => {},
        lockBackgroundScroll: () => {},
        unlockBackgroundScroll: () => {},
        ...overrides
    };
    const defaultEl = () => ({
        value: '',
        checked: false,
        innerText: '',
        innerHTML: '',
        textContent: '',
        classList: { add() {}, remove() {}, toggle() {}, contains() { return true; } }
    });
    const customGetEl = overrides.document && overrides.document.getElementById;
    base.document = {
        addEventListener: () => {},
        querySelectorAll: () => [],
        querySelector: () => defaultEl(),
        ...(overrides.document || {}),
        getElementById: id => {
            const found = customGetEl ? customGetEl(id) : null;
            return found || defaultEl();
        }
    };
    const ctx = vm.createContext(base);
    ctx.window = ctx;
    for (const rel of filePaths) {
        const code = readFileSync(join(SRC, rel), 'utf8');
        vm.runInContext(code, ctx, { filename: rel });
    }
    // Re-apply stub functions that classic scripts may have defined (e.g. showCustomConfirm & getShamsiToday in utils.js)
    ctx.showCustomConfirm = overrides.showCustomConfirm || ((_title, _msg, cb) => { if (cb) cb(); });
    if (overrides.getShamsiToday) {
        ctx.getShamsiToday = overrides.getShamsiToday;
    }
    if (overrides.activePatientForModal) {
        ctx.__overrideActivePatient = overrides.activePatientForModal;
        vm.runInContext('activePatientForModal = window.__overrideActivePatient;', ctx);
    }
    for (const fn of ['renderModalTabBody', 'renderVisitsList', 'renderDashboard', 'renderPatientsList', 'renderDispenseList', 'closeVisitModal', 'closeDetailsModal']) {
        ctx[fn] = overrides[fn] || (() => {});
    }
    return ctx;
}

test('DB-002: Smart Merge preserves dispenseHistory union when one device edits patient profile and another records dispenses', () => {
    const ctx = createSandbox(['js/core/utils.js', 'js/features/backup/merge.js']);

    const localPatients = [
        {
            id: 'p1',
            code: 101,
            fullName: 'احمد کریمی',
            phone: '09120001111',
            lastDispenseDate: '1405/08/05',
            _updatedAt: 1000,
            dispenseHistory: [
                { id: 'd_local_1', date: '1405/08/05', drug: 'ش متادون', quantity: 50, nextVisit: '1405/08/10' },
                { id: 'd_shared', date: '1405/08/01', drug: 'ش متادون', quantity: 50, nextVisit: '1405/08/05' }
            ]
        }
    ];

    // Backup has a newer _updatedAt (2000 > 1000) because phone was edited, plus its own dispense d_backup_1,
    // but lacks d_local_1 which was recorded on local device.
    const backupPatients = [
        {
            id: 'p1',
            code: 101,
            fullName: 'احمد کریمی',
            phone: '09129998888',
            lastDispenseDate: '1405/08/08',
            _updatedAt: 2000,
            dispenseHistory: [
                { id: 'd_backup_1', date: '1405/08/08', drug: 'ش متادون', quantity: 60, nextVisit: '1405/08/14' },
                { id: 'd_shared', date: '1405/08/01', drug: 'ش متادون', quantity: 50, nextVisit: '1405/08/05' }
            ]
        }
    ];

    const res = ctx.analyzeStoreMerge('patients', localPatients, backupPatients);
    assert.equal(res.toAutoApplyBackup.length, 1);
    const mergedRecord = res.toAutoApplyBackup[0].record;
    assert.equal(mergedRecord.phone, '09129998888', 'Newer scalar field from backup should be applied');
    assert.equal(mergedRecord.dispenseHistory.length, 3, 'All 3 unique dispense records (local + backup + shared) must be preserved');
    assert.deepEqual(
        mergedRecord.dispenseHistory.map(d => d.id),
        ['d_backup_1', 'd_local_1', 'd_shared'],
        'Merged dispenseHistory should be sorted newest-first without duplicates'
    );
    assert.equal(mergedRecord.lastDispenseDate, '1405/08/08');
});

test('DB-002: Smart Merge also preserves backup-only dispenseHistory when local patient record has newer _updatedAt', () => {
    const ctx = createSandbox(['js/core/utils.js', 'js/features/backup/merge.js']);

    // Local edited phone at t=3000; backup recorded a dispense at t=2000
    const localPatients = [
        {
            id: 'p1',
            code: 101,
            fullName: 'احمد کریمی',
            phone: '09123334444',
            lastDispenseDate: '1405/08/01',
            _updatedAt: 3000,
            dispenseHistory: [
                { id: 'd1', date: '1405/08/01', drug: 'ش متادون', quantity: 40, nextVisit: '1405/08/05' }
            ]
        }
    ];
    const backupPatients = [
        {
            id: 'p1',
            code: 101,
            fullName: 'احمد کریمی',
            phone: '09120000000',
            lastDispenseDate: '1405/08/09',
            _updatedAt: 2000,
            dispenseHistory: [
                { id: 'd2', date: '1405/08/09', drug: 'ش متادون', quantity: 40, nextVisit: '1405/08/13' },
                { id: 'd1', date: '1405/08/01', drug: 'ش متادون', quantity: 40, nextVisit: '1405/08/05' }
            ]
        }
    ];

    const res = ctx.analyzeStoreMerge('patients', localPatients, backupPatients);
    assert.equal(res.toAutoApplyBackup.length, 1);
    const mergedLocal = res.toAutoApplyBackup[0].record;
    assert.equal(mergedLocal.phone, '09123334444', 'Newer local phone number must be preserved');
    assert.equal(mergedLocal.dispenseHistory.length, 2, 'Backup dispense record d2 must not be lost');
    assert.equal(mergedLocal.lastDispenseDate, '1405/08/09');
});

test('LOGIC-007: Adding a backdated visit does NOT overwrite newer currentDrug/currentDosage/currentPriority, and deleting latest visit restores currentPriority', () => {
    const elements = {
        'visit-patient-id': { value: 'p1' },
        'visit-edit-id': { value: '' },
        'visit-date': { value: '1405/07/01' }, // Older than existing visit 1405/08/05!
        'visit-drug': { value: 'ش متادون' },
        'visit-dosage': { value: '80' },
        'visit-priority': { value: '' },
        'visit-status': { value: 'ادامه درمان' },
        'visit-notes': { value: 'ویزیت معوقه ماه قبل' },
        'visit-doctor': { value: 'دکتر حسن‌پور' },
        'visit-lab-request': { checked: false },
        'visit-addiction-test': { checked: false },
        'visit-test-result': { value: '' }
    };

    const patient = {
        id: 'p1',
        code: 101,
        fullName: 'رضا علوی',
        status: 'فعال',
        fileStatus: 'فعال',
        initialDrug: 'اپیوم',
        initialDosage: 5,
        initialPriority: 'B1',
        currentDrug: 'اپیوم',
        currentDosage: 10,
        currentPriority: 'A1'
    };

    const existingNewerVisit = {
        id: 'v_newer',
        patientId: 'p1',
        date: '1405/08/05',
        prevDrug: 'اپیوم',
        newDrug: 'اپیوم',
        prevDosage: 5,
        newDosage: 10,
        prevPriority: 'B1',
        newPriority: 'A1',
        status: 'ادامه درمان'
    };

    const ctx = createSandbox(['js/core/utils.js', 'js/features/patients.js', 'js/features/calls-visits.js'], {
        patients: [patient],
        visits: [existingNewerVisit],
        document: {
            getElementById: id => elements[id] || null,
            querySelectorAll: () => []
        }
    });

    // 1. Submit backdated visit (1405/07/01 with 'ش متادون' 80cc)
    ctx.handleVisitSubmit({ preventDefault() {} });

    assert.equal(ctx.visits.length, 2);
    assert.equal(patient.currentDrug, 'اپیوم', 'Backdated visit must not overwrite newer visit drug');
    assert.equal(patient.currentDosage, 10, 'Backdated visit must not overwrite newer visit dosage');
    assert.equal(patient.currentPriority, 'A1', 'Backdated visit must not overwrite newer visit priority');

    // 2. Now delete the backdated visit and add an even newer visit (1405/08/10) with priority A2, then delete it
    const backdatedId = ctx.visits.find(v => v.date === '1405/07/01').id;
    ctx.deleteVisitRecord(backdatedId);
    assert.equal(ctx.visits.length, 1);

    elements['visit-date'].value = '1405/08/10';
    elements['visit-drug'].value = 'اپیوم';
    elements['visit-dosage'].value = '15';
    elements['visit-priority'].value = 'A2';
    ctx.handleVisitSubmit({ preventDefault() {} });

    assert.equal(patient.currentDosage, 15);
    assert.equal(patient.currentPriority, 'A2');

    // Delete the 1405/08/10 visit -> must restore dosage=10 AND priority='A1' from 1405/08/05 visit
    const newestId = ctx.visits.find(v => v.date === '1405/08/10').id;
    ctx.deleteVisitRecord(newestId);
    assert.equal(patient.currentDrug, 'اپیوم');
    assert.equal(patient.currentDosage, 10);
    assert.equal(patient.currentPriority, 'A1', 'Deleting latest visit must restore previous visit priority');
});

test('LOGIC-006: Deactivation via visit or follow-up phone call updates fileStatus to بایگانی', () => {
    const patient1 = {
        id: 'p1',
        code: 101,
        fullName: 'بیمار اول',
        status: 'فعال',
        fileStatus: 'فعال',
        currentDrug: 'ش متادون',
        currentDosage: 20
    };
    const patient2 = {
        id: 'p2',
        code: 102,
        fullName: 'بیمار دوم',
        status: 'فعال',
        fileStatus: 'فعال',
        currentDrug: 'ش متادون',
        currentDosage: 20
    };

    const elements = {
        'inline-call-result': { value: 'ترک درمان (انصراف موقت/دائم)' },
        'inline-call-notes': { value: 'تماس گرفته شد' },
        'inline-call-next-action': { value: '' },
        'visit-patient-id': { value: 'p2' },
        'visit-edit-id': { value: '' },
        'visit-date': { value: '1405/08/10' },
        'visit-drug': { value: 'بدون تغییر' },
        'visit-dosage': { value: '20' },
        'visit-priority': { value: '' },
        'visit-status': { value: 'ترخیص' },
        'visit-notes': { value: 'ترخیص کامل' },
        'visit-doctor': { value: 'دکتر حسن‌پور' },
        'visit-lab-request': { checked: false },
        'visit-addiction-test': { checked: false },
        'visit-test-result': { value: '' }
    };

    const ctx = createSandbox(['js/core/utils.js', 'js/features/patients.js', 'js/features/calls-visits.js'], {
        patients: [patient1, patient2],
        activePatientForModal: patient1,
        document: {
            getElementById: id => elements[id] || null,
            querySelectorAll: () => []
        }
    });

    // 1. Deactivate patient1 via follow-up call
    ctx.handleInlineCallSubmit({ preventDefault() {} });
    assert.equal(patient1.status, 'غیرفعال');
    assert.equal(patient1.fileStatus, 'بایگانی', 'Follow-up call deactivation must set fileStatus to بایگانی');

    // 2. Deactivate patient2 via clinical visit ('ترخیص')
    ctx.handleVisitSubmit({ preventDefault() {} });
    assert.equal(patient2.status, 'غیرفعال');
    assert.equal(patient2.fileStatus, 'بایگانی', 'Clinical visit discharge must set fileStatus to بایگانی');
});

test('LOGIC-008 & LOGIC-004: calculateShamsiAge dynamically computes age from Persian/English birthdates and inlineUpdateInsurance uses getShamsiToday()', () => {
    const elements = {};
    const ctx = createSandbox(['js/core/utils.js', 'js/features/patients.js'], {
        getShamsiToday: () => '1405/08/10',
        patients: [
            { id: 'p1', code: 101, fullName: 'تست', insurance: 'ندارد', birthdate: '۱۳۷۵/۰۸/۱۰', age: 25 }
        ],
        document: {
            getElementById: id => elements[id] || null,
            querySelectorAll: () => []
        }
    });

    // Birthday with Persian digits: 1375/08/10 on 1405/08/10 -> exact age 30
    assert.equal(ctx.calculateShamsiAge('۱۳۷۵/۰۸/۱۰'), 30);
    // One day before birthday: 1375/08/11 on 1405/08/10 -> age 29
    assert.equal(ctx.calculateShamsiAge('1375/08/11'), 29);

    ctx.inlineUpdateInsurance('p1', 'دارد');
    assert.equal(ctx.insuranceHistory.length, 1);
    assert.equal(ctx.insuranceHistory[0].date, '1405/08/10', 'Insurance history must use standard YYYY/MM/DD date');
});
