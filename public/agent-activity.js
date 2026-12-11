import {escapeHtml} from './text-utils.js';

const toolTitles = {
  read:'读取文件', read_image:'查看图片', glob:'查找文件', grep:'搜索文件内容',
  write:'保存文件', edit:'编辑文件', apply_patch:'修改文件', bash:'运行本机命令', pwsh:'运行本机命令',
  present:'交付文件', deliver_file:'交付文件', job_list:'查看后台任务', job_output:'读取后台任务结果', job_kill:'停止后台任务',
  remember:'保存到记忆', forget:'更新记忆', recall:'查询记忆', read_own_chat:'查看对话记录', list_bots:'查看团队',
  skill:'读取技能', load_workspace_dependencies:'准备文档工具', office_render:'渲染文档',
  web_search:'搜索网页', web_fetch:'读取网页', schedule_create:'创建定时任务', schedule_edit:'修改定时任务',
  openmaic_widget:'制作互动教具', openmaic_render:'制作教学卡', openmaic_slide:'制作幻灯片',
  openmaic_generate:'生成在线课堂', board_read:'查看板书', board_problem:'写下题面', board_solve:'保存解题板书',
  read_course_material:'查阅课程资料', read_agreement:'读取学习约定', update_plan:'查看或更新学习安排',
  write_global_agreement:'保存全局学习约定', write_course_agreement:'保存授课约定',
  course_material_index:'处理资料索引', update_preferences:'保存学习约定',
  course_progress:'查看或更新课程进度', record_learning:'保存学习记录', learning_history:'查看学习记录',
  board_write:'写入板书', board_new_page:'新建板书页', board_widget:'制作互动教具', board_image:'加入板书图片', board_erase:'调整板书',
  create_course:'创建课程', course_teachers:'管理课程老师',
  propose_video_classroom:'提出视频课堂建议',
};

export function toolActivityTitle(name) {
  if(typeof name!=='string')return '';
  return Object.hasOwn(toolTitles,name) ? toolTitles[name] : '';
}

const statuses={started:'进行中',completed:'完成',failed:'失败',pending:'已受理',stopped:'已停止',unknown:'结果未知'};
export function recordToolReceipt(calls,{name,status,callId,exitCode}) {
  if(!callId||!toolActivityTitle(name))return;
  if(status==='started'){
    if(!calls.has(callId))calls.set(callId,{name,status});
  }else if(Object.hasOwn(statuses,status)){
    const existing=calls.get(callId);
    if(!existing||existing.status==='started')
      calls.set(callId,{name,status,...(Number.isSafeInteger(exitCode)&&{exitCode})});
  }
}

const visibleReceipts = receipts => (receipts||[]).filter(receipt=>
  Object.hasOwn(statuses,receipt.status) && toolActivityTitle(receipt.name));

export function renderToolList(receipts) {
  const visible = visibleReceipts(receipts);
  if (!visible.length) return '';
  return `<ul class="agent-receipts">
    ${visible.map(({name,status,exitCode})=>`<li><span>${escapeHtml(toolActivityTitle(name))}</span><small data-tool-status="${status}">${statuses[status]}${Number.isSafeInteger(exitCode)?' · 退出码 '+exitCode:''}</small></li>`).join('')}
  </ul>`;
}

export function renderMessageActivity({toolReceipts,processingMs}) {
  const steps=renderToolList(toolReceipts);
  const timed=Number.isFinite(processingMs)&&processingMs>=0;
  const duration=timed?(processingMs<1000?' · 不到 1 秒':' · '+Math.round(processingMs/1000)+' 秒'):'';
  if(!steps)return timed ? `<div class="message-activity-time">用时${duration}</div>` : '';
  return `<details class="message-activity">
    <summary>工作步骤${duration}</summary>
    ${steps}
  </details>`;
}
