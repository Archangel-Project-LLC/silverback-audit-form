/* Silverback client agreement: read, tick, sign, PDF, send.
   Standalone page. It shares nothing with the audit form's script.js. */

const CONFIG = {
    // Draft switch. While true, nothing is sent and the page says it is a draft.
    // To go live on 1 January 2027: set to false once the business address and /cancel page are in.
    draft: false,
    version: '2.3',
    effective: '1 January 2027',
    // Zapier catch hook (workflow "SPC Sign-up: agreement signed") that emails the signed
    // agreement to the client and to Tom. Empty = test mode, nothing is sent.
    hookUrl: 'https://hooks.zapier.com/hooks/catch/11053045/CVzEYVsD9kWLQNF1D/',
    // Where the client goes to pay once their signed copy has been sent, by programme.
    // The programme comes from the page address: agreement.html?to=lite, ?to=cfs, or nothing for Core.
    payUrls: {
        core: 'https://www.team-silverback.com/get-started',
        lite: 'https://www.team-silverback.com/get-started-1',
        cfs: 'https://www.team-silverback.com/get-started-cfs'
    },
    programmeNames: { core: 'Core', lite: 'Lite', cfs: 'CFS' }
};

// Prices shown in "Your Plan at a Glance" in the agreement. Keep in step with each programme's Stripe pricing table.
const PLANS = {
    core: { monthly: 197, quarterly: 547 },
    lite: { monthly: 97 },
    cfs: { monthly: 140, quarterly: 397 }
};

const SIGNUP_KEY = 'spc-signup';
// Which programme this copy of the page is for. Anything unrecognised is treated as Core.
const PROGRAMME = (() => {
    const asked = (new URLSearchParams(location.search).get('to') || 'core').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(CONFIG.payUrls, asked) ? asked : 'core';
})();
const PAY_URL = CONFIG.payUrls[PROGRAMME];
// The Lite agreement carries one extra clause, so its copies are labelled as Lite wording.
const VERSION = CONFIG.version + (PROGRAMME === 'lite' ? ' Lite' : '');
// True when this page is shown inside a frame on the website (agreement.html?embed=1).
const EMBEDDED = new URLSearchParams(location.search).get('embed') === '1' && window.top !== window.self;
const FORWARD_MS = 0;   // no added wait: leave for payment as soon as the signed copy has been sent

const el = id => document.getElementById(id);
let unlocked = false;
let submitting = false;
let lastRecord = null;
let sendAttempts = 0;
let pdfObjectUrl = '';

/* ---------- Signature pad ---------- */

