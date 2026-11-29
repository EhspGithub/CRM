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
            getElementById: () => null,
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
        setTimeout: (fn) => { fn(); return 1; },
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
        if (__overrides.patientsData) patientsData = __overrides.patientsData;
        if (__overrides.visitsData) visitsData = __overrides.visitsData;
        if (__overrides.callsData) callsData = __overrides.callsData;
        if (__overrides.systemLogs) systemLogs = __overrides.systemLogs;
        if (__overrides.opiumTransactions) opiumTransactions = __overrides.opiumTransactions;
        if (__overrides.mergeConflictLog) window.mergeConflictLog = __overrides.mergeConflictLog;
    `, ctx);
}

test('Phase 2 - SEC-004: escapeCSVField neutralizes CSV/Excel formula injection and quotes RFC-4180 delimiters', () => {
    const ctx = createSandbox();
    loadScript(ctx, 'src/js/core/utils.js');

    // Formula triggers must be prefixed with a single quote
    assert.equal(ctx.escapeCSVField('=CMD|\' /C calc\'!A0'), '\'=CMD|\' /C calc\'!A0');
    assert.equal(ctx.escapeCSVField('=HYPERLINK("http://evil.test","کلیک")'), '"\'=HYPERLINK(""http://evil.test"",""کلیک"")"');
    assert.equal(ctx.escapeCSVField('+1+1'), '\'+1+1');
    assert.equal(ctx.escapeCSVField('-2+3'), '\'-2+3');
    assert.equal(ctx.escapeCSVField('@SUM(A1:A10)'), '\'@SUM(A1:A10)');
    assert.equal(ctx.escapeCSVField('  =1+1'), '\'  =1+1');
    assert.equal(ctx.escapeCSVField('\t=1+1'), '\'\t=1+1');

    // Standard fields without triggers or delimiters remain untouched
    assert.equal(ctx.escapeCSVField('علی محمدی'), 'علی محمدی');
    assert.equal(ctx.escapeCSVField(1404), '1404');
    assert.equal(ctx.escapeCSVField(null), '""');

    // Fields containing commas, semicolons, quotes, or newlines are wrapped in quotes
    assert.equal(ctx.escapeCSVField('تهران، خیابان اول, پلاک ۲'), '"تهران، خیابان اول, پلاک ۲"');
    assert.equal(ctx.escapeCSVField('یادداشت "مهم"'), '"یادداشت ""مهم"""');
    assert.equal(ctx.escapeCSVField('خط اول\nخط دوم'), '"خط اول\nخط دوم"');
});

test('Phase 2 - SEC-003: populateStaffSelects and conflict modal builders escape HTML and attributes against DOM XSS', () => {
    const counselElem = { innerHTML: '', value: '' };
    const docElem = { innerHTML: '', value: '' };
    const ctx = createSandbox({
        staff: {
            psychologists: ['<img src=x onerror=alert(1)>', 'دکتر "تست"'],
            doctors: ['<script>alert(2)</script>']
        },
        document: {
            getElementById: (id) => {
                if (id === 'p-counselor') return counselElem;
                if (id === 'visit-doctor') return docElem;
                return null;
            },
            querySelectorAll: () => [],
            querySelector: () => null
        }
    });
    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/core/navigation.js');
    loadScript(ctx, 'src/js/features/backup/merge.js');

    ctx.populateStaffSelects();
    assert.ok(!counselElem.innerHTML.includes('<img'), 'Raw <img> tag must not be injected into counselor select innerHTML');
    assert.ok(!docElem.innerHTML.includes('<script>'), 'Raw <script> tag must not be injected into doctor select innerHTML');
    assert.ok(counselElem.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'), 'Escaped HTML entity must be present');

    const conflictHTML = ctx.buildConflictCardHTML({
        storeKey: 'patients" onclick="alert(1)',
        id: 'id" onfocus="alert(2)',
        current: { id: '1', fullName: '<b>علی</b>' },
        backup: { id: '1', fullName: '<svg onload=alert(3)>' },
        diffs: ['fullName']
    }, 0);
    assert.ok(!conflictHTML.includes('onclick="alert(1)"'), 'Attribute breakout in storeKey must be neutralized');
    assert.ok(!conflictHTML.includes('<svg onload=alert(3)>'), 'Raw SVG payload in diff must be escaped');
});

test('Phase 2 - SEC-001: clearAllData enforces confirmation checkbox, two-step confirmation, and clears header trash button', async () => {
    const headerHTML = fs.readFileSync(path.join(ROOT, 'src/partials/layout/header.html'), 'utf8');
    assert.ok(!headerHTML.includes('clearAllData()'), 'Top header bar must not contain clearAllData() button');

    const settingsHTML = fs.readFileSync(path.join(ROOT, 'src/partials/pages/settings.html'), 'utf8');
    assert.ok(settingsHTML.includes('id="confirm-clear-all-checkbox"'), 'Settings page must include #confirm-clear-all-checkbox');

    let alertTitle = '';
    let alertMsg = '';
    let syncCalled = false;
    let confirmStep = 0;

    const checkboxEl = { checked: false };
    const ctx = createSandbox({
        patients: [{ id: 1, fullName: 'بیمار ۱' }],
        visits: [{ id: 10 }],
        mergeConflictLog: [{ id: 'c1' }],
        defaultSettings: { clinicName: 'نسیم رهایی' },
        defaultStaff: { psychologists: [], doctors: [] },
        document: {
            getElementById: (id) => id === 'confirm-clear-all-checkbox' ? checkboxEl : null,
            querySelectorAll: () => [],
            querySelector: () => null
        },
        showToast: () => {},
        showCustomAlert: (title, msg) => { alertTitle = title; alertMsg = msg; },
        showCustomConfirm: (title, msg, cb) => {
            confirmStep++;
            cb();
        },
        syncDatabase: async () => { syncCalled = true; }
    });
    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/features/backup/import-export.js');

    // 1. When checkbox is unchecked, clearAllData must abort immediately without showing confirm or clearing stores
    ctx.clearAllData();
    assert.equal(confirmStep, 0, 'Confirm dialog must not open when safety checkbox is unchecked');
    assert.equal(ctx.patients.length, 1, 'patients must remain intact when checkbox is unchecked');
    assert.ok(alertTitle.includes('تأیید ایمنی') && alertMsg.includes('تأیید می‌کنم'), 'Warning alert must instruct user to check the confirmation checkbox');

    // 2. When checkbox is checked, clearAllData requires 2 confirmation dialogs and wipes all stores including mergeConflictLog
    checkboxEl.checked = true;
    ctx.clearAllData();
    await new Promise(r => setImmediate(r));

    assert.equal(confirmStep, 2, 'Two-step confirmation must be executed');
    assert.equal(ctx.patients.length, 0);
    assert.equal(ctx.mergeConflictLog.length, 0);
    assert.ok(syncCalled, 'syncDatabase() must be invoked to persist empty stores');
    assert.equal(checkboxEl.checked, false, 'Safety checkbox must be reset to unchecked after wipe');
});

test('Phase 2 - SEC-005 & Windows Tauri Menu Fix: tauri.conf.json sets csp to null (matching MartiaPlanner) and bindNavigationButtons wires all sidebar menus', () => {
    const tauriConf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
    const csp = tauriConf?.app?.security?.csp;
    assert.equal(csp, null, 'CSP in tauri.conf.json must be null so Tauri v2 does not inject a script-src nonce that blocks inline onclick menu handlers in Windows WebView2');

    const buttons = {};
    const tabIds = ['dashboard', 'add-patient', 'patients-list', 'follow-ups', 'dispense', 'opium', 'reports-analytics', 'settings'];
    tabIds.forEach(id => {
        buttons['btn-' + id] = { id: 'btn-' + id, onclick: null, classList: { add() {}, remove() {} } };
    });

    const ctx = createSandbox({
        document: {
            readyState: 'complete',
            addEventListener: () => {},
            getElementById: (id) => buttons[id] || null,
            querySelectorAll: () => [],
            querySelector: () => null
        }
    });
    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/core/navigation.js');

    ctx.bindNavigationButtons();
    for (const id of tabIds) {
        assert.equal(typeof buttons['btn-' + id].onclick, 'function', `Sidebar button btn-${id} must have a programmatic onclick function bound`);
    }
});
