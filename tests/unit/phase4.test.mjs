import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();

function createMockElement(id = '', initialHidden = false) {
    const classes = new Set(initialHidden ? ['hidden'] : []);
    const attrs = new Map();
    return {
        id,
        value: '',
        innerText: '',
        innerHTML: '',
        checked: false,
        className: initialHidden ? 'hidden' : '',
        style: {},
        getAttribute: (k) => attrs.has(k) ? attrs.get(k) : null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        appendChild: () => {},
        reset: function () { this._resetCalled = true; },
        classList: {
            add: (...names) => names.forEach(n => classes.add(n)),
            remove: (...names) => names.forEach(n => classes.delete(n)),
            contains: (n) => classes.has(n),
            toggle: (n, force) => {
                if (force === undefined) {
                    if (classes.has(n)) classes.delete(n);
                    else classes.add(n);
                } else if (force) {
                    classes.add(n);
                } else {
                    classes.delete(n);
                }
            }
        }
    };
}

function createSandbox(overrides = {}) {
    const elements = new Map();
    const getEl = (id) => {
        if (!elements.has(id)) {
            const isModal = id.endsWith('-modal');
            elements.set(id, createMockElement(id, isModal));
        }
        return elements.get(id);
    };

    const context = {
        window: {},
        __elements: elements,
        addEventListener: () => {},
        removeEventListener: () => {},
        document: {
            readyState: 'complete',
            addEventListener: () => {},
            getElementById: (id) => getEl(id),
            querySelectorAll: () => [],
            querySelector: (sel) => sel === 'main' ? getEl('main') : null,
            createElement: (tag) => createMockElement(tag),
            createDocumentFragment: () => ({ appendChild() {} }),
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

test('Phase 4 - UX-001: handleGlobalEscapeKey closes the top-most open modal first and syncBackgroundScrollLock sets ARIA dialog attributes', () => {
    let detailsClosed = 0;
    const detailsEl = createMockElement('details-modal', false); // open (z-50)
    const confirmEl = createMockElement('custom-confirm-modal', false); // open (z-100)

    const ctx = createSandbox({
        closeDetailsModal: () => {
            detailsClosed++;
            detailsEl.classList.add('hidden');
        }
    });
    ctx.__elements.set('details-modal', detailsEl);
    ctx.__elements.set('custom-confirm-modal', confirmEl);
    ctx.document.querySelectorAll = (sel) => {
        if (sel === '.fixed.inset-0[id$="-modal"]') return [detailsEl, confirmEl];
        return [];
    };

    loadScript(ctx, 'src/js/core/utils.js');

    // Sync background scroll lock must ensure role="dialog" and aria-modal="true"
    ctx.syncBackgroundScrollLock();
    assert.equal(detailsEl.getAttribute('role'), 'dialog');
    assert.equal(detailsEl.getAttribute('aria-modal'), 'true');
    assert.equal(confirmEl.getAttribute('role'), 'dialog');

    // 1st Escape press: must close top-most custom-confirm-modal (z-100) while leaving details-modal open
    const handled1 = ctx.handleGlobalEscapeKey({ key: 'Escape', preventDefault() {} });
    assert.equal(handled1, true);
    assert.equal(confirmEl.classList.contains('hidden'), true, 'Top-most confirm modal must close on first Escape');
    assert.equal(detailsEl.classList.contains('hidden'), false, 'Underlying details modal must remain open on first Escape');
    assert.equal(detailsClosed, 0);

    // 2nd Escape press: now closes details-modal (z-50)
    const handled2 = ctx.handleGlobalEscapeKey({ key: 'Escape', preventDefault() {} });
    assert.equal(handled2, true);
    assert.equal(detailsClosed, 1);
    assert.equal(detailsEl.classList.contains('hidden'), true);
});

test('Phase 4 - UX-002: patients-list.html substance filter dropdown includes all 13 substances from add-patient.html', () => {
    const addPatientHTML = fs.readFileSync(path.join(ROOT, 'src/partials/pages/add-patient.html'), 'utf8');
    const patientsListHTML = fs.readFileSync(path.join(ROOT, 'src/partials/pages/patients-list.html'), 'utf8');

    const extractSelectOptions = (html, selectId) => {
        const selectMatch = html.match(new RegExp(`<select[^>]*id="${selectId}"[\\s\\S]*?<\\/select>`));
        assert.ok(selectMatch, `Select #${selectId} must exist`);
        return Array.from(selectMatch[0].matchAll(/<option value="([^"]+)">/g))
            .map(m => m[1])
            .filter(v => v !== '');
    };

    const admissionSubstances = extractSelectOptions(addPatientHTML, 'p-substance');
    const filterSubstances = extractSelectOptions(patientsListHTML, 'search-m-substance');

    assert.equal(admissionSubstances.length, 13);
    assert.deepEqual(filterSubstances, admissionSubstances, 'Directory substance filter must contain all 13 admission substance options');
});

test('Phase 4 - UX-003 & UX-005: triggerEditMode, cancelPatientEditMode, and sidebar switchTab properly manage and reset edit state', () => {
    const ctx = createSandbox({
        patients: [{
            id: 'p-edit-1',
            code: 1050,
            fullName: 'رضا محمدی',
            nationalId: '0012345678',
            birthdate: '1365/04/10',
            age: 39,
            gender: 'مرد',
            marital: 'متأهل',
            employment: 'شاغل',
            job: 'مهندس',
            phone: '09121234567',
            admissionDate: '1404/01/15',
            insurance: 'دارد',
            systemRegistered: 'بله',
            attempts: '۱ بار',
            counselor: 'خانم ابراهیمی',
            substance: 'تریاک',
            startAge: 22,
            duration: 8,
            medHistory: [],
            medicalNotes: 'یادداشت',
            initialDrug: 'ش متادون',
            initialDosage: 40,
            currentDrug: 'ش متادون',
            currentDosage: 40,
            status: 'فعال',
            attendance: 'منظم'
        }],
        visits: [],
        renderPatientsList: () => {},
        renderDashboard: () => {},
        updateLastPatientCodeHint: () => {}
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/core/navigation.js');
    loadScript(ctx, 'src/js/features/patients.js');

    // Enter edit mode for p-edit-1
    ctx.triggerEditMode('p-edit-1');
    assert.equal(ctx.document.getElementById('form-edit-id').value, 'p-edit-1');
    assert.equal(ctx.document.getElementById('btn-submit-form').innerText, 'بروزرسانی نهایی پرونده');
    assert.equal(ctx.document.getElementById('patient-form-badge').innerText, 'حالت ویرایش');
    assert.equal(ctx.document.getElementById('btn-cancel-edit-top').classList.contains('hidden'), false);

    // Cancel edit mode -> resets form-edit-id, hides cancel button, returns to patients-list
    ctx.cancelPatientEditMode();
    assert.equal(ctx.document.getElementById('form-edit-id').value, '');
    assert.equal(ctx.document.getElementById('btn-submit-form').innerText, 'ثبت');
    assert.equal(ctx.document.getElementById('patient-form-badge').innerText, 'بخش پذیرش');
    assert.equal(ctx.document.getElementById('btn-cancel-edit-top').classList.contains('hidden'), true);
    assert.equal(ctx.document.getElementById('tab-patients-list').classList.contains('hidden'), false);

    // Re-enter edit mode, then simulate clicking the sidebar "ثبت و پذیرش مراجع" button directly (switchTab('add-patient') without keepEditState)
    ctx.triggerEditMode('p-edit-1');
    assert.equal(ctx.document.getElementById('form-edit-id').value, 'p-edit-1');
    ctx.switchTab('add-patient');
    assert.equal(ctx.document.getElementById('form-edit-id').value, '', 'Clicking sidebar admission tab directly must clear stale edit state');
    assert.equal(ctx.document.getElementById('btn-submit-form').innerText, 'ثبت');
});

test('Phase 4 - UX-006: sortPatientsDirectory sorts patients by code, fullName, currentDosage, and lastVisit in asc/desc order', () => {
    const ctx = createSandbox({
        patients: [
            { id: 'p1', code: 1003, fullName: 'بهرام رادان', phone: '09121', admissionDate: '1404/01/05', currentDrug: 'ش متادون', currentDosage: 25, status: 'فعال', substance: 'تریاک' },
            { id: 'p2', code: 1001, fullName: 'احمد پورمخبر', phone: '09122', admissionDate: '1404/01/20', currentDrug: 'ش متادون', currentDosage: 60, status: 'فعال', substance: 'تریاک' },
            { id: 'p3', code: 1002, fullName: 'جواد عزتی', phone: '09123', admissionDate: '1404/01/10', currentDrug: 'بوپرنورفین', currentDosage: 8, status: 'فعال', substance: 'تریاک' }
        ],
        visits: [
            { id: 'v1', patientId: 'p1', date: '1404/05/01' },
            { id: 'v2', patientId: 'p2', date: '1404/02/01' },
            { id: 'v3', patientId: 'p3', date: '1404/08/15' }
        ],
        renderPaginationControls: () => {}
    });

    loadScript(ctx, 'src/js/core/utils.js');
    loadScript(ctx, 'src/js/features/patients.js');

    // Default sort: code asc (1001, 1002, 1003)
    ctx.filterDirectory();
    assert.deepEqual(
        vm.runInContext('tableState.patients.data.map(p => p.code)', ctx),
        [1001, 1002, 1003]
    );

    // Toggle code -> desc (1003, 1002, 1001)
    ctx.sortPatientsDirectory('code');
    assert.deepEqual(
        vm.runInContext('tableState.patients.data.map(p => p.code)', ctx),
        [1003, 1002, 1001]
    );

    // Sort by currentDosage asc (8, 25, 60) then desc (60, 25, 8)
    ctx.sortPatientsDirectory('currentDosage');
    assert.deepEqual(
        vm.runInContext('tableState.patients.data.map(p => p.currentDosage)', ctx),
        [8, 25, 60]
    );
    ctx.sortPatientsDirectory('currentDosage');
    assert.deepEqual(
        vm.runInContext('tableState.patients.data.map(p => p.currentDosage)', ctx),
        [60, 25, 8]
    );

    // Sort by lastVisit asc (p2: 1404/02/01, p1: 1404/05/01, p3: 1404/08/15)
    ctx.sortPatientsDirectory('lastVisit');
    assert.deepEqual(
        vm.runInContext('tableState.patients.data.map(p => p.id)', ctx),
        ['p2', 'p1', 'p3']
    );
});
