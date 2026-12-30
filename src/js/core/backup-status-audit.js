// نسیم رهایی — وضعیت پشتیبان، پشتیبان خودکار و ثبت تغییرات پرونده (Audit)
// (اسکریپت کلاسیک؛ همه فایل‌های src/js به ترتیب فهرست index.html در یک دامنه سراسری اجرا می‌شوند)

// ================= همگام‌سازی خودکار با فایل روی دیسک (File System Access API) =================
// ایده: بعد از هر تغییر، به‌جای این‌که کاربر مجبور باشد دکمه‌ی «پشتیبان‌گیری» را بزند و هر بار
// در پنجره‌ی «ذخیره» مرورگر تأیید کند، یک نسخه‌ی کامل از دیتابیس را بی‌صدا (بدون هیچ دیالوگی) در
// یک فایل با نام ثابت، داخل همان پوشه‌ی پیش‌فرض بکاپ، بازنویسی می‌کنیم.
// محدودیت مرورگر: اجازه‌ی نوشتن در پوشه معمولاً بین نشست‌های مرورگر (بستن و باز کردن کامل
// مرورگر) از بین می‌رود و دوباره باید تأیید شود؛ چون این تأییدیه باید از دل یک کلیک واقعی
// کاربر بیاید، در آن حالت به‌جای نوشتن خاموش، فقط وضعیت را به کاربر نشان می‌دهیم تا با یک
// کلیک دوباره فعالش کند — این محدودیت خودِ مرورگر است، نه چیزی که بشود دور زد.
const AUTO_SYNC_FILENAME = 'nasim_rahayi_autosync.json';
const DEFAULT_AUTO_SYNC_INTERVAL_MINUTES = 5;
let autoSyncDirty = false;          // آیا از آخرین همگام‌سازی موفق، تغییری رخ داده؟
let autoSyncTimer = null;           // تایمر Debounce بعد از هر تغییر
let autoSyncIntervalId = null;      // شناسه تایمر دوره‌ای (setInterval) بر اساس فاصله زمانی انتخابی کاربر
let autoSyncPermissionLost = false; // آیا اجازه‌ی پوشه در این نشست از دست رفته و نیاز به کلیک مجدد دارد؟
let autoSyncInProgress = false;     // جلوگیری از هم‌پوشانی دو عملیات نوشتن هم‌زمان روی فایل
let autoSyncLastSyncedTime = null;  // زمان آخرین ذخیره‌سازی موفق در نشست جاری
let autoSyncUnloadBound = false;

function getAutoSyncIntervalMinutes() {
    const raw = window.settings && window.settings.autoSyncIntervalMinutes;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) {
        return parsed;
    }
    return DEFAULT_AUTO_SYNC_INTERVAL_MINUTES;
}

// اعتبارسنجی دقیق مقدار دقیقه: فقط عدد صحیح مثبت (۱ یا بیشتر)؛ رد کردن صفر، منفی، اعشاری یا متن نامعتبر
function validateAutoSyncIntervalInput(rawValue) {
    if (rawValue === undefined || rawValue === null) {
        return { valid: false, message: 'لطفاً فاصله زمانی ذخیره‌سازی خودکار را وارد کنید.' };
    }
    const normalized = (typeof toEnglishDigits === 'function' ? toEnglishDigits(String(rawValue)) : String(rawValue)).trim();
    if (!normalized) {
        return { valid: false, message: 'فاصله زمانی ذخیره‌سازی خودکار نمی‌تواند خالی باشد.' };
    }
    if (!/^[+-]?\d+(\.\d+)?$/.test(normalized)) {
        return { valid: false, message: 'فاصله زمانی باید یک عدد صحیح معتبر (بر حسب دقیقه) باشد.' };
    }
    if (normalized.includes('.')) {
        return { valid: false, message: 'فاصله زمانی نمی‌تواند عدد اعشاری باشد؛ لطفاً یک عدد صحیح (حداقل ۱ دقیقه) وارد کنید.' };
    }
    const num = Number(normalized);
    if (!Number.isInteger(num) || num <= 0) {
        return { valid: false, message: 'فاصله زمانی باید یک عدد صحیح بزرگ‌تر از صفر (حداقل ۱ دقیقه) باشد.' };
    }
    if (num > 1440) {
        return { valid: false, message: 'فاصله زمانی نمی‌تواند بیشتر از ۱۴۴۰ دقیقه (۲۴ ساعت) باشد.' };
    }
    return { valid: true, value: num };
}

