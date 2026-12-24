/*
 * Audit form extras: starting photos inside the form, and delivery of the answers
 * and photos to the Zapier workflow that builds the PDF and emails it. The answers still go to the responses sheet
 * exactly as before; this file only adds to that.
 */
(function () {
    'use strict';

    const CONFIG = {
        // Zapier hook that builds the PDF and emails it with the photos. Empty = nothing is sent.
        hookUrl: 'https://hooks.zapier.com/hooks/catch/11053045/CbKLHc48uT6lAPjUY/',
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

    function prettyDate(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
        if (!m) return iso || '';
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return Number(m[3]) + ' ' + months[Number(m[2]) - 1] + ' ' + m[1];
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

    /* ---------- Delivery ---------- */

    // What goes to Zapier: the answers as plain data, plus the photos. The PDF is built by
    // the workflow from these answers, so no file made in the browser is ever passed on.
    function makePayload(data, withFullPhotos) {
        const payload = {
            type: 'audit',
            fullName: String(data.fullName || '').replace(/\s+/g, ' ').trim(),
            email: String(data.email || '').trim(),
            phone: String(data.phone || '').trim(),
            dob: (document.getElementById('dob') || {}).value || '',
            page: location.origin + location.pathname,
            sections: JSON.stringify(readSections()),
            photosIncluded: 0
        };
        SLOTS.forEach(s => {
            const photo = photos[s.key];
            if (!photo) return;
            payload['photo' + s.label + 'SmallBase64'] = photo.small.slice(photo.small.indexOf(',') + 1);
            if (withFullPhotos) {
                payload['photo' + s.label + 'Base64'] = photo.full.slice(photo.full.indexOf(',') + 1);
                payload.photosIncluded++;
            }
        });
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

    // Reads the form as it stands and sends the answers with the photos.
    async function deliver(data) {
        let body = JSON.stringify(makePayload(data, true));
        // Over the ceiling: leave out the separate full-size photos. The smaller copies
        // that go inside the PDF are still sent.
        if (body.length > CONFIG.maxPayloadChars) body = JSON.stringify(makePayload(data, false));
        lastPayload = body;
        return sendLast();
    }

    window.SPCAudit = {
        config: CONFIG,
        init: init,
        photosProblem: photosProblem,
        showPhotoError: showPhotoError,
        deliver: deliver,
        retry: sendLast,
        clearSaved: clearSaved
    };
})();
