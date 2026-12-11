export const fullAgentAccess = 'danger-full-access';
export const defaultAgentAccess = fullAgentAccess;
export const courseOnlyAgentAccess = 'course-only';

const options = [
  {value:fullAgentAccess, label:'本机用户权限', description:'老师可以按你的要求访问当前登录用户能读写的本机文件，并运行 Python 等本机程序。'},
  {value:courseOnlyAgentAccess, label:'仅课程目录可读写', description:'老师只能访问本课工作文件，班主任只能访问自己的工作目录。命令使用隔离的 Linux 环境和只读系统运行库。系统无法提供隔离时会拒绝执行。'},
  {value:'workspace-write', label:'学习目录内可写', description:'老师可以读取当前登录用户有权读取的本机文件。文件工具和本机命令的写入限于老师的学习目录及临时目录。'},
  {value:'read-only', label:'本机文件只读', description:'老师可以读取当前登录用户有权读取的本机文件，并运行只读计算。资料归档、板书与学习安排继续由 Mentory 保存。'},
];

export function agentAccessSettings(store) {
  return {mode:store.getAgentAccess?.() ?? defaultAgentAccess, options};
}

export function validateAgentAccess(value) {
  if (!options.some(option => option.value === value)) {
    throw Object.assign(new Error('请选择一个本机工具权限档位。'), {status:400});
  }
  return value;
}
