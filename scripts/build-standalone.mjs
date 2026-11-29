// Builds a completely self-contained, offline single-file HTML version of the app into
// dist-standalone/NasimRahayi-v<version>.html (all CSS, fonts, icons and JS inlined).
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { build, DIST, ROOT } from './build.mjs';

export const STANDALONE_DIR = join(ROOT, 'dist-standalone');

const MIME_MAP = {
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject'
};

function toDataUri(filePath) {
    const mime = MIME_MAP[extname(filePath).toLowerCase()] || 'application/octet-stream';
    return `data:${mime};base64,${readFileSync(filePath).toString('base64')}`;
}

function inlineCssUrls(css, cssFilePath) {
    const cssDir = dirname(cssFilePath);
    return css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (match, _quote, rawUrl) => {
        const trimmed = rawUrl.trim();
        if (/^(data:|https?:|\/\/)/i.test(trimmed)) return match;
        const cleanRel = trimmed.split(/[?#]/)[0];
        const absPath = resolve(cssDir, cleanRel);
        if (!existsSync(absPath)) {
            throw new Error(`Missing CSS asset: ${absPath} (referenced from ${cssFilePath})`);
        }
        return `url("${toDataUri(absPath)}")`;
    });
}

export function buildStandalone({ quiet = false } = {}) {
    build({ quiet: true });

    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const version = pkg.version;
    let html = readFileSync(join(DIST, 'index.html'), 'utf8');

    // 1. Inline favicon
    html = html.replace(/<link\b[^>]*rel="icon"[^>]*href="([^"]+)"[^>]*>/g, (match, href) => {
        const abs = resolve(DIST, href);
        return match.replace(href, () => toDataUri(abs));
    });

    // 2. Inline stylesheets + all referenced webfonts as base64 data URIs
    html = html.replace(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g, (_match, href) => {
        const abs = resolve(DIST, href);
        const css = inlineCssUrls(readFileSync(abs, 'utf8'), abs);
        return `<style>/* ${href} */\n${css}\n</style>`;
    });

    // 3. Inline all classic scripts (safely escaping any literal </script sequence)
    let scriptCount = 0;
    html = html.replace(/<script\b[^>]*src="([^"]+)"[^>]*><\/script>/g, (_match, src) => {
        const abs = resolve(DIST, src);
        const js = readFileSync(abs, 'utf8').replace(/<\/script/gi, '<\\/script');
        scriptCount++;
        return `<script>/* ${src} */\n${js}\n</script>`;
    });

    // 4. Verify complete self-containment and valid JS syntax
    if (/<script\b[^>]*\bsrc=/i.test(html)) {
        throw new Error('Standalone HTML still contains an external <script src=...>');
    }
    if (/<link\b[^>]*\brel="stylesheet"/i.test(html)) {
        throw new Error('Standalone HTML still contains an external stylesheet <link>');
    }
    const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    inlineScripts.forEach((m, idx) => new Script(m[1], { filename: `standalone-script-${idx}.js` }));

    rmSync(STANDALONE_DIR, { recursive: true, force: true });
    mkdirSync(STANDALONE_DIR, { recursive: true });
    const outFile = join(STANDALONE_DIR, `NasimRahayi-v${version}.html`);
    writeFileSync(outFile, html, 'utf8');

    const sizeKB = Math.round(statSync(outFile).size / 1024);
    if (!quiet) {
        console.log(`Built ${outFile} (${sizeKB} KB, ${scriptCount} inlined scripts)`);
    }
    return { outFile, version, sizeKB, scriptCount };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        buildStandalone();
    } catch (err) {
        console.error(`Standalone build failed: ${err.message}`);
        process.exit(1);
    }
}
