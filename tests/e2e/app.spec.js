// End-to-end checks of the built app (dist/) in Chromium, on a desktop and a phone-sized screen.
import { test, expect } from '@playwright/test';

const TABS = ['dashboard', 'add-patient', 'patients-list', 'follow-ups', 'dispense', 'opium', 'reports-analytics', 'settings'];

// Fails the test on any JS error, console error, failed request or request leaving localhost.
function watchProblems(page) {
    const problems = [];
    page.on('pageerror', e => problems.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
    page.on('requestfailed', r => problems.push(`requestfailed: ${r.url()}`));
    page.on('request', r => {
        const url = new URL(r.url());
        if (!['localhost', '127.0.0.1'].includes(url.hostname) && !['data:', 'blob:'].includes(url.protocol)) problems.push(`remote request: ${r.url()}`);
    });
    return problems;
}

async function openApp(page) {
    await page.goto('/');
    await expect(page.locator('#nr-splash')).toHaveCount(0, { timeout: 30_000 });
}

async function switchTab(page, tab, isMobile) {
    const selector = `[onclick="switchTab('${tab}')"]`;
    if (!isMobile) {
        await page.locator(`aside ${selector}`).click();
    } else if (await page.locator(`#mobile-bottom-nav ${selector}`).count()) {
        await page.locator(`#mobile-bottom-nav ${selector}`).click();
    } else {
        await page.locator('#mobile-bottom-nav [onclick="openMobileMenu()"]').click();
        await page.locator(`#mobile-nav-sheet ${selector}`).click();
    }
    await expect(page.locator(`#tab-${tab}`)).toBeVisible();
}

test('starts with the local database, without errors or internet access', async ({ page }) => {
    const problems = watchProblems(page);
    await openApp(page);
    await expect(page.locator('#tab-dashboard')).toBeVisible();
    await expect(page.getByText('ورژن ۹۳').first()).toBeAttached();
    const fontsReady = await page.evaluate(async () => {
        await document.fonts.ready;
        return document.fonts.check('16px Vazirmatn') && document.fonts.check('900 16px "Font Awesome 6 Free"');
    });
    expect(fontsReady).toBe(true);
    expect(await page.evaluate(() => typeof window.Chart === 'function' && typeof window.jalaliDatepicker === 'object')).toBe(true);
    expect(problems).toEqual([]);
});

test('every section of the app opens', async ({ page, isMobile }) => {
    const problems = watchProblems(page);
    await openApp(page);
    for (const tab of TABS) await switchTab(page, tab, isMobile);
    for (const sub of ['clinic', 'staff', 'data', 'updates', 'about']) {
        await page.locator(`#btn-settings-sub-${sub}`).click();
        await expect(page.locator(`#settings-sub-tab-${sub}`)).toBeVisible();
    }
    expect(problems).toEqual([]);
});

test('manual A priority starts opium on the membership date and persists without a visit', async ({ page, isMobile }) => {
    await openApp(page);
    await page.evaluate(() => {
        closeAutoSyncStartupPopup();
        window.patients = [{ id: 'op-test', fullName: 'آزمایشی', status: 'فعال', attendance: 'منظم',
            code: 9001, phone: '', nationalId: '', initialDrug: 'ش متادون', initialDosage: 10,
            currentDrug: 'ش متادون', currentDosage: 10, admissionDate: '1400/01/01' }];
        window.opiumMembers = [];
        window.visits = [];
        window.opToday = () => '1404/02/01';
    });
    await switchTab(page, 'opium', isMobile);
    await page.locator('[onclick="openOpiumAddModal()"]').click();
    await page.locator('#opium-add-search').fill('آزمایشی');
    await page.locator('#opium-add-results input').first().check();
    await page.locator('[onclick="confirmOpiumAdd()"]').click();
    const priority = page.locator('#opium-table-body select[onchange^="opSetPriority"]').first();
    const patient = () => page.evaluate(() => window.patients.find(p => p.id === 'op-test'));
    await expect(priority).toHaveValue('');
    expect((await patient()).currentDrug).toBe('ش متادون');
    await page.evaluate(() => { window.opToday = () => '1404/02/05'; });
    await priority.selectOption('B1');
    expect((await patient()).currentDrug).toBe('ش متادون');
    const first = isMobile ? 'A2' : 'A1';
    const second = isMobile ? 'A1' : 'A2';
    await priority.selectOption(first);
    expect(await patient()).toMatchObject({ currentDrug: 'اپیوم', currentDosage: 8, currentPriority: first,
        treatmentChanges: [{ date: '1404/02/01', prevDrug: 'ش متادون', prevDosage: 10, newDosage: 8, newPriority: first }] });
    await priority.selectOption(second);
    await page.evaluate(() => flushDbWriteQueue());
    await openApp(page);
    expect(await patient()).toMatchObject({ initialDrug: 'ش متادون', currentDrug: 'اپیوم', currentDosage: 8, currentPriority: second });
    expect((await patient()).treatmentChanges).toHaveLength(1);
    expect(await page.evaluate(() => window.visits.filter(v => v.patientId === 'op-test'))).toHaveLength(0);
    await page.evaluate(() => closeAutoSyncStartupPopup());
    await switchTab(page, 'patients-list', isMobile);
    await expect(page.locator('#directory-table-body')).toContainText('اپیوم‌درمانی');
    await page.evaluate(() => openDetailsModal('op-test', 'visits'));
    await expect(page.locator('#details-modal-body')).toContainText('۱۴۰۴/۰۲/۰۱');
    await expect(page.locator('#details-modal-body')).toContainText('ش متادون');
});

test('optional blank column ends each report row and print preview', async ({ page, isMobile }) => {
    await openApp(page);
    await page.evaluate(() => {
        closeAutoSyncStartupPopup();
        window.patients = [1, 2].map(code => ({ id: 'report-' + code, code, fullName: 'آزمایشی',
            status: 'فعال', attendance: 'منظم', phone: '', nationalId: '', currentDrug: 'اپیوم', currentDosage: 8 }));
    });
    await switchTab(page, 'reports-analytics', isMobile);
    const blank = page.locator('#rep-col-blank');
    const build = page.locator('[onclick="buildCustomReport()"]');
    await expect(blank).not.toBeChecked();
    await build.click();
    const headers = page.locator('#report-table-header th');
    const original = await headers.allTextContents();
    expect(original.length).toBeGreaterThan(1);
    await blank.check();
    await build.click();
    await expect(headers).toHaveText([...original, '']);
    await expect(page.locator('#report-table-body td:last-child')).toHaveText(['', '']);
    await page.locator('[onclick="openPrintPreview()"]').click();
    await expect(page.locator('#print-preview-content thead th')).toHaveText([...original, '']);
    await expect(page.locator('#print-preview-content tbody td:last-child')).toHaveText(['', '']);
    await page.emulateMedia({ media: 'print' });
    const cells = page.locator('#printable-report-area tbody td:last-child');
    await expect(cells).toHaveText(['', '']);
    expect(await cells.first().evaluate(cell => cell.getBoundingClientRect().width)).toBeGreaterThan(80);
});

test('file deletion is a reversible status linked to the deactivation reason', async ({ page, isMobile }) => {
    await openApp(page);
    await page.evaluate(() => {
        closeAutoSyncStartupPopup();
        window.patients = [{ id: 'sync-test', fullName: 'آزمایشی', status: 'فعال', attendance: 'منظم',
            code: 9000, phone: '', nationalId: '', currentDrug: 'اپیوم', currentDosage: 1 }];
    });
    await switchTab(page, 'patients-list', isMobile);
    const status = page.locator('#directory-table-body select[onchange^="inlineUpdateStatus"]').first();
    const location = page.locator('#directory-table-body select[title="محل پرونده"]').first();
    const reason = page.locator('#deactivate-reason');
    await status.selectOption('غیرفعال');
    await expect(reason.locator('option[value="علت نامشخص"]')).toHaveCount(0);
    await reason.selectOption('حذف پرونده');
    await page.locator('#deactivate-submit-btn').click();
    await expect(location).toHaveValue('حذف پرونده');
    await status.selectOption('فعال');
    await expect(location).toHaveValue('فعال');
    await location.selectOption('حذف پرونده');
    await expect(status).toHaveValue('غیرفعال');
    await expect(status).toHaveAttribute('title', /حذف پرونده/);
    await expect.poll(() => page.evaluate(async () =>
        (await dbGetAll('patients')).find(p => p.id === 'sync-test')?.deactiveReason
    )).toBe('حذف پرونده');
    await page.evaluate(() => openDeactivateModal('sync-test'));
    await expect(reason).toHaveValue('حذف پرونده');
    await reason.selectOption('سایر');
    await page.locator('#deactivate-submit-btn').click();
    await expect(location).toHaveValue('بایگانی');
});

test('saved settings survive a reload (IndexedDB)', async ({ page, isMobile }) => {
    const problems = watchProblems(page);
    await openApp(page);
    await switchTab(page, 'settings', isMobile);
    const name = `کلینیک آزمایشی ${Date.now()}`;
    await page.locator('#setting-clinicName').fill(name);
    await page.locator('#clinicSettingsForm [type="submit"]').click();
    await page.waitForTimeout(500);
    await page.reload();
    await expect(page.locator('#nr-splash')).toHaveCount(0, { timeout: 30_000 });
    await switchTab(page, 'settings', isMobile);
    await expect(page.locator('#setting-clinicName')).toHaveValue(name);
    expect(problems).toEqual([]);
});

test('Excel (CSV) export downloads a file', async ({ page, isMobile }) => {
    const problems = watchProblems(page);
    await openApp(page);
    await switchTab(page, 'settings', isMobile);
    await page.locator('#btn-settings-sub-data').click();
    await page.locator('[onclick="openExcelExportModal()"]').click();
    await expect(page.locator('#excel-export-modal')).toBeVisible();
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#excel-export-modal [onclick="generateExcelExport()"]').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^nasim_rahayi_export_.*\.csv$/);
    expect(problems).toEqual([]);
});

test('Android auto-backup uses the system folder, handles cancellation and retries after access loss', async ({ page, isMobile }) => {
    test.skip(!isMobile, 'Android WebView only');
    await openApp(page);
    await page.evaluate(() => {
        const result = (id, path, error) => setTimeout(() =>
            window.dispatchEvent(new CustomEvent('nasim-backup-result', { detail: { id, path, error } })), 10);
        window.showDirectoryPicker = () => { throw Error('Web picker must not run'); };
        window.sim = { picks: 0, writes: 0, path: null, denied: false };
        window.NRAndroid = {
            backupFolder(id) { result(id, sim.denied ? null : sim.path); },
            chooseBackupFolder(id) {
                sim.picks++;
                sim.denied = false;
                sim.path = sim.picks === 1 ? null : 'نسیم ' + sim.picks;
                result(id, sim.path);
            },
            writeAutoBackup(id, data) {
                if (sim.denied) return result(id, null, 'دسترسی به پوشه قطع شده است');
                const backup = JSON.parse(data);
                validateBackupData(backup);
                sim.minutes = backup.settings.autoSyncIntervalMinutes;
                sim.writes++;
                result(id, null);
            }
        };
        initAutoSyncOnStartup();
    });
    const enable = page.locator('#btn-autosync-popup-enable');
    await page.locator('#autosync-popup-interval').fill('60');
    await enable.click();
    await expect(page.locator('#autosync-status-text')).toContainText('یک پوشه');
    expect(await page.evaluate(() => window.settings.autoSyncEnabled)).toBe(false);
    await enable.click();
    await expect.poll(() => page.evaluate(() => sim.writes)).toBe(1);
    expect(await page.evaluate(() => sim.minutes)).toBe(60);
    await page.evaluate(() => reactivateAutoSync());
    expect(await page.evaluate(() => sim.picks)).toBe(2);
    await page.evaluate(() => { sim.denied = true; return performAutoSync(); });
    await expect(page.locator('#autosync-status-text')).toContainText('دسترسی به پوشه قطع شده');
    await switchTab(page, 'settings', isMobile);
    await page.locator('#btn-settings-sub-data').click();
    await page.locator('#android-backup-folder button').click();
    await expect(page.locator('#native-backup-path')).toHaveText('نسیم 3');
    await expect.poll(() => page.evaluate(() => sim.writes)).toBe(3);
});

test('Windows backup passes restorable JSON to Tauri, including after a folder change', async ({ page, isMobile }) => {
    test.skip(isMobile, 'Windows desktop only');
    await openApp(page);
    await page.evaluate(() => {
        let folder = '';
        window.savedCopies = [];
        window.__TAURI__ = { core: { invoke: async (command, args) => {
            if (command === 'backup_folder') return folder;
            if (command === 'choose_backup_folder') return folder = folder ? 'D:/Second' : 'D:/First';
            if (command === 'write_auto_backup' || command === 'save_manual_backup') {
                const payload = JSON.parse(args.data);
                validateBackupData(payload);
                window.savedCopies.push({ command, folder, count: payload.patients.length });
                return command === 'save_manual_backup' ? 'manual.json' : null;
            }
            throw Error(command);
        } } };
    });
    expect(await page.evaluate(() => activateAutoSyncFromPopup())).toBe(true);
    await page.locator('#btn-change-backup-folder').click();
    await page.locator('#btn-export-backup').click();
    await expect.poll(() => page.evaluate(() => window.savedCopies.map(x => [x.command, x.folder]))).toEqual([
        ['write_auto_backup', 'D:/First'], ['write_auto_backup', 'D:/Second'], ['save_manual_backup', 'D:/Second']
    ]);
});

test('installed app offers direct installation with verified metadata, including on narrow screens', async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 360, height: 740 });
    await openApp(page);
    await switchTab(page, 'settings', isMobile);
    const tab = page.locator('#btn-settings-sub-updates');
    await expect(tab).toBeInViewport({ ratio: 1 });
    await tab.click();
    const repo = 'EhspGithub/CRM-Nasim-Download';
    const version = '99.2.1';
    const digest = 'sha256:' + 'b'.repeat(64);
    const assets = ['Android-v99.2.1.apk', 'Windows-v99.2.1-Setup.exe', 'Windows-v99.2.1.msi'].map(suffix => ({
        name: 'NasimRahayi-' + suffix, size: 100, digest,
        browser_download_url: 'https://github.com/' + repo + '/releases/download/v' + version + '/NasimRahayi-' + suffix
    }));
    await page.route('https://api.github.com/repos/' + repo + '/releases/latest', route =>
        route.fulfill({ json: { tag_name: 'v' + version, assets } }));
    // Simulate each native interface after startup, with an isolated browser database.
    await page.evaluate(mobile => {
        window.requests = [];
        if (mobile) window.NRAndroid = { installUpdate(version, digest) {
            window.requests.push({ version, digest, kind: 'apk' });
            window.dispatchEvent(new CustomEvent('nasim-update', { detail: 'permission' }));
        } };
        else window.__TAURI__ = { core: { invoke: async (command, args) => {
            if (command !== 'install_update') throw Error(command);
            window.requests.push(args);
            return false;
        } } };
    }, isMobile);
    await page.addScriptTag({ url: '/js/features/updates.js' });
    const check = page.locator('#check-updates');
    await check.click();
    const buttons = page.locator('#update-links button');
    await expect(buttons).toHaveCount(isMobile ? 1 : 2);
    await buttons.first().click();
    await expect(page.locator('#update-status')).toContainText(isMobile ? 'اجازهٔ نصب' : 'لغو شد');
    expect(await page.evaluate(() => window.requests)).toEqual([{ version, digest, kind: isMobile ? 'apk' : 'exe' }]);
    if (!isMobile) {
        await buttons.last().click();
        await expect.poll(() => page.evaluate(() => window.requests.at(-1).kind)).toBe('msi');
    }
    for (const asset of assets) delete asset.digest;
    await check.click();
    await expect(page.locator('#update-links a')).toHaveCount(isMobile ? 1 : 2);
    await expect(buttons).toHaveCount(0);
});

