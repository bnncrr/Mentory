import {usageHtml,bindUsage} from './model-usage.js';
import { escapeHtml as esc } from './text-utils.js';
import { voiceSettingsHtml, bindVoiceSettings } from './voice-settings.js';
import { classroomTtsSettingsHtml, bindClassroomTtsSettings } from './classroom-tts-settings.js';
import {agentAccessHtml, bindAgentAccess} from './agent-access.js';
import {scheduledTasksHtml, bindScheduledTasks} from './scheduled-tasks.js';
import {capabilitiesHtml, bindCapabilities} from './capability-settings.js';
import {connectionForm, bindConnectionForm} from './model-connection.js';

function section(html, bind) {
  return (root, context, signal) => {
    const snapshot = context.getSnapshot();
    root.innerHTML = typeof html === 'function' ? html(snapshot) : html;
    const api = (path, body, method, options) => context.api(path, body, method,
      body === undefined ? {...options, signal} : options);
    const dispose = bind({...context, api, host:root, signal}, snapshot);
    return typeof dispose === 'function' ? dispose : () => root.replaceChildren();
  };
}

const groups = [
  ['模型与用量', [
    ['connection','模型接入',section(s => connectionForm(s.config),(ctx,s) => bindConnectionForm(s.config,ctx))],
    ['usage','用量统计',section(usageHtml,bindUsage)],
  ]],
  ['工具与任务', [
    ['agent-access','本机工具',section(agentAccessHtml,bindAgentAccess)],
    ['capabilities','扩展能力',section(capabilitiesHtml,bindCapabilities)],
    ['scheduled-tasks','定时任务',section(scheduledTasksHtml,bindScheduledTasks)],
  ]],
  ['语音', [
    ['speech','语音输入',section(voiceSettingsHtml,bindVoiceSettings)],
    ['classroom-tts','课堂语音',section(classroomTtsSettingsHtml,bindClassroomTtsSettings)],
  ]],
];

export const hasSettingsSection=id=>groups.some(([,items])=>items.some(([key])=>key===id));

export function mountSettings(host, context) {
  const page = document.createElement('section');
  const narrow = matchMedia('(max-width: 760px)');
  const expand = () => { if(!narrow.matches && page.classList.contains('directory')) context.navigate('connection'); };
  narrow.addEventListener('change',expand);
  page.id = 'settings-page';
  page.innerHTML = `<header><button type="button" data-return>← 返回学习</button>
    <span>${esc(context.origin)}</span><button type="button" data-section="">设置目录</button></header>
    <nav aria-label="设置目录"><h1>设置</h1>${groups.map(([group,items]) =>
      `<h2>${group}</h2>${items.map(([id,label])=>`<button type="button" data-section="${id}">${label}</button>`).join('')}`).join('')}</nav>
    <article><h1 tabindex="-1"></h1><div class="settings-main"></div></article>`;
  host.append(page);
  let controller, dispose;
  function clear() {
    controller?.abort();
    dispose?.();
    dispose = undefined;
  }
  page.onclick = event => {
    const button = event.target.closest('button');
    if (button?.hasAttribute('data-return')) context.back();
    if (button?.hasAttribute('data-section')) context.navigate(button.dataset.section);
  };
  return {
    show(id) {
      clear();
      const items = groups.flatMap(([,rows]) => rows);
      const [active,title,mount] = items.find(([key]) => key === id) || items[0];
      page.dataset.active = active;
      page.classList.toggle('directory', !id);
      for (const button of page.querySelectorAll('nav button')) {
        if (button.dataset.section === active) button.setAttribute('aria-current','page');
        else button.removeAttribute('aria-current');
      }
      const heading = page.querySelector('article h1');
      heading.textContent = title;
      const root = page.querySelector('.settings-main');
      root.replaceChildren();
      page.querySelector('article').scrollTop = 0;
      if (!id && narrow.matches) {
        page.querySelector('nav button').focus();
        return;
      }
      controller = new AbortController();
      dispose = mount(root, context, controller.signal);
      heading.focus({preventScroll:true});
    },
    dispose() { narrow.removeEventListener('change',expand); clear(); page.remove(); },
  };
}