const pad = {
    canvas: null,
    ctx: null,
    strokes: [],      // each stroke: array of {x, y} as fractions of the box
    current: null,

    init(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.resize();
        canvas.addEventListener('pointerdown', e => this.down(e));
        canvas.addEventListener('pointermove', e => this.move(e));
        ['pointerup', 'pointercancel', 'pointerleave'].forEach(t =>
            canvas.addEventListener(t, e => this.up(e)));
        let lastWidth = canvas.clientWidth;
        window.addEventListener('resize', () => {
            // Phones fire resize when the keyboard opens; only redraw if the width changed.
            if (canvas.clientWidth !== lastWidth) {
                lastWidth = canvas.clientWidth;
                this.resize();
            }
        });
    },

    resize() {
        const dpr = window.devicePixelRatio || 1;
        const w = this.canvas.clientWidth || 300;
        const h = this.canvas.clientHeight || 170;
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        this.redraw(this.ctx, this.canvas.width, this.canvas.height, 2.2 * dpr);
    },

    point(e) {
        const r = this.canvas.getBoundingClientRect();
        return {
            x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
            y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))
        };
    },

    down(e) {
        if (el('signBlock').disabled) return;
        e.preventDefault();
        try { this.canvas.setPointerCapture(e.pointerId); } catch (err) {}
        this.current = [this.point(e)];
        this.strokes.push(this.current);
    },

    move(e) {
        if (!this.current) return;
        e.preventDefault();
        this.current.push(this.point(e));
        this.redraw(this.ctx, this.canvas.width, this.canvas.height,
            2.2 * (window.devicePixelRatio || 1));
    },

    up(e) {
        if (!this.current) return;
        this.current = null;
        refreshAccept();
    },

    clear() {
        this.strokes = [];
        this.current = null;
        this.redraw(this.ctx, this.canvas.width, this.canvas.height, 2);
        refreshAccept();
    },

    redraw(ctx, w, h, lineWidth) {
        ctx.clearRect(0, 0, w, h);
        ctx.lineWidth = lineWidth;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#111827';
        ctx.fillStyle = '#111827';
        this.strokes.forEach(stroke => {
            if (stroke.length === 1) {
                ctx.beginPath();
                ctx.arc(stroke[0].x * w, stroke[0].y * h, lineWidth / 2, 0, Math.PI * 2);
                ctx.fill();
                return;
            }
            ctx.beginPath();
            ctx.moveTo(stroke[0].x * w, stroke[0].y * h);
            for (let i = 1; i < stroke.length; i++) {
                ctx.lineTo(stroke[i].x * w, stroke[i].y * h);
            }
            ctx.stroke();
        });
    },

    /* A dot or a tap is not a signature: require some real drawn length. */
    hasInk() {
        let length = 0;
        this.strokes.forEach(stroke => {
            for (let i = 1; i < stroke.length; i++) {
                length += Math.hypot(stroke[i].x - stroke[i - 1].x, stroke[i].y - stroke[i - 1].y);
            }
        });
        return length > 0.35;
    },

    /* White-backed PNG at a fixed size, so the PDF looks the same from any device. */
    toPng() {
        const out = document.createElement('canvas');
        const ratio = (this.canvas.clientHeight || 170) / (this.canvas.clientWidth || 300);
        out.width = 900;
        out.height = Math.round(900 * ratio);
        const ctx = out.getContext('2d');
        this.redraw(ctx, out.width, out.height, 4);
        // redraw clears to transparent, so paint white underneath
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.globalCompositeOperation = 'source-over';
        return { dataUrl: out.toDataURL('image/png'), ratio: out.height / out.width };
    }
};

/* ---------- Unlock once the agreement has been read to the end ---------- */

function unlock() {
    if (unlocked) return;
    unlocked = true;
    const block = el('signBlock');
    block.disabled = false;
    block.classList.remove('locked');
    el('scrollHint').textContent = 'Thanks. Complete the section below and sign.';
    refreshAccept();
}

function watchScroll() {
    const box = el('agreementText');
    const check = () => {
        // A box that has not been drawn yet measures zero. That is not "read to the end".
        if (box.clientHeight < 50 || box.scrollHeight < 50) return;
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 24) unlock();
    };
    box.addEventListener('scroll', check, { passive: true });
    window.addEventListener('load', check);
    if (window.ResizeObserver) new ResizeObserver(check).observe(box);
    check();
}

/* ---------- Form state ---------- */

function validEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());
}

function formProblem() {
    if (!unlocked) return 'Read to the end of the agreement first.';
    if (el('fullName').value.trim().length < 3) return 'Enter your full name.';
    if (!validEmail(el('email').value)) return 'Enter a valid email address.';
    if (!el('tickAgree').checked) return 'Tick the box to agree to the terms.';
    if (!el('startNow').checked && !el('startLater').checked) return 'Choose when you would like to start.';
    if (!pad.hasInk()) return 'Draw your signature in the box.';
    return '';
}

function refreshAccept() {
    el('acceptBtn').disabled = submitting || formProblem() !== '';
    if (!formProblem()) showError('');
}

function showError(message) {
    const box = el('formError');
    box.textContent = message;
    box.hidden = !message;
}

/* ---------- Record ---------- */

async function sha256Hex(text) {
    try {
        const bytes = new TextEncoder().encode(text);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (err) {
        return 'unavailable';
    }
}

const IP_SOURCES = [
    ['https://www.cloudflare.com/cdn-cgi/trace', async res => ((await res.text()).match(/^ip=(.+)$/m) || [])[1]],
    ['https://1.1.1.1/cdn-cgi/trace', async res => ((await res.text()).match(/^ip=(.+)$/m) || [])[1]],
    ['https://icanhazip.com/', async res => await res.text()],
    ['https://api.ipify.org?format=json', async res => (await res.json()).ip]
];
let ipLookup = null;

function looksLikeIp(value) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(value) || (/^[0-9a-fA-F:.]{3,45}$/.test(value) && value.includes(':'));
}

