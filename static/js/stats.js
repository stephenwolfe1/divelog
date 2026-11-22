// Stats page charts for the Worker version of the site. Data comes from the #charts-data JSON block.
(() => {
  const el = document.getElementById('charts-data');
  if (!el) return;
  const C = JSON.parse(el.textContent);
  const css = getComputedStyle(document.documentElement);
  const color = (n) => css.getPropertyValue(n).trim();
  const axes = { x: { ticks: { color: color('--muted') }, grid: { display: false } },
                 y: { beginAtZero: true, ticks: { color: color('--muted'), precision: 0 }, grid: { color: color('--grid') } } };
  new Chart(document.getElementById('perYear'), {
    type: 'bar',
    data: { labels: C.years, datasets: [{ data: C.dives_per_year, backgroundColor: color('--accent'), borderRadius: 3 }] },
    options: { maintainAspectRatio: false, plugins: { legend: { display: false },
      tooltip: { callbacks: { afterLabel: (i) => C.hours_per_year[i.dataIndex] + ' h underwater' } } }, scales: axes },
  });
  new Chart(document.getElementById('depth'), {
    type: 'bar',
    data: { labels: C.depth_labels, datasets: [{ data: C.depth_counts, backgroundColor: color('--accent'), borderRadius: 3 }] },
    options: { maintainAspectRatio: false, plugins: { legend: { display: false },
      tooltip: { callbacks: { title: (i) => i[0].label + ' ' + C.depth_unit, label: (i) => i.raw + ' dives' } } },
      scales: { ...axes, x: { ...axes.x, title: { display: true, text: C.depth_unit, color: color('--muted') } } } },
  });
})();
