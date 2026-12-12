import {escapeHtml as esc} from './text-utils.js';

const endpoint = '/api/settings/capabilities';
const kinds = {mcp:'MCP 服务', skill:'技能', pack:'技能包'};
const states = {ready:'已就绪', connecting:'正在连接', error:'连接失败', 'needs-approval':'待授权'};

export function capabilitiesHtml(snapshot) {
  if (!snapshot.config?.configured || snapshot.config.mock) {
    return '<p class="field-hint" role="status">连接模型后可以管理扩展能力。</p><div class="modal-actions"><button type="button" class="primary-button" data-section="connection">设置模型连接</button></div>';
  }
  return `<section id="capability-settings" aria-label="扩展能力">
    <label class="field">查看老师私聊<select name="teacherId" disabled></select></label>
    <p class="field-hint" data-capability-scope></p>
    <div class="modal-actions">
      <button type="button" class="secondary-button" data-capability-action="refresh">刷新状态</button>
      <button type="button" class="primary-button" data-capability-action="create" disabled>添加能力</button>
    </div>
    <div data-capability-editor></div>
    <p class="form-status" role="status" aria-live="polite">正在读取扩展能力…</p>
    <ul class="scheduled-tasks" aria-label="共享能力"></ul>
  </section>`;
}

function capabilityRow(item, teacher, active, confirmation) {
  const name = esc(item.name);
  const attached = teacher?.attached.includes(item.name);
  const kind = item.kind === 'mcp' ? (item.transport === 'stdio' ? '本机 MCP' : 'HTTP MCP') : kinds[item.kind];
  const state = attached ? (active ? states[teacher.states[item.name]] ?? '已启用' : '权限收紧，已暂停') : '';
  const details = item.items?.join('、') || item.origin || item.command?.map(part => JSON.stringify(part)).join(' ');
  const button = (action, label, disabled = false) => `<button type="button" class="secondary-button" data-capability-action="${action}" data-capability-name="${name}" aria-label="${label} ${name}"${disabled ? ' disabled' : ''}>${label}</button>`;
  return `<li><div class="scheduled-task-title"><strong>${name}</strong><span>${esc([kind,state].filter(Boolean).join(' · '))}</span></div>
    ${item.description ? `<p>${esc(item.description)}</p>` : ''}${details ? `<p><code>${esc(details)}</code></p>` : ''}
    ${item.command && !item.approved ? '<p class="field-hint">允许后，此命令可按本机用户权限运行。</p>' : ''}
    <div class="scheduled-task-footer">
      ${item.command && !item.approved ? button('approve','授权本机命令',!active) : ''}
      ${button('attach', attached ? '停用' : '启用', !teacher || !active && !attached)}
      ${button('edit','编辑')}${button('delete',confirmation === item.name ? '确认删除' : '删除')}
    </div></li>`;
}