async function askIpSource(url, read) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) return '';
        const ip = String(await read(res) || '').trim();
        return looksLikeIp(ip) ? ip : '';
    } catch (err) {
        return '';
    } finally {
        clearTimeout(timer);
    }
}

// Resolves with the first address any service returns, or '' once they have all failed.
function startIpLookup() {
    if (!ipLookup) {
        ipLookup = new Promise(resolve => {
            let pending = IP_SOURCES.length;
            IP_SOURCES.forEach(([url, read]) => {
                askIpSource(url, read).then(ip => {
                    pending--;
                    if (ip) resolve(ip);
                    else if (pending === 0) resolve('');
                });
            });
        });
    }
    return ipLookup;
}

// Called at signing. The lookup has normally finished while the agreement was being read.
async function lookupIp() {
    const wait = ms => new Promise(resolve => setTimeout(() => resolve(''), ms));
    let ip = await Promise.race([startIpLookup(), wait(4000)]);
    if (!ip) {
        ipLookup = null;
        ip = await Promise.race([startIpLookup(), wait(5000)]);
    }
    return ip || 'unavailable';
}

/* ---------- Device ---------- */

// A plain description of the device. Phones report a frozen system version in their
// browser string, so the system version is left out unless the browser states it reliably.
async function describeDevice() {
    const ua = navigator.userAgent;
    const pick = re => (ua.match(re) || [])[1] || '';
    let device = 'Unknown device';
    let system = '';
    if (/iPhone/.test(ua)) device = 'iPhone';
    else if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) device = 'iPad';
    else if (/Android/.test(ua)) device = /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
    else if (/Windows/.test(ua)) device = 'Windows computer';
    else if (/Macintosh/.test(ua)) device = 'Mac';
    else if (/CrOS/.test(ua)) device = 'Chromebook';
    else if (/Linux/.test(ua)) device = 'Linux computer';

    try {
        if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
            const info = await navigator.userAgentData.getHighEntropyValues(['model', 'platformVersion']);
            if (info.model) device = `${device} (${info.model})`;
            if (info.platform === 'Android' && info.platformVersion) system = `Android ${info.platformVersion.split('.')[0]}`;
        }
    } catch (err) {}

    let browser = 'unknown browser';
    const named = [
        ['Edge', /Edg(?:A|iOS)?\/(\d+)/], ['Opera', /OPR\/(\d+)/], ['Samsung Internet', /SamsungBrowser\/(\d+)/],
        ['Chrome', /CriOS\/(\d+)/], ['Firefox', /FxiOS\/(\d+)/], ['Firefox', /Firefox\/(\d+)/],
        ['Chrome', /Chrome\/(\d+)/], ['Safari', /Version\/(\d+(?:\.\d+)?).*Safari/]
    ];
    for (const [name, re] of named) {
        const version = pick(re);
        if (version) { browser = `${name} ${version}`; break; }
    }

    let zone = '';
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (err) {}
    const details = [`screen ${screen.width} x ${screen.height}`];
    if (zone) details.push(`time zone ${zone}`);
    return [device, system, browser].filter(Boolean).join(', ') + ` (${details.join(', ')})`;
}

function agreementPlainText() {
    return el('agreementText').innerText.replace(/\s+/g, ' ').trim();
}

/* What the client read, in order. The Key Points box sits inside the agreement; its contents are read as part of it. */
function documentNodes() {
    const out = [];
    Array.from(el('agreementText').children).forEach(node => {
        if (node.id === 'keyBox') out.push(...Array.from(node.children));
        else out.push(node);
    });
    return out;
}

function makeRef(date) {
    const stamp = date.toISOString().slice(0, 10).replace(/-/g, '');
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let tail = '';
    const random = new Uint8Array(4);
    crypto.getRandomValues(random);
    random.forEach(n => { tail += letters[n % letters.length]; });
    return `SPC-${stamp}-${tail}`;
}

