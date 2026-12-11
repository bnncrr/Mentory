import {AsyncLocalStorage} from 'node:async_hooks';
import {teacherBinding} from './native-ownership.mjs';

export const secretOrigin = 'native-secret';
const actions = new Map([
  ['save', {endpoint:'secret-set', status:'saved', kind:'fill'}],
  ['allow', {endpoint:'secret-allow', status:'allowed', kind:'allow'}],
  ['decline', {endpoint:'secret-cancel', status:'canceled'}],
]);

function displayRequest(bots, request) {
  return request && {
    id:request.id, name:request.name, purpose:bots.redactSecrets(request.purpose),
    kind:request.kind, status:request.status,
  };
}

const refused = (message, status, code) => Object.assign(new Error(message), {status,code});

export function mountNativeSecrets(bots) {
  const capture = new AsyncLocalStorage();
  const unconfirmed = new Set();
  const deliver = bots.deliver.bind(bots);
  bots.deliver = (input) => {
    const action = capture.getStore();
    if (action && input.role === 'secret' && input.toId === action.botId) {
      action.note = input.text;
      return Promise.resolve();
    }
    return deliver(input);
  };

  const entries = botId => Object.hasOwn(bots.state.secretRequests??{}, botId) ? bots.state.secretRequests[botId] : [];

  async function list(teacher) {
    if (teacher.role === 'group') return [];
    await bots.load();
    const {bot} = teacherBinding(bots.state,teacher);
    return bot ? entries(bot.id).map(request=>displayRequest(bots,request)) : [];
  }

  function fromCall(execution) {
    const owner = bots.chatOwners.get(execution.agent.id);
    const request = owner && entries(owner).find(entry => entry.callId === execution.callId && entry.status === 'pending');
    return displayRequest(bots, request);
  }

  async function settle(teacher, id, input) {
    const action = actions.get(input.action);
    if (!action) throw refused('请选择保存、授权或拒绝。',422,'SECRET_ACTION_INVALID');
    if (teacher.role === 'group') throw refused('凭据请求不属于当前对话。',404,'SECRET_REQUEST_MISSING');
    await bots.load();
    const {bot} = teacherBinding(bots.state,teacher);
    if (!bot) throw refused('凭据请求不属于当前对话。',404,'SECRET_REQUEST_MISSING');
    const botId = bot.id;
    const request = entries(botId).find(entry=>entry.id===id);
    if (!request) throw refused('凭据请求不属于当前对话。',404,'SECRET_REQUEST_MISSING');
    if (unconfirmed.has(id)) throw refused('凭据保存未得到确认。请重启 Mentory 后核对请求状态。',503,'SECRET_SAVE_UNCONFIRMED');
    const actionScope = {botId};
    if (request.status !== action.status) {
      if (request.status !== 'pending' || action.kind && request.kind !== action.kind)
        throw refused('这个凭据请求已经结束。',409,'SECRET_REQUEST_CLOSED');
      if (input.action === 'save' && (typeof input.value !== 'string' || input.value.trim().length<4 || input.value.length>16384))
        throw refused('凭据须为 4 至 16384 个字符。',422,'SECRET_VALUE_INVALID');
      try {
        await capture.run(actionScope,()=>bots.secretEndpoint(action.endpoint,{
          requestId:id, ...(input.action==='save'?{value:input.value,scope:'bot'}:{}),
        }));
      } catch {
        if (request.status !== 'pending') unconfirmed.add(id);
        throw refused('本机凭据库未能完成操作。请核对凭据库状态后重试。',503,'SECRET_VAULT_ERROR');
      }
    }
    // A replay after vault settlement can recover the notification without
    // receiving the value again. Follow-up notes carry only name and outcome.
    const note = actionScope.note ?? (input.action==='decline'
      ? 'The user canceled your request for ' + request.name + '. Carry on without it and do not ask again unless they bring it up.'
      : 'The user approved ' + request.name + ' for this Bot. Use $DSH_SECRET_' + request.name + ' in the shell. Never print it or ask the user to paste it into the chat.');
    return {request:displayRequest(bots,request),note};
  }
  return {list,fromCall,settle};
}
