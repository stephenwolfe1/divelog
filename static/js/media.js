// Photos and videos on the dive page: upload (in parts, straight through the Worker to R2),
// thumbnails made in the browser, caption autosave, and a lightbox.
(() => {
  // Upload, captions and delete are editor-only; read-only viewers get just the lightbox.
  const input = document.getElementById('mediaInput');
  if (input) {
    const diveId = input.dataset.dive;
    const uploads = document.getElementById('uploads');
    const drop = document.getElementById('dropZone');
    const PARALLEL = 3;

    // ------------------------------------------------------------ thumbnails
    const THUMB = 480;
    const toJpeg = (canvas) => new Promise((ok) => canvas.toBlob(ok, 'image/jpeg', 0.82));
    function scaled(w, h) {
      const k = Math.min(1, THUMB / Math.max(w, h));
      const c = document.createElement('canvas');
      c.width = Math.round(w * k); c.height = Math.round(h * k);
      return c;
    }
    async function photoInfo(file) {
      const bmp = await createImageBitmap(file);  // fails for formats the browser can't decode (HEIC outside Safari)
      const c = scaled(bmp.width, bmp.height);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      return { width: bmp.width, height: bmp.height, thumb: await toJpeg(c) };
    }
    function videoInfo(file) {
      return new Promise((ok, fail) => {
        const v = document.createElement('video');
        const url = URL.createObjectURL(file);
        v.muted = true; v.preload = 'metadata'; v.playsInline = true; v.src = url;
        v.onloadedmetadata = () => { v.currentTime = Math.min(1, (v.duration || 0) / 2); };
        v.onseeked = async () => {
          const c = scaled(v.videoWidth, v.videoHeight);
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          const info = { width: v.videoWidth, height: v.videoHeight, duration_s: v.duration, thumb: await toJpeg(c) };
          URL.revokeObjectURL(url);
          ok(info);
        };
        v.onerror = () => { URL.revokeObjectURL(url); fail(new Error('cannot read video')); };
      });
    }

    // ------------------------------------------------------------ upload
    // Some browsers give HEIC and MOV files no type; work it out from the name.
    const BY_EXT = { heic: 'image/heic', heif: 'image/heif', mov: 'video/quicktime', mp4: 'video/mp4', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
    const typeOf = (f) => f.type || BY_EXT[(f.name.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
    async function json(r) {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      return body;
    }

    async function upload(file) {
      const row = document.createElement('div');
      row.className = 'upload-row';
      row.innerHTML = '<span class="name"></span><progress max="1" value="0"></progress><span class="status muted">Preparing…</span>';
      row.querySelector('.name').textContent = file.name;
      uploads.appendChild(row);
      const bar = row.querySelector('progress'), status = row.querySelector('.status');

      const isVideo = typeOf(file).startsWith('video/');
      let info = {};
      try { info = isVideo ? await videoInfo(file) : await photoInfo(file); } catch { /* upload without a thumbnail */ }

      const start = await json(await fetch(`/dive/${diveId}/media`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name, content_type: typeOf(file), bytes: file.size,
          width: info.width, height: info.height, duration_s: info.duration_s,
          taken_at: file.lastModified ? new Date(file.lastModified).toISOString() : null,
        }),
      }));

      const total = start.parts, done = new Array(total);
      let sent = 0, next = 1;
      status.textContent = 'Uploading…';
      async function worker() {
        while (next <= total) {
          const n = next++;
          const chunk = file.slice((n - 1) * start.part_size, n * start.part_size);
          for (let attempt = 1; ; attempt++) {
            try {
              done[n - 1] = await json(await fetch(`/media/${start.id}/part/${n}`, { method: 'PUT', body: chunk }));
              break;
            } catch (e) {
              if (attempt >= 3) throw e;
              await new Promise((r) => setTimeout(r, 1000 * attempt));
            }
          }
          sent += chunk.size;
          bar.value = sent / file.size;
        }
      }
      await Promise.all(Array.from({ length: Math.min(PARALLEL, total) }, worker));
      await json(await fetch(`/media/${start.id}/complete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parts: done }),
      }));
      if (info.thumb) await fetch(`/media/${start.id}/thumb`, { method: 'PUT', body: info.thumb });
      bar.value = 1;
      status.textContent = info.thumb ? 'Done' : 'Done (no preview: this browser can’t read the file)';
    }

    async function uploadAll(files) {
      const list = [...files].filter((f) => /^(image|video)\//.test(typeOf(f)));
      if (!list.length) return;
      let failed = 0;
      for (const f of list) {  // one file at a time; parts of each file go in parallel
        try { await upload(f); } catch (e) {
          failed++;
          const rows = uploads.querySelectorAll('.upload-row .status');
          rows[rows.length - 1].textContent = 'Failed: ' + e.message;
        }
      }
      if (!failed) location.reload();
    }

    input.addEventListener('change', () => { uploadAll(input.files); input.value = ''; });
    for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
    for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); uploadAll(e.dataTransfer.files); });

    // ------------------------------------------------------------ captions and delete
    document.querySelectorAll('.media-caption').forEach((el) => {
      let timer = null;
      const save = () => fetch(`/media/${el.dataset.id}/caption`, {
        method: 'POST', body: new URLSearchParams({ caption: el.value }),
      }).then((r) => el.classList.toggle('save-error', !r.ok));
      el.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(save, 700); });
      el.addEventListener('change', () => { clearTimeout(timer); save(); });
    });
    document.querySelectorAll('form.media-delete').forEach((f) => f.addEventListener('submit', (e) => {
      if (!confirm('Delete this photo or video? This can’t be undone.')) e.preventDefault();
    }));
  }

  // ------------------------------------------------------------ lightbox
  const box = document.getElementById('lightbox');
  if (!box) return;
  const body = box.querySelector('.lb-body');
  const links = [...document.querySelectorAll('a.media-open')];
  let at = -1;
  function show(i) {
    at = (i + links.length) % links.length;
    // Editors may have just changed the caption box, so prefer its live value.
    const a = links[at], edit = a.parentElement.querySelector('input.media-caption');
    const caption = edit ? edit.value : a.dataset.caption;
    body.innerHTML = '';
    const el = document.createElement(a.dataset.kind === 'video' ? 'video' : 'img');
    el.src = a.href;
    if (a.dataset.kind === 'video') { el.controls = true; el.autoplay = true; el.playsInline = true; }
    body.appendChild(el);
    if (caption) { const p = document.createElement('p'); p.textContent = caption; body.appendChild(p); }
    box.hidden = false;
  }
  const close = () => { box.hidden = true; body.innerHTML = ''; };
  links.forEach((a, i) => a.addEventListener('click', (e) => { e.preventDefault(); show(i); }));
  box.querySelector('.lb-close').onclick = close;
  box.querySelector('.lb-prev').onclick = () => show(at - 1);
  box.querySelector('.lb-next').onclick = () => show(at + 1);
  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  addEventListener('keydown', (e) => {
    if (box.hidden) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') show(at - 1);
    else if (e.key === 'ArrowRight') show(at + 1);
  });
})();
