import {escapeHtml as esc} from './text-utils.js';

const phases = {
  absent: '未安装', downloading: '正在下载', verifying: '正在校验', extracting: '正在解压',
  installing: '正在安装', installed: '已安装', failed: '准备失败', cancelling: '正在取消',
};
const settled = phase => ['installed', 'absent', 'failed'].includes(phase);
const mb = bytes => Math.round(Number(bytes || 0) / 1e6) + ' MB';

export const classroomTtsSettingsHtml = '<section class="voice-settings classroom-tts-settings" aria-label="课堂语音设置"><p role="status">正在读取本机课堂语音模型…</p></section>';

export function bindClassroomTtsSettings({api, toast}) {
  const root = document.querySelector('.classroom-tts-settings');
  const dialog = root.closest('dialog');
  const live = () => root.isConnected && dialog.open;
  let latest, busy = false, timer, disposed = false, deleteArmed = null;

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    dialog.removeEventListener('close', dispose);
  }
  dialog.addEventListener('close', dispose);

  function fail(message) {
    if (!live() || disposed) return;
    const node = root.querySelector('[data-tts-error]');
    node.textContent = message;
    node.hidden = false;
  }

  function mount(value) {
    root.innerHTML = `<p class="voice-local-note">视频课堂的讲解音频在本机生成，下载完成后不再经过云端。安装模型不会改变已经生成的课堂。</p>
      <fieldset class="voice-model-list"><legend>本机讲解模型</legend>
      ${value.models.map(model => `<div class="classroom-tts-model" data-tts-row="${esc(model.id)}">
        <input type="radio" name="classroom-tts-model" value="${esc(model.id)}" aria-describedby="tts-meta-${esc(model.id)} tts-state-${esc(model.id)}">
        <label for="tts-${esc(model.id)}"><strong>${esc(model.name)}</strong><small id="tts-meta-${esc(model.id)}">${esc(model.tier)} · ${mb(model.archiveBytes)} · ${esc(model.speakerCount)} 个音色 · ${esc(model.sampleRate / 1000)} kHz</small><small>${esc(model.description)}</small></label>
        <span id="tts-state-${esc(model.id)}" class="tts-row-state"></span>
      </div>`).join('')}</fieldset>
      <p class="classroom-tts-active" data-tts-active></p>
      <p class="classroom-tts-warning" data-tts-warning hidden></p>
      <div class="tts-progress" data-tts-progress hidden><span data-tts-progress-label></span><progress max="100" value="0" aria-label="模型下载进度"></progress></div>
      <div class="tts-actions"><button type="button" class="primary-button" data-tts-prepare>下载并准备</button><button type="button" class="secondary-button" data-tts-cancel hidden>取消下载</button><button type="button" class="text-button" data-tts-delete hidden>删除本地模型</button></div>
      <p class="form-status error" data-tts-error role="status" hidden></p>
      <p class="voice-local-note" data-tts-external hidden>当前由环境变量指定课堂语音，界面只能查看，不能切换或删除。</p>`;
    root.querySelectorAll('[name=classroom-tts-model]').forEach(input => {
      input.id = `tts-${input.value}`;
      input.onchange = () => {
        if (input.disabled) return;
        void submit('/api/settings/classroom-tts', {modelId: input.value, expectedRevision: latest.revision});
      };
    });
    root.querySelector('[data-tts-prepare]').onclick = () => {
      const model = selectedModel();
      if (!model || busy) return;
      if (latest.job?.modelId === model.id) return void submit('/api/settings/classroom-tts/cancel', {modelId: model.id});
      void submit('/api/settings/classroom-tts/prepare', {modelId: model.id, expectedRevision: latest.revision});
    };
    root.querySelector('[data-tts-cancel]').onclick = () => {
      const id = latest.job?.modelId;
      if (id) void submit('/api/settings/classroom-tts/cancel', {modelId: id});
    };
    root.querySelector('[data-tts-delete]').onclick = () => {
      const model = selectedModel();
      if (!model) return;
      if (deleteArmed !== model.id) {
        deleteArmed = model.id;
        paint(latest);
        return;
      }
      deleteArmed = null;
      void submit('/api/settings/classroom-tts/delete', {modelId: model.id, expectedRevision: latest.revision});
    };
  }

  function selectedModel() {
    return latest?.models.find(model => model.id === latest.selected) || null;
  }

  function activeModel() {
    return latest?.models.find(model => model.id === latest.activeId) || null;
  }

  function paint(value) {
    if (disposed || !live()) return;
    if (!latest) mount(value);
    latest = value;
    const selected = selectedModel();
    const active = activeModel();
    const activeJob = value.job;
    for (const row of root.querySelectorAll('[data-tts-row]')) {
      const model = value.models.find(item => item.id === row.dataset.ttsRow);
      const input = row.querySelector('input');
      input.checked = model.id === value.selected;
      input.disabled = busy;
      row.querySelector('.tts-row-state').textContent = phases[model.phase] || '';
      row.classList.toggle('is-installed', model.installed);
      row.classList.toggle('is-failed', model.phase === 'failed');
    }
    const activeNode = root.querySelector('[data-tts-active]');
    activeNode.textContent = active ? `下一节视频课堂使用：${active.name}` : '还没有可用的课堂语音。安装一个模型后，视频课堂才能生成讲解。';
    const warning = root.querySelector('[data-tts-warning]');
    warning.hidden = !(selected && !selected.usable && active);
    warning.textContent = warning.hidden ? '' : `已选择「${selected.name}」，安装完成前仍使用「${active.name}」。`;
    const progress = root.querySelector('[data-tts-progress]');
    const progressLabel = root.querySelector('[data-tts-progress-label]');
    if (activeJob && !settled(activeJob.phase)) {
      progress.hidden = false;
      const total = activeJob.totalBytes || 0;
      const done = activeJob.completedBytes || 0;
      const percent = total ? Math.min(100, Math.round(done / total * 100)) : 0;
      progressLabel.textContent = `${phases[activeJob.phase] || '正在准备'} · ${percent}%${total ? ` · ${mb(done)} / ${mb(total)}` : ''}`;
      progress.querySelector('progress').value = percent;
      progress.querySelector('progress').setAttribute('aria-valuetext', progressLabel.textContent);
      progress.querySelector('progress').textContent = progressLabel.textContent;
    } else {
      progress.hidden = true;
    }
    const prepare = root.querySelector('[data-tts-prepare]');
    const cancel = root.querySelector('[data-tts-cancel]');
    const del = root.querySelector('[data-tts-delete]');
    const installing = activeJob && !settled(activeJob.phase);
    prepare.hidden = !selected || (selected.installed && selected.usable) || installing;
    prepare.disabled = busy || !selected || Boolean(value.external);
    prepare.textContent = selected?.phase === 'failed' ? '重新下载' : '下载并准备';
    cancel.hidden = !installing;
    cancel.disabled = busy;
    del.hidden = !selected || !selected.installed || !selected.deleteAllowed || installing;
    del.disabled = busy;
    del.textContent = deleteArmed === selected?.id ? `确认删除「${selected.name}」` : '删除本地模型';
    root.querySelector('[data-tts-external]').hidden = !value.external;
    for (const input of root.querySelectorAll('[name=classroom-tts-model]')) input.disabled = busy || value.external;
    const modelError = activeJob?.error || (selected?.phase === 'failed' ? selected.error : null);
    if (modelError) fail(modelError.message || '模型准备失败，可以重新下载。');
    else root.querySelector('[data-tts-error]').hidden = true;
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (latest?.job && !settled(latest.job.phase)) timer = setTimeout(() => refresh().catch(() => {}), 500);
  }

  async function refresh() {
    if (disposed || !live() || busy) return;
    const value = await api('/api/settings/classroom-tts');
    paint(value);
  }

  async function submit(path, input) {
    if (busy || !live()) return;
    busy = true;
    clearTimeout(timer);
    root.querySelector('[data-tts-error]').hidden = true;
    try {
      const value = await api(path, input);
      paint(value);
    } catch (error) {
      fail(error.message || '课堂语音设置保存失败，请重试。');
      try { paint(await api('/api/settings/classroom-tts')); } catch {}
    } finally {
      busy = false;
      if (latest) paint(latest);
      schedule();
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && live()) void refresh().catch(() => {});
  });
  void refresh().catch(error => fail(error.message));
  return dispose;
}
