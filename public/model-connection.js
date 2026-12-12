import {escapeHtml as esc} from './text-utils.js';

const protocols = {
  deepseek: 'DeepSeek 原生',
  'openai-completions': 'OpenAI Chat Completions 兼容',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
};
const lessonData = '你的问题和相关的已有课堂上下文会送到这个模型服务。按辅导需要，也会发送所附或所引用的资料、老师从资料中读取的相关内容、板书，以及模型支持时的图片与黑板画面。';

export function connectionConsentHtml({baseUrl, protocol, reason}, model) {
  return `<div class="connection-disclosure">
    <p>发送到 <strong>${esc(baseUrl)}</strong>（${esc(protocols[protocol] ?? protocol)}，模型 ${esc(model)}）。</p>
    ${reason==='credential'?'<p>此连接的 API Key 已更换。请核对新的凭据及其对应账号是否可以接收课堂资料。</p>':''}
    <p>${lessonData}</p>
    <p>确认后，后台定时任务和待恢复的课程群讨论也会使用当前连接。已到时的任务可立即发送任务内容和相关课堂上下文。</p>
  </div>`;
}

export function connectionForm() {
  return '<div class="connection-center"><p role="status">正在读取本机连接…</p></div>';
}

export function bindConnectionForm(snapshot,{host,signal,api,pullState,onSaved}) {
  const center=host.querySelector('.connection-center');
  const access=snapshot.agentAccess;
  const mode=access?.options.find(item=>item.value===access.mode);
  let config, providers, form, fields, selected, preset, draftId, choices, enabled;
  const find=selector=>center.querySelector(selector);
  const status=text=>{find('#settings-status').textContent=text;};
  const sameTarget=p=>p && p.protocol===fields.protocol.value &&
    p.baseUrl.replace(/\/+$/,'')===fields.baseUrl.value.trim().replace(/\/+$/,'');
  const nameOf=p=>p.displayName || providers.find(item=>item.id===p.presetId && item.id!=='custom')?.name || new URL(p.baseUrl).host;

  function show(profile,provider) {
    selected=profile;
    preset=provider || providers.find(item=>item.id===profile?.presetId) ||
      providers.find(item=>item.protocol===profile?.protocol && item.baseUrl===profile?.baseUrl) || providers.at(-1);
    const active=profile?.id===config.id;
    const saved=config.connections.filter(p=>p.saved || p.id===config.id && config.configured || p.hasCredential);
    draftId=crypto.randomUUID();
    center.innerHTML=`<div class="provider-list">
      ${saved.length?`<h2>我的连接</h2>${saved.map(p=>`<button type="button" data-profile="${esc(p.id)}" aria-pressed="${profile?.id===p.id}">
        <span>${esc(nameOf(p))}</span>${p.id===config.id?'<small>默认</small>':''}<em>${esc(p.model)}</em></button>`).join('')}`:''}
      <h2>添加连接</h2>${providers.map(p=>`<button type="button" data-provider="${esc(p.id)}" aria-pressed="${!selected&&preset===p}">${esc(p.name)}</button>`).join('')}
    </div>
    <form id="settings-form" autocomplete="off">
      <h2>${esc(preset.name)}</h2>
      <div id="connection-destination"></div>
      ${onSaved?'<p>已保留提问和附件。启用连接后，回到原对话确认发送。</p>':''}
      <div class="connection-pair">
        <label class="field">连接名称<input name="displayName" required></label>
        <label class="field">凭据来源<select name="environmentKey"></select></label>
      </div>
      <label class="field" data-key>API Key<input type="password" name="apiKey" autocomplete="new-password" spellcheck="false" maxlength="8192">
        <small>密钥仅保存在本机服务端。免密钥的本机服务可留空。</small></label>
      <details class="advanced"${preset.id==='custom'?' open':''}><summary>高级选项</summary>
        <label class="field">接口协议<select name="protocol">${Object.entries(protocols).map(([id,name])=>`<option value="${id}">${name}</option>`).join('')}</select></label>
        <label class="field">API 根地址<input type="url" name="baseUrl" required spellcheck="false" placeholder="https://…/v1"></label>
        <label class="connection-vision"><input type="checkbox" name="supportsImages"> 默认模型支持读图与黑板笔迹</label>
      </details>
      <div class="test-row"><button type="button" class="secondary-button" id="test-connection">检查连接</button>
        <span id="connection-list-status" role="status"></span></div>
      <div class="model-pool" hidden><strong>可用模型</strong>
        <input type="search" data-filter aria-label="筛选可用模型" placeholder="筛选模型">
        <div data-choices></div></div>
      <label class="field">默认模型 ID<input name="model" required spellcheck="false" placeholder="从列表选择或手动填写模型 ID"></label>
      <div class="test-row"><button type="button" class="secondary-button" id="probe-connection">试发测试消息</button>
        <span>可能计费，仅发送固定短句，不含课堂内容。</span></div>
      <p id="connection-inference-status"></p>
      <details class="connection-disclosure"><summary>课堂数据和本机权限</summary>
        <p id="connection-access">${mode?esc('当前老师的本机工具权限为「'+mode.label+'」。'+mode.description):''}</p>
        <p>${lessonData}</p><p>更换服务或密钥后，发送已有课堂内容前需确认。</p>
      </details>
      <div class="connection-actions"><div id="settings-status" role="status"></div>
        <div>${active?'':'<button type="submit" value="standby" class="secondary-button">仅保存备用连接</button>'}
        <button type="submit" value="activate" class="primary-button">${active?'保存并应用':config.configured?'设为默认并启用':'保存并使用'}</button></div>
      </div>
    </form>`;
    form=find('form');
    fields=form.elements;
    fields.displayName.value=profile?nameOf(profile):preset.name;
    fields.protocol.value=profile?.protocol??preset.protocol;
    fields.baseUrl.value=profile?.baseUrl??preset.baseUrl;
    fields.model.value=profile?.model??'';
    fields.supportsImages.checked=profile?.supportsImages??false;
    sourceOptions(profile?.environmentKey);
    resetModels(profile);
    status(active && config.pendingConnectionConsent?'下一次发送课堂内容时需确认目的地。':'');
    form.oninput=event=>{
      if(event.target.matches('[data-filter]'))return filter();
      form.dataset.unsaved='';
      status('');
      if([fields.protocol,fields.baseUrl].includes(event.target)){
        fields.apiKey.value='';
        sourceOptions();
        resetModels();
      }else if(event.target===fields.environmentKey){
        fields.apiKey.value='';
        find('[data-key]').hidden=!!fields.environmentKey.value;
        resetModels();
      }else if(event.target===fields.apiKey)resetModels();
      else if(event.target===fields.model)updateDefault();
      else if(event.target.matches('[data-enable]')){
        if(event.target.checked)enabled.add(event.target.value);
        else enabled.delete(event.target.value);
        if(!fields.model.value && event.target.checked)fields.model.value=event.target.value;
        if(!event.target.checked && fields.model.value===event.target.value)fields.model.value=[...enabled][0]||'';
        updateDefault();
      }
    };
    form.onsubmit=e=>{e.preventDefault();void submit(e.submitter?.value||'standby');};
    find('#test-connection').onclick=()=>void submit('list');
    find('#probe-connection').onclick=()=>void submit('probe');
  }
  function sourceOptions(current) {
    const retained=sameTarget(selected)&&selected.hasCredential&&!selected.environmentKey;
    const env=sameTarget(preset)?preset.environment:[];
    fields.environmentKey.replaceChildren(new Option(retained?'沿用或替换密钥':preset.id==='ollama'?'免密钥或粘贴密钥':'粘贴 API Key',''),
      ...env.map(key=>new Option(key,key)));
    fields.environmentKey.value=current||'';
    find('[data-key]').hidden=!!fields.environmentKey.value;
    fields.apiKey.placeholder=retained?'已配置，留空沿用':'粘贴此服务的密钥';
    find('#connection-destination').textContent=fields.baseUrl.value?'课堂内容将发送至 '+fields.baseUrl.value:'请在高级选项填写根地址';
  }
  function resetModels(profile) {
    choices=profile?.modelIds ?? (sameTarget(preset) ? preset.suggestedModels : undefined) ?? profile?.enabledModels ?? [];
    enabled=new Set(profile?.enabledModels??choices);
    find('#connection-list-status').textContent=profile?.modelListRead?'模型列表已读取。':'读取服务可见的模型，列表尚未验证。';
    renderChoices();
    inference(profile);
  }
  function inference(profile) {
    find('#connection-inference-status').textContent=({
      ready:'推理已通过实际辅导验证。',
      unauthorized:'最近一次辅导鉴权失败（HTTP 401），请检查密钥和模型权限。',
      failed:'最近一次辅导未完成，可在原对话继续。',
    })[profile?.inferenceStatus]??'推理尚未通过实际辅导验证。';
  }
  function filter() {
    const q=find('[data-filter]').value.trim().toLowerCase();
    for(const row of find('[data-choices]').children)row.hidden=!row.querySelector('input').value.toLowerCase().includes(q);
  }
  function updateDefault() {
    for(const row of find('[data-choices]').children){
      const input=row.querySelector('input');
      const active=input.value===fields.model.value;
      input.checked=active||enabled.has(input.value);
      row.querySelector('button').textContent=active?'默认':'设为默认';
      row.querySelector('button').disabled=active;
    }
    inference();
  }
  function renderChoices() {
    find('.model-pool').hidden=!choices.length;
    find('[data-filter]').hidden=choices.length<=5;
    find('[data-filter]').value='';
    find('[data-choices]').innerHTML=choices.map(id=>`<div><label><input type="checkbox" data-enable value="${esc(id)}">${esc(id)}</label>
      <button type="button" data-default="${esc(id)}"></button></div>`).join('');
    updateDefault();
  }
  center.onclick=event=>{
    const button=event.target.closest('button');
    if(!button||center.inert)return;
    const {provider,profile,default:id}=button.dataset;
    if(id){
      fields.model.value=id;
      enabled.add(id);
      form.dataset.unsaved='';
      status('');
      updateDefault();
    }
    if(!provider&&!profile)return;
    if(form.hasAttribute('data-unsaved')&&!confirm('放弃还没有保存的修改？'))return;
    fields.apiKey.value='';
    show(config.connections.find(p=>p.id===profile),providers.find(p=>p.id===provider));
    if(matchMedia('(max-width: 980px)').matches)host.closest('article').scrollTop=0;
  };
  async function submit(action) {
    if(center.inert)return;
    if(!fields.baseUrl.checkValidity()){
      find('.advanced').open=true;
      fields.baseUrl.reportValidity();
      return;
    }
    if(action!=='list'&&!form.reportValidity())return;
    const draft={...Object.fromEntries(new FormData(form)),id:selected?.id??'new',draftId,presetId:preset.id,
      profileRevision:selected?.modelRevision,supportsImages:fields.supportsImages.checked,
      ...(choices.length&&{enabledModels:[...enabled]})};
    const diagnostic=['probe','list'].includes(action);
    center.inert=true;
    status(diagnostic?'正在连接…':'正在保存…');
    try {
      if(diagnostic){
        const result=await api('/api/settings/test',{...draft,mode:action},'POST',{signal});
        if(signal.aborted)return;
        if(action==='probe'){
          status('测试消息已收到回复 · 首字 '+result.firstMs+' ms · 总耗时 '+result.totalMs+' ms');
          return;
        }
        choices=result.models;
        enabled=new Set(choices.filter(id=>!selected?.enabledModels||enabled.has(id)));
        if(choices.length===1&&!fields.model.value)fields.model.value=choices[0];
        renderChoices();
        find('#connection-list-status').textContent=result.message;
        status('');
        return;
      }
      const activate=action==='activate';
      config=await api('/api/settings',{...draft,activate});
      if(!signal.aborted){
        fields.apiKey.value='';
        show(config.connections.find(p=>p.id===config.savedId));
        status(activate?(config.pendingConnectionConsent?'连接已保存，发送课堂内容前需确认。':'连接已保存，已选用于辅导。'):'备用连接已保存，当前连接未变。');
      }
      if(activate){
        await pullState();
        if(!signal.aborted)onSaved?.();
      }
    }catch(error){
      if(!signal.aborted){
        status(error.message);
        if(action==='list')find('#connection-list-status').textContent='未能读取列表，可手填模型 ID。';
      }
    }finally{center.inert=false;}
  }
  api('/api/settings/providers').then(data=>{
    if(signal.aborted)return;
    config=data;
    providers=data.providers;
    const current=data.connections.find(p=>p.id===data.id);
    if(data.configured||current?.saved||current?.hasCredential)show(current);
    else show(null,providers[0]);
  }).catch(error=>{if(!signal.aborted)center.textContent=error.message;});
  return ()=>{if(fields)fields.apiKey.value='';center.remove();};
}
