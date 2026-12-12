// Both the model list and the valid effort levels belong to the active connection.
const knownModelNames = new Map([['deepseek-flash', 'DeepSeek Flash'], ['deepseek-v4-pro', 'DeepSeek Pro']]);
const shortModelName = label => knownModelNames.get(label) || label.replace(/^DeepSeek[- ]V[\d.]+[- ]/i, 'DeepSeek ');

export function bindComposerModel({api, button, panel, onOpen, onSettings, onModel}) {
  const name = button.querySelector('[data-model-name]');
  const effortBadge = button.querySelector('[data-model-effort]');
  const options = panel.querySelector('[data-model-options]');
  const search = panel.querySelector('[data-model-search]');
  function filter() {
    const query = search.value.trim().toLowerCase();
    for (const row of options.children)
      row.hidden = ![row.dataset.modelOption,row.textContent].some(value => value.toLowerCase().includes(query));
    panel.querySelector('[data-no-model]').hidden = !query || !!options.querySelector('button:not([hidden])');
  }
  search.oninput = filter;
  function modelButton(model) {
    const row = document.createElement('button');
    row.type='button';
    row.dataset.modelOption=model.id;
    const label=document.createElement('span');
    label.textContent=shortModelName(model.label || model.id);
    row.title=model.id;
    row.append(label);
    for (const flag of [model.supportsImages && '读图/黑板', model.efforts?.length && '深度思考']) {
      if (!flag) continue;
      const badge=document.createElement('small');
      badge.textContent=flag;
      row.append(badge);
    }
    return row;
  }
  const effortChoices = panel.querySelector('#composer-model-efforts');
  const effortNote = panel.querySelector('[data-effort-note]');
  const status = panel.querySelector('[data-model-status]');
  const reload = panel.querySelector('[data-model-reload]');
  const writes = new Map();
  let room = null;
  let locked = false;
  let modelOptionsKey, effortOptionsKey;

  function close(returnFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (returnFocus && !button.disabled) button.focus();
  }

  function draw() {
    const models = room?.data?.models || [];
    const selection = room?.selection;
    const model = models.find(item => item.id === selection?.model);
    const efforts = model?.efforts || [];
    const effort = efforts.find(item => item.id === selection?.effort);
    onModel(model);
    const setup = room?.needsSetup === true;
    if(setup)button.dataset.unconfigured='true';
    else delete button.dataset.unconfigured;
    const modelLabel = setup ? '待配置模型' : model?.label || model?.id || '模型';
    name.textContent = shortModelName(modelLabel);
    effortBadge.textContent = effort?.label || effort?.id || '';
    effortBadge.hidden = !effort;
    const buttonLabel = setup ? '模型连接尚未配置，点击前往设置'
      : ['选择模型与思考强度', modelLabel, effortBadge.textContent].filter(Boolean).join('，');
    button.title = buttonLabel;
    button.setAttribute('aria-label', buttonLabel);
    button.disabled = locked || !room;
    if (panel.hidden) return;

    const optionsKey = JSON.stringify(models);
    if (optionsKey !== modelOptionsKey) {
      options.replaceChildren(...models.map(modelButton));
      search.hidden=models.length<=5;
      modelOptionsKey = optionsKey;
    }
    for (const row of options.children) {
      row.disabled=locked;
      row.setAttribute('aria-pressed',String(row.dataset.modelOption===model?.id));
    }
    filter();
    const effortKey = JSON.stringify(efforts);
    if (effortKey !== effortOptionsKey) {
      const labels = efforts.map(item => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'conversation-effort';
        input.value = item.id;
        const caption = document.createElement('span');
        caption.textContent = item.label || item.id;
        label.append(input, caption);
        return label;
      });
      effortChoices.replaceChildren(...labels);
      effortOptionsKey = effortKey;
    }
    for (const radio of effortChoices.querySelectorAll('input')) radio.checked = radio.value === selection?.effort;
    effortChoices.hidden = !efforts.length;
    effortNote.hidden = !model || Boolean(efforts.length);
    effortNote.textContent = model?.effortNote || '当前连接未提供可选的思考档位。';
    const message = room?.error?.message || (room?.pending ? (model ? '正在保存…' : '正在读取模型…') : '');
    status.hidden = !message;
    status.textContent = message;
    reload.hidden = !room?.error;
  }

  function update(context, request) {
    context.error = null;
    const pending = Promise.resolve(request).then(data => {
      if (context.pending !== pending) return;
      context.data = data;
      context.selection = data.selection;
    }).catch(error => {
      if (context.pending !== pending) return;
      context.error = error;
      context.selection = context.data?.selection;
    }).finally(() => {
      if (context.pending === pending) context.pending = null;
      if (room === context) draw();
    });
    context.pending = pending;
    draw();
    return pending;
  }

  function load(context) {
    const previous = writes.get(context.key);
    return update(context, Promise.resolve(previous).then(() => api(context.path)));
  }

  function save(selection) {
    const context = room;
    if (locked || !context?.data) return;
    context.selection = selection;
    const previous = writes.get(context.key);
    const task = Promise.resolve(previous).catch(() => {}).then(() => api(context.path, {
      ...selection, connectionId: context.data.connectionId, modelRevision:context.data.modelRevision,
    }, 'PATCH'));
    // Keep the write ordered even when the user leaves and immediately re-enters this chat.
    const settled = task.catch(() => {});
    writes.set(context.key, settled);
    settled.then(() => { if (writes.get(context.key) === settled) writes.delete(context.key); });
    update(context, task);
  }

  options.addEventListener('click',event=>{
    const id=event.target.closest('button')?.dataset.modelOption;
    const model=room?.data?.models.find(item=>item.id===id);
    if (model && model.id!==room.selection?.model) save({model:id,effort:model.defaultEffort??null});
  });
  panel.addEventListener('keydown',event=>{
    if (![search,options].includes(event.target) && !options.contains(event.target))return;
    const rows=[...options.querySelectorAll('button:not([hidden])')];
    if(event.key==='Enter' && event.target===search){event.preventDefault();rows[0]?.click();return;}
    if(!rows.length||!['ArrowDown','ArrowUp'].includes(event.key))return;
    event.preventDefault();
    const index=rows.indexOf(event.target);
    rows[index===-1?(event.key==='ArrowDown'?0:rows.length-1):(index+(event.key==='ArrowDown'?1:-1)+rows.length)%rows.length].focus();
  });
  effortChoices.addEventListener('change', event => {
    if (event.target.matches('input:checked') && room?.selection) save({...room.selection, effort:event.target.value});
  });
  button.addEventListener('click', () => {
    if (!panel.hidden) return close(true);
    onOpen();
    if (room?.needsSetup) return onSettings();
    search.value='';
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    draw();
    const active=options.querySelector('[aria-pressed=true]')||options.firstElementChild;
    (search.hidden ? active||panel.querySelector('[data-model-close]') : search).focus();
  });
  panel.querySelector('[data-model-close]').addEventListener('click', () => close(true));
  panel.querySelector('[data-model-settings]').addEventListener('click', () => {close(true); onSettings();});
  reload.addEventListener('click', () => {if (room) load(room);});
  document.addEventListener('pointerdown', event => {
    if (!panel.hidden && !button.contains(event.target) && !panel.contains(event.target)) close();
  });
  document.addEventListener('focusin', event => {
    if (!panel.hidden && !button.contains(event.target) && !panel.contains(event.target)) close();
  });
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {event.stopPropagation(); event.preventDefault(); close(true);}
  });
  return {
    close,
    sync(teacherId, config) {
      const needsSetup=config?.configured===false && !config.mock && config.mode!=='mock';
      const key = JSON.stringify([teacherId, config?.id, config?.model, config?.protocol, config?.baseUrl, needsSetup, config?.modelRevision, config?.pendingConnectionConsent?.id]);
      if (teacherId && room?.key === key) return;
      close();
      room = teacherId ? {key, teacherId, needsSetup, path:'/api/teachers/' + encodeURIComponent(teacherId) + '/model'} : null;
      if (room && !room.needsSetup) load(room);
      else draw();
    },
    setLocked(value) {
      locked = value;
      if (locked) close();
      button.disabled = locked || !room;
    },
    refresh() {
      if (room && !room.needsSetup && !room.pending) return load(room);
    },
    selectedModel() {
      return room?.data?.models.find(item => item.id === room?.selection?.model);
    },
    caption(selection) {
      const model = selection.connectionId === room?.data?.connectionId
        ? room?.data?.models.find(item => item.id === selection.model) : null;
      const effort = model?.efforts?.find(item => item.id === selection.effort);
      return [shortModelName(model?.label || selection.model), effort?.label || selection.effort].filter(Boolean).join(' · ');
    },
    async forSend(teacherId) {
      const context = room;
      if (!context || context.teacherId !== teacherId) throw new Error('对话已切换，请重新发送。');
      await context.pending;
      if (room !== context) throw new Error('对话或模型连接已切换，请重新发送。');
      if (context.error) throw new Error('请打开输入框下方的模型选择，重新读取后再发送。' + context.error.message);
      if (!context.data?.selection?.model) throw new Error('请先选择对话模型。');
      const {selection:modelSelection, connectionId, modelRevision, pendingConnectionConsent} = context.data;
      return {modelSelection, connectionId, modelRevision, pendingConnectionConsent};
    }
  };
}