test('updates are manual and only offer matching public installers', async ({ page, isMobile }) => {
    const repo = 'EhspGithub/CRM-Nasim-Download';
    let reply = { status: 404 };
    let calls = 0;
    await page.route('https://api.github.com/repos/' + repo + '/releases/latest', route => {
        calls++;
        return route.fulfill(reply);
    });
    await openApp(page);
    await switchTab(page, 'settings', isMobile);
    await page.locator('#btn-settings-sub-updates').click();
    expect(calls).toBe(0);
    const check = page.locator('#check-updates');
    const status = page.locator('#update-status');
    const links = page.locator('#update-links a');
    await check.click();
    await expect(status).toContainText('پیدا نشد');
    reply = { json: { tag_name: 'v' + await page.locator('#update-version').textContent(), assets: [] } };
    await check.click();
    await expect(status).toContainText('به‌روز است');
    const version = '99.10.0';
    const files = ['Windows-v99.10.0-Setup.exe', 'Android-v99.10.0.apk'];
    const assets = files.map(file => ({
        name: 'NasimRahayi-' + file, size: 100,
        browser_download_url: 'https://github.com/' + repo + '/releases/download/v' + version + '/NasimRahayi-' + file
    }));
    reply = { json: { tag_name: 'v' + version, assets } };
    await check.click();
    await expect(links).toHaveCount(isMobile ? 1 : 2);
    await expect(links.first()).toHaveAttribute('href', assets[isMobile ? 1 : 0].browser_download_url);
    assets.forEach(asset => { asset.browser_download_url = 'https://example.org/other'; });
    await check.click();
    await expect(status).toContainText('دسترس نیست');
    await expect(links).toHaveCount(0);
    reply = { status: 503 };
    await check.click();
    await expect(status).toContainText('تلاش کنید');
    await expect(check).toBeEnabled();
});