/* ---------- PDF ---------- */

/* The built-in PDF fonts only cover basic Latin, so swap typographic marks for plain ones. */
function pdfSafe(text) {
    return text
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/\s*[\u2013\u2014]\s*/g, ' - ')
        .replace(/\u2026/g, '...')
        .replace(/\u00A0/g, ' ')
        .replace(/[^\x09\x0A\x20-\x7E\u00A1-\u00FF]/g, '');
}

/* Turn an element into runs of {text, bold}, keeping <strong> emphasis. */
function runsOf(node, bold, out) {
    node.childNodes.forEach(child => {
        if (child.nodeType === Node.TEXT_NODE) {
            if (child.textContent) out.push({ text: child.textContent, bold: bold });
        } else if (child.nodeType === Node.ELEMENT_NODE) {
            const isBold = bold || /^(STRONG|B)$/.test(child.tagName);
            runsOf(child, isBold, out);
        }
    });
    return out;
}

/* The agreement exactly as shown on this page, as plain data: headings, paragraphs and
   list items with their bold parts. The workflow that emails the signed copy builds the
   PDF from this, and only after checking it matches the approved text. */
function agreementBlocks() {
    const tidy = runs => {
        const out = [];
        runs.forEach(run => {
            const last = out[out.length - 1];
            if (last && last.b === (run.bold ? 1 : 0)) last.t += run.text;
            else out.push({ t: run.text, b: run.bold ? 1 : 0 });
        });
        return out;
    };
    const blocks = [];
    documentNodes().forEach(node => {
        if (node.classList.contains('end-marker')) return;
        if (node.tagName === 'H4') {
            blocks.push({ k: node.classList.contains('major') ? 'H' : 'h', t: node.textContent });
        } else if (node.tagName === 'P') {
            blocks.push({ k: 'p', r: tidy(runsOf(node, false, [])) });
        } else if (node.tagName === 'UL') {
            blocks.push({ k: 'ul', i: Array.from(node.children).map(li => tidy(runsOf(li, false, []))) });
        }
    });
    return blocks;
}

