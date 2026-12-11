import {escapeHtml as esc} from './text-utils.js';

const settled = {
  saved:'已保存给这位老师', allowed:'已授权这位老师使用', canceled:'已拒绝', closed:'请求已结束',
};

export function renderSecretRequest(request) {
  const heading = '凭据-' + esc(request.id);
  const title = '<p class="native-question-title" id="' + heading + '">凭据请求 <code>' + esc(request.name) + '</code></p>';
  const purpose = request.purpose ? '<p class="native-question-detail">' + esc(request.purpose) + '</p>' : '';
  if (request.status !== 'pending') {
    return `<section class="native-question" aria-labelledby="${heading}">${title}${purpose}
      <p class="native-question-status">${esc(settled[request.status] ?? settled.closed)}</p>
    </section>`;
  }
  const canFill = request.kind === 'fill';
  const entry = canFill ? '<label class="native-question-custom">凭据值<input type="password" name="value" autocomplete="new-password" maxlength="16384"></label>' : '';
  return `<form class="native-question native-credential" data-native-secret="${esc(request.id)}" aria-labelledby="${heading}">
    <fieldset>${title}${purpose}
      <p class="native-question-detail">仅授权给当前对话的老师。</p>${entry}
      <div class="native-question-actions">
        <p class="native-question-feedback" role="status"></p>
        <button type="submit" class="primary-button" name="action" value="${canFill?'save':'allow'}">${canFill?'保存凭据':'允许使用'}</button>
        <button type="submit" class="secondary-button" name="action" value="decline">拒绝</button>
      </div>
    </fieldset>
  </form>`;
}

export function bindNativeSecrets(panel, submit) {
  panel.addEventListener('submit', event => {
    const form = event.target.closest('form[data-native-secret]');
    if (!form) return;
    event.preventDefault();
    const entry = form.elements.value;
    const action = event.submitter?.value || (entry ? 'save' : 'allow');
    const feedback = form.querySelector('[role=status]');
    const value = action === 'save' ? entry?.value : undefined;
    if (action === 'save' && (!value || value.trim().length < 4)) {
      feedback.textContent = '请输入至少 4 个字符。';
      entry?.focus({preventScroll:true});
      return;
    }
    feedback.textContent = '';
    if (entry) entry.value = '';
    void submit(form.dataset.nativeSecret, {action, ...(value===undefined?{}:{value})});
  });
  return locked => {
    for (const row of panel.querySelectorAll('form[data-native-secret] fieldset')) row.disabled=locked;
  };
}
