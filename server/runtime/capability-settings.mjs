import {createHmac, randomBytes} from 'node:crypto';
import {agentAccessSettings, fullAgentAccess} from '../agent-access.mjs';
import {safeError} from '../config.mjs';
import {teacherBinding} from './native-ownership.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), {status});
const privateFlag = /password|passphrase|secret|token|authorization|credential|api[-_]?key/i;

export function capabilitySettings({bots, store, ensureTeacher}) {
  const revisionKey = randomBytes(32);
  const revision = item => createHmac('sha256', revisionKey).update(JSON.stringify(item)).digest('hex');
  const canActivate = () => agentAccessSettings(store).mode === fullAgentAccess;
  const redact = value => safeError(bots.redactSecrets(value));
  const origin = url => URL.canParse(url) ? new URL(url).origin : '';
  const commandView = item => {
    let maskNext = false;
    return [redact(item.command), ...(item.args ?? []).map(value => {
      const masked = maskNext;
      const [flag] = value.split('=');
      const sensitiveFlag = flag.startsWith('-') && privateFlag.test(flag);
      maskNext = !masked && sensitiveFlag && flag === value;
      if (masked) return '•••';
      if (sensitiveFlag && flag !== value) return flag + '=•••';
      return /^https?:\/\//i.test(value) ? origin(value) || '•••' : redact(value);
    })];
  };
  const itemView = item => ({
    name:item.name, kind:item.kind, description:item.description ? redact(item.description) : '', revision:revision(item),
    ...(item.kind === 'skill' ? {content:bots.redactSecrets(item.content ?? '')} : item.kind === 'pack' ? {items:item.items} : {
      transport:item.transport, approved:item.approved === true,
      ...(item.transport === 'stdio' ? {command:commandView(item), envNames:Object.keys(item.env ?? {})} : {origin:origin(item.url), headerNames:Object.keys(item.headers ?? {})}),
    }),
  });

  function list() {
    const {teachers,courses} = store.getState();
    const active = canActivate();
    const statuses = active ? bots.capabilityStatusesView() : {};
    return {available:true, active, items:bots.capabilityLibraryView().map(itemView), teachers:teachers.flatMap(teacher => {
      const course = courses.find(candidate => candidate.id === teacher.courseId);
      if (course?.archived) return [];
      const {bot} = teacherBinding(bots.state,teacher);
      const states = Object.fromEntries(Object.entries(statuses[bot?.id] ?? {}).map(([name, status]) => [name, status.state]));
      return [{id:teacher.id, name:teacher.name, ...(course ? {course:course.name} : {}), attached:bot?.capabilities ?? [], states}];
    })};
  }

  async function change(input) {
    if (!input || typeof input !== 'object') throw fail('请选择一项扩展能力。');
    const existing = bots.capabilityLibraryView().find(item => item.name === input.name);
    if ((existing && input.revision !== revision(existing)) || (!existing && input.revision)) {
      throw fail('扩展能力已变更，请刷新后再试。', 409);
    }
    if (input.action !== 'save' && !existing) throw fail('找不到这项扩展能力。', 404);
    if (input.action === 'attach') {
      if (typeof input.attached !== 'boolean') throw fail('请选择启用或停用扩展能力。');
      if (input.attached && !canActivate()) throw fail('请先切换至本机用户权限。', 409);
      const teacher = store.getTeacher(input.teacherId);
      const course = teacher.courseId ? store.getCourse(teacher.courseId) : undefined;
      if (teacher.role === 'group' || course?.archived) throw fail('请选择当前课程老师或班主任的私聊。');
      let {bot,conflict} = teacherBinding(bots.state,teacher);
      if (conflict) throw fail('未能确认这位老师的原有会话归属。',409);
      if (!bot && input.attached) ({bot} = await ensureTeacher(teacher, course));
      if (bot) await bots.capabilityEndpoint('bot-capability', {botId:bot.id, name:existing.name, attached:input.attached});
    } else if (input.action === 'approve') {
      if (!canActivate()) throw fail('请先切换至本机用户权限。', 409);
      if (existing.kind !== 'mcp' || existing.transport !== 'stdio') throw fail('请选择待授权的本机 MCP 命令。');
      await bots.capabilityEndpoint('capability-approve', {name:existing.name});
    } else if (input.action === 'delete') {
      await bots.capabilityEndpoint('capability-delete', {name:existing.name});
    } else if (input.action === 'save') {
      const data = {...input};
      for (const field of ['description','transport','content','items','command','args','env','url','headers']) {
        if (data[field] === undefined && existing?.[field] !== undefined) data[field] = existing[field];
      }
      if (data.kind === 'skill' && (!String(data.description ?? '').trim() || !String(data.content ?? '').trim())) {
        throw fail('请填写技能用途和指引。');
      }
      if (data.kind === 'mcp' && data.transport !== 'streamable-http') {
        if (!canActivate() || data.approved !== true) throw fail('请在本机用户权限下确认允许执行该命令。', 409);
      }
      try { await bots.capabilityEndpoint('capability-save', data); }
      catch (error) {
        // The native validator can interpolate a user-supplied endpoint or argument.
        throw fail('无法保存。请检查能力名称、类型和连接配置。', Number.isInteger(error.status) ? error.status : 400);
      }
    } else throw fail('未知的扩展能力操作。');
    return list();
  }

  return {list, change};
}
