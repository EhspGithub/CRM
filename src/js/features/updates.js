// Manual update check only. Never navigate the clinic WebView to remote content.
(() => {
    const repo = 'EhspGithub/CRM-Nasim-Download';
    const check = document.getElementById('check-updates');
    const status = document.getElementById('update-status');
    const links = document.getElementById('update-links');
    const help = document.getElementById('update-help');
    const current = document.getElementById('update-version').textContent;
    const android = !!window.NRAndroid || /Android/i.test(navigator.userAgent);

    function newer(version) {
        const installed = current.split('.').map(Number);
        const parts = version.split('.').map(Number);
        const index = parts.findIndex((n, i) => n !== installed[i]);
        return index !== -1 && parts[index] > installed[index];
    }

    function installer(release, name, label) {
        const url = 'https://github.com/' + repo + '/releases/download/' + release.tag_name + '/' + name;
        if (!release.assets.some(a => a.name === name && a.browser_download_url === url && a.size > 0)) return;
        const link = document.createElement('a');
        link.href = url;
        link.rel = 'noopener noreferrer';
        if (!window.NRAndroid) link.target = '_blank';
        link.className = 'rounded-xl bg-teal-50 text-teal-brand font-bold px-4 py-3 text-sm';
        link.textContent = label;
        if (window.__TAURI__) {
            link.onclick = async event => {
                event.preventDefault();
                try {
                    await window.__TAURI__.core.invoke('open_installer', { url });
                } catch {
                    status.textContent = 'مرورگر باز نشد. نشانی لینک دانلود را کپی و در مرورگر باز کنید.';
                }
            };
        }
        links.append(link);
    }

    check.onclick = async () => {
        check.disabled = true;
        links.replaceChildren();
        help.classList.add('hidden');
        status.textContent = 'در حال بررسی نسخه‌های منتشرشده…';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch('https://api.github.com/repos/' + repo + '/releases/latest', {
                signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store'
            });
            if (response.status === 404) {
                status.textContent = 'هنوز نسخهٔ عمومی برای دانلود پیدا نشد.';
                return;
            }
            if (!response.ok) throw new Error('Release unavailable');
            const release = await response.json();
            if (release.draft || release.prerelease || !/^v\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(release.tag_name)) {
                status.textContent = 'نسخهٔ پایدار معتبری پیدا نشد.';
                return;
            }
            const version = release.tag_name.slice(1);
            if (!newer(version)) {
                status.textContent = 'برنامه به‌روز است.';
                return;
            }
            const base = 'NasimRahayi-Windows-v' + version;
            if (!android) {
                installer(release, base + '-Setup.exe', 'دانلود نصاب ویندوز (EXE)');
                installer(release, base + '.msi', 'دانلود نصاب ویندوز (MSI)');
            }
            if (!window.__TAURI__) installer(release, 'NasimRahayi-Android-v' + version + '.apk', 'دانلود اندروید (APK)');
            status.textContent = 'نسخهٔ ' + version + (links.childElementCount
                ? ' آمادهٔ دانلود است.' : ' منتشر شده، اما فایل نصبی مناسب هنوز در دسترس نیست.');
            help.classList.toggle('hidden', !links.childElementCount);
        } catch {
            status.textContent = 'بررسی انجام نشد. اتصال به اینترنت و دسترسی به گیت‌هاب را بررسی و دوباره تلاش کنید.';
        } finally {
            clearTimeout(timer);
            check.disabled = false;
        }
    };
})();
