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
