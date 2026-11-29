// Safe GitHub REST API release pusher (fast-forward only, never force-pushes).
// Reads GITHUB_TOKEN (or GH_TOKEN) from environment variables — never hardcodes credentials.
// Usage:
//   GITHUB_REPO=EhspGithub/CRM GITHUB_BRANCH=main node scripts/push-github.mjs [--tag] [--message "..."]

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const REPO = process.env.GITHUB_REPO || 'EhspGithub/CRM';
const BRANCH = process.env.GITHUB_BRANCH || 'main';

const args = process.argv.slice(2);
const CREATE_TAG = args.includes('--tag');
const msgIdx = args.indexOf('--message');
const COMMIT_MSG = msgIdx >= 0 && args[msgIdx + 1]
    ? args[msgIdx + 1]
    : `chore(release): v${pkg.version}`;

if (!TOKEN) {
    console.error('ERROR: GITHUB_TOKEN environment variable is not set.');
    process.exit(1);
}

const IGNORED_DIRS = new Set([
    '.git',
    'node_modules',
    'dist',
    'dist-android',
    'dist-windows',
    'dist-standalone',
    'test-results',
    'playwright-report',
    '.gradle',
    'build',
    '.kotlin',
    '.idea',
    'target',
    'gen',
]);

const IGNORED_PREFIXES = [
    'public/assets/aistudio/',
    'src-tauri/target/',
    'src-tauri/gen/',
    'android/.gradle/',
    'android/build/',
    'android/app/build/',
];

const IGNORED_FILE_PATTERNS = [
    /^\.env($|\.(?!example$))/,
    /\.jks$/i,
    /\.keystore$/i,
    /^keystore\.properties$/i,
    /^local\.properties$/i,
    /^\.DS_Store$/,
    /\.iml$/i,
    /^NasimRahayi-v[\w.-]+\.html$/i,
    /^bun\.lock$/,
];

const SECRET_PATTERNS = [
    { name: 'GitHub PAT', re: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,})\b/ },
    { name: 'Private Key Block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: 'Google API Key', re: /\bAIza[0-9A-Za-z\-_]{35}\b/ },
    { name: 'OpenAI/Secret Key', re: /\bsk-[A-Za-z0-9]{20,}\b/ },
    { name: 'Supabase Service Role', re: /service_role\s*[:=]\s*['"][A-Za-z0-9._-]{20,}['"]/i },
];

const TEXT_EXTS = new Set([
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.html', '.css', '.md',
    '.yml', '.yaml', '.toml', '.rs', '.java', '.kt', '.kts', '.xml', '.sh',
    '.properties', '.txt', '.gitignore', '.example',
]);

function walkFiles(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        const rel = relative(ROOT, abs).replace(/\\/g, '/');
        if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue;
            if (IGNORED_PREFIXES.some(p => (rel + '/').startsWith(p))) continue;
            walkFiles(abs, out);
        } else if (entry.isFile()) {
            if (IGNORED_PREFIXES.some(p => rel.startsWith(p))) continue;
            if (IGNORED_FILE_PATTERNS.some(re => re.test(entry.name) || re.test(rel))) continue;
            out.push({ abs, rel });
        }
    }
    return out;
}

function gitBlobSha(buf) {
    const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
    return createHash('sha1').update(header).update(buf).digest('hex');
}

function scanSecrets(files) {
    const hits = [];
    for (const { abs, rel } of files) {
        const ext = rel.includes('.') ? '.' + rel.split('.').pop().toLowerCase() : '';
        if (!TEXT_EXTS.has(ext) && !rel.endsWith('Dockerfile') && !rel.startsWith('.')) continue;
        const text = readFileSync(abs, 'utf8');
        for (const { name, re } of SECRET_PATTERNS) {
            if (re.test(text)) hits.push({ rel, name });
        }
    }
    return hits;
}