function buildPdf(record, signature) {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const left = 18, right = 18, top = 20, bottom = 20;
    const width = pageW - left - right;
    let y = top;

    const need = space => {
        if (y + space > pageH - bottom) {
            doc.addPage();
            y = top;
        }
    };

    const plain = (text, size, bold, gapAfter, indent) => {
        doc.setFont('helvetica', bold ? 'bold' : 'normal');
        doc.setFontSize(size);
        const lineH = size * 0.3528 * 1.38;
        const lines = doc.splitTextToSize(pdfSafe(text), width - (indent || 0));
        lines.forEach(line => {
            need(lineH);
            doc.text(line, left + (indent || 0), y + lineH * 0.78);
            y += lineH;
        });
        y += gapAfter || 0;
    };

    /* Word-wrap mixed bold and normal runs. */
    const rich = (runs, size, gapAfter, indent, bullet) => {
        const lineH = size * 0.3528 * 1.38;
        const x0 = left + (indent || 0);
        const maxW = width - (indent || 0);
        const words = [];
        runs.forEach(run => {
            pdfSafe(run.text).split(/(\s+)/).forEach(piece => {
                if (piece === '') return;
                words.push({ text: /^\s+$/.test(piece) ? ' ' : piece, bold: run.bold });
            });
        });
        doc.setFontSize(size);
        const measure = w => {
            doc.setFont('helvetica', w.bold ? 'bold' : 'normal');
            return doc.getTextWidth(w.text);
        };
        let line = [], lineW = 0, first = true;
        const flush = () => {
            while (line.length && line[line.length - 1].text === ' ') line.pop();
            if (!line.length) return;
            need(lineH);
            if (first && bullet) {
                doc.setFont('helvetica', 'normal');
                doc.text('-', x0 - 4, y + lineH * 0.78);
            }
            // Draw each same-weight stretch as one string so spacing stays even.
            const segments = [];
            line.forEach(w => {
                const last = segments[segments.length - 1];
                if (last && last.bold === w.bold) last.text += w.text;
                else segments.push({ text: w.text, bold: w.bold });
            });
            let x = x0;
            segments.forEach(seg => {
                doc.setFont('helvetica', seg.bold ? 'bold' : 'normal');
                doc.text(seg.text, x, y + lineH * 0.78);
                x += doc.getTextWidth(seg.text);
            });
            y += lineH;
            first = false;
            line = [];
            lineW = 0;
        };
        words.forEach(w => {
            if (w.text === ' ' && !line.length) return;
            const wW = measure(w);
            if (lineW + wW > maxW && w.text !== ' ') flush();
            if (w.text === ' ' && !line.length) return;
            line.push(w);
            lineW += wW;
        });
        flush();
        y += gapAfter || 0;
    };

    // Header
    plain('Silverback Performance Coaching LLC', 16, true, 1);
    plain('Client Agreement', 13, true, 1);
    plain(`Version ${record.version}, effective from ${record.effective}`, 10, false, 2);
    plain(`Client: ${record.fullName} (${record.email})`, 10, false, 0);
    plain(`Reference: ${record.clientRef}`, 10, false, 5);

    // Body, straight from what the client read on screen
    documentNodes().forEach(node => {
        if (node.classList.contains('end-marker')) return;
        if (node.tagName === 'H4') {
            const major = node.classList.contains('major');
            y += major ? 4 : 2;
            need(14);
            plain(node.textContent, major ? 13 : 11, true, 1.5);
        } else if (node.tagName === 'P') {
            rich(runsOf(node, false, []), 10, 2.4);
        } else if (node.tagName === 'UL') {
            Array.from(node.children).forEach(li => rich(runsOf(li, false, []), 10, 1.2, 6, true));
            y += 1.4;
        }
    });

    // Acceptance block, kept together on one page
    const sigW = 70;
    const sigH = sigW * signature.ratio;
    doc.addPage();
    y = top;
    plain('Acceptance', 13, true, 3);
    plain('The Client ticked the box and chose when to start:', 10, false, 2);
    plain(`[x] ${record.tickAgreeText}`, 10, false, 2, 2);
    plain(`Start choice: ${record.startChoiceText}`, 10, false, 5, 2);
    plain('Signature', 10, true, 1);
    need(sigH + 4);
    doc.addImage(signature.dataUrl, 'PNG', left, y, sigW, sigH);
    doc.setDrawColor(150);
    doc.rect(left, y, sigW, sigH);
    y += sigH + 4;
    plain(`Signed electronically by ${record.fullName} (${record.email})`, 10, true, 1);
    plain(`Date and time: ${record.acceptedAtLondon} (UK time); ${record.acceptedAtUtc} (UTC)`, 10, false, 1);
    plain(`IP address: ${record.ip}`, 10, false, 1);
    plain(`Device: ${record.device}`, 10, false, 1);
    plain(`Agreement version: ${record.version}`, 10, false, 1);
    plain(`Programme: ${record.programme}`, 10, false, 1);
    plain(`Agreement text fingerprint (SHA-256): ${record.textHash}`, 9, false, 1);
    plain(`Reference: ${record.clientRef}`, 10, false, 4);
    plain('This record was created at the moment of acceptance, in accordance with Section 23 (Electronic Signatures).', 9, false, 0);

    // Footers
    const pages = doc.getNumberOfPages();
    for (let p = 1; p <= pages; p++) {
        doc.setPage(p);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(110);
        doc.text(pdfSafe(`Silverback Client Agreement v${record.version} | ${record.fullName} | ${record.clientRef}`), left, pageH - 10);
        doc.text(`Page ${p} of ${pages}`, pageW - right, pageH - 10, { align: 'right' });
        doc.setTextColor(0);
    }

    // One render only, so the copy the client downloads is byte-for-byte the copy that is filed.
    const dataUri = doc.output('datauristring');
    const base64 = dataUri.slice(dataUri.indexOf('base64,') + 7);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return {
        base64: base64,
        blob: new Blob([bytes], { type: 'application/pdf' }),
        pages: pages
    };
}

/* ---------- Send ---------- */

