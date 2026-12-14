/**
 * Khalifah task report generator (Cloud Run job).
 *
 * Two inputs (INPUT_GCS_PATH):
 *  - a manifest (.json, version 2) from Khalifah's daily task reports:
 *      kind "daily":    parts [{id, html, output}]  -> render each HTML page to its own PDF
 *      kind "download": parts [{id, pdf, group}]    -> join the PDFs into one PDF (format "pdf"),
 *                                                      or one PDF per group in a ZIP (format "zip")
 *    and report every part, progress, the end or the failure to CALLBACK_URL as {run_id, event, ...}.
 *  - a single HTML page (.html, the old export): rendered to OUTPUT_GCS_PATH, callback {user_id, file_path}.
 *
 * Photos (gs://) are read inside Google and shrunk before Chrome sees them, so a page with many photos does
 * not run out of memory. Any failure is reported and ends the job with exit code 1 (never a silent 0).
 * If the container itself is killed (out of memory), Khalifah's watchdog fails the run after 20 minutes.
 */
const puppeteer = require('puppeteer');
const { Storage } = require('@google-cloud/storage');
const axios = require('axios');
const sharp = require('sharp');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const storage = new Storage({ keyFilename: '/app/secrets/firebase-adminsdk.json' });
const BUCKET = process.env.GOOGLE_CLOUD_STORAGE_BUCKET;
const PHOTO_MAX_PX = parseInt(process.env.PHOTO_MAX_PX || '1000', 10);
const PHOTO_QUALITY = parseInt(process.env.PHOTO_QUALITY || '70', 10);
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-'));

let tenant = process.env.TENANT || null;
let runId = process.env.RUN_ID || null;

// ------------------------------------------------------------------ helpers

function log(message) {
    console.log(`[run ${runId || '-'}] ${message}`);
}

async function download(gcsPath) {
    const [buffer] = await storage.bucket(BUCKET).file(gcsPath).download();
    return buffer;
}

async function upload(localFile, gcsPath, contentType) {
    await storage.bucket(BUCKET).upload(localFile, { destination: gcsPath, resumable: false, metadata: { contentType } });
    return fs.statSync(localFile).size;
}

/** Tells Khalifah; tried 3 times. Never throws. */
async function callback(body) {
    const url = process.env.CALLBACK_URL;
    if (!url) return;
    const headers = {
        'X-Internal-Secret': process.env.INTERNAL_SECRET,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
    };
    if (tenant) headers['X-Tenant'] = tenant;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            await axios.post(url, body, { headers, timeout: 20000 });
            return;
        } catch (err) {
            console.error(`callback ${body.event || 'legacy'} attempt ${attempt} failed: ${err.response?.status || err.message}`);
            await new Promise(r => setTimeout(r, 3000 * attempt));
        }
    }
}

/** A Chrome page that loads gs:// photos from the bucket, shrunk. */
async function newPage(browser) {
    const page = await browser.newPage();
    page.setDefaultTimeout(300000);
    await page.setRequestInterception(true);
    page.on('request', async (request) => {
        const url = request.url();
        if (url.startsWith('gs://')) {
            try {
                const parts = url.replace('gs://', '').split('/');
                const bucket = parts.shift();
                const [original] = await storage.bucket(bucket).file(decodeURIComponent(parts.join('/'))).download();
                const body = await sharp(original, { failOn: 'none' }).rotate()
                    .resize({ width: PHOTO_MAX_PX, height: PHOTO_MAX_PX, fit: 'inside', withoutEnlargement: true })
                    .jpeg({ quality: PHOTO_QUALITY }).toBuffer();
                request.respond({ status: 200, contentType: 'image/jpeg', body });
            } catch (err) {
                console.error(`photo not loaded: ${err.message}`);
                request.abort();
            }
        } else {
            request.continue();
        }
    });
    return page;
}

async function renderHtml(browser, html, pdfFile) {
    const page = await newPage(browser);
    try {
        await page.setContent(html, { waitUntil: ['domcontentloaded'], timeout: 300000 });
        await page.evaluate(async () => {
            await Promise.all(Array.from(document.images).map(img => img.complete ? null
                : new Promise(resolve => { img.onload = resolve; img.onerror = resolve; })));
        });
        await page.pdf({ path: pdfFile, format: 'A4', printBackground: true, timeout: 300000 });
    } finally {
        await page.close();
    }
}