async function gh(path, options = {}) {
    const url = `https://api.github.com${path}`;
    const res = await fetch(url, {
        ...options,
        headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${TOKEN}`,
            'X-GitHub-Api-Version': '2022-11-28',
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {}),
        },
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
        const msg = typeof data === 'object' && data?.message ? data.message : text;
        throw new Error(`GitHub API ${res.status} on ${path}: ${msg}`);
    }
    return data;
}

async function main() {
    const files = walkFiles(ROOT).sort((a, b) => a.rel.localeCompare(b.rel));
    const secretHits = scanSecrets(files);
    if (secretHits.length > 0) {
        console.error('SECURITY ABORT — potential secrets detected:', secretHits);
        process.exit(2);
    }

    const refData = await gh(`/repos/${REPO}/git/ref/heads/${BRANCH}`);
    const parentCommitSha = refData.object.sha;
    const parentCommit = await gh(`/repos/${REPO}/git/commits/${parentCommitSha}`);
    const baseTreeSha = parentCommit.tree.sha;
    const baseTree = await gh(`/repos/${REPO}/git/trees/${baseTreeSha}?recursive=1`);

    const remoteShas = new Map();
    for (const item of baseTree.tree || []) {
        if (item.type === 'blob') remoteShas.set(item.path, item.sha);
    }

    const treeEntries = [];
    let uploaded = 0;
    for (const { abs, rel } of files) {
        const buf = readFileSync(abs);
        const sha = gitBlobSha(buf);
        const st = statSync(abs);
        const isExec = rel.endsWith('.sh') || Boolean(st.mode & 0o111 && !rel.includes('.'));
        const mode = isExec ? '100755' : '100644';

        if (remoteShas.get(rel) === sha) {
            treeEntries.push({ path: rel, mode, type: 'blob', sha });
        } else {
            const blob = await gh(`/repos/${REPO}/git/blobs`, {
                method: 'POST',
                body: JSON.stringify({
                    content: buf.toString('base64'),
                    encoding: 'base64',
                }),
            });
            treeEntries.push({ path: rel, mode, type: 'blob', sha: blob.sha });
            uploaded++;
        }
    }

    // Build full tree from scratch (without base_tree) so deleted files are also removed cleanly.
    const newTree = await gh(`/repos/${REPO}/git/trees`, {
        method: 'POST',
        body: JSON.stringify({ tree: treeEntries }),
    });

    if (newTree.sha === baseTreeSha) {
        console.log(JSON.stringify({
            status: 'no_changes',
            repo: REPO,
            branch: BRANCH,
            commitSha: parentCommitSha,
            commitUrl: `https://github.com/${REPO}/commit/${parentCommitSha}`,
            fileCount: files.length,
            uploadedBlobs: 0,
        }, null, 2));
        return;
    }

    const commit = await gh(`/repos/${REPO}/git/commits`, {
        method: 'POST',
        body: JSON.stringify({
            message: COMMIT_MSG,
            tree: newTree.sha,
            parents: [parentCommitSha],
        }),
    });

    await gh(`/repos/${REPO}/git/refs/heads/${BRANCH}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha: commit.sha, force: false }),
    });

    let tagResult = null;
    if (CREATE_TAG) {
        const tagName = `v${pkg.version}`;
        try {
            await gh(`/repos/${REPO}/git/refs`, {
                method: 'POST',
                body: JSON.stringify({
                    ref: `refs/tags/${tagName}`,
                    sha: commit.sha,
                }),
            });
            tagResult = { tag: tagName, created: true };
        } catch (err) {
            tagResult = { tag: tagName, created: false, note: err.message };
        }
    }

    // Wait briefly so GitHub Actions registers the workflow runs
    await new Promise(r => setTimeout(r, 3000));
    const runsData = await gh(`/repos/${REPO}/actions/runs?per_page=5`);
    const runs = (runsData.workflow_runs || []).slice(0, 5).map(r => ({
        id: r.id,
        name: r.name,
        event: r.event,
        status: r.status,
        conclusion: r.conclusion,
        head_sha: r.head_sha,
        html_url: r.html_url,
    }));

    console.log(JSON.stringify({
        status: 'pushed',
        repo: REPO,
        branch: BRANCH,
        commitSha: commit.sha,
        commitUrl: `https://github.com/${REPO}/commit/${commit.sha}`,
        fileCount: files.length,
        uploadedBlobs: uploaded,
        tag: tagResult,
        actionsRuns: runs,
    }, null, 2));
}

main().catch(err => {
    console.error(err.message);
    process.exit(1);
});