async function sendRecord(record) {
    if (CONFIG.draft || !CONFIG.hookUrl) return { ok: true, testMode: true };
    // No custom headers: keeps this a simple request that Zapier's hooks accept from a browser.
    const res = await fetch(CONFIG.hookUrl, { method: 'POST', body: JSON.stringify(record) });
    if (!res.ok) throw new Error('Hook returned ' + res.status);
    return { ok: true, testMode: false };
}

// Leaves for the payment page. Uses the top window so it still works if this page is
// shown inside a frame on the website.
function goToPayment() {
    // Setting href is the one way a framed page may move the whole window to another site.
    try {
        window.top.location.href = PAY_URL;
    } catch (err) {
        window.location.href = PAY_URL;
    }
}

function showDone(record, pdf, result) {
    el('signView').hidden = true;
    el('doneView').hidden = false;
    window.scrollTo({ top: 0 });
    if (EMBEDDED) {
        try { window.parent.postMessage({ type: 'spc-agreement-done' }, '*'); } catch (err) {}
    }
    el('doneLine').textContent = `Thanks, ${record.firstName}. Your agreement is signed.`;

    const sent = !!(result && result.ok && !result.testMode);
    const testMode = !!(result && result.testMode);
    const failed = !sent && !testMode;
    const givenUp = failed && sendAttempts >= 2;
    const canPay = !!PAY_URL;

    // The emailed PDF is the client's copy. The download is only for tests and failed sends.
    const download = el('downloadPdf');
    if (!pdfObjectUrl) pdfObjectUrl = URL.createObjectURL(pdf.blob);
    download.href = pdfObjectUrl;
    download.download = record.pdfFileName;
    download.hidden = sent || (failed && !givenUp);

    // Payment waits until the signed copy has been sent, or sending has been given up on.
    const next = el('continueBtn');
    next.href = PAY_URL || '#';
    next.hidden = !canPay || (failed && !givenUp);

    const emailLine = el('doneEmailLine');
    el('retryBox').hidden = !failed;
    if (sent) {
        emailLine.textContent = `A copy is on its way to ${record.email}. ` +
            (canPay ? 'Taking you to payment now.' : 'Tom will send your payment link.');
        if (canPay) setTimeout(goToPayment, FORWARD_MS);
    } else if (testMode) {
        emailLine.textContent = 'Test mode: nothing has been sent. Download your copy to check it.';
    } else {
        emailLine.textContent = '';
        el('retryText').textContent = !givenUp
            ? 'Your signature is saved on this page but could not be sent. Check your connection and try again.'
            : 'Still not sending. Download your copy and send it to Tom on WhatsApp' +
              (canPay ? ', then continue to payment.' : '.');
    }
}

async function trySend(record, pdf) {
    sendAttempts++;
    let result = null;
    try {
        result = await sendRecord(record);
    } catch (err) {
        result = null;
    }
    showDone(record, pdf, result);
}

