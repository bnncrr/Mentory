export const agentAccessHtml = `<form id="agent-access-form">
  <label class="field">老师使用本机工具的权限
    <select name="mode" aria-describedby="agent-access-description" disabled></select>
    <small id="agent-access-description"></small>
  </label>
  <p class="field-hint">此设置用于班主任和各科私聊。课程群和临时助手使用分给它们的课程资料或任务材料。更改档位会结束仍在后台运行的本机命令。</p>
  <div class="modal-actions"><button class="primary-button" disabled>保存权限</button></div>
  <div class="form-status" role="status" aria-live="polite"></div>
</form>`;

export function bindAgentAccess({host,api,saveAgentAccess,getAgentAccess}) {
  const form = host.querySelector('#agent-access-form');
  const select = form.elements.mode;
  const button = form.querySelector('button');
  const status = form.querySelector('[role=status]');
  const description = form.querySelector('#agent-access-description');
  let settings;
  const update = () => {
    description.textContent = settings.options.find(option => option.value === select.value)?.description ?? '';
    button.disabled = select.value === settings.mode;
    form.toggleAttribute("data-unsaved",!button.disabled);
  };
  const show = value => {
    if (!form.isConnected) return;
    settings = value;
    select.replaceChildren(...settings.options.map(option => new Option(option.label, option.value)));
    select.value = settings.mode;
    select.disabled = false;
    update();
  };
  select.onchange = () => { status.textContent = ''; update(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!settings || button.disabled) return;
    button.disabled = select.disabled = true;
    status.textContent = '正在应用权限…';
    try {
      show(await saveAgentAccess(select.value, settings.mode));
      status.textContent = '权限已保存。';
    } catch (error) {
      show(getAgentAccess() ?? settings);
      status.textContent = error.message;
    }
  };
  api('/api/settings/agent-access').then(show).catch(error => { status.textContent = error.message; });
}

const accessShortLabels = new Map([
  ['danger-full-access', '完全权限'],
  ['workspace-write', '学习目录'],
  ['course-only', '仅课程目录'],
  ['read-only', '仅可查看'],
]);

export function bindComposerAccess({button, panel, saveAgentAccess, onOpen, toast}) {
  const caption = button.querySelector('[data-access-mode]');
  const prefix = button.querySelector('[data-access-prefix]');
  const choices = panel.querySelector('[data-access-options]');
  const elevatedNote = panel.querySelector('[data-access-elevated-note]');
  const status = panel.querySelector('[role=status]');
  let contact, settings, locked, saving;

  function close(restoreFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus && !button.disabled && !button.hidden) button.focus();
  }

  function draw() {
    const current = settings?.options.find(option => option.value === settings.mode);
    button.hidden = !contact;
    button.disabled = !current || locked;
    const elevated = settings?.mode === 'danger-full-access';
    caption.textContent = current?.label ?? '权限';
    button.dataset.accessShort = accessShortLabels.get(current?.value) ?? caption.textContent;
    prefix.hidden = !current;
    if(elevated)button.dataset.accessElevated='true';
    else delete button.dataset.accessElevated;
    elevatedNote.hidden = !elevated;
    button.setAttribute('aria-label',current ? '权限 · '+current.label : '权限');
    button.title = elevated ? '老师可读写本机文件并运行本机程序。可切换为「仅课程目录可读写」。' : current?.description ?? '';
    if (panel.hidden) return;
    for (const option of choices.children) {
      option.setAttribute('aria-pressed', String(option.dataset.mode === settings.mode));
      option.disabled = Boolean(saving || locked);
    }
  }

  async function choose(mode) {
    if (!settings || saving || locked || mode === settings.mode) return;
    saving = true;
    status.textContent = '正在应用权限…';
    draw();
    try {
      await saveAgentAccess(mode, settings.mode);
      status.textContent = '权限已应用。';
    } catch (error) {
      status.textContent = '权限切换失败。' + error.message;
      if (panel.hidden) toast(status.textContent, true);
    } finally {
      saving = false;
      draw();
      if (!panel.hidden && !panel.contains(document.activeElement)) {
        choices.querySelector('[aria-pressed=true]')?.focus();
      }
    }
  }

  button.onclick = () => {
    if (!panel.hidden) return close(true);
    onOpen();
    status.textContent = saving ? '正在应用权限…' : '';
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    draw();
    (choices.querySelector('[aria-pressed=true]:enabled') ?? panel.querySelector('[data-access-close]')).focus();
  };
  panel.querySelector('[data-access-close]').onclick = () => close(true);
  const dismissOutside = event => {
    if (!button.contains(event.target) && !panel.contains(event.target)) close();
  };
  document.addEventListener('pointerdown', dismissOutside);
  document.addEventListener('focusin', dismissOutside);
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const options = [...choices.querySelectorAll('button:enabled')];
    if (!options.length) return;
    const index = options.indexOf(document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = index < 0 && step < 0 ? options.length - 1 : (index + step + options.length) % options.length;
    options[next].focus();
  });

  return {
    close,
    setLocked(value) {
      locked = value;
      if (locked) close();
      draw();
    },
    sync(contactId, value) {
      if (contact !== contactId || !value) close();
      contact = contactId;
      if (JSON.stringify(value?.options) !== JSON.stringify(settings?.options)) {
        choices.replaceChildren(...(value?.options ?? []).map(option => {
          const row = document.createElement('button');
          row.type = 'button';
          row.dataset.mode = option.value;
          row.title = option.description;
          row.setAttribute('aria-label', option.label);
          row.setAttribute('aria-description', option.description);
          row.onclick = () => choose(option.value);
          const label = document.createElement('strong');
          label.textContent = option.label;
          const description = document.createElement('span');
          description.textContent = option.description;
          row.append(label, description);
          return row;
        }));
      }
      settings = value;
      draw();
    },
  };
}