function formHtml(item, items) {
  const heading = item ? '编辑 ' + esc(item.name) : '添加能力';
  return `<form id="capability-form" aria-label="${heading}">
    <label class="field">名称<input name="capabilityName" required maxlength="32" autocomplete="off" placeholder="my-tool" value="${esc(item?.name ?? '')}"${item ? ' readonly' : ''}></label>
    <label class="field">类型<select name="kind"${item ? ' disabled' : ''}>${Object.entries(kinds).map(([value,label]) => `<option value="${value}"${value === item?.kind ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
    <label class="field">用途<input name="description" maxlength="2000" value="${esc(item?.description ?? '')}"></label>
    <label class="field" data-capability-fields="mcp">连接方式<select name="transport"><option value="streamable-http">HTTP 服务</option><option value="stdio"${item?.transport === 'stdio' ? ' selected' : ''}>本机命令</option></select></label>
    <fieldset class="schedule-fields" data-capability-fields="streamable-http" aria-label="HTTP 服务">
      <label class="field">服务地址<input name="url" type="url" autocomplete="off" placeholder="${esc(item?.origin ? `保留 ${item.origin} 下的已有地址` : 'https://example.org/mcp')}"></label>
      <label class="field">请求头（JSON）<textarea name="headers" placeholder="${esc(item?.headerNames?.length ? '已配置 ' + item.headerNames.join('、') : '{"Authorization":"Bearer $DSH_SECRET_MY_KEY"}')}"></textarea><small>编辑时留空会保留原设置，填入 {} 可清空。可用密钥引用。</small></label>
    </fieldset>
    <fieldset class="schedule-fields" data-capability-fields="stdio" aria-label="本机命令">
      <label class="field">命令<input name="command" autocomplete="off" placeholder="${esc(item?.command?.[0] ?? '')}"></label>
      <label class="field">参数（每行一个）<textarea name="args" placeholder="${esc(item?.command?.length > 1 ? '保留原参数' : '')}"></textarea></label>
      ${item?.command?.length > 1 ? '<label><input type="checkbox" name="clearArgs">清空原参数</label>' : ''}
      <label class="field">环境变量（JSON）<textarea name="env" placeholder="${esc(item?.envNames?.length ? '已配置 ' + item.envNames.join('、') : '{"API_KEY":"$DSH_SECRET_MY_KEY"}')}"></textarea><small>编辑时留空会保留原设置，填入 {} 可清空。可用密钥引用。</small></label>
      <label><input type="checkbox" name="approved" required>允许按本机用户权限执行此命令</label>
    </fieldset>
    <label class="field" data-capability-fields="skill">技能指引<textarea name="content" rows="6" required>${esc(item?.content ?? '')}</textarea></label>
    <fieldset class="schedule-fields" data-capability-fields="pack"><legend>包内能力</legend>
      ${items.filter(entry => entry.kind !== 'pack').map(entry => `<label class="field-row"><input type="checkbox" name="members" value="${esc(entry.name)}"${item?.items?.includes(entry.name) ? ' checked' : ''}>${esc(entry.name)}</label>`).join('') || '<p class="field-hint">保存一项 MCP 服务或技能后，即可加入这个包。</p>'}
    </fieldset>
    <div class="modal-actions"><button type="button" class="secondary-button" data-capability-action="cancel">取消</button><button class="primary-button">保存能力</button></div>
  </form>`;
}

function parseMap(value, label) {
  let result;
  try { result = JSON.parse(value); } catch { throw Error(label + '应为 JSON 对象。'); }
  if (!result || Array.isArray(result) || typeof result !== 'object' || Object.values(result).some(item => typeof item !== 'string')) {
    throw Error(label + '应为值均为字符串的 JSON 对象。');
  }
  return result;
}

function formValues(form, original) {
  const fields = form.elements;
  const kind = fields.kind.value;
  const input = {action:'save', kind, name:fields.capabilityName.value.trim(), revision:original?.revision};
  if (fields.description.value !== original?.description) input.description = fields.description.value;
  if (kind === 'skill' && fields.content.value !== original?.content) input.content = fields.content.value;
  if (kind === 'pack') input.items = [...form.querySelectorAll('[name="members"]:checked')].map(field => field.value);
  if (kind === 'mcp') {
    input.transport = fields.transport.value;
    if (input.transport === 'stdio') {
      if (fields.command.value.trim()) input.command = fields.command.value.trim();
      if (fields.args.value || fields.clearArgs?.checked) input.args = fields.clearArgs?.checked ? [] : fields.args.value.split(/\r?\n/).filter(Boolean);
      if (fields.env.value.trim()) input.env = parseMap(fields.env.value, '环境变量');
      input.approved = fields.approved.checked;
    } else {
      if (fields.url.value.trim()) input.url = fields.url.value.trim();
      if (fields.headers.value.trim()) input.headers = parseMap(fields.headers.value, '请求头');
    }
  }
  return input;
}

export function bindCapabilities({host,api,initialTeacherId}) {
  const root = host.querySelector('#capability-settings');
  if (!root) return;
  const target = root.querySelector('select');
  const scope = root.querySelector('[data-capability-scope]');
  const status = root.querySelector('[role="status"]');
  const list = root.querySelector('ul');
  const editor = root.querySelector('[data-capability-editor]');
  let selected = initialTeacherId, view, editing, confirmation, busy = false;

  function renderList() {
    const teacher = view.teachers.find(entry => entry.id === selected);
    list.innerHTML = view.items.map(item => capabilityRow(item, teacher, view.active, confirmation)).join('') || '<li class="notebook-empty">还没有保存扩展能力。</li>';
  }

  function draw() {
    const counter = new Map();
    target.replaceChildren(...view.teachers.map(teacher => {
      const key = [teacher.course,teacher.name].filter(Boolean).join(' · ');
      const count = (counter.get(key) ?? 0) + 1;
      counter.set(key, count);
      return new Option(key + (count > 1 ? `（${count}）` : ''),teacher.id);
    }));
    selected = view.teachers.some(teacher => teacher.id === selected) ? selected : target.value;
    target.value = selected;
    scope.textContent = view.active ? '仅在启用能力的老师私聊中运行。' : '当前权限已暂停扩展能力。可在「本机工具」中切换权限。';
    renderList();
  }

  async function refresh(input, message) {
    busy = true;
    root.inert = true;
    status.textContent = input ? '正在保存…' : '正在读取扩展能力…';
    try {
      const result = await api(endpoint,input);
      if (!root.isConnected) return;
      if (!result.available) { status.textContent = '请先连接模型，再管理扩展能力。'; return; }
      view = result;
      confirmation = null;
      if (input?.action === 'save') closeEditor();
      draw();
      target.disabled = false;
      root.querySelector('[data-capability-action="create"]').disabled = false;
      status.textContent = message ?? '';
    } catch (error) { status.textContent = error.message; }
    finally { busy = root.inert = false; }
  }

  function closeEditor() { editing = undefined; editor.replaceChildren(); }

  function openEditor(item) {
    editing = item;
    editor.innerHTML = formHtml(item, view.items);
    const form = editor.querySelector('form');
    form.oninput = () => { form.dataset.unsaved = ""; };
    const fields = form.elements;
    const sync = () => {
      const {kind,transport} = fields;
      for (const section of form.querySelectorAll('[data-capability-fields]')) {
        const type = section.dataset.capabilityFields;
        const visible = kind.value === type || kind.value === 'mcp' && type === transport.value;
        section.hidden = !visible;
        for (const control of section.querySelectorAll('input,select,textarea')) control.disabled = !visible;
      }
      fields.command.required = item?.transport !== 'stdio';
      fields.url.required = item?.transport !== 'streamable-http';
      fields.description.required = kind.value === 'skill';
    };
    fields.kind.onchange = fields.transport.onchange = sync;
    form.onsubmit = event => {
      event.preventDefault();
      if (busy) return;
      try { void refresh(formValues(form, editing),'能力已保存。'); }
      catch (error) { status.textContent = error.message; }
    };
    sync();
    (item ? fields.description : fields.capabilityName).focus();
  }

  target.onchange = () => { selected = target.value; confirmation = null; renderList(); };
  root.onclick = event => {
    const button = event.target.closest('[data-capability-action]');
    if (!button || busy) return;
    const {capabilityAction:action,capabilityName:name} = button.dataset;
    if (action === 'refresh') { void refresh(); return; }
    if (action === 'create') { openEditor(); return; }
    if (action === 'cancel') { closeEditor(); list.querySelector('button')?.focus(); return; }
    const item = view.items.find(entry => entry.name === name);
    if (action === 'edit') { openEditor(item); return; }
    if (action === 'delete' && confirmation !== name) {
      confirmation = name;
      renderList();
      list.querySelector(`[data-capability-action="delete"][data-capability-name="${CSS.escape(name)}"]`)?.focus();
      return;
    }
    const input = {action,name,revision:item.revision};
    const teacher = view.teachers.find(entry => entry.id === selected);
    if (action === 'attach') Object.assign(input,{teacherId:teacher.id,attached:!teacher.attached.includes(name)});
    void refresh(input, action === 'delete' ? '能力已删除。' : action === 'approve' ? '本机命令已获授权。' : input.attached ? '已在私聊启用。' : '已在私聊停用。');
  };
  void refresh();
}
