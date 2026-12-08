// Agents UI shell: draws the sidebar and top bar into any page that has
// <aside class="sidebar" id="sidebar"> and <header class="topbar" id="topbar">,
// marks the current page, shows live counts, and handles the theme toggle and
// the mobile drawer. Pages call Shell.setUpdated(text) to show freshness.
(() => {
  // Lucide icons (MIT), inlined.
  const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const ICONS = {
    overview: svg('<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>'),
    messenger: svg('<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>'),
    investigator: svg('<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>'),
    developer: svg('<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>'),
    whatsapp: svg('<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>'),
    refresh: svg('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>'),
    activity: svg('<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>'),
    tasks: svg('<path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>'),
    external: svg('<path d="M7 7h10v10"/><path d="M7 17 17 7"/>'),
    moon: svg('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
    sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>'),
    settings: svg('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>'),
    references: svg('<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>'),
    menu: svg('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>'),
  };

  const PAGES = [
    { path: '/', key: 'overview', label: 'Overview' },
    { path: '/messenger', key: 'messenger', label: 'Messenger' },
    { path: '/investigator', key: 'investigator', label: 'Investigator' },
    { path: '/developer', key: 'developer', label: 'Developer' },
  ];
  const OTHER = { '/whatsapp': { key: 'whatsapp', label: 'WhatsApp' }, '/activity': { key: 'activity', label: 'Activity' }, '/settings': { key: 'settings', label: 'Settings' }, '/references': { key: 'references', label: 'References' } };
  // /report?id=… is one investigation in its own tab: part of the Investigator.
  const current = PAGES.find((p) => p.path === (location.pathname === '/report' ? '/investigator' : location.pathname)) ?? OTHER[location.pathname] ?? PAGES[0];

  // ── Theme: saved choice, else the system setting ──────────────────────
  const readTheme = () => { try { return localStorage.getItem('agents-theme'); } catch { return null; } };
  const saveTheme = (t) => { try { localStorage.setItem('agents-theme', t); } catch {} };
  const applyTheme = (t) => { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; };
  applyTheme(readTheme());
  const isDark = () => (document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';

  const navItem = (p) =>
    p.soon
      ? `<span class="nav-item disabled">${ICONS[p.key]}<span class="grow">${p.label}</span><span class="nav-badge">soon</span></span>`
      : `<a class="nav-item${current.key === p.key ? ' active' : ''}" href="${p.path}" ${current.key === p.key ? 'aria-current="page"' : ''}>${ICONS[p.key]}<span class="grow">${p.label}</span><span class="nav-badge" data-badge="${p.key}" hidden></span></a>`;

  const sidebar = document.getElementById('sidebar');
  if (sidebar) {
    sidebar.innerHTML = `
      <div class="brand"><span class="brand-mark"><i></i><i></i><i></i><i></i></span>Agents</div>
      <nav aria-label="Agents">${PAGES.map(navItem).join('')}</nav>
      <div class="nav-label">Connections</div>
      <a class="nav-item${current.key === 'whatsapp' ? ' active' : ''}" href="/whatsapp">${ICONS.whatsapp}<span class="grow">WhatsApp</span><span class="nav-badge" data-badge="whatsapp" hidden></span></a>
      <div class="nav-label">Knowledge</div>
      <a class="nav-item${current.key === 'references' ? ' active' : ''}" href="/references">${ICONS.references}<span class="grow">References</span></a>
      <div class="sidebar-bottom">
        <a class="nav-item${current.key === 'activity' ? ' active' : ''}" href="/activity">${ICONS.activity}<span class="grow">Activity</span></a>
        <a class="nav-item${current.key === 'settings' ? ' active' : ''}" href="/settings">${ICONS.settings}<span class="grow">Settings</span></a>
        <button type="button" class="nav-item theme-toggle" id="themeToggle"></button>
      </div>`;
    const toggle = document.getElementById('themeToggle');
    const drawToggle = () => (toggle.innerHTML = isDark() ? `${ICONS.sun}<span class="grow">Light mode</span>` : `${ICONS.moon}<span class="grow">Dark mode</span>`);
    toggle.onclick = () => { const t = isDark() ? 'light' : 'dark'; saveTheme(t); applyTheme(t); drawToggle(); };
    drawToggle();
  }

  const topbar = document.getElementById('topbar');
  if (topbar) {
    topbar.innerHTML = `
      <button type="button" class="menu-button" id="menuButton" aria-label="Open navigation">${ICONS.menu}</button>
      <span class="crumbs">Agents / <strong>${current.label}</strong></span>
      <span class="spacer"></span>
      <span class="updated" id="shellUpdated"></span>
      <button type="button" class="refresh-button" id="refreshButton" title="Fetch the latest from Azure DevOps and WhatsApp now">${ICONS.refresh}<span>Refresh</span></button>`;
    const button = document.getElementById('refreshButton');
    const NAMES = { ado: 'Azure DevOps', whatsapp: 'WhatsApp' };
    button.onclick = async () => {
      button.disabled = true;
      button.classList.add('spinning');
      window.Shell.setUpdated('Refreshing…', true);
      try {
        const res = await fetch('/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (!res.ok) throw new Error(await res.text());
        const { results } = await res.json();
        const text = results.map((r) => `${NAMES[r.source] ?? r.source}: ${r.error ? `failed — ${r.error}` : r.summary}`).join(' · ') || 'Nothing to refresh';
        window.Shell.setUpdated(text, true);
        window.dispatchEvent(new CustomEvent('agents:refreshed', { detail: results }));
        counts();
      } catch (e) {
        window.Shell.setUpdated(`Refresh failed — ${e.message}`, true);
      } finally {
        button.disabled = false;
        button.classList.remove('spinning');
      }
    };
    const app = document.querySelector('.app');
    document.getElementById('menuButton').onclick = () => app?.classList.add('nav-open');
    document.querySelector('.scrim')?.addEventListener('click', () => app?.classList.remove('nav-open'));
  }

  // ── Live counts in the sidebar ────────────────────────────────────────
  const badge = (key, text, tone) => {
    const b = document.querySelector(`[data-badge="${key}"]`);
    if (!b) return;
    b.hidden = !text;
    b.textContent = text ?? '';
    b.className = `nav-badge${tone ? ` ${tone}` : ''}`;
  };
  async function counts() {
    try {
      const d = await (await fetch('/api/overview', { cache: 'no-store' })).json();
      const invs = (d.investigations ?? []).filter((i) => !i.closedAt);
      const toReview = invs.filter((i) => i.status === 'report-ready').length;
      const running = invs.filter((i) => i.status === 'running' || i.status === 'changes-requested').length;
      const devs = (d.developments ?? []).filter((x) => !x.closedAt);
      const devReview = devs.filter((x) => x.status === 'ready-for-review').length;
      const devRunning = devs.filter((x) => x.status === 'running' || x.status === 'changes-requested').length;
      badge('developer', devReview ? `${devReview} to review` : devRunning ? `${devRunning} running` : '', devReview ? 'hot' : devRunning ? 'warn' : '');
      badge('investigator', toReview ? `${toReview} to review` : running ? `${running} running` : '', toReview ? 'hot' : running ? 'warn' : '');
      const attention = (d.tasks ?? []).filter((t) => t.labels.includes('needs-reply') || t.labels.includes('new-comment')).length + (d.teamsDrafts?.length ?? 0);
      badge('messenger', attention ? String(attention) : '', 'hot');
      const link = d.sources?.whatsapp?.link?.state;
      badge('whatsapp', link && link !== 'connected' && link !== 'off' ? '!' : '', 'bad');
    } catch {
      // the page shows its own "not reachable" state
    }
  }
  counts();
  setInterval(counts, 10000);

  // A Refresh result stays visible for a while; routine "Updated" ticks don't overwrite it.
  let pinnedUntil = 0;
  window.Shell = {
    setUpdated(text, pin = false) {
      const el = document.getElementById('shellUpdated');
      if (!el) return;
      if (pin) pinnedUntil = Date.now() + 15000;
      else if (Date.now() < pinnedUntil) return;
      el.textContent = text;
    },
  };
})();
