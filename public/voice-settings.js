import {escapeHtml as esc} from './text-utils.js';
import {workspaceKey} from './workspace-context.js';
import {bindVoiceInput} from './voice-input.js';

const languageNames={auto:'自动识别',zh:'普通话',yue:'粤语',en:'英语',ja:'日语',ko:'韩语'};
const sourceNames={auto:'自动选择','https://huggingface.co':'Hugging Face','https://hf-mirror.com':'HF Mirror 镜像'};
const phases={unprepared:'未安装',standby:'已安装',ready:'已就绪',checking:'正在校验模型',loading:'正在载入模型',waking:'正在唤醒模型',cancelled:'已取消',downloading:'正在下载',cancelling:'正在取消',failed:'准备失败'};
const speechCatalogs=new Map();
const settled=phase=>['ready','standby','failed','unprepared','cancelled'].includes(phase);
const usable=phase=>['ready','standby'].includes(phase);
const mb=bytes=>Math.round(bytes/1e6)+' MB';

export const voiceSettingsHtml='<section class="voice-settings" aria-label="语音输入设置"><p role="status">正在读取本机语音模型…</p></section>';

function statusText(state) {
  if(state.phase==='failed'){
    const failure=state.download;
    if(!failure)return '模型校验或载入失败，请重新准备。';
    const help={storage:'请检查可用磁盘空间和写入权限。',integrity:'文件校验未通过，请重新下载。'};
    return (failure.source?sourceNames[failure.source]||failure.source:'模型')+' 下载失败。'+(help[failure.reason]||'可以换一个下载源再试。');
  }
  if(state.phase==='downloading'&&Number.isFinite(state.completedBytes)) {
    return phases.downloading+' · '+(state.resource||'模型')+' '+mb(state.completedBytes)+(state.totalBytes?' / '+mb(state.totalBytes):'');
  }
  return phases[state.phase]||'正在准备';
}