function syncAutoSyncInputsUI() {
    const interval = getAutoSyncIntervalMinutes();
    const enabled = !!(window.settings && window.settings.autoSyncEnabled);

    const toggleEl = document.getElementById('autosync-toggle');
    if (toggleEl) toggleEl.checked = enabled;

    const settingsInput = document.getElementById('autosync-interval-input');
    if (settingsInput) settingsInput.value = String(interval);

    const popupInput = document.getElementById('autosync-popup-interval');
    if (popupInput) popupInput.value = String(interval);
}

function scheduleAutoSync() {
    clearTimeout(autoSyncTimer);
    if (!window.settings || !window.settings.autoSyncEnabled) return;
    // چند ثانیه صبر می‌کنیم تا اگر کاربر چند فیلد را پشت‌سرهم ویرایش می‌کند، به‌جای چند
    // نوشتن پشت‌سرهم روی دیسک، فقط یک‌بار (با آخرین وضعیت) نوشته شود.
    autoSyncTimer = setTimeout(() => {
        performAutoSync();
    }, 4000);
}

function stopAutoSyncSafetyInterval() {
    if (autoSyncIntervalId !== null) {
        clearInterval(autoSyncIntervalId);
        autoSyncIntervalId = null;
    }
}

// زمان‌بندی دوره‌ای دقیق بر اساس فاصله زمانی انتخاب‌شده توسط کاربر (بر حسب دقیقه).
// با هر بار فراخوانی، تایمر قبلی متوقف و تایمر جدید با بازه جدید جایگزین می‌شود تا هرگز چند Timer هم‌زمان وجود نداشته باشد.
function startAutoSyncSafetyInterval() {
    stopAutoSyncSafetyInterval();
    if (!window.settings || !window.settings.autoSyncEnabled) return;
    const minutes = getAutoSyncIntervalMinutes();
    const intervalMs = minutes * 60 * 1000;
    autoSyncIntervalId = setInterval(() => {
        if (window.settings && window.settings.autoSyncEnabled) {
            performAutoSync();
        }
    }, intervalMs);
}

