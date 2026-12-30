// Manual update check only. Never navigate the clinic WebView to remote content.
(() => {
    const repo = 'EhspGithub/CRM-Nasim-Download';
    const check = document.getElementById('check-updates');
    const status = document.getElementById('update-status');
    const links = document.getElementById('update-links');
    const help = document.getElementById('update-help');
    const manualHelp = help.textContent;
    const current = document.getElementById('update-version').textContent;
    const android = !!window.NRAndroid || /Android/i.test(navigator.userAgent);

    function newer(version) {
        const installed = current.split('.').map(Number);
        const parts = version.split('.').map(Number);
        const index = parts.findIndex((n, i) => n !== installed[i]);
        return index !== -1 && parts[index] > installed[index];
    }

    const desktop = typeof window.__TAURI__?.core?.invoke === 'function';
    const mobile = typeof window.NRAndroid?.installUpdate === 'function';
    let busy = false;

    function finish(message) {
        busy = false;
        check.disabled = false;
        for (const button of links.querySelectorAll('button')) button.disabled = false;
        status.textContent = message;
    }

    if (mobile) {
        window.addEventListener('nasim-update', event => {
            if (!busy) return;
            const messages = {
                permission: 'برای ادامه، اجازهٔ نصب از نسیم رهایی را تأیید کنید و دوباره «نصب» را بزنید.',
                opened: 'در پنجرهٔ اندروید، به‌روزرسانی را تأیید کنید.',
                invalid: 'نسخه یا امضای فایل معتبر نیست. نصب متوقف شد.',
                failed: 'دریافت یا اجرای نصاب انجام نشد. اتصال و فضای خالی را بررسی کنید.'
            };
            finish(messages[event.detail] || messages.failed);
        });
    }

    async function install(version, kind, digest) {
        if (busy) return;
        if (typeof autoSyncInProgress !== 'undefined' && autoSyncInProgress) {
            status.textContent = 'پشتیبان‌گیری در جریان است. پس از پایان آن دوباره نصب را بزنید.';
            return;
        }
        busy = true;
        check.disabled = true;
        for (const button of links.querySelectorAll('button')) button.disabled = true;
        status.textContent = 'در حال دانلود و بررسی فایل نصب…';
        try {
            await flushDbWriteQueue();
            if (kind === 'apk') {
                window.NRAndroid.installUpdate(version, digest);
                return;
            }
            const started = await window.__TAURI__.core.invoke('install_update', { version, kind, digest });
            finish(started ? 'نصاب باز شد. مراحل نصب را در ویندوز تأیید کنید.' : 'نصب لغو شد.');
        } catch {
            finish('دریافت، بررسی یا اجرای نصاب ممکن نشد. دوباره بررسی کنید یا از دانلود دستی استفاده کنید.');
        }
    }

    function installer(release, name, label) {
        const url = 'https://github.com/' + repo + '/releases/download/' + release.tag_name + '/' + name;
        const asset = release.assets.find(a => a.name === name && a.browser_download_url === url && a.size > 0);
        if (!asset) return;
        const kind = name.split('.').pop();
        if ((kind === 'apk' ? mobile : desktop) && /^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'rounded-xl bg-teal-brand text-white font-bold px-4 py-3 text-sm disabled:opacity-50';
            button.textContent = kind === 'apk' ? 'نصب به‌روزرسانی' : 'نصب به‌روزرسانی (' + kind.toUpperCase() + ')';
            button.onclick = () => install(release.tag_name.slice(1), kind, asset.digest);
            links.append(button);
        }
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
        if (busy) return;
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
            if (links.querySelector('button')) {
                status.textContent = 'نسخهٔ ' + version + ' آمادهٔ نصب است.';
                help.textContent = 'ابتدا از اطلاعات پشتیبان بگیرید و تغییرات باز را ذخیره کنید. ' + (desktop
                    ? 'همان نوع نصاب قبلی (EXE یا MSI) را انتخاب کنید. پس از تأیید، برنامه برای نصب بسته می‌شود.'
                    : 'در صورت درخواست اندروید، مجوز نصب از این برنامه را تأیید کنید. نسخهٔ قبلی را حذف نکنید.');
                help.classList.remove('hidden');
                return;
            }
            help.textContent = manualHelp;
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