async function onSubmit(event) {
    event.preventDefault();
    if (submitting) return;
    const problem = formProblem();
    if (problem) {
        showError(problem);
        return;
    }
    submitting = true;
    const btn = el('acceptBtn');
    btn.disabled = true;
    btn.textContent = 'Signing...';

    try {
        const now = new Date();
        const fullName = el('fullName').value.trim().replace(/\s+/g, ' ');
        const parts = fullName.split(' ');
        const firstName = parts[0];
        const surname = parts.slice(1).join(' ');
        const [ip, textHash, device] = await Promise.all([lookupIp(), sha256Hex(agreementPlainText()), describeDevice()]);
        const signature = pad.toPng();
        const day = now.toISOString().slice(0, 10);

        const record = {
            type: 'agreement',
            clientRef: makeRef(now),
            fullName: fullName,
            firstName: firstName,
            surname: surname,
            email: el('email').value.trim().toLowerCase(),
            acceptedAtUtc: now.toISOString(),
            acceptedAtLondon: now.toLocaleString('en-GB', {
                timeZone: 'Europe/London', day: 'numeric', month: 'long', year: 'numeric',
                hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
            }),
            version: VERSION,
            programme: CONFIG.programmeNames[PROGRAMME],
            effective: CONFIG.effective,
            tickAgreeText: el('tickAgreeText').textContent.trim(),
            startChoiceText: el(el('startNow').checked ? 'startNowText' : 'startLaterText').textContent.trim(),
            startEarly: el('startNow').checked,
            ip: ip,
            device: device,
            userAgent: navigator.userAgent,
            textHash: textHash,
            page: location.origin + location.pathname
        };
        record.pdfFileName = `Agreement v${VERSION} - ${[surname, firstName].filter(Boolean).join(' ')} - ${day}.pdf`;

        const pdf = buildPdf(record, signature);
        record.pdfPages = pdf.pages;
        record.signaturePng = signature.dataUrl;
        record.agreementBlocks = JSON.stringify(agreementBlocks());
        record.pdfBase64 = pdf.base64;
        lastRecord = { record: record, pdf: pdf };

        try {
            localStorage.setItem(SIGNUP_KEY, JSON.stringify({
                clientRef: record.clientRef, fullName: fullName, email: record.email, signedAt: record.acceptedAtUtc
            }));
        } catch (err) {}

        await trySend(record, pdf);
    } catch (err) {
        submitting = false;
        btn.textContent = 'Accept Agreement';
        refreshAccept();
        showError('Something went wrong creating your signed copy. Please try again.');
        if (window.console) console.error(err);
    }
}

/* ---------- Your Plan at a Glance ---------- */

function fillKeyInfo() {
    const plan = PLANS[PROGRAMME];
    const lines = [['Monthly plan:', ` £${plan.monthly} every month, 3-month minimum. The least you’ll pay in total is £${plan.monthly * 3}.`]];
    if (plan.quarterly) {
        lines.push(['Quarterly plan:', ` £${plan.quarterly} every 3 months (£${(plan.quarterly / 3).toFixed(2)} a month), 3-month minimum. The least you’ll pay in total is £${plan.quarterly}.`]);
    }
    lines.forEach(([name, text]) => {
        const li = document.createElement('li');
        const strong = document.createElement('strong');
        strong.textContent = name;
        li.append(strong, text);
        el('planList').appendChild(li);
    });
    el('renewLine').textContent = 'after your first 3 months, your plan renews automatically on the same basis as your current payment plan' +
        (plan.quarterly ? ', monthly or quarterly,' : '') + ' and your card is charged until you end it.';
}

/* ---------- Start ---------- */

document.addEventListener('DOMContentLoaded', () => {
    // Wording that belongs to another programme is taken out before anything reads the text,
    // so the page, the fingerprint and the signed PDF all show exactly what this client agreed to.
    document.querySelectorAll('[data-only]').forEach(node => {
        if (node.getAttribute('data-only') !== PROGRAMME) node.remove();
    });
    fillKeyInfo();
    el('draftNote').hidden = !CONFIG.draft;
    el('verLabel').textContent = VERSION;
    el('effLabel').textContent = CONFIG.effective;
    if (EMBEDDED) {
        document.documentElement.classList.add('embed');
        // Tell the website how tall this page is, so the frame fits it with no inner scrollbar.
        const report = () => {
            try {
                window.parent.postMessage({ type: 'spc-agreement-height', height: document.documentElement.scrollHeight }, '*');
            } catch (err) {}
        };
        if (window.ResizeObserver) new ResizeObserver(report).observe(document.body);
        window.addEventListener('load', report);
        report();
    }
    pad.init(el('sigPad'));
    startIpLookup();
    watchScroll();

    ['fullName', 'email'].forEach(id => el(id).addEventListener('input', refreshAccept));
    el('tickAgree').addEventListener('change', refreshAccept);
    ['startNow', 'startLater'].forEach(id => el(id).addEventListener('change', refreshAccept));
    el('sigClear').addEventListener('click', () => pad.clear());
    el('agreementForm').addEventListener('submit', onSubmit);
    el('retryBtn').addEventListener('click', async () => {
        if (!lastRecord) return;
        el('retryBtn').disabled = true;
        await trySend(lastRecord.record, lastRecord.pdf);
        el('retryBtn').disabled = false;
    });
    refreshAccept();
});