function bindAutoSyncLifecycleHandlers() {
    if (autoSyncUnloadBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    autoSyncUnloadBound = true;
    window.addEventListener('beforeunload', (e) => {
        // اگر در لحظه بستن برنامه، یک عملیات نوشتن روی فایل در حال انجام است، هشدار استاندارد بده تا فایل ناقص نماند
        if (autoSyncInProgress) {
            e.preventDefault();
            e.returnValue = '';
        }
        clearTimeout(autoSyncTimer);
        stopAutoSyncSafetyInterval();
    });
}

function nativeBackupAvailable() {
    return typeof window.__TAURI__?.core?.invoke === 'function';
}

function androidBackupAvailable() {
    return typeof window.NRAndroid?.chooseBackupFolder === 'function'
        && typeof window.NRAndroid?.backupFolder === 'function'
        && typeof window.NRAndroid?.writeAutoBackup === 'function';
}

let backupRequestId = 0;
function invokeBackup(command, args) {
    if (!androidBackupAvailable()) return window.__TAURI__.core.invoke(command, args);
    const id = ++backupRequestId;
    return new Promise((resolve, reject) => {
        function result(event) {
            if (event.detail?.id !== id) return;
            window.removeEventListener('nasim-backup-result', result);
            if (event.detail.error) reject(new Error(event.detail.error));
            else resolve(event.detail.path);
        }
        window.addEventListener('nasim-backup-result', result);
        try {
            if (command === 'backup_folder') window.NRAndroid.backupFolder(id);
            else if (command === 'choose_backup_folder') window.NRAndroid.chooseBackupFolder(id);
            else if (command === 'write_auto_backup') window.NRAndroid.writeAutoBackup(id, args.data);
            else throw new Error('Unknown backup command');
        } catch (e) {
            window.removeEventListener('nasim-backup-result', result);
            reject(e);
        }
    });
}

function supportsAutoSync() {
    return androidBackupAvailable() || nativeBackupAvailable() || 'showDirectoryPicker' in window;
}

function showBackupPath(path) {
    const el = document.getElementById('native-backup-path');
    if (el) el.textContent = path || '';
}

async function selectNativeBackupFolder(force = false) {
    try {
        const path = (!force && await invokeBackup('backup_folder')) || await invokeBackup('choose_backup_folder');
        if (path) showBackupPath(path);
        return path;
    } catch (e) {
        const message = String(e.message || e);
        setAutoSyncStatus('error', message);
        showToast(message, 'error');
        return false;
    }
}

async function ensureBackupFolder() {
    if (androidBackupAvailable() || nativeBackupAvailable()) return selectNativeBackupFolder();
    const handle = await getSavedBackupFolderHandle();
    if (handle && await verifyDirectoryPermission(handle)) return handle;
    return pickAndSaveNewBackupFolder(true);
}

async function performAutoSync() {
    if (!window.settings || !window.settings.autoSyncEnabled) return false;
    if (!supportsAutoSync()) {
        setAutoSyncStatus('unsupported');
        return false;
    }
    if (autoSyncInProgress) {
        // اگر نوشتن قبلی هنوز در جریان است، پرچم dirty را حفظ کن تا پس از اتمام دوباره زمان‌بندی شود
        autoSyncDirty = true;
        return false;
    }

    autoSyncInProgress = true;
    autoSyncDirty = false;
    let saved = false;
    try {
        if (androidBackupAvailable() || nativeBackupAvailable()) {
            await invokeBackup('write_auto_backup', {
                data: JSON.stringify(buildBackupPayload())
            });
        } else {
            const dirHandle = await getSavedBackupFolderHandle();
            if (!dirHandle) {
                setAutoSyncStatus('no-folder');
                return false;
            }
            let hasAccess = false;
            try {
                hasAccess = (await dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted';
            } catch {
                // A revoked browser handle also needs a user gesture.
            }
            if (!hasAccess) {
                autoSyncPermissionLost = true;
                setAutoSyncStatus('permission-needed');
                if (typeof highlightBackupButton === 'function') highlightBackupButton();
                setSidebarBackupStatus(true);
                return false;
            }
            const fileHandle = await dirHandle.getFileHandle(AUTO_SYNC_FILENAME, { create: true });
            const writable = await fileHandle.createWritable();
            await writable.write(JSON.stringify(buildBackupPayload()));
            await writable.close();
        }

        saved = true;
        if (!window.settings.autoSyncEnabled) return true;
        autoSyncPermissionLost = false;
        autoSyncLastSyncedTime = new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
        setAutoSyncStatus('synced');

        // از آن‌جا که نسخه‌ی خودکار همین الان با موفقیت روی دیسک نوشته شد، دیگر نیازی به
        // هشدار دستیِ «بکاپ بگیرید» نیست (مگر این‌که در حین نوشتن تغییر جدیدی رخ داده باشد).
        if (!autoSyncDirty) {
            if (typeof needsBackup !== 'undefined') needsBackup = false;
            if (typeof backupReminderTimeout !== 'undefined') clearTimeout(backupReminderTimeout);
            const btn = document.getElementById('btn-export-backup');
            if (btn) {
                btn.classList.remove('text-amber-400', 'bg-amber-900/50', 'animate-pulse', 'ring-1', 'ring-amber-500');
                btn.classList.add('text-teal-400', 'hover:bg-slate-700');
                btn.title = "پشتیبان‌گیری دیتابیس (دانلود فایل)";
            }
            setSidebarBackupStatus(false);
        }
        return true;
    } catch (e) {
        console.error('Auto-sync write failed:', e);
        autoSyncDirty = true;
        const reason = androidBackupAvailable() || nativeBackupAvailable() ? String(e.message || e) : '';
        setAutoSyncStatus('error', reason);
        if (typeof highlightBackupButton === 'function') highlightBackupButton();
        setSidebarBackupStatus(true);
        if (typeof showToast === 'function') {
            showToast(reason || 'خطا در ذخیره‌سازی خودکار فایل پشتیبان. اطلاعات شما در برنامه محفوظ است.', 'error');
        }
        return false;
    } finally {
        autoSyncInProgress = false;
        if (saved && autoSyncDirty && window.settings && window.settings.autoSyncEnabled && !autoSyncPermissionLost) {
            scheduleAutoSync();
        }
    }
}

// وضعیت همگام‌سازی خودکار را در کارت تنظیمات (در صورت باز بودن آن تب) به‌روز می‌کند
function setAutoSyncStatus(state, reason = '') {
    const el = document.getElementById('autosync-status-text');
    const btn = document.getElementById('btn-autosync-reactivate');
    if (!el) return;

    const now = autoSyncLastSyncedTime || new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
    const intervalFa = typeof toPersianDigits === 'function' ? toPersianDigits(getAutoSyncIntervalMinutes()) : getAutoSyncIntervalMinutes();
    if (btn) btn.classList.add('hidden');

    switch (state) {
        case 'ready':
            el.textContent = 'برای شروع پشتیبان‌گیری در این نشست، فعال‌سازی را بزنید.';
            el.className = 'text-[11px] font-bold text-slate-600 mt-1.5';
            if (btn) btn.classList.remove('hidden');
            break;
        case 'synced':
            el.textContent = `همگام‌سازی خودکار فعال (هر ${intervalFa} دقیقه) — آخرین ذخیره موفق: ${typeof toPersianDigits === 'function' ? toPersianDigits(now) : now}`;
            el.className = 'text-[11px] font-bold text-emerald-600 mt-1.5';
            break;
        case 'no-folder':
            el.textContent = 'برای شروع، یک پوشه روی سیستم خود انتخاب کنید.';
            el.className = 'text-[11px] font-bold text-slate-500 mt-1.5';
            if (btn) btn.classList.remove('hidden');
            break;
        case 'permission-needed':
            el.textContent = 'دسترسی به پوشه‌ی بکاپ در این نشست منقضی شده — برای ادامه کلیک کنید.';
            el.className = 'text-[11px] font-bold text-amber-600 mt-1.5';
            if (btn) btn.classList.remove('hidden');
            break;
        case 'error':
            el.textContent = reason || 'همگام‌سازی خودکار با خطا مواجه شد. لطفاً دسترسی پوشه را بررسی و دوباره تلاش کنید.';
            el.className = 'text-[11px] font-bold text-rose-600 mt-1.5';
            if (btn) btn.classList.remove('hidden');
            break;
        case 'unsupported':
            el.textContent = 'همگام‌سازی خودکار با فایل در این محیط پشتیبانی نمی‌شود (ویژه ویندوز و مرورگرهای Chrome/Edge).';
            el.className = 'text-[11px] font-bold text-amber-600 mt-1.5';
            break;
        default:
            el.textContent = `همگام‌سازی خودکار غیرفعال است (بازه ذخیره: ${intervalFa} دقیقه).`;
            el.className = 'text-[11px] font-bold text-slate-400 mt-1.5';
    }
}

// ذخیره و اعمال فاصله زمانی ذخیره‌سازی خودکار از داخل کارت تنظیمات
async function saveAutoSyncIntervalFromSettings() {
    const inputEl = document.getElementById('autosync-interval-input');
    if (!inputEl) return false;

    const validation = validateAutoSyncIntervalInput(inputEl.value);
    if (!validation.valid) {
        inputEl.value = String(getAutoSyncIntervalMinutes());
        if (typeof showCustomAlert === 'function') {
            showCustomAlert('مقدار نامعتبر', validation.message);
        } else if (typeof showToast === 'function') {
            showToast(validation.message, 'error');
        }
        return false;
    }

    const newMinutes = validation.value;
    window.settings = window.settings || {};
    window.settings.autoSyncIntervalMinutes = newMinutes;
    await dbPutRecord('settings', { id: 'main', data: window.settings });

    syncAutoSyncInputsUI();

    if (window.settings.autoSyncEnabled) {
        // توقف زمان‌بندی قبلی و اعمال فوری زمان‌بندی جدید
        startAutoSyncSafetyInterval();
        await performAutoSync();
    } else {
        setAutoSyncStatus('disabled');
    }

    const minFa = typeof toPersianDigits === 'function' ? toPersianDigits(newMinutes) : newMinutes;
    if (typeof showToast === 'function') {
        showToast(`فاصله زمانی ذخیره‌سازی خودکار روی ${minFa} دقیقه تنظیم شد.`);
    }
    return true;
}

// دکمه‌ی روشن/خاموش کردن همگام‌سازی خودکار در تنظیمات
async function toggleAutoSync(checkboxEl) {
    if (checkboxEl.checked) {
        // پیش از فعال‌سازی، اگر کاربر عددی در فیلد فاصله زمانی تنظیمات وارد کرده، آن را اعتبارسنجی و ذخیره کن
        const settingsInput = document.getElementById('autosync-interval-input');
        if (settingsInput) {
            const validation = validateAutoSyncIntervalInput(settingsInput.value);
            if (!validation.valid) {
                checkboxEl.checked = false;
                settingsInput.value = String(getAutoSyncIntervalMinutes());
                if (typeof showCustomAlert === 'function') {
                    showCustomAlert('مقدار نامعتبر', validation.message);
                }
                return;
            }
            window.settings.autoSyncIntervalMinutes = validation.value;
        }

        if (!supportsAutoSync()) {
            showCustomAlert("عدم پشتیبانی محیط فعلی", "همگام‌سازی خودکار با فایل روی دیسک به قابلیت File System Access API نیاز دارد و در نسخه ویندوز یا مرورگرهای دسکتاپ Google Chrome / Microsoft Edge قابل استفاده است. در این محیط لطفاً از دکمه «پشتیبان‌گیری» استفاده کنید.");
            checkboxEl.checked = false;
            setAutoSyncStatus('unsupported');
            return;
        }

        const dirHandle = await ensureBackupFolder();
        if (!dirHandle) {
            // کاربر پوشه‌ای انتخاب نکرد (انصراف داد)
            checkboxEl.checked = false;
            return;
        }

        window.settings.autoSyncEnabled = true;
        await dbPutRecord('settings', { id: 'main', data: window.settings });
        syncAutoSyncInputsUI();
        closeAutoSyncStartupPopup();
        startAutoSyncSafetyInterval();
        autoSyncDirty = true;
        if (await performAutoSync()) showToast('همگام‌سازی خودکار فعال شد.');
    } else {
        window.settings.autoSyncEnabled = false;
        await dbPutRecord('settings', { id: 'main', data: window.settings });
        clearTimeout(autoSyncTimer);
        stopAutoSyncSafetyInterval();
        syncAutoSyncInputsUI();
        setAutoSyncStatus('disabled');
        showToast('همگام‌سازی خودکار غیرفعال شد.');
    }
}

// دکمه‌ی «فعال‌سازی مجدد» وقتی اجازه‌ی پوشه در یک نشست جدید منقضی شده یا پوشه‌ای انتخاب نشده است
async function reactivateAutoSync() {
    if (!supportsAutoSync()) {
        showCustomAlert("عدم پشتیبانی محیط فعلی", "همگام‌سازی خودکار با فایل روی دیسک فقط در نسخه ویندوز یا مرورگرهای دسکتاپ Google Chrome / Microsoft Edge پشتیبانی می‌شود.");
        return;
    }
    const dirHandle = await ensureBackupFolder();
    if (dirHandle === false) return;
    if (!dirHandle) {
        showToast('پوشه‌ای برای همگام‌سازی خودکار انتخاب نشد.', 'error');
        return;
    }
    autoSyncPermissionLost = false;
    autoSyncDirty = true;
    startAutoSyncSafetyInterval();
    await performAutoSync();
}

// ================= پنجره کوچک فعال‌سازی هنگام باز شدن برنامه (گوشه پایین سمت چپ) =================
function showAutoSyncStartupPopup() {
    const popup = document.getElementById('autosync-startup-popup');
    if (!popup) return;
    syncAutoSyncInputsUI();
    popup.classList.remove('hidden');
}

function closeAutoSyncStartupPopup() {
    const popup = document.getElementById('autosync-startup-popup');
    if (!popup) return;
    popup.classList.add('hidden');
}

// کلیک روی «فعال‌سازی» در پنجره کوچک شروع برنامه
async function activateAutoSyncFromPopup() {
    const inputEl = document.getElementById('autosync-popup-interval');
    const rawVal = inputEl ? inputEl.value : getAutoSyncIntervalMinutes();
    const validation = validateAutoSyncIntervalInput(rawVal);
    if (!validation.valid) {
        if (inputEl) inputEl.value = String(getAutoSyncIntervalMinutes());
        if (typeof showCustomAlert === 'function') {
            showCustomAlert('مقدار نامعتبر', validation.message);
        } else if (typeof showToast === 'function') {
            showToast(validation.message, 'error');
        }
        return false;
    }

    const minutes = validation.value;
    window.settings = window.settings || {};
    window.settings.autoSyncIntervalMinutes = minutes;
    await dbPutRecord('settings', { id: 'main', data: window.settings });
    syncAutoSyncInputsUI();

    if (!supportsAutoSync()) {
        window.settings.autoSyncEnabled = false;
        await dbPutRecord('settings', { id: 'main', data: window.settings });
        syncAutoSyncInputsUI();
        setAutoSyncStatus('unsupported');
        closeAutoSyncStartupPopup();
        if (typeof showCustomAlert === 'function') {
            showCustomAlert(
                'محدودیت محیط اجرا',
                'همگام‌سازی خودکار با فایل روی سیستم نیازمند File System Access API است و در نسخه ویندوز یا مرورگرهای دسکتاپ Chrome / Edge کار می‌کند. در این محیط اطلاعات شما به‌صورت خودکار در پایگاه داده داخلی ذخیره می‌شود و می‌توانید از دکمه «پشتیبان‌گیری» استفاده کنید.'
            );
        }
        return false;
    }

    const dirHandle = await ensureBackupFolder();
    if (dirHandle === false) return false;
    if (!dirHandle) {
        // اگر کاربر انتخاب پوشه را لغو کرد، بدون انتخاب صریح او قابلیت را فعال نکن
        window.settings.autoSyncEnabled = false;
        await dbPutRecord('settings', { id: 'main', data: window.settings });
        stopAutoSyncSafetyInterval();
        syncAutoSyncInputsUI();
        setAutoSyncStatus('no-folder');
        if (typeof showToast === 'function') {
            showToast('پوشه‌ای انتخاب نشد؛ ذخیره‌سازی خودکار فعال نگردید.', 'error');
        }
        return false;
    }

    window.settings.autoSyncEnabled = true;
    await dbPutRecord('settings', { id: 'main', data: window.settings });
    syncAutoSyncInputsUI();
    closeAutoSyncStartupPopup();
    startAutoSyncSafetyInterval();

    autoSyncDirty = true;
    if (!await performAutoSync()) return false;
    const minFa = typeof toPersianDigits === 'function' ? toPersianDigits(minutes) : minutes;
    if (typeof showToast === 'function') {
        showToast(`ذخیره‌سازی خودکار با فاصله زمانی ${minFa} دقیقه فعال شد.`);
    }

    return true;
}

// کلیک روی «فعلاً غیرفعال» در پنجره کوچک شروع برنامه
async function disableAutoSyncFromPopup() {
    const inputEl = document.getElementById('autosync-popup-interval');
    if (inputEl) {
        const validation = validateAutoSyncIntervalInput(inputEl.value);
        // اگر عدد معتبری در فیلد وارد شده بود، همان عدد را برای استفاده‌های بعدی حفظ کن
        if (validation.valid) {
            window.settings = window.settings || {};
            window.settings.autoSyncIntervalMinutes = validation.value;
        }
    }

    window.settings = window.settings || {};
    window.settings.autoSyncEnabled = false;
    await dbPutRecord('settings', { id: 'main', data: window.settings });

    clearTimeout(autoSyncTimer);
    stopAutoSyncSafetyInterval();
    syncAutoSyncInputsUI();
    setAutoSyncStatus('disabled');
    closeAutoSyncStartupPopup();

    if (typeof showToast === 'function') {
        showToast('ذخیره‌سازی خودکار در این نوبت غیرفعال ماند.');
    }
    return true;
}

// در زمان بارگذاری اولیه‌ی برنامه:
// مقدار فاصله زمانی ذخیره‌سازی خودکار را در رابط کاربری ست می‌کند و پنجره کوچک فعال‌سازی را در گوشه پایین-چپ نمایش می‌دهد.
// طبق خواسته کاربر، بدون انتخاب صریح کاربر در پنجره شروع برنامه (یا در تنظیمات)، زمان‌بندی خودکار را سرخود آغاز نمی‌کند.
function initAutoSyncOnStartup() {
    bindAutoSyncLifecycleHandlers();
    if (androidBackupAvailable()) {
        document.getElementById('android-backup-folder')?.classList.remove('hidden');
    }
    stopAutoSyncSafetyInterval();
    clearTimeout(autoSyncTimer);

    syncAutoSyncInputsUI();
    showAutoSyncStartupPopup();

    if (!window.settings || !window.settings.autoSyncEnabled) {
        setAutoSyncStatus('disabled');
        return;
    }

    if (androidBackupAvailable() || nativeBackupAvailable()) {
        invokeBackup('backup_folder').then(path => {
            showBackupPath(path);
            if (autoSyncIntervalId === null && window.settings.autoSyncEnabled) {
                setAutoSyncStatus(path ? 'ready' : 'no-folder');
            }
        }).catch(e => setAutoSyncStatus('error', String(e)));
        return;
    }

    // اگر در نشست قبلی فعال بوده، بررسی می‌کنیم آیا مجوز پوشه از قبل برقرار است یا نیاز به تأیید کلیک کاربر دارد
    getSavedBackupFolderHandle().then(async dirHandle => {
        if (!dirHandle) {
            setAutoSyncStatus('no-folder');
            return;
        }
        let hasAccess = false;
        try {
            hasAccess = (await dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted';
        } catch (e) {
            hasAccess = false;
        }
        if (hasAccess) {
            setAutoSyncStatus('ready');
        } else {
            autoSyncPermissionLost = true;
            setAutoSyncStatus('permission-needed');
        }
    });
}

// --- متن وضعیت بکاپ در پایین سایدبار ---
// هرگاه تغییری در اطلاعات ثبت شود، متن زرد رنگ هشدار نمایش داده می‌شود و هر ۱۰ دقیقه
// یک‌بار برای چند لحظه قرمز چشمک می‌زند. بعد از گرفتن بکاپ موفق، متن سبز رنگ ثابت
// جایگزین آن می‌شود. این ویژگی مکمل چشمک‌زدن آیکون بالای صفحه است (highlightBackupButton).
let backupStatusBlinkInterval = null;

function setSidebarBackupStatus(needsBackupFlag) {
    const el = document.getElementById('sidebar-backup-status');
    if (!el) return;

    if (needsBackupFlag) {
        stopBackupStatusBlink(); // ری‌ست تایمر چشمک‌زن قبلی برای شروع تازه شمارش ۱۰ دقیقه
        el.innerText = 'با توجه به تغییرات اطلاعات فایل پیشتیبان تهیه کنید';
        el.classList.remove('text-emerald-400');
        el.classList.add('text-amber-400');
        startBackupStatusBlink();
    } else {
        stopBackupStatusBlink();
        el.innerText = 'فعلا تغییری در اطلاعات رخ نداده';
        el.classList.remove('text-amber-400', 'text-rose-500');
        el.classList.add('text-emerald-400');
    }
}

// هر ۱۰ دقیقه یک‌بار، در صورت نیاز به بکاپ، متن هشدار برای مدت کوتاهی قرمز چشمک می‌زند
function startBackupStatusBlink() {
    if (backupStatusBlinkInterval) return; // تایمر از قبل فعال است
    backupStatusBlinkInterval = setInterval(() => {
        if (!needsBackup) { stopBackupStatusBlink(); return; }
        const el = document.getElementById('sidebar-backup-status');
        if (!el) return;
        el.classList.remove('text-amber-400');
        el.classList.add('text-rose-500');
        setTimeout(() => {
            if (!needsBackup) return; // اگر در همین حین بکاپ گرفته شد، دیگر رنگ را برنگردان
            const elAfter = document.getElementById('sidebar-backup-status');
            if (!elAfter) return;
            elAfter.classList.remove('text-rose-500');
            elAfter.classList.add('text-amber-400');
        }, 1200); // مدت چشمک قرمز: ۱.۲ ثانیه
    }, 10 * 60 * 1000); // هر ۱۰ دقیقه
}

function stopBackupStatusBlink() {
    if (backupStatusBlinkInterval) {
        clearInterval(backupStatusBlinkInterval);
        backupStatusBlinkInterval = null;
    }
}

// --- ROOT-CAUSE FIX: central audit-trail logger ---
// This function was called from ~15 call sites (inline quick-actions, the deactivation
// modal, and the full patient edit form) but was never defined anywhere in the file.
// Calling an undefined function throws a ReferenceError, which silently aborted every
// caller mid-execution — e.g. in handleDeactivateSubmit() this happened *after* the
// in-memory status was flipped to "غیرفعال" but *before* dbPutRecord(), closeDeactivateModal()
// and showToast() ran. That is exactly why the deactivation popup appeared to "hang":
// the save was never persisted and the modal never closed.
function logChange(patientId, fieldName, oldValue, newValue) {
    if (oldValue === newValue) return; // no actual change, nothing to log
    const recordedBy = (window.settings && window.settings.chiefDoctorName)
        || (window.staff && window.staff.doctors && window.staff.doctors[0])
        || "دکتر حسن‌پور";
    const auditPayload = {
        id: crypto.randomUUID(),
        // Real chronological sort key. `id` above is a random UUID, not time-ordered,
        // so sorting by it (as the audit-trail view used to) produced an effectively
        // random order rather than "newest first". This timestamp is what the
        // history tab now sorts on.
        timestamp: Date.now(),
        patientId: patientId,
        fieldName: fieldName,
        oldValue: (oldValue === undefined || oldValue === null || oldValue === '') ? '-' : oldValue,
        newValue: (newValue === undefined || newValue === null || newValue === '') ? '-' : newValue,
        date: getShamsiToday(),
        time: new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' }),
        recordedBy: recordedBy
    };
    window.auditLogs = window.auditLogs || [];
    window.auditLogs.unshift(auditPayload);
    dbPutRecord('auditLogs', auditPayload);
}

