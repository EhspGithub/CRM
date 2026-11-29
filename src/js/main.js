(async function () {
    const splashMsg = document.getElementById('nr-splash-msg');
    try {
        window.NRStore = await window.NRIDB.open();
    } catch (err) {
        console.error(err);
        if (splashMsg) {
            splashMsg.className = 'text-xs text-rose-300 font-bold max-w-md text-center leading-relaxed';
            splashMsg.textContent = 'باز کردن پایگاه داده ناموفق بود: ' + (err && err.message ? err.message : err);
        }
        return;
    }
    const dbLabel = document.getElementById('sidebar-db-engine');
    if (dbLabel) {
        dbLabel.textContent = window.NR_DB_ENGINE === 'sqlite'
            ? 'ذخیره‌سازی: SQLite محلی (سریع و آفلاین)'
            : 'ذخیره‌سازی: IndexedDB مرورگر روی همین دستگاه';
    }
    await window.__nrBoot();
    const splash = document.getElementById('nr-splash');
    if (splash) splash.remove();
})();
