(() => {
  try {
    let mode = localStorage.getItem('rexweb.sidebarMode');
    if (mode !== 'expanded' && mode !== 'mini' && mode !== 'collapsed') {
      mode = localStorage.getItem('rexweb.sidebarCollapsed') === '1' ? 'collapsed' : 'expanded';
    }
    const root = document.documentElement;
    root.dataset.sbMode = mode;
    const w = Number(localStorage.getItem('rexweb.sidebarWidth'));
    if (Number.isFinite(w) && w >= 150 && w <= 480) {
      root.style.setProperty('--sb-w', `${Math.round(w)}px`);
    }
  } catch {}
})();
