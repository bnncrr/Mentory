import {usageHtml,bindUsage} from './model-usage.js';
import { escapeHtml as esc } from './text-utils.js';
import { renderMarkdown } from './markdown.js';
import { voiceSettingsHtml, bindVoiceSettings } from './voice-settings.js';
import { classroomTtsSettingsHtml, bindClassroomTtsSettings } from './classroom-tts-settings.js';
import {agentAccessHtml, bindAgentAccess} from './agent-access.js';
import {scheduledTasksHtml, bindScheduledTasks} from './scheduled-tasks.js';
import {capabilitiesHtml, bindCapabilities} from './capability-settings.js';

function documentEditor({ title, hint, value, placeholder, action, back }) {
  return `<form id="notebook-form">
    <div class="notebook-paper">
      <div class="notebook-heading"><label for="notebook-text">${esc(title)}</label>
        <button type="button" id="notebook-preview-toggle" aria-pressed="false">预览</button></div>
      <textarea id="notebook-text" name="markdown" aria-describedby="notebook-hint" placeholder="${esc(placeholder)}">${esc(value)}</textarea>
      <div id="notebook-preview" class="message-content" hidden></div>
    </div>
    <p id="notebook-hint" class="notebook-hint">${esc(hint)}</p>
    <div class="modal-actions"><button type="button" ${back?'data-notebook-back':'data-close-modal'} class="secondary-button">${esc(back||'取消')}</button><button type="submit" class="primary-button">${esc(action)}</button></div>
    <p class="form-status" role="status" id="notebook-status"></p>
  </form>`;
}

function bindDocumentEditor(draft, save) {
  const form = document.querySelector('#notebook-form');
  const input = form.elements.markdown;
  const preview = form.querySelector('#notebook-preview');
  const toggle = form.querySelector('#notebook-preview-toggle');
  const status = form.querySelector('#notebook-status');
  input.oninput = () => { draft.text = input.value; };
  toggle.onclick = () => {
    const opening = preview.hidden;
    preview.hidden = !opening;
    input.hidden = opening;
    toggle.textContent = opening ? '继续编辑' : '预览';
    toggle.setAttribute('aria-pressed', String(opening));
    if (opening) preview.innerHTML = input.value.trim() ? renderMarkdown(input.value) : '<p class="notebook-empty">还没有写下内容。</p>';
    else input.focus();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try { await save(input.value, draft.original); }
    catch (error) { status.textContent = error.message; button.disabled = false; }
  };
}

function savedDraft(drafts, key, original) {
  if (!drafts.has(key)) drafts.set(key, { text: original, original });
  return drafts.get(key);
}