/** Joins PDFs with qpdf (file based, low memory), in batches so the command line stays short. */
function joinPdfs(files, output) {
    if (files.length === 1) {
        fs.copyFileSync(files[0], output);
        return;
    }
    let current = files;
    let round = 0;
    while (current.length > 1) {
        const next = [];
        for (let i = 0; i < current.length; i += 100) {
            const batch = current.slice(i, i + 100);
            const out = current.length <= 100 ? output : path.join(WORK, `join-${round}-${i}.pdf`);
            execFileSync('qpdf', ['--empty', '--pages', ...batch, '--', out]);
            next.push(out);
        }
        current = next;
        round++;
    }
}

function launchBrowser() {
    return puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
}

// ------------------------------------------------------------------ manifest kinds

/** One PDF per part; a part that fails is reported and the others go on. */
async function runDaily(manifest) {
    const browser = await launchBrowser();
    let done = 0;
    try {
        for (const part of manifest.parts) {
            const pdfFile = path.join(WORK, `part-${part.id}.pdf`);
            try {
                const html = (await download(part.html)).toString();
                await renderHtml(browser, html, pdfFile);
                const size = await upload(pdfFile, part.output, 'application/pdf');
                fs.unlinkSync(pdfFile);
                await callback({ run_id: runId, event: 'part', part_id: part.id, ok: true, file_size: size });
            } catch (err) {
                console.error(`part ${part.id} failed: ${err.message}`);
                await callback({ run_id: runId, event: 'part', part_id: part.id, ok: false, error: String(err.message).slice(0, 300) });
            }
            done++;
            log(`${done}/${manifest.parts.length}`);
        }
    } finally {
        await browser.close();
    }
}

/** Joins finished PDFs: one PDF, or a ZIP with one PDF per group (employee). Returns the output size. */
async function runDownload(manifest) {
    const files = [];
    let done = 0;
    for (const part of manifest.parts) {
        const file = path.join(WORK, `in-${part.id}.pdf`);
        fs.writeFileSync(file, await download(part.pdf));
        files.push({ file, group: part.group });
        done++;
        if (done % 20 === 0 || done === manifest.parts.length) {
            await callback({ run_id: runId, event: 'progress', done, total: manifest.parts.length });
        }
    }

    const output = path.join(WORK, manifest.format === 'zip' ? 'out.zip' : 'out.pdf');
    if (manifest.format === 'zip') {
        const groups = new Map();
        for (const { file, group } of files) {
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(file);
        }
        const dir = path.join(WORK, 'zip');
        fs.mkdirSync(dir);
        const used = new Set();
        for (const [group, groupFiles] of groups) {
            const base = (group || 'karyawan.pdf').replace(/[\\/]/g, '-');
            let name = base;
            for (let n = 2; used.has(name.toLowerCase()); n++) name = base.replace(/\.pdf$/i, '') + ` (${n}).pdf`;
            used.add(name.toLowerCase());
            joinPdfs(groupFiles, path.join(dir, name));
        }
        execFileSync('zip', ['-q', '-j', output, ...fs.readdirSync(dir).map(f => path.join(dir, f))]);
    } else {
        joinPdfs(files.map(f => f.file), output);
    }

    return upload(output, manifest.output, manifest.format === 'zip' ? 'application/zip' : 'application/pdf');
}

// ------------------------------------------------------------------ the old single-page export

async function runLegacy(htmlPath) {
    const browser = await launchBrowser();
    try {
        const pdfFile = path.join(WORK, 'report.pdf');
        await renderHtml(browser, (await download(htmlPath)).toString(), pdfFile);
        await upload(pdfFile, process.env.OUTPUT_GCS_PATH, 'application/pdf');
    } finally {
        await browser.close();
    }
    await callback({ user_id: process.env.USER_ID, file_path: process.env.OUTPUT_GCS_PATH, status: 'success' });
}

// ------------------------------------------------------------------ main

async function main() {
    const input = process.env.INPUT_GCS_PATH;
    if (!input) throw new Error('INPUT_GCS_PATH missing');

    if (!input.endsWith('.json')) {
        log(`single page ${input}`);
        await runLegacy(input);
        return;
    }

    const manifest = JSON.parse((await download(input)).toString());
    runId = String(manifest.run_id || runId);
    tenant = manifest.tenant || tenant;
    log(`${manifest.kind}, ${manifest.parts.length} parts`);
    if (manifest.kind === 'daily') {
        await runDaily(manifest);
        await callback({ run_id: runId, event: 'done' });
    } else if (manifest.kind === 'download') {
        const size = await runDownload(manifest);
        await callback({ run_id: runId, event: 'done', output_size: size });
    } else {
        throw new Error(`unknown manifest kind ${manifest.kind}`);
    }
    log('done');
}

main()
    .then(() => process.exit(0))
    .catch(async (err) => {
        console.error('FAILED:', err);
        if (runId) await callback({ run_id: runId, event: 'failed', error: String(err.message || err).slice(0, 300) });
        process.exit(1);
    });
