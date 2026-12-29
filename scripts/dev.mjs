// Development server: builds dist/, serves it on http://localhost:5173 and rebuilds when src/ changes
// (reload the page to see the change). Usage: npm run dev   (PORT=8080 npm run dev for another port)
import { createReadStream, existsSync, statSync, watch } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { build, DIST, SRC } from './build.mjs';

const STANDALONE = resolve(DIST, '..', 'dist-standalone');
const PORT = Number(process.env.PORT) || 5173;
const TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.json': 'application/json',
};

build();
let timer;
watch(SRC, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
        try { build(); } catch (err) { console.error(`Build failed: ${err.message}`); }
    }, 100);
});

createServer((req, res) => {
    let path;
    try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
    catch { res.writeHead(400).end(); return; }
    let file = normalize(join(DIST, path));
    if (file !== DIST && !file.startsWith(DIST + sep)) { res.writeHead(403).end(); return; }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file) && /^\/NasimRahayi-v[\w.-]+\.html$/.test(path)) {
        const standaloneFile = normalize(join(STANDALONE, path));
        if (standaloneFile.startsWith(STANDALONE) && existsSync(standaloneFile)) {
            file = standaloneFile;
        }
    }
    if (!existsSync(file)) { res.writeHead(404).end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    createReadStream(file).on('error', () => res.destroy()).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`Dev server: http://localhost:${PORT}`));
