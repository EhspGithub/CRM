import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();

test('opium uses the latest re-add date and preserves adjusted doses across older visits', () => {
    const ctx = createSandbox({ crypto: { randomUUID: () => 'change' }, logChange() {} });
    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/features/opium.js');
    loadScript(ctx, 'src/js/features/calls-visits.js');
    const p = { id: 'test', currentDrug: 'ش متادون', currentDosage: 10 };
    const member = { addedAt: '1403/03/01', log: [
        { action: 'add', date: '1403/03/01' }, { action: 'remove', date: '1403/03/10' },
        { action: 'add', date: '1404/01/02' }
    ] };
    assert.equal(ctx.opStartTreatment(p, member, 'A1'), true);
    const change = p.treatmentChanges[0];
    assert.equal(change.date, '1404/01/02');
    p.currentDosage = 6;
    assert.equal(ctx.opStartTreatment(p, member, 'A2'), false);
    assert.equal(p.treatmentChanges.length, 1);
    ctx.window.visits = [{ patientId: p.id, date: '1404/01/01', newDrug: 'ش متادون', newDosage: 10 }];
    ctx.syncPatientCurrentProtocolFromVisits(p, change);
    assert.equal(p.currentDosage, 6);
    const later = { patientId: p.id, date: '1404/01/03', newDrug: 'ش متادون', newDosage: 12 };
    ctx.window.visits.push(later);
    ctx.syncPatientCurrentProtocolFromVisits(p, change);
    assert.equal(p.currentDrug, later.newDrug);
    ctx.window.visits.pop();
    ctx.syncPatientCurrentProtocolFromVisits(p, later);
    assert.equal(p.currentDrug, 'اپیوم');
    assert.equal(p.currentDosage, 8);
});