export function bindVoiceSettings({api,toast}) {
  const root=document.querySelector('.voice-settings'),dialog=root.closest('dialog');
  const live=()=>root.isConnected&&dialog.open;
  const cacheKey=workspaceKey('speech-catalog');
  let latest, busy=false, timer, revision=0, mic, disposed=false;

  function dispose(){disposed=true;clearTimeout(timer);mic?.dispose();dialog.removeEventListener('close',dispose);}
  dialog.addEventListener('close',dispose);
  function schedule() {
    clearTimeout(timer);
    if(latest.providers.some(p=>!settled(p.preparation.phase)))timer=setTimeout(()=>refresh().catch(fail),latest.providers.some(p=>p.preparation.phase==='checking')?200:450);
  }
  function fail(error){
    if(!live()||disposed)return;
    const message=root.querySelector('[data-voice-error]')||root.querySelector('[role=status]');
    message.textContent=error.message;message.hidden=false;
  }
  function mount(value) {
    const first=value.providers[0];
    const options=(values,names)=>values.map(id=>'<option value="'+esc(id)+'">'+esc(names[id]||id)+'</option>').join('');
    root.innerHTML='<fieldset class="voice-model-list"><legend>本机识别模型</legend>'+
      value.providers.map(p=>'<label class="voice-model"><input type="radio" name="speech-model" value="'+esc(p.id)+'"><span><strong>'+esc(p.name)+'</strong><small>'+
        (p.precision==='int8'?'轻量版':'全精度版')+' · '+mb(p.downloadBytes)+'</small></span><span data-model-status="'+esc(p.id)+'"></span></label>').join('')+
      '</fieldset><div class="field-row voice-choices"><label class="field">识别语言<select name="language">'+options(first.languages,languageNames)+'</select></label>'+
      '<label class="field">模型下载源<select name="downloadSource">'+options(['auto',...first.downloadSources],sourceNames)+'</select></label></div>'+
      '<p class="voice-local-note">下载后可离线使用。录音只在本机转写。</p><div class="voice-prepare"><span data-voice-state role="status"></span>'+
      '<progress hidden aria-label="模型下载进度"></progress><button type="button" class="secondary-button" data-model-prepare hidden></button>'+
      '<button type="button" class="secondary-button" data-try-voice aria-label="试录一句" hidden>试录一句</button></div>'+
      '<div class="voice-test-panel" hidden><span role="status"></span><button type="button" data-voice-action hidden></button><button type="button" data-voice-dismiss aria-label="取消试录">×</button></div>'+
      '<output class="voice-transcript" hidden aria-label="试录结果"></output><p class="form-status error" data-voice-error role="status" hidden></p>';
    const trial=root.querySelector('[data-try-voice]'),output=root.querySelector('output');
    mic=bindVoiceInput({button:trial,input:document.createElement('textarea'),panel:root.querySelector('.voice-test-panel'),micTitle:'试录一句',
      context:()=>live()?latest.selection.providerId:null,locked:()=>busy,toast,
      onTranscript:text=>{output.hidden=false;output.textContent=text;trial.focus();}});
    root.onchange=event=>{
      const input=event.target;
      const key=input.name==='speech-model'?'providerId':input.name;
      if(!['providerId','language','downloadSource'].includes(key))return;
      mic.cancel();output.hidden=true;void submit('/api/speech/settings',{[key]:input.value});
    };
    root.querySelector('[data-model-prepare]').onclick=()=>{
      const {selection,providers}=latest;
      const item=providers.find(p=>p.id===selection.providerId);
      const cancel=latest.preparing===item.id;
      void submit('/api/speech/'+(cancel?'cancel':'prepare'),{providerId:selection.providerId,downloadSource:selection.downloadSource});
    };
  }
  function paint(value) {
    if(disposed||!live())return;
    if(!latest)mount(value);
    latest=value;
    speechCatalogs.set(cacheKey,value);
    const {selection,providers}=value,selected=providers.find(p=>p.id===selection.providerId),state=selected.preparation;
    const preparing=value.preparing===selected.id;
    for(const radio of root.querySelectorAll('[name=speech-model]')){
      const item=providers.find(p=>p.id===radio.value);
      radio.checked=item.id===selected.id;radio.disabled=busy||preparing;
      radio.closest('label').querySelector('[data-model-status]').textContent=phases[item.preparation.phase]||'';
    }
    for(const select of root.querySelectorAll('select')){
      select.value=selection[select.name];select.disabled=busy||(preparing&&select.name==='downloadSource');
    }
    const stateLabel=root.querySelector('[data-voice-state]');
    stateLabel.textContent=usable(state.phase)?'可以录音':state.phase==='unprepared'?'首次下载约 '+mb(selected.downloadBytes):statusText(state);
    const progress=root.querySelector('progress');
    progress.hidden=state.phase!=='downloading';
    if(state.totalBytes){progress.max=state.totalBytes;progress.value=state.completedBytes||0;}else progress.removeAttribute('value');
    const prepare=root.querySelector('[data-model-prepare]');
    prepare.hidden=usable(state.phase)||state.phase==='waking'||state.phase==='cancelling'||(state.phase==='checking'&&!preparing);
    prepare.disabled=busy;prepare.textContent=preparing?'取消下载与准备':state.phase==='failed'?'重新下载并准备':'下载并准备';
    const tryVoice=root.querySelector('[data-try-voice]');tryVoice.hidden=!usable(state.phase);tryVoice.disabled=busy;
    schedule();
  }
  async function refresh() {
    if(disposed||!live()||busy)return;
    const seq=++revision,value=await api('/api/speech/settings');
    if(seq===revision)paint(value);
  }
  async function submit(path,input) {
    if(busy||!live())return;
    ++revision;busy=true;clearTimeout(timer);root.querySelector('[data-voice-error]').hidden=true;
    for(const control of root.querySelectorAll('input, select, [data-model-prepare], [data-try-voice]'))control.disabled=true;
    let value=latest;
    try{
      const result=await api(path,input);
      value=result.providers?result:await api('/api/speech/settings');
    }catch(error){
      fail(error);
      try{value=await api('/api/speech/settings');}catch{}
    }finally{busy=false;paint(value);}
  }
  const cached=speechCatalogs.get(cacheKey);
  if(cached)paint(cached);
  void refresh().catch(fail);
  return dispose;
}
