import { escapeHtml as esc } from './text-utils.js';

const clockKinds = [['at','仅一次'],['daily','每天'],['weekly','每周'],['every','固定间隔']];
const statusLabel = { scheduled: '等待到时', overdue: '待送达', paused: '已暂停', finished: '已结束' };
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const timeText = value => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));

function targets(snapshot) {
  const entries = [];
  const advisor = snapshot.teachers.find(teacher => teacher.id === 'advisor');
  if (advisor) entries.push({ id: advisor.id, label: '班主任' });
  for (const course of snapshot.courses.filter(item => !item.archived)) {
    const contacts = snapshot.teachers.filter(item => item.courseId === course.id);
    const groups = (snapshot.groups ?? []).filter(item => item.courseId === course.id);
    const seen = new Map();
    for (const contact of [...contacts, ...groups]) {
      const name = contact.name + (contact.role === 'group' ? '（群）' : '');
      const index = (seen.get(name) ?? 0) + 1;
      seen.set(name, index);
      entries.push({ id: contact.id, label: course.name + ' · ' + name + (index > 1 ? '（' + index + '）' : '') });
    }
  }
  return entries;
}

export function scheduledTasksHtml(snapshot) {
  if (!snapshot.config?.configured || snapshot.config.mock) {
    return '<p class="field-hint" role="status">连接模型后就可以设置定时任务。</p><div class="modal-actions"><button type="button" class="primary-button" data-section="connection">设置模型连接</button></div>';
  }
  return `<section id="schedule-settings" aria-label="定时任务">
    <label class="field">交付到<select name="teacherId">${targets(snapshot).map(({ id, label }) => `<option value="${esc(id)}">${esc(label)}</option>`).join('')}</select></label>
    <ul class="scheduled-tasks" aria-label="当前会话的定时任务"></ul>
    <details class="schedule-editor"><summary>添加定时任务</summary>
      <form id="scheduled-task-form">
        <fieldset class="schedule-fields" disabled>
          <label class="field">任务名称<input name="title" maxlength="120" required></label>
          <label class="field">让老师做什么<textarea name="prompt" rows="3" required></textarea></label>
          <label class="field">何时执行<select name="kind">${clockKinds.map(([value,label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
          <label class="field" data-schedule-timing="at">日期与时间<input name="at" type="datetime-local" required></label>
          <label class="field" data-schedule-timing="daily weekly" hidden>时间<input name="time" type="time" disabled></label>
          <fieldset class="schedule-weekdays" data-schedule-timing="weekly" hidden disabled><legend>星期</legend>${['一','二','三','四','五','六','日'].map((label,index) => `<label><input type="checkbox" name="weekday" value="${index+1}">${label}</label>`).join('')}</fieldset>
          <label class="field" data-schedule-timing="every" hidden>间隔（分钟）<input name="minutes" type="number" min="1" max="10080" disabled></label>
          <p class="field-hint">按本机时间设置（${esc(zone())}）。Mentory 运行时会把任务发到所选会话。</p>
          <div class="modal-actions"><button class="primary-button">保存定时任务</button></div>
        </fieldset>
      </form>
    </details>
    <p class="form-status" role="status" aria-live="polite">正在读取定时任务…</p>
  </section>`;
}

function scheduleTiming(form) {
  const { kind, at, time, minutes } = form.elements;
  if (kind.value === 'at') {
    const date = new Date(at.value);
    const local = Number.isFinite(date.getTime()) && new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0,16);
    if (local !== at.value.slice(0,16)) throw Error('这个本机时间不存在，请选择其他时间。');
    if (date.getTime() <= Date.now()) throw Error('请选择将来的执行时间。');
    return { kind: 'at', at: date.toISOString() };
  }
  if (kind.value === 'every') return { kind: 'every', minutes: minutes.valueAsNumber };
  if (kind.value === 'daily') return { kind: 'daily', time: time.value, timeZone: zone() };
  const weekdays = [...form.querySelectorAll('[name="weekday"]:checked')].map(day => Number(day.value));
  if (!weekdays.length) throw Error('请选择至少一天。');
  return { kind: 'weekly', time: time.value, timeZone: zone(), weekdays };
}

