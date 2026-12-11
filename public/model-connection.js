import {escapeHtml as esc} from './text-utils.js';

const protocols = {
  deepseek: { name: 'DeepSeek 原生', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
  'openai-completions': { name: 'OpenAI Chat Completions 兼容', baseUrl: '', model: '', images: true },
  'openai-responses': { name: 'OpenAI Responses', baseUrl: 'https://api.openai.com/v1', model: '', images: true },
  'anthropic-messages': { name: 'Anthropic Messages', baseUrl: 'https://api.anthropic.com', model: '', images: true },
  ollama: {name:'本机 Ollama（免 API Key）',baseUrl:'http://127.0.0.1:11434/v1',model:'',wireProtocol:'openai-completions',images:false},
};
function profileChoice(profile) {
  if(profile?.protocol!=='openai-completions')return profile?.protocol??'openai-completions';
  const url=new URL(profile.baseUrl);
  return ['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&url.port==='11434'?'ollama':profile.protocol;
}
const lessonData = '你的问题和相关的已有课堂上下文会送到这个模型服务。按辅导需要，也会发送所附或所引用的资料、老师从资料中读取的相关内容、板书，以及模型支持时的图片与黑板画面。';

export function connectionConsentHtml({baseUrl, protocol, reason}, model) {
  return `<div class="connection-disclosure">
    <p>发送到 <strong>${esc(baseUrl)}</strong>（${esc(protocols[protocol]?.name ?? protocol)}，模型 ${esc(model)}）。</p>
    ${reason==='credential'?'<p>此连接的 API Key 已更换。请核对新的凭据及其对应账号是否可以接收课堂资料。</p>':''}
    <p>${lessonData}</p>
    <p>确认后，后台定时任务和待恢复的课程群讨论也会使用当前连接。已到时的任务可立即发送任务内容和相关课堂上下文。</p>
  </div>`;
}

export function connectionForm(config={}) {
  return `<form id="settings-form" autocomplete="off">
    <div class="connection-body">
    <details class="connection-disclosure"${config.configured?'':' open'}>
      <summary>课堂数据和本机权限</summary>
      <p id="connection-destination">目的地由下方的 API 根地址和接口协议决定。</p>
      <p id="connection-access"></p>
      <p>${lessonData}</p>
      <p>权限可在「本机工具」中调整。更换服务或 API Key 后，发送已有课堂内容前需要确认。</p>
    </details>
    <label class="field">使用的连接<select name="id"></select></label>
    <label class="field">接口协议<select name="protocol">${Object.entries(protocols).map(([id,p])=>`<option value="${id}">${p.name}</option>`).join('')}</select></label>
    <label class="field">API 根地址<input type="url" name="baseUrl" required spellcheck="false" placeholder="https://…/v1">
      <small id="connection-endpoint-hint"></small></label>
    <label class="field">API Key<input type="password" name="apiKey" autocomplete="new-password" spellcheck="false" maxlength="8192" aria-describedby="connection-key-hint">
      <small id="connection-key-hint"></small></label>
    <label class="field">默认模型 ID<input name="model" list="connection-model-list" required spellcheck="false" placeholder="填写服务提供的模型 ID"><datalist id="connection-model-list"></datalist></label>
    <label class="connection-vision"><input type="checkbox" name="supportsImages"> 此模型支持读图与黑板笔迹</label>
    <p class="field-hint">纯文字模型可以取消勾选。</p>
    <div class="connection-feedback">
    <div class="form-status" id="settings-status" role="status" aria-live="polite"></div>
    <p id="connection-list-status" class="field-hint" role="status"></p>
    <p id="connection-inference-status" class="field-hint" role="status"></p>
    </div>
    </div>
    <div class="modal-actions"><button type="button" id="test-connection" class="secondary-button">读取模型列表</button><button class="primary-button">保存并使用</button></div>
  </form>`;
}

export function bindConnectionForm(config, {api, pullState, onSaved}) {
  const form = document.querySelector('#settings-form');
  const fields = form.elements;
  const status = form.querySelector('#settings-status');
  const listStatus = form.querySelector('#connection-list-status');
  const inferenceStatus = form.querySelector('#connection-inference-status');
  const access = form.querySelector('#connection-access');
  const accessMode = config.agentAccess?.options.find(option => option.value === config.agentAccess.mode);
  access.textContent = accessMode ? '当前老师的本机工具权限为「' + accessMode.label + '」。' + accessMode.description : '';
  const models = form.querySelector('#connection-model-list');
  const modelList = ids => { models.replaceChildren(...ids.map(id => new Option(id, id))); };
  let selected, checkedList, visionOverride;
  const wireProtocol=()=>protocols[fields.protocol.value].wireProtocol??fields.protocol.value;
  const officialDeepSeek = () => {
    const protocol = wireProtocol();
    const root = fields.baseUrl.value.trim().replace(/\/+$/, '');
    if (['deepseek','anthropic-messages'].includes(protocol) && root.replace(/\/v1$/,'') === 'https://api.deepseek.com/anthropic') return true;
    return ['deepseek','openai-completions','openai-responses'].includes(protocol) &&
      ['https://api.deepseek.com','https://api.deepseek.com/v1'].includes(root);
  };
  const resetList = () => modelList(officialDeepSeek() ? ['deepseek-flash','deepseek-v4-pro'] : []);
  function updateVerification() {
    const unchangedService = selected?.protocol === wireProtocol() &&
      selected.baseUrl.replace(/\/+$/, '') === fields.baseUrl.value.trim().replace(/\/+$/, '') && !fields.apiKey.value;
    const unchangedModel = unchangedService && selected.model === fields.model.value.trim() &&
      selected.supportsImages === fields.supportsImages.checked;
    listStatus.textContent = checkedList ?? (unchangedService && selected.modelListRead
      ? '模型列表已读取。' : '模型列表尚未验证。');
    const inference = unchangedModel ? selected.inferenceStatus : 'unverified';
    inferenceStatus.textContent = {
      ready: '推理已通过实际辅导验证。',
      unauthorized: '最近一次辅导鉴权失败（HTTP 401）。请检查此模型的推理权限和 API Key。',
      failed: '最近一次辅导未完成。可在原对话查看并继续。',
    }[inference] ?? '推理尚未通过实际辅导验证。';
  }
  function updateHints() {
    const flash = fields.model.value === 'deepseek-flash' ||
      (officialDeepSeek() && ['deepseek-v4-flash','deepseek-v4-flash-vision-exp'].includes(fields.model.value));
    const known = (fields.protocol.value === 'deepseek' || officialDeepSeek()) && (flash || fields.model.value === 'deepseek-v4-pro');
    fields.supportsImages.disabled = known;
    const model=fields.model.value.trim().toLowerCase();
    const imageHint=/(?:gpt-4o|claude-(?:3|4|sonnet|opus|haiku)|gemini|qwen[^\s]*-vl|llava|vision)/.test(model) ? true
      : /(?:reasoner|deepseek-v4-pro)/.test(model) ? false : protocols[fields.protocol.value].images??false;
    fields.supportsImages.checked = known ? flash : visionOverride??imageHint;
    const retained = selected?.hasCredential && selected.protocol === wireProtocol()
      && selected.baseUrl.replace(/\/+$/,'') === fields.baseUrl.value.trim().replace(/\/+$/,'');
    const ollama=fields.protocol.value==='ollama';
    fields.apiKey.placeholder = retained ? '当前连接已配置，留空沿用' : ollama ? '本机 Ollama 可留空' : '粘贴此服务的 API Key';
    form.querySelector('#connection-key-hint').textContent = retained
      ? '重新粘贴即可替换。密钥只保存在本机服务端。' : ollama
      ? '本机 Ollama 无需填写 API Key，点「读取模型列表」即可选择已拉取的模型。'
      : '密钥只保存在本机服务端。未启用鉴权的本机服务可留空。';
    form.querySelector('#connection-endpoint-hint').textContent = ollama
      ? '使用 Ollama 的本机兼容地址，包含 /v1。'
      : '填写服务根地址，省略 messages、responses 或 chat/completions。';
    const base = fields.baseUrl.value.trim();
    form.querySelector('#connection-destination').textContent = base
      ? '课堂内容的目的地为 ' + base + '（' + protocols[fields.protocol.value].name + '）。'
      : '目的地由下方的 API 根地址和接口协议决定。';
    updateVerification();
  }
  function choose(id) {
    const profiles = config.connections || [];
    selected = profiles.find(p => p.id === id);
    fields.id.replaceChildren(...profiles.map(p=>new Option(p.model+' · '+new URL(p.baseUrl).host, p.id)),new Option('＋ 新建模型连接','new'));
    fields.id.value = selected?.id || 'new';
    fields.protocol.value = profileChoice(selected);
    fields.baseUrl.value = selected?.baseUrl || '';
    fields.model.value = selected?.model || '';
    fields.apiKey.value = '';
    visionOverride = selected?.saved ? selected.supportsImages : undefined;
    checkedList = undefined;
    const active = config.id === selected?.id && config.configured;
    status.textContent = selected?.saved ? '连接已保存。' : '连接尚未保存。';
    if (active) status.textContent = selected.saved
      ? (config.pendingConnectionConsent ? '连接已保存，课堂发送时需确认。' : '连接已保存，已选用于辅导。')
      : '当前连接已配置。';
    resetList(); updateHints();
  }
  fields.id.onchange = () => choose(fields.id.value);
  fields.protocol.onchange = () => {
    const example = protocols[fields.protocol.value];
    fields.baseUrl.value = example.baseUrl;
    fields.model.value = example.model;
    fields.apiKey.value = '';
    checkedList = undefined;
    status.textContent = '';
    resetList(); updateHints();
  };
  fields.baseUrl.oninput = () => {
    checkedList = undefined;
    status.textContent = '地址有待保存。';
    if (fields.apiKey.value) {
      fields.apiKey.value = '';
      status.textContent = '地址已更改，请填写这个服务的 API Key。';
    }
    resetList();
    updateHints();
  };
  fields.model.oninput = updateHints;
  fields.supportsImages.onchange = () => {visionOverride=fields.supportsImages.checked;updateVerification();};
  fields.apiKey.oninput = () => { checkedList = undefined; resetList(); updateVerification(); };
  async function submit(save) {
    if (!(save ? form.reportValidity() : fields.baseUrl.reportValidity())) return;
    const draft = Object.fromEntries(new FormData(form));
    draft.protocol=wireProtocol();
    if (selected) draft.profileRevision = selected.modelRevision;
    draft.supportsImages = fields.supportsImages.checked;
    const controls = [...form.querySelectorAll('input,select,button')];
    controls.forEach(el => { el.disabled = true; });
    status.textContent = save ? '正在保存…' : '正在读取模型列表…';
    try {
      if (save) {
        config = await api('/api/settings', draft);
        choose(config.id);
        await pullState();
        if (form.isConnected && form.closest('dialog')?.open) onSaved?.();
      } else {
        const result = await api('/api/settings/test', draft);
        modelList(result.models);
        if (!fields.model.value && result.models.length === 1) fields.model.value = result.models[0];
        checkedList = result.message;
        status.textContent = selected?.saved ? '连接已保存。' : '连接尚未保存。';
      }
    } catch (error) {
      if (!save) checkedList = '本次未能读取模型列表。';
      status.textContent = error.message;
    }
    finally {
      controls.forEach(el => {el.disabled = false;});
      updateHints();
      if (form.isConnected && form.closest('dialog')?.open) {
        const body=form.querySelector('.connection-body');
        body.scrollTop=body.scrollHeight;
      }
    }
  }
  form.onsubmit = event => {event.preventDefault(); void submit(true);};
  form.querySelector('#test-connection').onclick = () => void submit(false);
  choose(config.id || 'default');
}
