// Dive page behaviour for the Worker version of the site: profile chart, map picker,
// suggestion chips, tag editor, autosave and "copy from previous dive".
// Page data comes from the JSON <script> blocks the server renders.
(() => {
  const data = (id) => {
    const el = document.getElementById(id);
    return el ? JSON.parse(el.textContent) : null;
  };
  const css = getComputedStyle(document.documentElement);
  const color = (n) => css.getPropertyValue(n).trim();

  // ------------------------------------------------------------ profile chart
  const P = data('profile-data');
  if (P && document.getElementById('profile')) {
    const pts = (arr) => arr.map((v, i) => ({ x: P.t[i], y: v }));
    const chart = new Chart(document.getElementById('profile'), {
      type: 'line',
      data: { datasets: [
        { label: `Depth (${P.depth_unit})`, data: pts(P.depth), yAxisID: 'y', borderColor: color('--accent'),
          backgroundColor: color('--accent-fill'), fill: 'start', pointRadius: 0, borderWidth: 2, tension: 0.2 },
        { label: `Temp (${P.temp_unit})`, data: pts(P.temp), yAxisID: 'y2', borderColor: color('--warm'),
          pointRadius: 0, borderWidth: 1.5, hidden: true, stepped: true },
        { label: 'Heart rate', data: pts(P.hr), yAxisID: 'y3', borderColor: color('--hr'),
          pointRadius: 0, borderWidth: 1, hidden: true },
      ]},
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { display: false },
          tooltip: { callbacks: { title: (items) => items[0].parsed.x.toFixed(1) + ' min' } } },
        scales: {
          x: { type: 'linear', title: { display: true, text: 'minutes' }, ticks: { color: color('--muted') }, grid: { color: color('--grid') } },
          y: { reverse: true, min: 0, title: { display: true, text: `depth (${P.depth_unit})` }, ticks: { color: color('--muted') }, grid: { color: color('--grid') } },
          y2: { display: false, position: 'right', grid: { drawOnChartArea: false } },
          y3: { display: false, position: 'right', grid: { drawOnChartArea: false } },
        },
      },
    });
    for (const [id, idx, axis] of [['showTemp', 1, 'y2'], ['showHr', 2, 'y3']]) {
      document.getElementById(id).addEventListener('change', (e) => {
        chart.data.datasets[idx].hidden = !e.target.checked;
        chart.options.scales[axis].display = e.target.checked;
        chart.update();
      });
    }
  }

  // ------------------------------------------------------------ map picker
  const M = data('map-data');
  const map = M && document.getElementById('map') ? L.map('map', { scrollWheelZoom: false }).setView(M.center, M.zoom) : null;
  if (map) {
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18, attribution: '&copy; OpenStreetMap contributors'
    }).addTo(map);
    if (M.watch) L.circleMarker(M.watch, { radius: 7, color: '#1d6fd6', fillOpacity: 0.8 }).addTo(map).bindTooltip('Watch GPS fix');
    map.on('focus', () => map.scrollWheelZoom.enable());
  }
  // Read-only viewers get the map with a fixed pin; editors can pick and save a location.
  if (map && M.readonly) {
    if (M.picked) L.marker(M.picked).addTo(map);
    const at = M.picked || M.watch, label = document.getElementById('coordLabel');
    if (at && label) label.textContent = at[0].toFixed(5) + ', ' + at[1].toFixed(5);
  } else if (map) {
    const lat = document.getElementById('pickLat'), lon = document.getElementById('pickLon');
    const label = document.getElementById('coordLabel'), save = document.getElementById('saveLoc');
    let pin = null;
    function setPin(ll, dirty = true) {
      if (!pin) {
        pin = L.marker(ll, { draggable: true }).addTo(map);
        pin.on('dragend', () => setPin(pin.getLatLng()));
      } else pin.setLatLng(ll);
      const p = L.latLng(ll);
      lat.value = p.lat.toFixed(6); lon.value = p.lng.toFixed(6);
      label.textContent = p.lat.toFixed(5) + ', ' + p.lng.toFixed(5) + (dirty ? ' (not saved)' : '');
      save.disabled = !dirty;
    }
    if (M.picked) setPin(M.picked, false);
    else if (M.watch) label.textContent = M.watch[0].toFixed(5) + ', ' + M.watch[1].toFixed(5) + ' (watch)';
    map.on('click', (e) => setPin(e.latlng));

    const q = document.getElementById('placeSearch'), out = document.getElementById('placeResults');
    async function search() {
      if (!q.value.trim()) return;
      out.textContent = 'Searching…';
      try {
        const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=en&q=' + encodeURIComponent(q.value));
        const rows = await r.json();
        out.textContent = rows.length ? '' : 'No matches.';
        for (const row of rows) {
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'chip'; b.textContent = row.display_name.split(',').slice(0, 3).join(',');
          b.title = row.display_name;
          b.onclick = () => {
            const bb = row.boundingbox.map(Number);
            map.fitBounds([[bb[0], bb[2]], [bb[1], bb[3]]], { maxZoom: 14 });
            out.textContent = '';
          };
          out.appendChild(b);
        }
      } catch (e) { out.textContent = 'Search failed (offline?).'; }
    }
    document.getElementById('placeGo').onclick = search;
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } });
  }

  // ------------------------------------------------------------ suggestion chips
  document.querySelectorAll('.chip[data-fill]').forEach(b => b.addEventListener('click', () => {
    const el = document.querySelector(`.enrich [name="${b.dataset.fill}"]`);
    if (!el) return;
    el.value = b.dataset.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.focus();
    el.classList.add('just-filled'); setTimeout(() => el.classList.remove('just-filled'), 900);
  }));

  // ------------------------------------------------------------ tag editor
  const hidden = document.getElementById('tagsValue'), chips = document.getElementById('tagChips');
  const input = document.getElementById('tagInput');
  if (hidden && chips && input) {
    const norm = (t) => t.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, ' ');
    let tags = [...new Set(hidden.value.split(',').map(norm).filter(Boolean))];
    function draw(notify = true) {
      chips.innerHTML = '';
      for (const t of tags) {
        const c = document.createElement('span'); c.className = 'tag';
        c.textContent = t;
        const x = document.createElement('button'); x.type = 'button'; x.className = 'x'; x.textContent = '×';
        x.title = 'Remove ' + t;
        x.onclick = () => { tags = tags.filter(v => v !== t); draw(); };
        c.appendChild(x); chips.appendChild(c);
      }
      const before = hidden.value;
      hidden.value = tags.join(', ');
      if (notify && before !== hidden.value) hidden.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function add(raw) {
      for (const t of raw.split(',').map(norm).filter(Boolean)) if (!tags.includes(t)) tags.push(t);
      input.value = ''; draw();
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); if (input.value.trim()) add(input.value); }
      else if (e.key === 'Backspace' && !input.value && tags.length) { tags.pop(); draw(); }
    });
    input.addEventListener('change', () => { if (input.value.trim()) add(input.value); });
    input.addEventListener('blur', () => { if (input.value.trim()) add(input.value); });
    document.getElementById('tagEditor').addEventListener('click', () => input.focus());
    draw(false);
  }

  // ------------------------------------------------------------ autosave
  const form = document.querySelector('form.enrich'), status = document.getElementById('saveStatus');
  if (form && status) {
    let timer = null, inflight = false, again = false, lastSent = new URLSearchParams(new FormData(form)).toString();
    const show = (text, cls) => { status.textContent = text; status.className = 'save-status ' + (cls || ''); };
    async function save() {
      clearTimeout(timer); timer = null;
      const body = new URLSearchParams(new FormData(form)).toString();
      if (body === lastSent) return;
      if (inflight) { again = true; return; }
      inflight = true; show('Saving…', 'pending');
      try {
        const r = await fetch(form.action || location.pathname, {
          method: 'POST', body, keepalive: true,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Autosave': '1' },
        });
        if (!r.ok) throw new Error(r.status);
        lastSent = body;
        show('Saved ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), 'ok');
      } catch (e) {
        show('Not saved, retrying…', 'err'); timer = setTimeout(save, 3000);
      } finally {
        inflight = false;
        if (again) { again = false; save(); }
      }
    }
    const soon = (ms) => { clearTimeout(timer); timer = setTimeout(save, ms); show('Editing…', 'pending'); };
    form.addEventListener('input', (e) => { if (e.target.id !== 'tagInput') soon(800); });
    form.addEventListener('change', (e) => { if (e.target.id !== 'tagInput') soon(150); });
    form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    form.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.id !== 'tagInput') { e.preventDefault(); save(); }
    });
    addEventListener('pagehide', save);
    addEventListener('beforeunload', () => { if (timer || inflight) { save(); } });
  }

  // ------------------------------------------------------------ copy from previous dive
  const PREV = data('prev-data');
  const copy = document.getElementById('copyPrev');
  if (PREV && copy) {
    copy.addEventListener('click', () => {
      for (const k of ['site', 'location', 'country', 'buddy', 'operator', 'suit', 'weight', 'tank']) {
        const el = document.querySelector(`[name="${k}"]`);
        if (el && !el.value && PREV[k]) { el.value = PREV[k]; el.dispatchEvent(new Event('change', { bubbles: true })); }
      }
    });
  }
})();
