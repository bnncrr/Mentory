import {escapeHtml as esc} from './text-utils.js';

const statuses = {
  active: '正在进行', review: '进行中', blocked: '暂时受阻', done: '已完成', cancelled: '已取消',
  drafting: '商定中', paused: '已暂停', complete: '已完成', stopped: '已停止',
  pending: '待开始', working: '正在进行', reported: '已反馈', passed: '已完成',
};
const status = value => statuses[value] ?? '';
const line = text => text ? '<p>' + esc(text) + '</p>' : '';

function taskList(tasks) {
  return '<ul>' + tasks.map(item =>
    '<li><strong>' + esc(item.title) + '</strong> <small>' + [item.owner, status(item.status)].filter(Boolean).map(esc).join(' · ') +
    '</small>' + line(item.progress) + line(item.result) + '</li>').join('') + '</ul>';
}

export function renderGroupWork(work) {
  if (!work?.tasks?.length && !work?.todos?.length && !work?.goal) return '';
  const tasks = work.tasks.length ? '<h3>成员任务</h3>' + taskList(work.tasks) : '';
  const todos = work.todos.length ? '<h3>群待办</h3><ul>' + work.todos.map(({text, done}) =>
    '<li><span aria-label="' + (done ? '已完成' : '待完成') + '">' + (done ? '☑' : '☐') + '</span> ' + esc(text) + '</li>').join('') + '</ul>' : '';
  return '<section class="group-work" aria-label="群任务与目标">' + renderGoal(work.goal) + tasks + todos + '</section>';
}

function renderGoal(goal,heading='<h3>群目标</h3>') {
  if(!goal)return '';
  const stages = (goal.stages??[]).map(stage => '<li><strong>' + esc(stage.title) + '</strong>' +
    (stage.current ? ' <small>当前阶段</small>' : '') + line(stage.acceptance) + taskList(stage.tasks) + '</li>').join('');
  return heading + '<p><strong>' + esc(goal.title) + '</strong> <small>' + esc(status(goal.status)) +
    '</small></p>' + line(goal.objective) + (goal.acceptance ? '<h4>怎样算完成</h4>' + line(goal.acceptance) : '') +
    (stages ? '<ol>' + stages + '</ol>' : '');
}

export function openGroupGoal({group, goal, showModal, compose}) {
  const current = goal ? renderGoal(goal,'<h3>当前群目标</h3>') : '<p>这个群还没有目标。</p>';
  showModal('群目标',group.name,'<section class="group-work" aria-label="当前群目标">'+current+'</section>'+
    '<div class="modal-actions"><button type="button" class="secondary-button" data-close-modal>关闭</button>'+
    '<button type="button" class="primary-button" data-discuss-goal>在群里讨论</button></div>');
  document.querySelector('[data-discuss-goal]').onclick=compose;
}
