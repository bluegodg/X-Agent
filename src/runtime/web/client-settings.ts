export const clientSettings = String.raw`
const settingsSections = ['account', 'workers', 'devices', 'workspaces', 'contacts', 'automation', 'memory'];
let selectedSettingsSection = 'account';

function workbenchRoute(view, section) {
  if (settingsSections.includes(view)) return {view:'settings', section:view};
  if (view === 'settings')
    return {view, section:settingsSections.includes(section) ? section : 'account'};
  return {view:view === 'records' ? 'records' : 'work'};
}

function rememberWorkbenchView(view, section) {
  const url = new URL(window.location.href);
  if (view === 'work') url.searchParams.delete('view');
  else url.searchParams.set('view', view);
  if (view === 'settings') url.searchParams.set('section', section);
  else url.searchParams.delete('section');
  if (url.href !== window.location.href) window.history.pushState(null, '', url.href);
}

function showSettingsSection(active, changed) {
  if (active) {
    for (const button of $$('#settings-nav button[data-settings-section]')) {
      const current = button.dataset.settingsSection === selectedSettingsSection;
      button.classList.toggle('selected', current);
      if (current) {
        button.setAttribute('aria-current', 'page');
        if (changed) button.scrollIntoView?.({block:'nearest', inline:'nearest'});
      } else button.removeAttribute('aria-current');
    }
    for (const panel of $$('[data-settings-panel]'))
      panel.hidden = panel.dataset.settingsPanel !== selectedSettingsSection;
    if (changed) $('#settings-content').scrollTop = 0;
  }
  syncAccountPage(active && selectedSettingsSection === 'account');
}

function wireSettingsNavigation() {
  const navigate = section => {
    setView('settings', section);
    $('[data-settings-panel="' + selectedSettingsSection + '"] h2')?.focus({preventScroll:true});
  };
  $('#owner-account').addEventListener('click', () => navigate('account'));
  for (const button of $$('#settings-nav button[data-settings-section]'))
    button.addEventListener('click', () => navigate(button.dataset.settingsSection));
  const restore = () => {
    const params = new URL(window.location.href).searchParams;
    const route = workbenchRoute(params.get('view'), params.get('section'));
    setView(route.view, route.section, false);
  };
  window.addEventListener('popstate', restore);
  restore();
}
`;