function createSandbox(overrides = {}) {
    const context = {
        window: {},
        addEventListener: () => {},
        removeEventListener: () => {},
        document: {
            readyState: 'complete',
            addEventListener: () => {},
            getElementById: () => null,
            querySelectorAll: () => [],
            querySelector: () => null,
            createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
            body: { appendChild() {}, removeChild() {} }
        },
        localStorage: {
            _store: new Map(),
            getItem(k) { return this._store.has(k) ? this._store.get(k) : null; },
            setItem(k, v) { this._store.set(k, String(v)); },
            removeItem(k) { this._store.delete(k); }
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
        isFinite,
        encodeURIComponent,
        setTimeout: () => 1,
        clearTimeout: () => {},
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

test('Phase 5 - ARCH-001: Core Jalali calendar and age functions in utils.js operate standalone without loading navigation.js', () => {
    const ctx = createSandbox();
    loadScript(ctx, 'src/js/core/utils.js');

    // Round-trip conversion across months and leap years
    const [gy, gm, gd] = ctx.jalaliToGregorian(1403, 12, 30); // 1403 is a leap year (30 Esfand)
    const [jy, jm, jd] = ctx.gregorianToJalali(gy, gm, gd);
    assert.deepEqual([jy, jm, jd], [1403, 12, 30]);

    // addDaysToJalali works standalone
    assert.equal(ctx.addDaysToJalali('1404/01/25', 10), '1404/02/04');
    assert.equal(ctx.addDaysToJalali('1404/02/04', -10), '1404/01/25');

    // getShamsiToday and calculateShamsiAge work standalone
    const today = ctx.getShamsiToday();
    assert.match(today, /^\d{4}\/\d{2}\/\d{2}$/);
    const age = ctx.calculateShamsiAge('۱۳۷۰/۰۱/۰۱');
    assert.ok(typeof age === 'number' && age >= 30 && age <= 45);
});

test('Phase 5 - TEST-001: Iranian National ID checksum validation handles valid, invalid, repeated digits, and Persian numerals', () => {
    const ctx = createSandbox();
    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/core/navigation.js');

    // Valid 10-digit national IDs (e.g., 0013542419: sum = 1*8 + 3*7 + 5*6 + 4*5 + 2*4 + 4*3 + 1*2 = 8+21+30+20+8+12+2 = 101; 101%11 = 2; check = 11-2 = 9)
    assert.equal(ctx.validateIranianNationalId('0013542419'), true);
    assert.equal(ctx.validateIranianNationalId('۰۰۱۳۵۴۲۴۱۹'), true, 'Persian digits must be normalized and accepted');

    // Invalid check digit
    assert.equal(ctx.validateIranianNationalId('0013542418'), false);

    // Repeated digits must be rejected
    assert.equal(ctx.validateIranianNationalId('1111111111'), false);
    assert.equal(ctx.validateIranianNationalId('0000000000'), false);

    // Wrong length or non-numeric
    assert.equal(ctx.validateIranianNationalId('12345'), false);
    assert.equal(ctx.validateIranianNationalId('001354241a'), false);
});

test('Phase 5 - TEST-001: Opium delivery math, 250cc syrup bottle conversion, distribution period buckets, and two-way priority sync', () => {
    const persisted = [];
    const ctx = createSandbox({
        patients: [
            { id: 'p1', code: 101, fullName: 'بیمار اپیوم ۱', currentDrug: 'اپیوم', currentDosage: 12.5, currentPriority: 'A1' }
        ],
        opiumMembers: [
            { id: 'm1', patientId: 'p1', active: true, priority: 'A1', visitShift: 'شنبه' }
        ],
        opiumPeriods: [
            { id: 'per1', no: 1, startDate: '1404/01/01', endDate: '1404/01/15' },
            { id: 'per2', no: 2, startDate: '1404/01/16', endDate: '1404/01/31' }
        ],
        opiumDeliveries: [
            { id: 'd1', patientId: 'p1', date: '1404/01/05', dose: 12.5, days: 10, volume: 125, nextVisitDate: '1404/01/15', status: 'تحویل‌شده' },
            { id: 'd2', patientId: 'p1', date: '1404/01/10', dose: 12.5, days: 10, volume: 125, nextVisitDate: '1404/01/20', status: 'تحویل‌شده' },
            { id: 'd3', patientId: 'p1', date: '1404/01/12', dose: 12.5, days: 10, volume: 125, nextVisitDate: '1404/01/22', status: 'ابطال‌شده' }
        ],
        dbPutRecord: (store, rec) => { persisted.push({ store, id: rec.id }); },
        logChange: () => {}
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/features/opium.js');

    // 1. opComputeDelivery: volume = dose * days, next = date + days
    const calc = ctx.opComputeDelivery(12.5, '1404/01/05', 10);
    assert.equal(calc.volume, 125);
    assert.equal(calc.next, '1404/01/15');
    assert.ok(calc.weekday.length > 0);

    // 2. opSyrup & opBucketStats: 2 valid deliveries of 125cc each = 250cc = 1.0 bottle (voided delivery d3 excluded)
    const buckets = ctx.opBuckets();
    const period1Bucket = buckets.find(b => b.id === 'per1');
    assert.ok(period1Bucket);
    const stats1 = ctx.opBucketStats(period1Bucket);
    assert.equal(stats1.count, 2, 'Voided deliveries must be excluded from period stats');
    assert.equal(stats1.volume, 250, 'Total volume in period 1 must be 250cc');
    assert.equal(stats1.syrup, 1, '250cc must equal exactly 1 bottle of opium syrup');

    // 3. opCheckNextVisitAfterPeriod: warns when nextVisitDate exceeds the end of the delivery period
    const exceededPeriod = ctx.opCheckNextVisitAfterPeriod('1404/01/10', '1404/01/20');
    assert.ok(exceededPeriod && exceededPeriod.id === 'per1', 'Next visit 1404/01/20 exceeds period 1 end date 1404/01/15');
    const withinPeriod = ctx.opCheckNextVisitAfterPeriod('1404/01/05', '1404/01/15');
    assert.equal(withinPeriod, null, 'Next visit on period end date 1404/01/15 is within period 1');

    // 4. Two-way priority sync between patient record and opium member record
    ctx.opSyncMemberPriorityFromPatient('p1', 'B2');
    assert.equal(ctx.opiumMembers[0].priority, 'B2');
    ctx.opSyncPatientPriorityFromMember('p1', 'A2');
    assert.equal(ctx.patients[0].currentPriority, 'A2');
});

test('Phase 5 - ARCH-002: Web IndexedDB, Windows Tauri SQLite, and Android SQLite define identical store lists and composite indexes', () => {
    const idbCode = fs.readFileSync(path.join(ROOT, 'src/js/data/indexeddb-store.js'), 'utf8');
    const rustCode = fs.readFileSync(path.join(ROOT, 'src-tauri/src/main.rs'), 'utf8');
    const javaCode = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/nasimrahayi/clinic/SqliteStore.java'), 'utf8');

    const expectedStores = [
        'patients', 'visits', 'contactLogs', 'insuranceHistory', 'auditLogs', 'backupHistory',
        'patientReviews', 'mergeConflictLog', 'opiumMembers', 'opiumPlans', 'opiumDeliveries',
        'opiumPeriods', 'settings', 'staff'
    ];

    for (const store of expectedStores) {
        assert.ok(idbCode.includes(`'${store}'`), `indexeddb-store.js must include store ${store}`);
        assert.ok(rustCode.includes(`"${store}"`), `src-tauri/src/main.rs must include store ${store}`);
        assert.ok(javaCode.includes(`"${store}"`), `Android SqliteStore.java must include store ${store}`);
    }

    assert.ok(
        rustCode.includes('CREATE INDEX IF NOT EXISTS idx_records_store_updated ON records (store, updated_at)'),
        'Windows Tauri SQLite must define idx_records_store_updated'
    );
    assert.ok(
        javaCode.includes('CREATE INDEX IF NOT EXISTS idx_records_store_updated ON records (store, updated_at)'),
        'Android SQLite must define idx_records_store_updated'
    );
});
