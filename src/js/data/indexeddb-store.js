// نسیم رهایی — لایه ذخیره‌سازی یکپارچه (SQLite بومی در ویندوز و اندروید + IndexedDB در مرورگر/HTML مستقل)
// همان رابط window.NRStore که بقیه برنامه استفاده می‌کند: getAll / put / putAll / replaceAll / delete / clear / counts
(function () {
    const DB_NAME = 'nasim-rahayi-crm';
    const DB_VERSION = 1;
    const SQLITE_STORES = [
        'patients', 'visits', 'contactLogs', 'insuranceHistory', 'auditLogs', 'backupHistory',
        'patientReviews', 'mergeConflictLog', 'opiumMembers', 'opiumPlans', 'opiumDeliveries',
        'opiumPeriods', 'settings', 'staff'
    ];
    const HANDLE_STORE = 'appHandles';
    const STORE_NAMES = SQLITE_STORES.concat([HANDLE_STORE]);

    function checkStore(name) {
        if (!STORE_NAMES.includes(name)) throw new Error('Unknown store: ' + name);
    }

    function serializeRecord(rec) {
        if (!rec || typeof rec !== 'object') throw new Error('رکورد نامعتبر است.');
        const id = rec.id === undefined || rec.id === null ? '' : String(rec.id);
        if (!id) throw new Error('شناسه رکورد (id) الزامی است.');
        const updatedAt = typeof rec._updatedAt === 'number' && isFinite(rec._updatedAt)
            ? Math.floor(rec._updatedAt)
            : 0;
        return { id, data: JSON.stringify(rec), updatedAt };
    }

    function openIdbRaw() {
        return new Promise((resolve, reject) => {
            if (!window.indexedDB) return reject(new Error('این مرورگر از IndexedDB پشتیبانی نمی‌کند.'));
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                STORE_NAMES.forEach(name => {
                    if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
                });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('باز کردن IndexedDB ناموفق بود.'));
            req.onblocked = () => reject(new Error('پایگاه داده توسط تب دیگری قفل شده است؛ سایر تب‌های برنامه را ببندید.'));
        });
    }

    class IdbStore {
        constructor(db) {
            this.db = db;
            this.engine = 'indexeddb';
        }

        _write(names, fn) {
            return new Promise((resolve, reject) => {
                let tx;
                try {
                    names.forEach(checkStore);
                    tx = this.db.transaction(names, 'readwrite');
                } catch (e) { return reject(e); }
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error || new Error('تراکنش IndexedDB لغو شد.'));
                try { fn(tx); } catch (e) {
                    try { tx.abort(); } catch (_) { /* already finished */ }
                    reject(e);
                }
            });
        }

        getAll(name) {
            return new Promise((resolve, reject) => {
                try {
                    checkStore(name);
                    const req = this.db.transaction(name, 'readonly').objectStore(name).getAll();
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                } catch (e) { reject(e); }
            });
        }

        put(name, record) {
            return this._write([name], tx => { tx.objectStore(name).put(record); });
        }

        putAll(name, records) {
            return this._write([name], tx => {
                const store = tx.objectStore(name);
                store.clear();
                (records || []).forEach(r => store.put(r));
            });
        }

        replaceAll(map) {
            const names = Object.keys(map || {});
            return this._write(names, tx => {
                names.forEach(n => {
                    const store = tx.objectStore(n);
                    store.clear();
                    (map[n] || []).forEach(r => store.put(r));
                });
            });
        }

        delete(name, id) {
            return this._write([name], tx => { tx.objectStore(name).delete(id); });
        }

        clear(name) { return this.putAll(name, []); }

        counts() {
            return Promise.all(STORE_NAMES.map(n => new Promise((resolve, reject) => {
                const req = this.db.transaction(n, 'readonly').objectStore(n).count();
                req.onsuccess = () => resolve([n, req.result]);
                req.onerror = () => reject(req.error);
            }))).then(pairs => Object.fromEntries(pairs));
        }
    }

    // Store کمکی برای نگهداری FileSystemDirectoryHandle (فقط مرورگر/WebView2؛ قابل JSON شدن در SQLite نیست)
    async function tryOpenHandleStore() {
        try {
            if (!window.indexedDB) return null;
            return new IdbStore(await openIdbRaw());
        } catch (_) {
            return null;
        }
    }

    // --- Windows (Tauri 2 + rusqlite WAL) ---
    class TauriSqliteStore {
        constructor(invoke, handleStore, info) {
            this.invoke = invoke;
            this.handleStore = handleStore;
            this.engine = 'sqlite';
            this.path = info && info.path ? info.path : '';
        }

        getMeta(key) { return this.invoke('db_get_meta', { key: String(key) }); }
        setMeta(key, value) { return this.invoke('db_set_meta', { key: String(key), value: String(value) }); }

        async getAll(name) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.getAll(name) : [];
            const raw = await this.invoke('db_get_all', { store: name });
            return raw ? JSON.parse(raw) : [];
        }

        async put(name, record) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.put(name, record) : undefined;
            const s = serializeRecord(record);
            return this.invoke('db_put', { store: name, id: s.id, data: s.data, updatedAt: s.updatedAt });
        }

        async putAll(name, records) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.putAll(name, records) : undefined;
            const packed = (records || []).map(serializeRecord);
            return this.invoke('db_put_all', { store: name, records: packed });
        }

        async replaceAll(map) {
            const entries = [];
            const handleRecords = map && Object.prototype.hasOwnProperty.call(map, HANDLE_STORE) ? map[HANDLE_STORE] : null;
            Object.keys(map || {}).forEach(name => {
                checkStore(name);
                if (name === HANDLE_STORE) return;
                entries.push({ store: name, records: (map[name] || []).map(serializeRecord) });
            });
            if (entries.length) await this.invoke('db_replace_all', { entries });
            if (handleRecords && this.handleStore) await this.handleStore.putAll(HANDLE_STORE, handleRecords);
        }

        async delete(name, id) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.delete(name, id) : undefined;
            return this.invoke('db_delete', { store: name, id: String(id) });
        }

        async clear(name) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.clear(name) : undefined;
            return this.invoke('db_clear', { store: name });
        }

        async counts() {
            const c = await this.invoke('db_counts');
            c[HANDLE_STORE] = this.handleStore ? (await this.handleStore.getAll(HANDLE_STORE)).length : 0;
            return c;
        }
    }

    // --- Android (WebView JavascriptInterface + SQLiteOpenHelper WAL) ---
    class AndroidSqliteStore {
        constructor(bridge, handleStore, info) {
            this.bridge = bridge;
            this.handleStore = handleStore;
            this.engine = 'sqlite';
            this.path = info && info.path ? info.path : '';
        }

        _call(fn) {
            return Promise.resolve().then(() => {
                const raw = fn();
                const parsed = JSON.parse(raw);
                if (!parsed || !parsed.ok) throw new Error((parsed && parsed.error) || 'خطا در پایگاه داده SQLite');
                return parsed.data;
            });
        }

        getMeta(key) { return this._call(() => this.bridge.dbGetMeta(String(key))); }
        setMeta(key, value) { return this._call(() => this.bridge.dbSetMeta(String(key), String(value))); }

        async getAll(name) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.getAll(name) : [];
            const raw = await this._call(() => this.bridge.dbGetAll(name));
            return raw ? JSON.parse(raw) : [];
        }

        async put(name, record) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.put(name, record) : undefined;
            const s = serializeRecord(record);
            return this._call(() => this.bridge.dbPut(name, s.id, s.data, s.updatedAt));
        }

        async putAll(name, records) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.putAll(name, records) : undefined;
            const packed = JSON.stringify((records || []).map(serializeRecord));
            return this._call(() => this.bridge.dbPutAll(name, packed));
        }

        async replaceAll(map) {
            const payload = {};
            let hasSqlite = false;
            const handleRecords = map && Object.prototype.hasOwnProperty.call(map, HANDLE_STORE) ? map[HANDLE_STORE] : null;
            Object.keys(map || {}).forEach(name => {
                checkStore(name);
                if (name === HANDLE_STORE) return;
                payload[name] = (map[name] || []).map(serializeRecord);
                hasSqlite = true;
            });
            if (hasSqlite) await this._call(() => this.bridge.dbReplaceAll(JSON.stringify(payload)));
            if (handleRecords && this.handleStore) await this.handleStore.putAll(HANDLE_STORE, handleRecords);
        }

        async delete(name, id) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.delete(name, id) : undefined;
            return this._call(() => this.bridge.dbDelete(name, String(id)));
        }

        async clear(name) {
            checkStore(name);
            if (name === HANDLE_STORE) return this.handleStore ? this.handleStore.clear(name) : undefined;
            return this._call(() => this.bridge.dbClear(name));
        }

        async counts() {
            const c = await this._call(() => this.bridge.dbCounts());
            c[HANDLE_STORE] = this.handleStore ? (await this.handleStore.getAll(HANDLE_STORE)).length : 0;
            return c;
        }
    }

    // انتقال یک‌باره و خودکار داده‌های قدیمی IndexedDB به SQLite هنگام ارتقا از نسخه ۲.۰.۰
    async function migrateLegacyIdbToSqlite(sqliteStore, legacyIdb) {
        try {
            const migrated = await sqliteStore.getMeta('idb_migrated');
            if (migrated === '1') return;

            const currentCounts = await sqliteStore.counts();
            // فقط وجود داده واقعی بیمار/ویزیت/اپیوم را نشانه پر بودن SQLite بدان (نه صرفاً settings پیش‌فرض)
            const dataStores = ['patients', 'visits', 'contactLogs', 'opiumMembers', 'opiumDeliveries'];
            const sqliteHasRealData = dataStores.some(s => (currentCounts[s] || 0) > 0);
            if (sqliteHasRealData) {
                await sqliteStore.setMeta('idb_migrated', '1');
                return;
            }

            if (!legacyIdb) return;

            const map = {};
            let totalLegacy = 0;
            for (const s of SQLITE_STORES) {
                const rows = await legacyIdb.getAll(s);
                if (Array.isArray(rows) && rows.length) {
                    const validRows = rows
                        .filter(r => r && typeof r === 'object')
                        .map((r, idx) => {
                            if (r.id === undefined || r.id === null || String(r.id) === '') {
                                const fallbackId = (s === 'settings' || s === 'staff')
                                    ? 'main'
                                    : `legacy_${s}_${idx}_${Date.now()}`;
                                return Object.assign({}, r, { id: fallbackId });
                            }
                            return r;
                        });
                    if (validRows.length) {
                        map[s] = validRows;
                        totalLegacy += validRows.length;
                    }
                }
            }

            if (totalLegacy > 0) {
                await sqliteStore.replaceAll(map);
            }
            await sqliteStore.setMeta('idb_migrated', '1');
        } catch (err) {
            console.error('[DB] Legacy IndexedDB to SQLite migration failed (will retry on next launch):', err);
        }
    }

    window.NRIDB = {
        async open() {
            const tauriInvoke = (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function')
                ? window.__TAURI__.core.invoke.bind(window.__TAURI__.core)
                : (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function')
                    ? window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__)
                    : null;
            const androidBridge = window.NRAndroid && typeof window.NRAndroid.dbGetAll === 'function'
                ? window.NRAndroid
                : null;

            if (tauriInvoke) {
                try {
                    window.NR_NATIVE = true;
                    window.NR_DB_ENGINE = 'sqlite';
                    const info = await tauriInvoke('db_info');
                    const handleStore = await tryOpenHandleStore();
                    const store = new TauriSqliteStore(tauriInvoke, handleStore, info);
                    await migrateLegacyIdbToSqlite(store, handleStore);
                    return store;
                } catch (err) {
                    console.warn('[DB] Tauri SQLite bridge error, falling back to IndexedDB:', err);
                }
            }

            if (androidBridge) {
                try {
                    window.NR_NATIVE = true;
                    window.NR_DB_ENGINE = 'sqlite';
                    const parsedInfo = JSON.parse(androidBridge.dbInfo());
                    if (!parsedInfo || !parsedInfo.ok) {
                        throw new Error((parsedInfo && parsedInfo.error) || 'باز کردن پایگاه داده SQLite ناموفق بود.');
                    }
                    const handleStore = await tryOpenHandleStore();
                    const store = new AndroidSqliteStore(androidBridge, handleStore, parsedInfo.data);
                    await migrateLegacyIdbToSqlite(store, handleStore);
                    return store;
                } catch (err) {
                    console.warn('[DB] Android SQLite bridge error, falling back to IndexedDB:', err);
                }
            }

            window.NR_DB_ENGINE = 'indexeddb';
            const db = await openIdbRaw();
            // اگر مرورگر اجازه دهد، ذخیره‌سازی را «ماندگار» می‌کند تا هنگام کمبود فضا پاک نشود
            try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (_) { /* optional */ }
            return new IdbStore(db);
        }
    };
})();
