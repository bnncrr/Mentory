import {teacherBinding} from './native-ownership.mjs';

import {pathToFileURL} from 'node:url';
import {botHostUrl, runtimeRequire} from '../package-paths.mjs';
const {questionReply, viewReply} = await import(new URL('parts.js', botHostUrl));
const {checkShownView, readViewReply, validateViewAnswer, viewAnswerText} = await import(pathToFileURL(runtimeRequire.resolve('deep-view/core')).href);

// This is the published transcript's projection. The native DS Bot roster
// still decides whether the question can be answered.
export function publicQuestion(question) {
  if (!question?.id || !question.options?.length) return undefined;
  return {
    id: question.id,
    question: question.question,
    detail: question.detail,
    options: question.options.map(({label, description}) => ({label, description})),
    multiSelect: question.multiSelect === true,
    allowCustom: question.allowCustom === true,
  };
}

export async function nativeCardsFor(bots, teacher) {
  if (teacher.role === 'group') return undefined;
  await bots.load();
  const {bot} = teacherBinding(bots.state,teacher);
  const sessionId = bot && bots.chatOf(bot.id);
  if (!sessionId) return undefined;
  return {
    question: bots.own(bots.state.questions, sessionId),
    view: bots.own(bots.state.views, sessionId),
  };
}

export async function prepareQuestionAnswer(bots, teacher, input, isPublished) {
  const question = (await nativeCardsFor(bots, teacher))?.question;
  if (!question || question.id !== input.id || !isPublished(question.id)) {
    throw Object.assign(new Error('这个提问已结束，请在当前对话继续。'), {status:409, code:'QUESTION_CLOSED'});
  }
  const selected = Array.isArray(input.selected) ? [...new Set(input.selected)] : input.selected ?? [];
  const custom = typeof input.custom === 'string' ? input.custom.trim() : '';
  const choices = new Set(question.options.map(option => option.label));
  if (!Array.isArray(selected) || selected.length > (question.multiSelect ? choices.size : 1) ||
      selected.some(label => !choices.has(label)) || custom && (!question.allowCustom || custom.length > 12000)) {
    throw Object.assign(new Error('请从当前提问的选项中作答。'), {status:422, code:'QUESTION_INVALID'});
  }
  const reply = questionReply(question, {selected, custom});
  if (!reply) {
    throw Object.assign(new Error('请选择一项或写下自己的回答。'), {status:422, code:'QUESTION_INVALID'});
  }
  return {text:[...selected, custom].filter(Boolean).join('、'), reply, id:question.id};
}

export function questionFromCall(bots, execution) {
  const current = bots.own(bots.state.questions, execution.agent.id);
  return current?.callId === execution.callId ? publicQuestion(current) : undefined;
}

export async function dismissNativeCards(bots,botId,callIds) {
  if (!callIds.size) return;
  await bots.load();
  let changed=false;
  for (const cards of [bots.state.questions,bots.state.views]) {
    for (const [sessionId,card] of Object.entries(cards??{})) {
      if (bots.selfOf(sessionId)!==botId || !callIds.has(card.callId)) continue;
      bots.closeCard(sessionId,card,'dismissed');
      delete cards[sessionId];
      changed=true;
    }
  }
  if (changed) await bots.save({required:true});
}

export function publicView(view) {
  return view ? {id:view.id, title:view.title, view:view.view, interactive:true} : undefined;
}

export function viewFromCall(bots, execution) {
  const args = execution.arguments;
  if (!args) return undefined;
  const checked = checkShownView(args.title, args.view);
  if (checked.error || (args.await_reply !== undefined && args.await_reply !== checked.interactive)) return undefined;
  if (!checked.interactive) {
    return {id:execution.callId, title:checked.title, view:checked.view, interactive:false};
  }
  const current = bots.own(bots.state.views, execution.agent.id);
  return current?.callId === execution.callId ? publicView(current) : undefined;
}

export async function prepareViewAnswer(bots, teacher, input, isPublished) {
  const current = (await nativeCardsFor(bots, teacher))?.view;
  if (!current || current.id !== input.id || !isPublished(current.id)) {
    throw Object.assign(new Error('这个视图已结束，请在当前对话继续。'), {status:409, code:'QUESTION_CLOSED'});
  }
  const valid = validateViewAnswer(current.view, input.action, input.values);
  if (valid.error) {
    throw Object.assign(new Error('请核对视图中填写的内容后再发送。'), {status:422, code:'QUESTION_INVALID'});
  }
  const reply = viewReply(current, input.action, valid);
  const answer = readViewReply(reply.text).answers[0];
  return {text:viewAnswerText(current.view, answer) || '已提交视图', reply, id:current.id, viewAnswer:answer};
}