export function bindScheduledTasks({host,api,initialTeacherId}) {
  const root = host.querySelector('#schedule-settings');
  if (!root) return;
  const target = root.querySelector('[name="teacherId"]');
  const form = root.querySelector('#scheduled-task-form');
  const fields = form.querySelector('.schedule-fields');
  const list = root.querySelector('.scheduled-tasks');
  const status = root.querySelector('[role="status"]');
  const editor = root.querySelector('.schedule-editor');
  let revision = 0;
  if ([...target.options].some(item => item.value === initialTeacherId)) target.value = initialTeacherId;

  function updateTiming() {
    for (const group of form.querySelectorAll('[data-schedule-timing]')) {
      const active = group.dataset.scheduleTiming.split(' ').includes(form.elements.kind.value);
      group.hidden = !active;
      if (group.matches('fieldset')) group.disabled = !active;
      else for (const input of group.querySelectorAll('input')) {
        input.disabled = !active;
        input.required = active;
      }
    }
  }

  function show(value) {
    fields.disabled = !value.available;
    editor.hidden = !value.available;
    list.innerHTML = value.tasks.map(task => `<li>
      <div class="scheduled-task-title"><strong>${esc(task.title)}</strong><span>${esc(statusLabel[task.state] ?? task.state)}</span></div>
      <p>${esc(task.prompt)}</p>
      <div class="scheduled-task-footer"><span>${task.state === 'finished' && task.lastDelivery ? '已送达 ' + esc(timeText(task.lastDelivery.deliveredAt)) : '计划 ' + esc(timeText(task.scheduledAt))}</span>
      <button type="button" class="secondary-button" data-delete-scheduled="${esc(task.id)}" aria-label="删除${esc(task.title)}">删除</button></div>
    </li>`).join('') || (value.available ? '<li class="notebook-empty">这间会话没有定时任务。</li>' : '');
    if (!value.available) status.textContent = '请先连接模型，再建立定时任务。';
  }

  async function refresh() {
    const request = ++revision;
    fields.disabled = true;
    list.textContent = '';
    status.textContent = '正在读取定时任务…';
    try {
      const value = await api('/api/scheduled-tasks?teacherId=' + encodeURIComponent(target.value));
      if (request !== revision || !root.isConnected) return;
      status.textContent = '';
      show(value);
    } catch (error) {
      if (request === revision && root.isConnected) status.textContent = error.message;
    }
  }

  async function save(input, working, done) {
    const request = ++revision;
    fields.disabled = target.disabled = true;
    for (const button of list.querySelectorAll('button')) button.disabled = true;
    status.textContent = working;
    try {
      const result = await api('/api/scheduled-tasks', { ...input, teacherId: target.value });
      if (request !== revision || !root.isConnected) return;
      target.disabled = false;
      done();
      show(result);
    } catch (error) {
      if (request !== revision || !root.isConnected) return;
      fields.disabled = false;
      for (const button of list.querySelectorAll('button')) button.disabled = false;
      status.textContent = error.message;
    } finally { if (request === revision) target.disabled = false; }
  }

  target.onchange = () => void refresh();
  form.oninput = () => { form.dataset.unsaved = ""; };
  form.elements.kind.onchange = updateTiming;
  form.onsubmit = event => {
    event.preventDefault();
    if (fields.disabled) return;
    let when;
    try { when = scheduleTiming(form); }
    catch (error) { status.textContent = error.message; return; }
    void save({ action: 'create', title: form.elements.title.value.trim(), prompt: form.elements.prompt.value.trim(), when }, '正在保存定时任务…', () => {
      form.reset();
      delete form.dataset.unsaved;
      updateTiming();
      editor.open = false;
      editor.querySelector('summary').focus();
      status.textContent = '定时任务已保存。';
    });
  };
  list.onclick = event => {
    const button = event.target.closest('[data-delete-scheduled]');
    if (button && !button.disabled) void save({ action: 'delete', id: button.dataset.deleteScheduled }, '正在删除定时任务…', () => {
      target.focus();
      status.textContent = '定时任务已删除。';
    });
  };
  updateTiming();
  void refresh();
}