export function openPreferences({ getSnapshot, initialCourseId, initialTeacherId, settings, tab, onConnectionSaved, showModal, closeModal, api, saveAgentAccess, refresh, pullState, toast, connectionForm, bindConnectionForm }) {
  const selected=initialCourseId || '';
  let disposeSpeech,disposeClassroomTts;
  function draw(activeTab) {
    disposeSpeech?.();disposeSpeech=undefined;disposeClassroomTts?.();disposeClassroomTts=undefined;
    const snapshot = getSnapshot();
    const course = snapshot.courses.find(item => item.id === selected);
    if(!settings && selected && !course){
      closeModal();
      toast('这门课已经不可用，请重新打开课程资料。');
      return;
    }
    const original = (course ? course.agreement : snapshot.agreement) ?? '';
    const choices = [['connection','模型连接'], ['usage','模型用量'], ['agent-access','本机工具'], ['capabilities','扩展能力'], ['scheduled-tasks','定时任务'], ['speech','语音输入'], ['classroom-tts','课堂语音']];
    const tabs = settings ? `<div class="modal-tabs settings-tabs">${choices.map(([value,label])=>`<button type="button" data-notebook-tab="${value}" class="${activeTab===value?'active':''}" aria-pressed="${activeTab===value}">${label}</button>`).join('')}</div>` : '';
    const showSettings=(html,hint='')=>showModal('学习空间设置',hint,tabs+'<div class="settings-main">'+html+'</div>');
    if (activeTab === 'speech') {
      showSettings(voiceSettingsHtml);
      disposeSpeech=bindVoiceSettings({api,toast});
    } else if (activeTab === 'classroom-tts') {
      showSettings(classroomTtsSettingsHtml);
      disposeClassroomTts=bindClassroomTtsSettings({api,toast});
    } else if (activeTab === 'usage') {
      showSettings(usageHtml);
      bindUsage({api});
    } else if (activeTab === 'agent-access') {
      showSettings(agentAccessHtml);
      bindAgentAccess({api,saveAgentAccess,getAgentAccess:()=>getSnapshot().config.agentAccess});
    } else if (activeTab === 'capabilities') {
      showSettings(capabilitiesHtml(snapshot));
      bindCapabilities({api,initialTeacherId});
    } else if (activeTab === 'scheduled-tasks') {
      showSettings(scheduledTasksHtml(snapshot));
      bindScheduledTasks({api,initialTeacherId});
    } else if (activeTab === 'connection') {
      showSettings(connectionForm(snapshot.config),onConnectionSaved ? '先设置用于辅导的模型。你的提问和附件已保留，保存后可以继续发送。' : '');
      bindConnectionForm(snapshot.config, {api, pullState, onSaved:onConnectionSaved});
    } else {
      const shared = course && snapshot.agreement ? `<details class="notebook-inherited"><summary>查看本课沿用的全局约定</summary><div class="message-content">${renderMarkdown(snapshot.agreement)}</div></details>` : '';
      const editor = documentEditor({
        title: course ? course.name + '的授课约定' : '我的全局学习约定',
        hint: course ? '写给本课私教，支持 Markdown。也可以请班主任在对话中更新本课约定。' : '班主任和各科私教都会读取这份 Markdown 约定。',
        value: original,
        placeholder: course ? '这门课想怎么学？可以写下参照的教材、喜欢的讲法、作业习惯，或老师需要知道的事情。' : '写下你想走到哪里，眼下最在意什么，以及希望所有老师共同遵循的约定。可以随时补充。',
        action: '保存授课约定',
      });
      showModal(course ? course.name + ' · 授课约定' : '全局学习约定', '', shared + editor);
      bindDocumentEditor({text:original,original}, async (markdown, expectedMarkdown) => {
        await api('/api/preferences', { scope:course?'course':'global', courseId:course?.id, markdown, expectedMarkdown });
        await refresh();
        closeModal();
        toast(course ? course.name + '的授课约定已保存。' : '全局约定已保存，各科老师下一轮会读到。');
      });
    }
    document.querySelectorAll('[data-notebook-tab]').forEach(button => {
      button.onclick = () => {
        if (button.dataset.notebookTab === activeTab) return;
        draw(button.dataset.notebookTab);
        const active=document.querySelector('[data-notebook-tab][aria-pressed=true]');
        active?.focus({preventScroll:true});
        active?.scrollIntoView({block:'nearest',inline:'nearest'});
      };
    });
  }
  draw(settings ? tab ?? 'connection' : 'preferences');
}

export function openCourseProgress({course, showModal, api, refresh, toast, returnToDocument}) {
  const original=course.progress?.markdown||'';
  const draft={original,text:original};
  const editor=documentEditor({title:'下次从这里继续',hint:'记下你和老师已经约定的下一处。',
    placeholder:'例如：下次接着核对第二个例子的第三步。',value:original,action:'保存订正',back:'返回文档'});
  showModal('订正学习进度',course.name,editor);
  const form=document.querySelector('#notebook-form');
  form.querySelector('[data-notebook-back]').onclick=returnToDocument;
  bindDocumentEditor(draft,async(markdown,expectedMarkdown)=>{
    if(markdown!==expectedMarkdown){
      await api('/api/course-progress',{courseId:course.id,markdown,expectedMarkdown});
      await refresh();
    }
    if(!form.isConnected||!form.closest('dialog')?.open)return;
    await returnToDocument();
    toast('学习进度已保存。');
  });
}
