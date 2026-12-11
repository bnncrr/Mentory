import {escapeHtml as esc} from './text-utils.js';
import {renderMarkdown} from './markdown.js';

// Keep the form's legend and labels free of nested controls.
const caption = text => renderMarkdown(text, {inline:true, interactive:false});

export function renderNativeQuestion(card, open) {
  const titleId = 'question-' + esc(card.id);
  const title = caption(card.question);
  const detail = card.detail ? '<div class="native-question-detail">' + renderMarkdown(card.detail) + '</div>' : '';
  const optionText = option => '<span class="native-question-option-text">' + caption(option.label) +
    (option.description ? '<small>' + caption(option.description) + '</small>' : '') + '</span>';
  if (!open) {
    return `<section class="native-question" aria-labelledby="${titleId}">
      <p class="native-question-title" id="${titleId}">${title}</p>${detail}
      <ul>${card.options.map(option => '<li>' + optionText(option) + '</li>').join('')}</ul>
      <p class="native-question-status">提问已结束</p>
    </section>`;
  }
  const type = card.multiSelect ? 'checkbox' : 'radio';
  const options = card.options.map(option =>
    `<label class="native-question-option"><input name="choice" type="${type}" value="${esc(option.label)}">${optionText(option)}</label>`);
  return `<form class="native-question" data-native-question="${esc(card.id)}" aria-labelledby="${titleId}">
    <fieldset><legend class="native-question-title" id="${titleId}">${title}</legend>
      ${detail}
      ${card.multiSelect ? '<p class="native-question-status">可多选</p>' : ''}
      <div class="native-question-choices">${options.join('')}</div>
      ${card.allowCustom ? '<label class="native-question-custom">自己的回答<textarea name="custom" rows="2" maxlength="12000"></textarea></label>' : ''}
      <div class="native-question-actions">
        <p class="native-question-feedback" role="status"></p>
        <button class="primary-button" type="submit">发送回答</button>
      </div>
    </fieldset>
  </form>`;
}

export function bindNativeQuestions(panel, send) {
  panel.addEventListener('submit', event => {
    const form = event.target.closest('form[data-native-question]');
    if (!form) return;
    event.preventDefault();
    const fields = new FormData(form);
    const selected = fields.getAll('choice');
    const custom = fields.get('custom')?.trim() ?? '';
    const feedback = form.querySelector('.native-question-feedback');
    if (!selected.length && !custom) {
      feedback.textContent = '请选择一项或写下自己的回答。';
      form.querySelector('[name=choice]')?.focus({preventScroll:true});
      return;
    }
    feedback.textContent = '';
    void send({id:form.dataset.nativeQuestion, selected, custom});
  });
  return busy => {
    for (const fieldset of panel.querySelectorAll('form[data-native-question] fieldset')) fieldset.disabled = busy;
  };
}

export function renderNativeView(view) {
  return '<div class="native-view" data-native-view="' + esc(view.id) + '"></div>';
}

export function bindNativeViews(panel, submit) {
  let latest, loading, render;
  return (...args) => {
    latest=args;
    if (render) { render(...latest); return; }
    if (loading || !panel.querySelector('[data-native-view]')) return;
    loading=import('./native-view.js').then(module=>{
      render=module.mountNativeViews(panel,submit);
      render(...latest);
    }).catch(()=>{
      for (const node of panel.querySelectorAll('[data-native-view]')) node.textContent='视图未打开。刷新页面后再试。';
    });
  };
}
