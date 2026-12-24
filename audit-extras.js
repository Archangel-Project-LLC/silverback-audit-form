/*
 * Audit form extras: starting photos inside the form, a PDF of every answer,
 * and delivery of both to Zapier. The answers still go to the responses sheet
 * exactly as before; this file only adds to that.
 */
(function () {
    'use strict';

    const CONFIG = {
        // Zapier hook that emails the PDF and photos. Empty = test mode: nothing is sent
        // and the finished screen offers the PDF as a download instead.
        hookUrl: '',
        photosRequired: true,
        // What a client may pick: JPG or PNG only, and no bigger than this before shrinking.
        // (Phones hand over HEIC shots as JPG when a page asks for JPG, so those still work.)
        // A normal phone photo is 2 to 6 MB and a full-resolution 48 MP JPG about 7 to 10 MB,
        // so 10 MB lets real photos through and refuses anything unusually large.
        maxFileBytes: 10 * 1024 * 1024,
        // Photo sent as its own attachment: long edge in pixels, JPEG quality, size ceiling.
        full: { edge: 1600, quality: 0.82, maxBytes: 400 * 1024 },
        // Smaller copy placed inside the PDF.
        small: { edge: 900, quality: 0.72 },
        // Zapier accepted 3 MB and refused 6 MB in testing (and a refusal still looks like
        // success to the browser), so the whole upload is kept well under 3 MB.
        maxPayloadChars: 2600000
    };

    const SLOTS = [
        { key: 'front', label: 'Front' },
        { key: 'side', label: 'Side' },
        { key: 'back', label: 'Back' }
    ];

    const photos = {};      // slot -> { full, small, w, h }
    let lastPayload = null; // kept so a failed upload can be retried without rebuilding
    let lastPdf = null;

    /* ---------- Saved photos (so a half-finished audit keeps them) ---------- */

    function openDb() {
        return new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) { reject(new Error('no indexedDB')); return; }
            const req = indexedDB.open('spc-audit', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('photos');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function dbRun(mode, work) {
        try {
            const db = await openDb();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction('photos', mode);
                const result = work(tx.objectStore('photos'));
                tx.oncomplete = () => { db.close(); resolve(result && result.result); };
                tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
            });
        } catch (e) {
            return undefined; // Private browsing or storage blocked: photos just won't survive a reload.
        }
    }

    const savePhoto = (slot, value) => dbRun('readwrite', store => store.put(value, slot));
    const forgetPhoto = slot => dbRun('readwrite', store => store.delete(slot));
    const forgetAllPhotos = () => dbRun('readwrite', store => store.clear());
    const loadPhoto = slot => dbRun('readonly', store => store.get(slot));

    /* ---------- Shrinking a photo in the browser ---------- */

    // Goes by the first bytes of the file, not its name, so a renamed file is still caught.
    async function photoType(file) {
        const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        if (head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return 'jpeg';
        if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) return 'png';
        return '';
    }

    function megabytes(bytes) {
        return (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
    }

    function loadImage(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('unreadable image')); };
            img.src = url;
        });
    }

    function drawJpeg(img, edge, quality) {
        const scale = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff'; // PNGs with see-through areas would otherwise turn black
        ctx.fillRect(0, 0, w, h);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        if (dataUrl.indexOf('data:image/jpeg') !== 0) throw new Error('jpeg not produced');
        return { dataUrl: dataUrl, w: w, h: h };
    }

    function dataUrlBytes(dataUrl) {
        return Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4);
    }

    // Lowers quality first, then size, until the photo is under the ceiling.
    function encodeWithin(img, spec) {
        let edge = spec.edge;
        let quality = spec.quality;
        let out = drawJpeg(img, edge, quality);
        for (let i = 0; i < 8 && dataUrlBytes(out.dataUrl) > spec.maxBytes; i++) {
            if (quality > 0.6) quality -= 0.08;
            else edge = Math.round(edge * 0.85);
            out = drawJpeg(img, edge, quality);
        }
        return out;
    }

    /* ---------- Photo step ---------- */

    function slotEl(slot) {
        return document.querySelector('.photo-slot[data-slot="' + slot + '"]');
    }

    function renderSlot(slot) {
        const el = slotEl(slot);
        if (!el) return;
        const photo = photos[slot];
        const label = SLOTS.find(s => s.key === slot).label.toLowerCase();
        const img = el.querySelector('img');
        el.classList.toggle('has-photo', !!photo);
        img.hidden = !photo;
        if (photo) img.src = photo.small; else img.removeAttribute('src');
        img.alt = photo ? 'Your ' + label + ' photo' : '';
        el.querySelector('.photo-placeholder').hidden = !!photo;
        el.querySelector('.photo-btn span').textContent = photo ? 'Change' : 'Add ' + label + ' photo';
        el.querySelector('.photo-remove').hidden = !photo;
    }

    function setStatus(slot, text) {
        const el = slotEl(slot);
        if (el) el.querySelector('.photo-status').textContent = text;
    }

    function showPhotoError(message) {
        const box = document.getElementById('photoError');
        if (!box) return;
        box.textContent = message || '';
        box.hidden = !message;
        if (message && typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }

    async function onPick(slot, input) {
        const file = input.files && input.files[0];
        if (!file) return;
        showPhotoError('');
        input.value = ''; // lets the same file be picked again after a remove or a refusal
        if (file.size > CONFIG.maxFileBytes) {
            showPhotoError('That photo is ' + megabytes(file.size) + '. The limit is ' + megabytes(CONFIG.maxFileBytes) + ' per photo. Please choose a smaller one.');
            return;
        }
        if (!(await photoType(file).catch(() => ''))) {
            showPhotoError('Photos need to be JPG or PNG. That file is a different type, so it was not added.');
            return;
        }
        setStatus(slot, 'Preparing photo...');
        try {
            const img = await loadImage(file);
            const full = encodeWithin(img, CONFIG.full);
            const small = drawJpeg(img, CONFIG.small.edge, CONFIG.small.quality);
            photos[slot] = { full: full.dataUrl, small: small.dataUrl, w: small.w, h: small.h };
            renderSlot(slot);
            setStatus(slot, '');
            savePhoto(slot, photos[slot]);
        } catch (e) {
            setStatus(slot, '');
            showPhotoError('That photo could not be opened. Please choose another, or take a new one.');
        }
    }

    function removePhoto(slot) {
        delete photos[slot];
        renderSlot(slot);
        forgetPhoto(slot);
    }

    function photosProblem() {
        if (!CONFIG.photosRequired) return '';
        const missing = SLOTS.filter(s => !photos[s.key]).map(s => s.label.toLowerCase());
        if (!missing.length) return '';
        const list = missing.length > 1
            ? missing.slice(0, -1).join(', ') + ' and ' + missing[missing.length - 1]
            : missing[0];
        return 'Please add your ' + list + (missing.length > 1 ? ' photos' : ' photo') + ' to continue.';
    }

    async function init() {
        SLOTS.forEach(s => {
            const el = slotEl(s.key);
            if (!el) return;
            el.querySelector('input[type="file"]').addEventListener('change', function () { onPick(s.key, this); });
            el.querySelector('.photo-remove').addEventListener('click', () => removePhoto(s.key));
            renderSlot(s.key);
        });
        for (const s of SLOTS) {
            const saved = await loadPhoto(s.key);
            if (saved && saved.full && saved.small && !photos[s.key]) {
                photos[s.key] = saved;
                renderSlot(s.key);
            }
        }
    }

    function clearSaved() {
        SLOTS.forEach(s => { delete photos[s.key]; renderSlot(s.key); });
        showPhotoError('');
        return forgetAllPhotos();
    }

    /* ---------- Reading the form ---------- */

    // The built-in PDF fonts cover Western European letters only, so anything else is
    // swapped for its closest plain form instead of printing as rubbish.
    const LETTER_SWAPS = { '\u0142': 'l', '\u0141': 'L', '\u0111': 'd', '\u0110': 'D', '\u0131': 'i', '\u0153': 'oe', '\u0152': 'OE', '\u20AC': 'EUR ' };

    function pdfSafe(text) {
        return String(text == null ? '' : text)
            .replace(/\r\n?/g, '\n')
            .replace(/\t/g, ' ')
            .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
            .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
            .replace(/[\u2013\u2014\u2212]/g, '-')
            .replace(/\u2026/g, '...')
            .replace(/[\u00A0\u2000-\u200A\u202F]/g, ' ')
            .replace(/[\u2022\u25CF\u25E6\u2023]/g, '-')
            .replace(/[^\x0A\x20-\x7E\u00A1-\u00FF]/g, ch => {
                if (LETTER_SWAPS[ch]) return LETTER_SWAPS[ch];
                const plain = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
                return /^[\x20-\x7E\u00A1-\u00FF]+$/.test(plain) ? plain : '';
            });
    }

    function prettyDate(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
        if (!m) return iso || '';
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return Number(m[3]) + ' ' + months[Number(m[2]) - 1] + ' ' + m[1];
    }

    function ageFrom(iso, now) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
        if (!m) return null;
        let age = now.getFullYear() - Number(m[1]);
        const hadBirthday = (now.getMonth() + 1 > Number(m[2])) ||
            (now.getMonth() + 1 === Number(m[2]) && now.getDate() >= Number(m[3]));
        if (!hadBirthday) age--;
        return age >= 0 && age < 130 ? age : null;
    }

    function cleanLabel(text) {
        return String(text || '').replace(/\s+/g, ' ').trim().replace(/\s*\*$/, '');
    }

    // One question: its wording, its answer, and how it should be laid out.
    function readGroup(group, step) {
        const inputs = Array.from(group.querySelectorAll('input, select, textarea'))
            .filter(i => i.name && i.type !== 'file' && i.type !== 'hidden');
        if (!inputs.length) return null;
        const labelEl = group.querySelector(':scope > label') || group.querySelector('label');
        const item = { name: inputs[0].name, step: step, label: cleanLabel(labelEl && labelEl.textContent), value: '', kind: 'short' };
        const first = inputs[0];
        if (first.type === 'radio') {
            const checked = inputs.find(i => i.checked);
            const options = inputs.map(i => i.value).join('|');
            item.value = checked ? checked.value : '';
            if (options === 'Yes|No') item.kind = 'yesno';
            else if (options === '0|1|2|3') item.kind = 'scale';
        } else if (first.type === 'checkbox') {
            item.value = inputs.filter(i => i.checked).map(i => i.value).join(', ');
        } else if (first.tagName === 'SELECT') {
            const opt = first.options[first.selectedIndex];
            item.value = first.value ? cleanLabel(opt ? opt.textContent : first.value) : '';
        } else if (first.type === 'date') {
            item.value = prettyDate(first.value);
        } else {
            item.value = String(first.value || '').trim();
            if (first.tagName === 'TEXTAREA') item.kind = 'long';
        }
        return item;
    }

    function readSections() {
        const female = document.getElementById('femaleSection');
        const femaleHidden = female && female.style.display === 'none';
        const sections = [];
        document.querySelectorAll('#auditForm .form-step').forEach(stepEl => {
            const step = Number(stepEl.getAttribute('data-step'));
            let section = null;
            stepEl.querySelectorAll('h2, h3, .form-group').forEach(el => {
                if (femaleHidden && female.contains(el)) return;
                if (el.tagName === 'H2') {
                    section = { step: step, title: cleanLabel(el.textContent), items: [] };
                    sections.push(section);
                } else if (!section) {
                    return;
                } else if (el.tagName === 'H3') {
                    section.items.push({ kind: 'sub', label: cleanLabel(el.textContent) });
                } else {
                    const item = readGroup(el, step);
                    if (item) section.items.push(item);
                }
            });
        });
        // The first and last steps share a heading on the form; tell them apart on paper.
        const basics = sections.filter(s => s.title === 'Basic Information');
        if (basics.length > 1) basics[basics.length - 1].title = 'Referral, Consent and Contact Details';
        return sections.filter(s => s.items.some(i => i.kind !== 'sub'));
    }

    /* ---------- PDF ---------- */

    function fileSafe(text) {
        return pdfSafe(text).replace(/[\\/:*?"<>|\n]/g, ' ').replace(/\s+/g, ' ').trim();
    }

    function makeMeta(data, now) {
        const fullName = String(data.fullName || '').replace(/\s+/g, ' ').trim() || 'Unnamed client';
        const parts = fullName.split(' ');
        const firstName = parts[0];
        const surname = parts.slice(1).join(' ');
        const london = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
        }).format(now).replace(',', ' at');
        const stamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
        const nameForFile = fileSafe(surname ? surname + ' ' + firstName : firstName);
        return {
            fullName: fullName, firstName: firstName, surname: surname,
            email: String(data.email || '').trim(), phone: String(data.phone || '').trim(),
            now: now, submittedLondon: london, dateStamp: stamp, nameForFile: nameForFile,
            pdfFileName: 'Audit - ' + nameForFile + ' - ' + stamp + '.pdf'
        };
    }

    function buildPdf(meta) {
        const jsPDF = window.jspdf.jsPDF;
        const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
        const W = 210, H = 297, L = 14, R = 14, T = 16, B = 18, CW = W - L - R;
        const BLUE = [30, 64, 175], INK = [17, 24, 39], MID = [55, 65, 81], GREY = [107, 114, 128];
        const FAINT = [156, 163, 175], RULE = [229, 231, 235], PALE = [243, 244, 246], AMBER = [180, 83, 9], RED = [185, 28, 28];
        const SPACING = 1.28;
        doc.setLineHeightFactor(SPACING);
        let y = 0;

        const lh = size => size * 0.3528 * SPACING;
        function font(size, bold, colour) {
            doc.setFont('helvetica', bold ? 'bold' : 'normal');
            doc.setFontSize(size);
            const c = colour || INK;
            doc.setTextColor(c[0], c[1], c[2]);
        }
        function wrap(text, width, size, bold) {
            font(size, bold);
            // jsPDF measures with kerning but PDF readers draw these fonts without it, so
            // long lines come out slightly wider than measured. Wrap a touch early.
            return doc.splitTextToSize(pdfSafe(text), width * 0.975);
        }
        function ensure(height) {
            if (y + height > H - B) { doc.addPage(); y = T; }
        }
        function rule() {
            doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
            doc.setLineWidth(0.2);
            doc.line(L, y, W - R, y);
        }

        const sections = readSections();
        const all = [];
        sections.forEach(s => s.items.forEach(i => { if (i.kind !== 'sub') all.push(i); }));
        const answer = name => { const hit = all.find(i => i.name === name); return hit ? hit.value : ''; };

        /* Page 1: name band */
        doc.setFillColor(BLUE[0], BLUE[1], BLUE[2]);
        doc.rect(0, 0, W, 36, 'F');
        font(8.5, true, [191, 207, 255]);
        doc.text('CLIENT AUDIT', L, 12, { charSpace: 0.5 });
        font(9, true, [255, 255, 255]);
        doc.text('Silverback Performance Coaching', W - R, 12, { align: 'right' });
        let nameSize = 21;
        font(nameSize, true, [255, 255, 255]);
        while (nameSize > 12 && doc.getTextWidth(pdfSafe(meta.fullName)) > CW) { nameSize -= 1; doc.setFontSize(nameSize); }
        doc.text(pdfSafe(meta.fullName), L, 24);
        font(9, false, [219, 228, 255]);
        doc.text('Submitted ' + meta.submittedLondon + ' UK time', L, 31);
        y = 43;

        /* At a glance */
        const dob = (document.getElementById('dob') || {}).value || '';
        const age = ageFrom(dob, meta.now);
        const place = [answer('city'), answer('country')].filter(Boolean).join(', ');
        const glance = [
            ['Email', meta.email],
            ['Phone', meta.phone],
            ['Date of birth', dob ? prettyDate(dob) + (age !== null ? ' (age ' + age + ')' : '') : ''],
            ['Sex', answer('biologicalSex')],
            ['Height', answer('height') ? answer('height') + ' cm' : ''],
            ['Weight', answer('weight') ? answer('weight') + ' kg' : ''],
            ['Primary goal', answer('primaryGoal')],
            ['Secondary goal', answer('secondaryGoal')],
            ['Training sessions a week', answer('sessionsPerWeek')],
            ['Occupation', answer('occupation')],
            ['Location', place],
            ['Nutrition approach', answer('nutritionalPractice')]
        ];
        const cols = 3, cellW = CW / cols, cellH = 13.5;
        const boxH = Math.ceil(glance.length / cols) * cellH + 5;
        doc.setFillColor(PALE[0], PALE[1], PALE[2]);
        doc.roundedRect(L, y, CW, boxH, 2, 2, 'F');
        glance.forEach((pair, i) => {
            const x = L + 4 + (i % cols) * cellW;
            const top = y + 4 + Math.floor(i / cols) * cellH;
            font(7, true, GREY);
            doc.text(pair[0].toUpperCase(), x, top + 2.6, { charSpace: 0.2 });
            const lines = wrap(pair[1] || '-', cellW - 7, 9.5, true).slice(0, 2);
            font(9.5, true, pair[1] ? INK : FAINT);
            doc.text(lines, x, top + 7);
        });
        y += boxH + 8;

        /* Starting photos */
        font(11, true, BLUE);
        doc.text('Starting photos', L, y);
        y += 4;
        const gap = 5, pw = (CW - gap * 2) / 3, ph = pw * 4 / 3;
        SLOTS.forEach((s, i) => {
            const x = L + i * (pw + gap);
            doc.setFillColor(PALE[0], PALE[1], PALE[2]);
            doc.rect(x, y, pw, ph, 'F');
            const photo = photos[s.key];
            if (photo) {
                const fit = Math.min(pw / photo.w, ph / photo.h);
                const iw = photo.w * fit, ih = photo.h * fit;
                doc.addImage(photo.small, 'JPEG', x + (pw - iw) / 2, y + (ph - ih) / 2, iw, ih, 'photo-' + s.key, 'NONE');
            } else {
                font(9, false, FAINT);
                doc.text('Not provided', x + pw / 2, y + ph / 2, { align: 'center' });
            }
            font(9, true, MID);
            doc.text(s.label, x + pw / 2, y + ph + 5, { align: 'center' });
        });
        y += ph + 12;

        /* Flags: the answers a coach looks for first */
        const healthYes = all.filter(i => i.step === 6 && i.kind === 'yesno' && i.value === 'Yes' && i.name !== 'medicalExam').map(i => i.label);
        const gutHigh = all.filter(i => i.kind === 'scale' && Number(i.value) >= 2).map(i => i.label + ' (' + i.value + ')');
        const flagCols = [
            { title: 'Health questions answered Yes', lines: healthYes },
            { title: 'Digestion scored 2 or 3', lines: gutHigh }
        ];
        const fw = (CW - 8) / 2;
        const wrapped = flagCols.map(c => {
            const out = [];
            (c.lines.length ? c.lines : ['None']).forEach(t => {
                wrap(t, fw - 4, 8.5).forEach((line, n) => out.push({ text: line, first: n === 0, none: !c.lines.length }));
            });
            return out;
        });
        const flagH = 7 + Math.max(wrapped[0].length, wrapped[1].length) * lh(8.5) + 2;
        ensure(Math.min(flagH, 60));
        flagCols.forEach((c, i) => {
            const x = L + i * (fw + 8);
            font(9.5, true, BLUE);
            doc.text(c.title, x, y + 3);
        });
        y += 7;
        const rows = Math.max(wrapped[0].length, wrapped[1].length);
        for (let r = 0; r < rows; r++) {
            ensure(lh(8.5));
            wrapped.forEach((list, i) => {
                const line = list[r];
                if (!line) return;
                const x = L + i * (fw + 8);
                if (line.first && !line.none) {
                    doc.setFillColor(AMBER[0], AMBER[1], AMBER[2]);
                    doc.circle(x + 0.9, y + lh(8.5) * 0.5, 0.6, 'F');
                }
                font(8.5, false, line.none ? FAINT : INK);
                doc.text(line.text, x + (line.none ? 0 : 3.2), y + lh(8.5) * 0.78);
            });
            y += lh(8.5);
        }
        y += 4;

        /* Every answer, section by section */
        function sectionHeader(title) {
            ensure(26);
            y += 3;
            doc.setFillColor(BLUE[0], BLUE[1], BLUE[2]);
            doc.rect(L, y, CW, 8, 'F');
            font(11, true, [255, 255, 255]);
            doc.text(pdfSafe(title), L + 3, y + 5.6);
            y += 11;
        }
        function subHeader(title) {
            const lines = wrap(title, CW, 10, true);
            ensure(lines.length * lh(10) + 30); // keeps a sub-heading with the first answers under it
            y += 3;
            font(10, true, BLUE);
            doc.text(lines, L, y + lh(10) * 0.78);
            y += lines.length * lh(10) + 1;
            doc.setDrawColor(BLUE[0], BLUE[1], BLUE[2]);
            doc.setLineWidth(0.3);
            doc.line(L, y, W - R, y);
            y += 1.5;
        }
        function note(text) {
            const lines = wrap(text, CW, 8.5);
            ensure(lines.length * lh(8.5) + 3);
            font(8.5, false, GREY);
            doc.text(lines, L, y + lh(8.5) * 0.78);
            y += lines.length * lh(8.5) + 2.5;
        }
        function row(item) {
            const labW = 68, between = 4, valW = CW - labW - between;
            const lab = wrap(item.label, labW, 9);
            const val = wrap(item.value || '-', valW, 9.5);
            const h = Math.max(lab.length * lh(9), val.length * lh(9.5)) + 3;
            ensure(h);
            font(9, false, GREY);
            doc.text(lab, L, y + 1.5 + lh(9) * 0.78);
            font(9.5, false, item.value ? INK : FAINT);
            doc.text(val, L + labW + between, y + 1.5 + lh(9.5) * 0.78);
            y += h;
            rule();
        }
        function longRow(item) {
            const lab = wrap(item.label, CW, 9, true);
            const lines = wrap(item.value || '-', CW - 3, 9.5);
            ensure(lab.length * lh(9) + lh(9.5) + 5);
            font(9, true, MID);
            doc.text(lab, L, y + 1.8 + lh(9) * 0.78);
            y += lab.length * lh(9) + 2.6;
            lines.forEach(line => {
                ensure(lh(9.5));
                font(9.5, false, item.value ? INK : FAINT);
                doc.text(line, L + 3, y + lh(9.5) * 0.78);
                y += lh(9.5);
            });
            y += 2;
            rule();
        }
        // Yes/No and 0 to 3 questions, two to a line, so the long checklists stay readable.
        function grid(items) {
            const colGap = 8, colW = (CW - colGap) / 2, valW = 11;
            for (let i = 0; i < items.length; i += 2) {
                const pair = items.slice(i, i + 2);
                const labs = pair.map(it => wrap(it.label, colW - valW - 2, 9));
                const h = Math.max.apply(null, labs.map(l => l.length)) * lh(9) + 2.8;
                ensure(h);
                pair.forEach((it, c) => {
                    const x = L + c * (colW + colGap);
                    font(9, false, MID);
                    doc.text(labs[c], x, y + 1.4 + lh(9) * 0.78);
                    const flagged = it.value === 'Yes' || Number(it.value) >= 2;
                    // Colour is kept for health and digestion, where a Yes or a high score matters.
                    const alert = flagged && (it.step === 6 || it.kind === 'scale');
                    const colour = !it.value ? FAINT : it.value === '3' ? RED : alert ? AMBER : flagged ? INK : GREY;
                    font(9.5, flagged, colour);
                    doc.text(it.value || '-', x + colW, y + 1.4 + lh(9.5) * 0.78, { align: 'right' });
                });
                y += h;
                rule();
            }
        }

        sections.forEach(section => {
            sectionHeader(section.title);
            if (section.items.some(i => i.kind === 'scale')) {
                note('Scale: 0 = not present or rarely, 1 = mild or sometimes, 2 = moderate or often, 3 = severe or almost always.');
            }
            const items = section.items;
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                if (item.kind === 'sub') { subHeader(item.label); continue; }
                if (item.kind === 'yesno' || item.kind === 'scale') {
                    let end = i;
                    while (end < items.length && (items[end].kind === 'yesno' || items[end].kind === 'scale') && items[end].label.length <= 90) end++;
                    if (end - i >= 4) { grid(items.slice(i, end)); i = end - 1; continue; }
                }
                if (item.kind === 'long' || item.value.length > 220) longRow(item); else row(item);
            }
        });

        /* Footer on every page */
        const pages = doc.getNumberOfPages();
        for (let p = 1; p <= pages; p++) {
            doc.setPage(p);
            font(7.5, false, GREY);
            doc.text(pdfSafe('Client audit | ' + meta.fullName + ' | submitted ' + meta.submittedLondon + ' | confidential'), L, H - 9);
            doc.text('Page ' + p + ' of ' + pages, W - R, H - 9, { align: 'right' });
        }

        const uri = doc.output('datauristring');
        return { base64: uri.slice(uri.indexOf(',') + 1), pages: pages, fileName: meta.pdfFileName };
    }

    /* ---------- Delivery ---------- */

    function makePayload(meta, pdf, data, withPhotos) {
        const payload = {
            type: 'audit',
            fullName: meta.fullName, firstName: meta.firstName, surname: meta.surname,
            email: meta.email, phone: meta.phone,
            primaryGoal: String(data.primaryGoal || ''),
            submittedAtUtc: meta.now.toISOString(), submittedAtLondon: meta.submittedLondon,
            page: location.origin + location.pathname,
            pdfFileName: pdf.fileName, pdfPages: pdf.pages, pdfBase64: pdf.base64,
            photosIncluded: 0
        };
        if (withPhotos) {
            SLOTS.forEach(s => {
                const photo = photos[s.key];
                if (!photo) return;
                payload['photo' + s.label + 'Name'] = s.label + ' - ' + meta.nameForFile + ' - ' + meta.dateStamp + '.jpg';
                payload['photo' + s.label + 'Base64'] = photo.full.slice(photo.full.indexOf(',') + 1);
                payload.photosIncluded++;
            });
        }
        return payload;
    }

    async function post(body) {
        // No custom headers: keeps this a simple request that Zapier's hooks accept from a browser.
        const res = await fetch(CONFIG.hookUrl, { method: 'POST', body: body });
        if (!res.ok) throw new Error('Hook returned ' + res.status);
    }

    async function sendLast() {
        if (!lastPayload) return { ok: false, error: 'nothing to send' };
        if (!CONFIG.hookUrl) return { ok: true, testMode: true };
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                await post(lastPayload);
                return { ok: true, testMode: false };
            } catch (e) {
                if (attempt === 2) return { ok: false, error: String(e && e.message || e) };
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        }
    }

    // Builds the PDF from the form as it stands, then sends it with the photos.
    async function deliver(data) {
        const meta = makeMeta(data, new Date());
        lastPdf = buildPdf(meta);
        let body = JSON.stringify(makePayload(meta, lastPdf, data, true));
        // Over the ceiling: send the PDF alone. It still has the photos inside it.
        if (body.length > CONFIG.maxPayloadChars) body = JSON.stringify(makePayload(meta, lastPdf, data, false));
        lastPayload = body;
        const result = await sendLast();
        result.pdf = lastPdf;
        return result;
    }

    window.SPCAudit = {
        config: CONFIG,
        init: init,
        photosProblem: photosProblem,
        showPhotoError: showPhotoError,
        deliver: deliver,
        retry: sendLast,
        clearSaved: clearSaved,
        lastPdf: () => lastPdf
    };
})();
