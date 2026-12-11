import {createRequire} from 'node:module';
import {readFile, writeFile, mkdir, cp} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {normalizeOpenMaicBundle} from './portable-output.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const source=path.resolve(process.argv[2]);
const output=path.resolve(process.argv[3]);
const require=createRequire(source+'/package.json');
const {build}=require('esbuild');
const postcss=require('postcss');
const tailwind=require('@tailwindcss/postcss');

function substitute(text,before,after,file){
  if(!text.includes(before))throw Error('OpenMAIC adapter no longer matches '+file);
  return text.replace(before,after);
}

const replaceFiles=new Map([
  ['lib/utils/stage-storage.ts','persistence.ts'],
  ['lib/server/api-response.ts','api-response.ts'],
  ['lib/ai/providers.ts','providers.ts'],
  ['lib/media/image-providers.ts','visual-providers.ts'],
  ['lib/media/video-providers.ts','visual-providers.ts'],
  ['lib/hooks/use-audio-recorder.ts','audio-recorder.ts'],
  ['components/scene-renderers/pbl/v3/code-editor.tsx','project-code.tsx'],
]);
const next=new Map([['navigation','navigation.ts'],['image','image.tsx'],['link','link.tsx'],['dynamic','dynamic.tsx']]);
const bridgePlugin={
  name:'mentory-stage',
  setup(builder){
    builder.onResolve({filter:/^next\/(navigation|image|link|dynamic)$/},args=>
      ({path:path.join(here,next.get(args.path.split('/')[1]))}));
    builder.onResolve({filter:/^\.\.\/\.\.\/public\/classroom-player\/archive-edit\.js$/},
      args=>({path:path.resolve(here,args.path)}));
    builder.onResolve({filter:/^mentory:/},args=>({path:path.join(here,args.path.slice(8))}));
    builder.onLoad({filter:/\.[jt]sx?$/},async ({path:file})=>{
      const relative=path.relative(source,file);
      if(file.startsWith(here+path.sep))return {contents:await readFile(file,'utf8'),loader:file.endsWith('x')?'tsx':'ts',resolveDir:source};
      const replacement=replaceFiles.get(relative);
      if(replacement)return {contents:await readFile(path.join(here,replacement),'utf8'),
        loader:replacement.endsWith('x')?'tsx':'ts',resolveDir:source};
      if(file.endsWith('/@openmaic/storage/dist/index.js')){
        const code=await readFile(file,'utf8');
        return {contents:code.replace(/export[^;]+from ['"][^'"]*(?:\/pg(?:-bytes)?|pg-migrations|\/material\/types)\.js['"];\n/g,''),
          loader:'js',resolveDir:path.dirname(file)};
      }
      if(file.endsWith('/zod/v4/core/core.js')){
        const code=await readFile(file,'utf8');
        return {contents:substitute(code,'export const globalConfig = {};','export const globalConfig = { jitless: true };',file),
          loader:'js',resolveDir:path.dirname(file)};
      }
      if(relative==='components/slide-renderer/components/element/TableElement/StaticTable.tsx'){
        return {contents:"export {StaticTable} from './packages/@openmaic/renderer/src/elements/table/StaticTable';",
          loader:'tsx',resolveDir:source};
      }
      if(relative==='components/slide-renderer/components/ThumbnailInteractive/index.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'patchHtmlForIframe(content.html)','patchHtmlForIframe(content.html, undefined, { processed: !!window.mentoryStage })',relative);
        code=substitute(code,'src={patchedHtml ? undefined : content.url}','src={patchedHtml || window.mentoryStage ? undefined : content.url}',relative);
        code=substitute(code,'srcDoc={patchedHtml}','srcDoc={window.mentoryStage?.widgetDocument(patchedHtml) ?? patchedHtml}',relative);
        code=substitute(code,'sandbox="allow-scripts allow-forms allow-popups"','sandbox="allow-scripts"',relative);
        code=substitute(code,'title="Interactive Preview"','title="Interactive Preview" referrerPolicy="no-referrer"',relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/canvas/canvas-toolbar.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,
          'const presentationLabel = isPresenting ?',
          'const focused = useSyncExternalStore(window.mentoryStage.onFocusChange, window.mentoryStage.getFocus);\n  const presentationLabel = focused ?',relative);
        const labels=[
          ["ttsMuted ? 'Unmute' : 'Mute'","ttsMuted ? '取消静音' : '静音'"],
          ['aria-label="Playback speed"','aria-label="播放倍速"'],
          ['aria-label="Previous scene"','aria-label="上一场景"'],
          ["engineState === 'playing' ? 'Pause' : 'Play'","engineState === 'playing' ? '暂停' : '播放'"],
          ['aria-label="Next scene"','aria-label="下一场景"'],
          ['aria-label="Auto-play"',"aria-label={autoPlayLecture ? '关闭自动连播' : '开启自动连播'}"],
          ["title={whiteboardOpen ? t('whiteboard.minimize') : t('whiteboard.open')}","aria-label={whiteboardOpen ? '收起互动白板' : '打开互动白板'} title={whiteboardOpen ? t('whiteboard.minimize') : t('whiteboard.open')}"],
          ['type="range"','type="range" aria-label="音量调节"'],
        ];
        for(const [before,after] of labels)code=substitute(code,before,after,relative);
        const speed=code.slice(code.indexOf('          {/* Speed */}'),code.indexOf('          {/* Prev scene */}'));
        const end=code.indexOf('\n        </div>\n      </div>\n\n      {/* ── Right: dock fold');
        if(!speed.includes('aria-label="播放倍速"')||end<0)throw Error('OpenMAIC toolbar groups changed');
        const optional=code.slice(code.indexOf('          {/* Auto-play */}'),end);
        code=code.replace(speed,'').replace(optional,
          '<button type="button" className="mentory-toolbar-more" aria-controls="mentory-toolbar-extra" aria-expanded={more} onClick={() => setMore(!more)}>更多</button>\n'+
          '<div id="mentory-toolbar-extra" className="mentory-toolbar-extra">'+speed+optional+'</div>');
        code=substitute(code,'<div className={cn(\'flex items-center gap-2\', className)}>',
          '<div className={cn(\'mentory-toolbar flex items-center gap-2\', className)} data-controls-expanded={more} onKeyDown={event => { if (event.key === "Escape") setMore(false); }}>',relative);
        code=substitute(code,'  // Effective volume for display',
          '  const [more, setMore] = useState(false);\n  // Effective volume for display',relative);
        code=substitute(code,'className="flex items-center gap-1 shrink-0 pl-1"','className="mentory-toolbar-pages flex items-center gap-1 shrink-0 pl-1"',relative);
        code=substitute(code,'className="flex-1 flex items-center justify-center min-w-0"','className="mentory-toolbar-center flex-1 flex items-center justify-center min-w-0"',relative);
        code=substitute(code,"className={cn(ctrlBtn, 'w-6 h-6 text-gray-500 dark:text-gray-400')}",
          "className={cn(ctrlBtn, 'mentory-dock-fold w-6 h-6 text-gray-500 dark:text-gray-400')}",relative);
        code=substitute(code,'className="flex items-center justify-end gap-px shrink-0 pr-1"','className="mentory-toolbar-tail flex items-center justify-end gap-px shrink-0 pr-1"',relative);
        return {contents:"import {useSyncExternalStore} from 'react';\n"+code,
          loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/slide-renderer/Editor/Canvas/EditableElement.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'[ElementTypes.VIDEO]: VideoElement,',
          '[ElementTypes.VIDEO]: VideoElement, [ElementTypes.CODE]: EditableCodeElement,',relative);
        code=substitute(code,'{elementInfo.type} element (not implemented)','暂不支持在线编辑此元素',relative);
        return {contents:"import {EditableCodeElement} from 'mentory:editable-code-element.tsx';\n"+code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/chat/use-chat-sessions.ts'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'let currentMessageId: string | null = null;',
          'let currentMessageId: string | null = null;\n      const speakerByMessage = new Map<string, string>();',relative);
        code=substitute(code,'currentMessageId = messageId;\n            currentBuffer.pushAgentStart',
          'currentMessageId = messageId;\n            speakerByMessage.set(messageId, agentId);\n            currentBuffer.pushAgentStart',relative);
        code=substitute(code,'currentBuffer.pushText(targetId, event.data.content);',
          'currentBuffer.pushText(targetId, event.data.content, speakerByMessage.get(targetId));',relative);
        code=substitute(code,'throw new Error(`Pi chat request failed: ${response.status}`);',`
    const message = errorBody?.error?.message || errorBody?.error;
    const fallback: Record<number,string> = {
      401: '模型鉴权失败，请在「设置 → 模型连接」检查 API Key。',
      409: '模型连接尚未就绪，请在「设置 → 模型连接」完成配置。',
      429: '课堂正在回答上一个问题，请稍后再试。',
    };
    throw new Error(typeof message === 'string' && /[\\u3400-\\u9fff]/.test(message)
      ? message : fallback[response.status] || '课堂提问暂时无法完成，请稍后重试。');`,relative);
        code=substitute(code,'Pi chat response body is empty','课堂暂时没有返回回复，请稍后重试。',relative);
        code=substitute(code,"senderName: 'System'","senderName: '课堂提示'",relative);
        code=substitute(code,'      // Interrupt active generation: abort stream',
          `      const replacement = window.mentoryStage?.prepareDiscussionReplacement?.();
      // Interrupt active generation: abort stream`,relative);
        code=substitute(code,'      const controller = new AbortController();\n      abortControllerRef.current = controller;\n      streamingSessionIdRef.current = sessionId;\n      setIsStreaming(true);\n\n      const now = Date.now();',
          `      const controller = new AbortController();
      if (replacement && !replacement(controller.signal)) return;
      abortControllerRef.current = controller;
      streamingSessionIdRef.current = sessionId;
      setIsStreaming(true);

      const now = Date.now();`,relative);
        return {contents:code,loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/buffer/stream-buffer.ts'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'// Ordering invariant: sealLastText() is called BEFORE pushAgentEnd/pushAgentStart,\n        // so this.currentAgentId still refers to the agent whose text is being sealed.\n        this.cb.onSegmentSealed?.(item.messageId, item.partId, item.text, this.currentAgentId);',
          '// The wire can seal this segment before playback has revealed its agent_start.\n        this.cb.onSegmentSealed?.(item.messageId, item.partId, item.text, item.agentId || this.currentAgentId);',relative);
        return {contents:code,loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/canvas/canvas-area.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'if (!workbench) {','if (!workbench && !window.mentoryStage) {',relative);
        code=substitute(code,'const showPlayHint =','const showPlayHint = !window.mentoryStage &&',relative);
        code=substitute(code,"currentScene?.type === 'interactive' ||","currentScene?.type === 'interactive' || currentScene?.type === 'pbl' ||",relative);
        code=substitute(code,'const showControls =', "const motionSurface = useSlideMotion(currentScene, mode === 'playback' && !whiteboardOpen);\n  const showControls =",relative);
        code=substitute(code,'<div className="absolute inset-0">\n              <SceneProvider>',
          '<div className="absolute inset-0" ref={motionSurface}>\n              <SceneProvider>',relative);
        code=substitute(code,'      {!hideToolbar && (','      <ArchiveSeek />\n      {!hideToolbar && (',relative);
        return {contents:"import {useSlideMotion} from 'mentory:slide-motion.ts';\nimport {ArchiveSeek} from 'mentory:archive-seek.tsx';\n"+code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/stage/scene-sidebar.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'data-testid="scene-item"',
          `data-testid="scene-item"
              role="button" tabIndex={0} aria-current={isActive ? 'step' : undefined}
              aria-label={scene.title}
              onKeyDown={event => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.currentTarget.click();
              }}`,relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/scene-renderers/InteractiveIframeHost.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'sandbox="allow-scripts allow-forms allow-popups"','sandbox="allow-scripts"',relative);
        code=substitute(code,'title={`Interactive Scene ${sceneId}`}','title={`Interactive Scene ${sceneId}`} referrerPolicy="no-referrer"',relative);
        code=substitute(code,'src={entry.srcDoc ? undefined : entry.src}','src={entry.srcDoc || window.mentoryStage ? undefined : entry.src}',relative);
        code=substitute(code,'srcDoc={observation.html}','srcDoc={window.mentoryStage?.widgetDocument(observation.html) ?? observation.html}',relative);
        code=substitute(code,'          markIframeReady(sceneId);',`          markIframeReady(sceneId);
          if (window.mentoryStage?.recording && iframeRef.current) noteRecordingWidgetLoad(sceneId, iframeRef.current);`,relative);
        code=substitute(code,"import { useSceneRuntimeErrors }", "import { noteRecordingWidgetLoad } from 'mentory:widget-recording.ts';\nimport { useSceneRuntimeErrors }",relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/scene-renderers/quiz-view.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'        question: q.question,','        questionId: q.id,',relative);
        code=substitute(code,"    // Fallback: give half credit\n    return {\n      questionId: q.id,\n      correct: null,\n      status: 'incorrect',\n      earned: Math.round(pts * 0.5),\n      aiComment:\n        language === 'zh-CN'\n          ? '评分服务暂时不可用，已给予基础分。'\n          : 'Grading service unavailable. Base score given.',\n    };",
          '    throw err;',relative);
        code=substitute(code,'  const [retrying, setRetrying] = useState(false);',
          '  const [retrying, setRetrying] = useState(false);\n  const [gradingFailed, setGradingFailed] = useState(false);',relative);
        code=substitute(code,"    setPhase('submitting');","    setGradingFailed(false);\n    setPhase('submitting');",relative);
        code=substitute(code,`      // 2. Grade short-answer questions via AI API (parallel)
      const shortAnswerQs = questions.filter(isShortAnswer);
      const aiResults = await Promise.all(
        shortAnswerQs.map((q) =>
          gradeShortAnswerQuestion(q, (answers[q.id] as string) ?? '', locale),
        ),
      );`,
        `      const aiResults: QuestionResult[] = [];
      try {
        for (const q of questions.filter(isShortAnswer)) {
          if (cancelled) return;
          aiResults.push(await gradeShortAnswerQuestion(q, (answers[q.id] as string) ?? '', locale));
        }
      } catch {
        if (!cancelled) {
          setGradingFailed(true);
          setPhase('answering');
        }
        return;
      }`,relative);
        code=substitute(code,'            {/* Questions */}',
          `            {gradingFailed && (
              <p role="alert" className="px-6 py-2 text-sm text-amber-700">
                {locale === 'zh-CN' ? '评分暂时不可用。答案已保存，请再次提交。' : 'Grading is unavailable. Your answers are saved. Please submit again.'}
              </p>
            )}
            {/* Questions */}`,relative);
        code=substitute(code,"const [phase, setPhase] = useState<Phase>('not_started');",
          "const preview = window.mentoryStage?.archivePreview === true;\n  const [phase, setPhase] = useState<Phase>(preview ? 'answering' : 'not_started');",relative);
        code=substitute(code,"    let cancelled = false;\n    setRuntimeGate({ status: 'loading' });",
          "    if (preview) return;\n    let cancelled = false;\n    setRuntimeGate({ status: 'loading' });",relative);
        code=substitute(code,'[hydrationVersion, runtimeWriter, sceneId, stageId, viewLifetime]',
          '[hydrationVersion, preview, runtimeWriter, sceneId, stageId, viewLifetime]',relative);
        code=substitute(code,"  if (runtimeGate.status === 'error') {","  if (!preview && runtimeGate.status === 'error') {",relative);
        code=substitute(code,'  if (!isQuizRuntimeReady(runtimeGate)) {','  if (!preview && !isQuizRuntimeReady(runtimeGate)) {',relative);
        code=substitute(code,'key="answering"\n            initial={{ opacity: 0, x: 20 }}',
          'key="answering"\n            initial={preview ? false : { opacity: 0, x: 20 }}',relative);
        code=substitute(code,'      initial={{ opacity: 0, y: 12 }}\n      animate={{ opacity: 1, y: 0 }}',
          '      data-archive-question-id={question.id}\n      initial={window.mentoryStage?.archivePreview ? false : { opacity: 0, y: 12 }}\n      animate={{ opacity: 1, y: 0 }}',relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/store/interactive-iframe-pool.ts'){
        const code=await readFile(file,'utf8');
        return {contents:substitute(code,'patchHtmlForIframe(input.sourceHtml, observationIdentity, {',
          'patchHtmlForIframe(input.sourceHtml, observationIdentity, { processed: !!window.mentoryStage,',relative),
        loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/edit/ActionsBar/ActionsBar.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,`  const commit = () => {
    if (dirtyRef.current && val !== text) onCommit(val);
    dirtyRef.current = false;
  };`,`  const commit = useStageSpeechCommit(ref, (value, imeDraft) => {
    if ((imeDraft || dirtyRef.current) && value !== text) onCommit(value);
    if (imeDraft) setVal(value);
    dirtyRef.current = false;
  });`,relative);
        return {contents:"import {useStageSpeechCommit} from 'mentory:save.tsx';\n"+code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/stage.tsx'){
        let code=await readFile(file,'utf8');
        const start=code.indexOf('  const handleToggleEditMode = useCallback(async () => {');
        const end=code.indexOf('\n\n  // Auto-exit edit mode',start);
        if(start<0 || end<0)throw Error('OpenMAIC edit toggle changed');
        code=code.slice(0,start)+`  const switchingEdit = useRef(false);
  const handleToggleEditMode = useCallback(async () => {
    const store = useStageStore.getState();
    if (switchingEdit.current || store.readOnly) return;
    const bridge = window.mentoryStage;
    const generation = bridge.accessGeneration();
    const stillAllowed = () => bridge.accessGeneration() === generation && !useStageStore.getState().readOnly;
    switchingEdit.current = true;
    try {
      if (store.mode === 'edit') {
        if (stageSaveInProgress()) return;
        parkStageEditors();
        await settlePendingStageSave();
        if (stillAllowed() && !stageSaveInProgress() && useStageStore.getState().mode === 'edit') bridge.finishEdit();
        return;
      }
      const handle = playbackRef.current;
      if (!handle) return;
      const position = bridge.captureBeforeEdit();
      const sequence = bridge.playbackSequence();
      const samePlayback = () => bridge.playbackSequence() === sequence &&
        useStageStore.getState().mode === 'playback';
      let stopped = false;
      const teardown = handle.teardown(() => stillAllowed() && samePlayback()).then(didStop => { stopped = didStop; });
      let activated = false;
      await enterEditMode({
        teardown: () => teardown,
        preload: preloadEditor,
        activate: () => {
          if (!stopped || !stillAllowed() || !samePlayback()) return;
          bridge.activateEditor(position);
          activated = true;
        },
        onError: error => console.error('[Stage] Pro mode entry failed during teardown', error),
      });
      if (!activated) {
        await teardown?.catch(() => {});
        if (stopped && samePlayback()) bridge.recoverEditEntry(position);
      }
    } finally { switchingEdit.current = false; }
  }, []);`+code.slice(end);
        code=substitute(code,'key="edit"','key="edit" data-mentory-edit-layer',relative);
        return {contents:"import {parkStageEditors,stageSaveInProgress} from 'mentory:save.tsx';\n"+code,
          loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/edit/use-course-history.ts'){
        const code=substitute(await readFile(file,'utf8'),
          '      const direction = timelineShortcut(event);',`      const state = useStageStore.getState();
      if (window.mentoryStage && (state.mode !== 'edit' || state.readOnly)) return;
      const direction = timelineShortcut(event);`,relative);
        return {contents:code,loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/edit/EditChromeRoot.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'<HeaderControls','<HeaderControls showGlobalControls={false}',relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/edit/dock-height.ts'){
        const code=await readFile(file,'utf8');
        return {contents:substitute(code,'BUBBLE_INSET = 82','BUBBLE_INSET = 60',relative),
          loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/chat/lecture-notes-view.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,"import { useEffect, useRef } from 'react';",
          "import {useArchiveTranscript} from 'mentory:archive-transcript.tsx';",relative);
        const before=code.indexOf('  const containerRef =');
        const after=code.indexOf('  // Empty state',before);
        if(before<0 || after<0)throw Error('OpenMAIC transcript no longer matches');
        code=code.slice(0,before)+'  const transcript = useArchiveTranscript(currentSceneId);\n\n'+code.slice(after);
        code=substitute(code,`    <div
      ref={containerRef}
      className="flex-1 overflow-y-auto overflow-x-hidden px-3 py-2 scrollbar-hide"
    >`,`    <>
      <div className="mentory-transcript-tools">
        <button type="button" aria-disabled={transcript.following} onClick={transcript.resume}>跟随讲解</button>
      </div>
      <div {...transcript.viewport} tabIndex={0} role="region" aria-label="课堂讲稿"
        className="mentory-transcript flex-1 overflow-y-auto overflow-x-hidden px-3 py-2">`,relative);
        code=substitute(code,'note.sceneId === currentSceneId','note.sceneId === transcript.sceneId',relative);
        code=substitute(code,'disabled={!canJump}', 'aria-disabled={!canJump} tabIndex={canJump ? 0 : -1}',relative);
        code=substitute(code,'onClick={() => onJumpToAction?.(note.sceneId, row.actionIndex)}',
          'onClick={() => { if (canJump && window.getSelection()?.isCollapsed !== false) onJumpToAction?.(note.sceneId, row.actionIndex); }}',relative);
        code=substitute(code,"isCurrent && isSpeech && row.actionIndex === currentActionIndex;",
          "isCurrent && isSpeech && row.actionId === transcript.clipId;",relative);
        code=substitute(code,'key={row.actionId}\n                        type="button"',
          'key={row.actionId}\n                        data-clip-id={row.actionId}\n                        aria-current={isActiveSpeech ? "true" : undefined}\n                        type="button"',relative);
        code=substitute(code,'aria-label={jumpTitle}', 'aria-label={row.text}',relative);
        code=substitute(code,'      })}\n    </div>\n  );', '      })}\n      </div>\n    </>\n  );',relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/stage/page-rail.tsx'){
        let code=await readFile(file,'utf8');
        const home=/          \{\/\* The Electron title bar[\s\S]*?          \)\}\n/;
        const homeControl=code.match(home)?.[0];
        if(!homeControl?.includes("router.push('/')"))throw Error('OpenMAIC page rail home control no longer matches');
        code=substitute(code,homeControl,'',relative);
        code=substitute(code,'className="relative z-20 flex h-full shrink-0','className="mentory-page-rail relative z-20 flex h-full shrink-0',relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/chat/chat-area.tsx'){
        const code=await readFile(file,'utf8');
        return {contents:substitute(code,"{t('chat.tabs.lecture')}","讲稿",relative),
          loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(['lib/types/roundtable.ts','lib/store/user-profile.ts','components/roundtable/constants.ts',
        'components/roundtable/index.tsx','components/chat/chat-session.tsx'].includes(relative)){
        let code=await readFile(file,'utf8');
        code=code.replaceAll("'/avatars/user.png'",'UserAvatar').replaceAll("'/avatars/teacher.png'",'TeacherAvatar');
        if(relative==='components/chat/chat-session.tsx')code=substitute(code,'alt="avatar"','alt="课堂参与者头像"',relative);
        if(relative==='components/roundtable/index.tsx'){
          code=substitute(code,'if (!isInLiveFlow) return;\n    const el = bubbleScrollRef.current;',
            'const el = bubbleScrollRef.current;\n    if (!isInLiveFlow) { if (el) el.scrollTop = 0; return; }',relative);
          code=substitute(code,'ref={bubbleScrollRef} className="overflow-y-auto scrollbar-hide"',
            'ref={bubbleScrollRef} tabIndex={0} role="region" aria-label="当前讲解" data-recorded-preview={!isInLiveFlow} className="mentory-speech-preview overflow-y-auto"',relative);
          code=substitute(code,'relative px-4 pt-2 pb-3 rounded-2xl text-[15px]',
            'mentory-speech-bubble relative px-4 py-1 rounded-2xl text-[15px]',relative);
          code=substitute(code,'w-[90px] shrink-0 flex flex-col border-r','mentory-dock-teacher w-[90px] shrink-0 flex flex-col border-r',relative);
          code=substitute(code,'w-[140px] shrink-0 flex flex-col py-3','mentory-dock-participants w-[140px] shrink-0 flex flex-col py-3',relative);
          for(const [before,after] of [
            ['flex-1 flex items-stretch min-h-0','mentory-interaction-dock flex-1 flex items-stretch min-h-0'],
            ['flex-1 relative mx-3 mb-2','mentory-dock-speech flex-1 relative mx-3 mb-2'],
            ['flex-1 flex items-center justify-center gap-3 px-2 min-h-0 pb-1 pt-8','mentory-dock-identity flex-1 flex items-center justify-center gap-3 px-2 min-h-0 pb-1 pt-8'],
            ['flex-1 flex items-center justify-center gap-3 px-2 min-h-0">','mentory-dock-actions flex-1 flex items-center justify-center gap-3 px-2 min-h-0">'],
            ['flex flex-col gap-1.5 shrink-0">','mentory-dock-buttons flex flex-col gap-1.5 shrink-0">'],
            ['className="relative group cursor-pointer shrink-0"','className="mentory-dock-listener relative group cursor-pointer shrink-0"'],
            [`placeholder={t('roundtable.inputPlaceholder')}\n                          autoFocus`,`placeholder={t('roundtable.inputPlaceholder')} aria-label="课堂提问"\n                          autoFocus`],
          ])code=substitute(code,before,after,relative);
          code=substitute(code,'  readonly speakingAgentId?: string | null;',
            '  readonly speakingAgentId?: string | null;\n  readonly archiveSpeakerId?: string;',relative);
          code=substitute(code,'  speakingAgentId,\n','  speakingAgentId,\n  archiveSpeakerId,\n',relative);
          code=substitute(code,`  const speakingStudent = speakingAgentId
    ? studentParticipants.find((s) => s.id === speakingAgentId)
    : null;`,`  const archivedSpeaker = !playbackView?.isInLiveFlow && playbackView?.bubbleRole === 'teacher'
    ? archiveSpeakerId : undefined;
  const displayedSpeakerId = speakingAgentId ?? archivedSpeaker;
  const speakingStudent = studentParticipants.find((s) => s.id === displayedSpeakerId);
  const archiveStudent = Boolean(archivedSpeaker && !speakingAgentId && speakingStudent);`,relative);
          code=substitute(code,'!!(speakingStudent && !currentSpeech && !userMessage)',
            '!!(speakingAgentId && speakingStudent && !currentSpeech && !userMessage)',relative);
          for(const role of ['activeRole','bubbleRole']){
            code=substitute(code,'(playbackView?.'+role+' ??','(archiveStudent ? \'agent\' : playbackView?.'+role+' ??',relative);
          }
          code=code.replaceAll('speakingAgentId={speakingAgentId ?? null}',
            'speakingAgentId={displayedSpeakerId ?? null}');
          code=substitute(code,'`agent-${speakingAgentId}`','`agent-${displayedSpeakerId}`',relative);
          code=substitute(code,'const isSpeaking = speakingAgentId === student.id;',
            'const isSpeaking = displayedSpeakerId === student.id;',relative);
          code=substitute(code,'data-testid="roundtable-region"',
            'data-testid="roundtable-region" data-archive-speaker={archivedSpeaker}',relative);
          const dockMic=`                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        if (asrEnabled) handleToggleVoice();
                      }}`;
          code=substitute(code,dockMic,dockMic.replace('<button',
            "<button aria-label={asrEnabled ? t('roundtable.voiceInput') : t('roundtable.voiceInputDisabled')}"),relative);
          code=substitute(code,`<div
                      className="pointer-events-auto relative group cursor-pointer"
                      onClick={handleToggleVoice}
                    >`,`<div
                      role="button" tabIndex={0}
                      aria-label={isRecording ? t('roundtable.stopRecording') : t('roundtable.startRecording')}
                      className="pointer-events-auto relative group cursor-pointer"
                      onClick={handleToggleVoice}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault(); event.stopPropagation(); handleToggleVoice();
                        }
                      }}
                    >`,relative);
          code=substitute(code,"<button\n                      onClick={(e) => {\n                        e.stopPropagation();\n                        handleToggleInput();",
            "<button\n                      aria-label=\"中途插话\"\n                      onClick={(e) => {\n                        e.stopPropagation();\n                        handleToggleInput();",relative);
          const insert=code.lastIndexOf('<MessageSquare className="w-3.5 h-3.5" />');
          if(insert<0)throw Error('OpenMAIC dock input icon changed');
          const inputButton=code.lastIndexOf('<button',insert);
          code=code.slice(0,inputButton)+code.slice(inputButton).replace('w-8 h-8 rounded-full border flex items-center justify-center','mentory-ask-button rounded-full border flex items-center justify-center');
          const icon=code.lastIndexOf('<MessageSquare className="w-3.5 h-3.5" />');
          code=code.slice(0,icon)+code.slice(icon).replace('<MessageSquare className="w-3.5 h-3.5" />','<MessageSquare aria-hidden="true" className="w-3.5 h-3.5" /><span className="mentory-ask-full">中途插话</span><span className="mentory-ask-short" aria-hidden="true">插话</span>');
        }
        return {contents:"import TeacherAvatar from '@/public/avatars/instructor.png';\nimport UserAvatar from '@/public/avatars/user.png';\n"+code,
          loader:relative.endsWith('tsx')?'tsx':'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/scene-renderers/pbl/v3/workspace.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,"{view.stage.kind === 'produce' && <ProductionContext view={view} />}",
          `{view.stage.kind === 'produce' && <ProductionContext view={view} />}
                    {view.actions.includes('review') && <button type="button" className={button}
                      disabled={disabled} onClick={() => void command('review')}>提交回顾</button>}`,relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/scene-renderers/pbl-renderer.tsx'){
        const code=substitute(await readFile(file,'utf8'),'  if (resolvedProjectV2) {',`  if (window.mentoryStage?.recording && resolvedProjectV2) {
    const keys = ['pblScenario', 'pblGoal', 'pblYourRole', 'pblCharacters', 'pblLearningObjective',
      'pblMilestones', 'pblOnlineOnly', 'pblContinueOnline'];
    const strings = Object.fromEntries(keys.map(key => [key, t('export.htmlPlayer.' + key)]));
    return (
      <div inert data-recorded-project={sceneId} className="absolute inset-0" style={{ overflowWrap: 'anywhere' }}>
        <PblScene content={{ projectV2: resolvedProjectV2, mentoryProject: content.mentoryProject ?? { resources: [], deliverable: '' } }}
          sceneTitle={resolvedProjectV2.title} strings={strings} />
      </div>
    );
  }

  if (resolvedProjectV2) {`,relative);
        return {contents:"import { PblScene } from '@/lib/standalone-player/scenes/PblScene';\n"+code,
          loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/scene-renderers/pbl/v2/workspace.tsx' || relative==='components/scene-renderers/pbl/v2/chat.tsx'){
        const workspace=relative.endsWith('/workspace.tsx');
        const importPath=workspace?'openmaic-mark.png':'avatars/instructor.png';
        const code=substitute(await readFile(file,'utf8'),workspace?'src="/openmaic-mark.png"':"'/avatars/instructor.png'",
          workspace?'src={LocalImage}':'LocalImage',relative);
        return {contents:`import LocalImage from '@/public/${importPath}';\n`+code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/stage/header-controls.tsx'){
        let code=await readFile(file,'utf8');
        for(const [before,format] of [
          ['exportPPTX({ includePlaceholders: true })','pptx'],
          ['exportPPTX({ includePlaceholders: false })','pptx'],
          ['exportResourcePack({ includePlaceholders: true })','zip'],
          ['exportResourcePack({ includePlaceholders: false })','zip'],
          ["exportStandaloneHtml({ includeNarration: variant === 'narration' })",'html'],
        ])code=substitute(code,before,"window.mentoryStage.post('stage-export', { format: '"+format+"' })",relative);
        code=substitute(code,'const videoExportEnabled = isVideoExportEnabled();',
          'const videoExportEnabled = !!window.mentoryStage || isVideoExportEnabled();',relative);
        code=substitute(code,'onSelect={() => setVideoDialogOpen(true)}',
          "onSelect={() => window.mentoryStage.post('stage-export', { format: 'mp4' })}",relative);
        code=substitute(code,'{videoExportEnabled && (\n        <VideoExportDialog','{videoExportEnabled && !window.mentoryStage && (\n        <VideoExportDialog',relative);
        code=substitute(code,'onSelect={exportClassroomZip}',"onSelect={() => window.mentoryStage.post('stage-export', { format: 'zip' })}",relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/export/use-export-script.ts'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'saveAs(blob, buildScriptFileName(fileName, format));',
          "window.mentoryStage.post('stage-export-script', { blob, format });",relative);
        return {contents:code,loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/header.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'{currentSceneTitle || t(\'common.loading\')}','{courseName}',relative);
        code=substitute(code,"{t('stage.currentScene')}",'',relative);
        const exit=code.match(/<button\s+data-testid="classroom-exit"[\s\S]*?<\/button>/)?.[0];
        if(!exit)throw Error('OpenMAIC playback exit changed');
        code=substitute(code,exit,'{!window.mentoryStage && ('+exit+')}',relative);
        code=substitute(code,'<header className="h-20 px-8','<header className="mentory-stage-header h-20 px-8',relative);
        code=substitute(code,'h-20 px-8','h-12 px-2',relative);
        code=substitute(code,'const exitLabel = t(classroomExitLabelKey(searchParams));',
          "const exitLabel = '返回本课视频课堂';",relative);
        code=substitute(code,'<HeaderControls\n          mode=', '<HeaderControls\n          showGlobalControls={false}\n          mode=',relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/hooks/use-asr-available.ts'){
        const code=await readFile(file,'utf8');
        return {contents:substitute(code,'if (!asr) return false;',
          'if (window.mentoryStage) return true;\n  if (!asr) return false;',relative),loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/hooks/use-discussion-tts.ts'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'(agentId: string | null): ResolvedVoice | null => {',
          "(agentId: string | null): ResolvedVoice | null => {\n      if (window.mentoryStage) return agentId ? {providerId:'openai', voiceId:agentId} : null;",relative);
        code=substitute(code,'const providerConfig = ttsProvidersConfig[item.providerId];',
          "if (window.mentoryStage) return window.mentoryStage.speak(item.text, item.agentId, controller.signal);\n      const providerConfig = ttsProvidersConfig[item.providerId];",relative);
        code=substitute(code,"console.error('[DiscussionTTS] TTS generation failed:', err);",
          "if (window.mentoryStage) toast.warning('这段讨论语音暂不可用，仍可查看文字。', {id:'mentory-discussion-voice'});\n        else console.error('[DiscussionTTS] TTS generation failed:', err);",relative);
        return {contents:code,loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/edit/PlaybackChromeRoot.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'onInputActivate={() => {\n                  // Level-1 pause',
          `onInputActivate={() => {
                  if (window.mentoryStage) {
                    chatAreaRef.current?.switchToTab('chat');
                    setChatAreaCollapsed(false);
                  }
                  // Level-1 pause`,relative);
        code=substitute(code,'<div className="flex shrink-0">\n          <ChatArea',
          '<div className="mentory-chat-drawer flex shrink-0" data-open={!chatAreaCollapsed}>\n          <ChatArea',relative);
        code=substitute(code,'const togglePresentation = useCallback(async () => {',
          "const togglePresentation = useCallback(async () => {\n      if (window.mentoryStage) { window.mentoryStage.post('classroom-toggle-focus'); return; }",relative);
        code=substitute(code,'const ttsEnabled = !!useModelCapabilities().tts;',
          'const modelCapabilities = useModelCapabilities();\n    const ttsEnabled = !!window.mentoryStage || !!modelCapabilities.tts;',relative);
        code=substitute(code,'const engineRef = useRef<PlaybackEngine | null>(null);',
          "const engineRef = useRef<PlaybackEngine | null>(null);\n    useEffect(() => {\n      const bridge = window.mentoryStage;\n      if (!bridge) return;\n      bridge.pause = () => engineRef.current?.pause();\n      return () => { bridge.pause = undefined; };\n    }, []);",relative);
        code=substitute(code,'    const openCourseEndRef =',`    const authoring = !!window.mentoryStage && mode === 'edit';
    const playbackPreparation = useRef<{ engine: PlaybackEngine; ready: Promise<boolean> } | null>(null);
    const jumpToPlaybackAction = useCallback((engine: PlaybackEngine, index: number,
        options: Parameters<PlaybackEngine['jumpToAction']>[1], hold?: (owns: () => boolean) => Promise<boolean>) => {
      const bridge = window.mentoryStage;
      const jumped = engine.jumpToAction(index, options);
      const sequence = bridge?.playbackSequence();
      const owns = () => engineRef.current === engine && (!bridge ||
        (bridge.playbackSequence() === sequence && useStageStore.getState().mode !== 'edit' &&
          useStageStore.getState().currentSceneId === engine.getCurrentSceneId()));
      const ready = jumped.then(async moved => moved && owns() && (!hold || await hold(owns)) && owns());
      const pending = { engine, ready };
      playbackPreparation.current = pending;
      const release = () => { if (playbackPreparation.current === pending) playbackPreparation.current = null; };
      void ready.then(release, release);
      return ready;
    }, []);
    const openCourseEndRef =`,relative);
        code=substitute(code,'  teardown: () => Promise<void>;',
          '  teardown: (ownsPlayback?: () => boolean) => Promise<boolean>;',relative);
        code=substitute(code,'        teardown: async () => {\n          await chatAreaRef.current?.endActiveSession();',`        teardown: async (ownsPlayback = () => true) => {
          const engine = engineRef.current;
          const bridge = window.mentoryStage;
          const sequence = bridge?.playbackSequence();
          const stillOwns = () => ownsPlayback() && engineRef.current === engine &&
            bridge?.playbackSequence() === sequence;
          if (!stillOwns()) return false;
          await chatAreaRef.current?.endActiveSession();
          if (!stillOwns()) return false;`,relative);
        code=substitute(code,'          engineRef.current?.stop();\n          discussionTTS.cleanup();\n          resetSceneState();',`          engine?.stop();
          discussionTTS.cleanup();
          // Teardown resets the engine, not the learner's saved action.
          resetSceneState({ actionIndex: currentPlaybackActionIndexRef.current });
          return true;`,relative);
        code=substitute(code,'    // Initialize playback engine when scene changes\n    useEffect(() => {',
          '    // Initialize playback for the selected scene, including a fast return from edit.\n    useEffect(() => {\n      if (authoring) return;',relative);
        code=substitute(code,'    }, [currentScene]);\n\n    // Cleanup on unmount',
          '    }, [currentScene, authoring]);\n\n    // Cleanup on unmount',relative);
        code=substitute(code,'        if (currentScene && playbackStageId && !sessionResumeCursor.position) {',
          `        const bridge = window.mentoryStage;
        if (bridge && currentScene) {
          savedResumeActionIndex = bridge.resumeActionIndex(currentScene, sessionResumeCursor.position?.actionIndex,
            canJumpWithinReconstructablePrefix);
        } else if (currentScene && playbackStageId && !sessionResumeCursor.position) {`,relative);
        code=substitute(code,`            void engine
              .jumpToAction(savedResumeActionIndex, { autoplay: false })`,
          `            void jumpToPlaybackAction(engine, savedResumeActionIndex, { autoplay: false })`,relative);
        code=substitute(code,'        const savedResumeAction = currentScene?.actions?.[savedResumeActionIndex];',`        const finished = currentScene && window.mentoryStage?.completedScene(currentScene.id);
        if (finished) savedResumeActionIndex = currentScene.actions?.length ?? 0;
        const savedResumeAction = currentScene?.actions?.[finished ? savedResumeActionIndex - 1 : savedResumeActionIndex];`,relative);
        code=substitute(code,'        const hasPlayableActions =',`        if (finished) setPlaybackCompleted(true);
        const hasPlayableActions =`,relative);
        code=substitute(code,'// play/pause toggle\n    const handlePlayPause = useCallback(async () => {\n      const engine = engineRef.current;\n      if (!engine) return;\n\n      const mode = engine.getMode();',
          `// play/pause toggle
    const handlePlayPause = useCallback(async () => {
      const engine = engineRef.current;
      if (!engine) return;
      const bridge = window.mentoryStage;
      const preparation = playbackPreparation.current;
      if (preparation?.engine === engine && engine.getMode() !== 'playing' && engine.getMode() !== 'live') {
        const sequence = bridge?.playbackSequence();
        if (!await preparation.ready || engineRef.current !== engine || bridge?.playbackSequence() !== sequence) return;
      }
      if (bridge && useStageStore.getState().mode === 'edit') return;
      const mode = engine.getMode();
      if (mode !== 'playing' && mode !== 'live' && bridge?.startupAudioStatus()) return;
      const sequence = mode === 'paused' || mode === 'idle' ? bridge?.movePlayback() : bridge?.playbackSequence();
      const ownsPlay = () => engineRef.current === engine && (!bridge ||
        (bridge.playbackSequence() === sequence && useStageStore.getState().mode !== 'edit'));`,relative);
        code=substitute(code,`          if (engineRef.current !== engine) {
            await chatArea.endSession(sessionId);
            return;
          }
          lectureSessionIdRef.current = sessionId;
        }
        if (engineRef.current !== engine) return;
        if (wasCompleted) {`,
          `          if (!ownsPlay()) {
            if (engineRef.current !== engine) await chatArea.endSession(sessionId);
            return;
          }
          lectureSessionIdRef.current = sessionId;
        }
        if (!ownsPlay()) return;
        if (wasCompleted) {`,relative);
        code=substitute(code,`        if (!engine || sceneId !== currentSceneId || !currentScene) return;
        const autoplay = engine.getMode() === 'playing';
        const jumped = await engine.jumpToAction(actionIndex, { autoplay });`,
          `        if (!engine || sceneId !== currentSceneId || !currentScene || !engine.canJumpToAction(actionIndex)) return;
        const autoplay = engine.getMode() === 'playing';
        const bridge = window.mentoryStage;
        const request = bridge?.selectNarration(sceneId, currentScene.actions?.[actionIndex]);
        const jumped = await jumpToPlaybackAction(engine, actionIndex, { autoplay },
          !autoplay && request ? owns => bridge.holdTimeline(request, owns) : undefined);`,relative);
        code=substitute(code,'        if (!jumped) return;',
          '        if (!jumped || engineRef.current !== engine) return;',relative);
        code=substitute(code,'      [currentScene, currentSceneId, updateCurrentPlaybackActionIndex],',
          '      [currentScene, currentSceneId, updateCurrentPlaybackActionIndex, jumpToPlaybackAction],',relative);
        code=substitute(code,'    // get scene information',`    useEffect(() => {
      const bridge = window.mentoryStage;
      if (!bridge) return;
      bridge.resumeNarration = () => {
        if (engineRef.current?.getMode() === 'paused') return handlePlayPause();
      };
      return () => { bridge.resumeNarration = undefined; };
    }, [handlePlayPause]);

    // get scene information`,relative);
        code=substitute(code,'            setEngineMode(mode);',`            setEngineMode(mode);
            if (mode === 'paused' && window.mentoryStage?.hasNarrationFailure() && lectureSessionIdRef.current) {
              chatAreaRef.current?.pauseBuffer(lectureSessionIdRef.current);
            }`,relative);
        code=substitute(code,"import { useStageStore } from '@/lib/store';",
          "import { useStageStore } from '@/lib/store';\nimport {useArchiveCursor} from 'mentory:archive-transcript.tsx';",relative);
        code=substitute(code,'    const isTopicActive = playbackView.isTopicActive;',
          '    const archiveSpeaker = useArchiveCursor()?.agentId;\n    const isTopicActive = playbackView.isTopicActive;',relative);
        code=substitute(code,'                lectureSpeech={lectureSpeech}',
          '                lectureSpeech={lectureSpeech}\n                archiveSpeakerId={archiveSpeaker}',relative);
        code=substitute(code,'        const engine = new PlaybackEngine(',`        const archiveExhausted = () => {
          const epoch = sceneEpochRef.current;
          const report = () => {
            if (engineRef.current === engine && epoch === sceneEpochRef.current &&
                useStageStore.getState().currentSceneId === currentScene.id)
              window.mentoryStage?.playbackFinished(currentScene.id);
          };
          if (!pageAwaitsLearner(currentScene.type)) report();
          else if (currentScene.type === 'quiz') {
            void readSceneQuizAnswers(currentScene, loadQuizAttemptState).then(answers => {
              if (answers && engine.getMode() === 'idle' && engine.isExhausted()) report();
            }).catch(() => { /* An unverified quiz attempt does not complete the classroom. */ });
          }
        };
        const engine = new PlaybackEngine(`,relative);
        code=substitute(code,'            if (engineRef.current?.isExhausted()) {\n              setPlaybackCompleted(true);',`            if (engineRef.current === engine && engine.isExhausted()) {
              setPlaybackCompleted(true);
              archiveExhausted();`,relative);
        code=substitute(code,'          onComplete: () => {',`          onComplete: () => {
            archiveExhausted();`,relative);
        code=substitute(code,'        onQuizReviewed(() => {',`        onQuizReviewed(reviewedSceneId => {
          const engine = engineRef.current;
          if (useStageStore.getState().currentSceneId === reviewedSceneId &&
              engine?.getCurrentSceneId() === reviewedSceneId && engine.getMode() === 'idle' && engine.isExhausted())
            window.mentoryStage?.playbackFinished(reviewedSceneId);`,relative);
        code=substitute(code,'                const stageState = useStageStore.getState();\n                if (!useSettingsStore.getState().autoPlayLecture) return;',`                const stageState = useStageStore.getState();
                if (engineRef.current !== engine || stageState.currentSceneId !== currentScene.id ||
                    !useSettingsStore.getState().autoPlayLecture) return;`,relative);
        code=substitute(code,'              if (useStageStore.getState().currentSceneId !== finishedSceneId) return;',
          '              if (engineRef.current !== engine || useStageStore.getState().currentSceneId !== finishedSceneId) return;',relative);
        code=substitute(code,'    // Cleanup on unmount',`    const archiveSeek = useRef(null);
    const applyArchiveSeek = useCallback(async (engine, request) => {
      const { clip } = request;
      const bridge = window.mentoryStage;
      const moved = await jumpToPlaybackAction(engine, clip.index, { autoplay: false, captureCues: bridge.recording },
        bridge.recording ? undefined : owns => bridge.holdTimeline(request, owns));
      if (!moved || engineRef.current !== engine) return false;
      setPlaybackCompleted(false);
      updateCurrentPlaybackActionIndex(clip.index);
      const action = useStageStore.getState().getCurrentScene()?.actions?.[clip.index];
      if (action?.type === 'speech') setLectureSpeech(action.text);
      return true;
    }, [jumpToPlaybackAction, updateCurrentPlaybackActionIndex]);
    useEffect(() => {
      const bridge = window.mentoryStage;
      if (!bridge) return;
      bridge.seekRecordedAction = async request => {
        const state = useStageStore.getState();
        const target = state.scenes.find(scene => scene.id === request.clip.sceneId);
        const engine = engineRef.current;
        if (!engine || engine.getMode() === 'live' || !target ||
          (!bridge.recording && !canJumpWithinReconstructablePrefix(target.actions ?? [], 0, request.clip.index))) return false;
        if (target.id === engine.getCurrentSceneId()) return applyArchiveSeek(engine, request);
        archiveSeek.current?.resolve(false);
        return new Promise(resolve => {
          archiveSeek.current = { request, resolve };
          state.setCurrentSceneId(target.id);
        });
      };
      return () => {
        bridge.seekRecordedAction = undefined;
        archiveSeek.current?.resolve(false);
        archiveSeek.current = null;
      };
    }, [applyArchiveSeek]);

    // Cleanup on unmount`,relative);
        code=substitute(code,'        // Auto-start if triggered by auto-play scene advance',`        if (archiveSeek.current?.request.clip.sceneId === currentScene.id) {
          const pending = archiveSeek.current;
          archiveSeek.current = null;
          void applyArchiveSeek(engine, pending.request).then(pending.resolve, () => pending.resolve(false));
          return;
        }

        // Auto-start if triggered by auto-play scene advance`,relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='components/edit/EditShell/CommandBar.tsx'){
        let code=await readFile(file,'utf8');
        code=code.replace("'use client';", "import {StageSave} from 'mentory:save.tsx'; import {StageAssets} from 'mentory:assets.tsx';");
        code=substitute(code,'{trailing}','<StageAssets /><StageSave />{trailing}',relative);
        code=substitute(code,'const exitLabel = t(classroomExitLabelKey(searchParams));',
          "const exitLabel = '返回本课视频课堂';",relative);
        code=substitute(code,'flex h-20','flex h-12',relative);
        const exit=code.match(/<IconButton\s+title=\{exitLabel\}[\s\S]*?<\/IconButton>/)?.[0];
        if(!exit)throw Error('OpenMAIC editor exit changed');
        code=substitute(code,exit,'{!window.mentoryStage && ('+exit+')}',relative);
        return {contents:code,loader:'tsx',resolveDir:source};
      }
      if(relative==='lib/playback/cursor.ts'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'  await saveCursorValue(stageId, cursor, resolveKv(deps.kv));',
          '  if (window.mentoryStage) return;\n  await saveCursorValue(stageId, cursor, resolveKv(deps.kv));',relative);
        return {contents:code,loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='components/slide-renderer/components/element/VideoElement/BaseVideoElement.tsx'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'resolution, resolvedSrc, resolvedPoster','resolution, resolvedSrc: upstreamSrc, resolvedPoster',relative);
        code=substitute(code,"  const showSkeleton =", "  const localSrc = typeof elementInfo.src === 'string' && elementInfo.src.startsWith('data:video/mp4;base64,') ? elementInfo.src : undefined;\n  const resolvedSrc = localSrc ?? upstreamSrc;\n  const showSkeleton =",relative);
        for(const label of ['showSkeleton','showDisabled','showError'])
          code=substitute(code,'const '+label+' =','const '+label+' = !localSrc &&',relative);
        return {contents:code,loader:'tsx',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/playback/engine.ts'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'  private playbackGeneration: number = 0;',`  private playbackGeneration: number = 0;
  private deferredDiscussion = false;
  private archiveNarration?: { action: SpeechAction; position?: number; failed: boolean };`,relative);
        code=substitute(code,"    if (this.mode === 'playing') {\n      this.invalidatePlaybackGeneration();\n      // Cancel pending timers",
          "    if (this.mode === 'playing') {\n      this.invalidatePlaybackGeneration(true);\n      // Cancel pending timers",relative);
        code=substitute(code,'        this.triggerDelayTimer = null;\n      }\n      if (this.speechTimer)',`        this.triggerDelayTimer = null;
        // The native cursor advanced before scheduling the discussion card.
        this.actionIndex--;
        this.deferredDiscussion = true;
      }
      if (this.speechTimer)`,relative);
        code=substitute(code,"      // Resume lecture\n      this.setMode('playing');",`      // Resume lecture
      this.setMode('playing');
      if (this.deferredDiscussion) {
        this.deferredDiscussion = false;
        this.processNext();
        return;
      }
      if (this.archiveNarration) {
        if (!this.archiveNarration.failed) this.callbacks.beforeSpeech?.();
        this.playArchiveNarration(this.archiveNarration, this.playbackGeneration, this.archiveNarration.failed);
        return;
      }`,relative);
        code=substitute(code,'  private invalidatePlaybackGeneration(): number {',`  private invalidatePlaybackGeneration(keepNarration = false): number {
    if (!keepNarration) this.deferredDiscussion = false;
    if (!keepNarration && this.archiveNarration) {
      window.mentoryStage?.clearNarrationFailure(this.archiveNarration);
      this.archiveNarration = undefined;
    }`,relative);
        code=substitute(code,'  private async processNext(',`  private playArchiveNarration(narration: NonNullable<PlaybackEngine['archiveNarration']>, generation: number, fresh: boolean) {
    const bridge = window.mentoryStage;
    this.audioPlayer.onEnded(() => {
      if (this.archiveNarration !== narration || !this.isCurrentGeneration(generation) || this.mode !== 'playing') return;
      this.archiveNarration = undefined;
      this.callbacks.onSpeechEnd?.();
      this.processNext(generation);
    });
    if (!fresh && this.audioPlayer.hasActiveAudio()) {
      this.audioPlayer.resume();
      return;
    }
    narration.failed = false;
    bridge.clearNarrationFailure(narration);
    const id = narration.action.audioId!;
    void this.audioPlayer.play(id, (narration.action as LegacySpeechAction).audioUrl, {
      position: narration.position,
      fail: position => {
        if (this.archiveNarration !== narration || narration.failed || !['playing', 'paused'].includes(this.mode)) return;
        narration.position = position;
        narration.failed = true;
        this.invalidatePlaybackGeneration(true);
        bridge.failNarration(id, position, narration);
        this.setMode('paused');
        this.audioPlayer.stop();
      },
    }).catch(() => { /* The owned source reports failure before being reset. */ });
  }

  private async processNext(`,relative);
        code=substitute(code,'        this.callbacks.onSpeechStart?.(speechAction.text);',`        this.callbacks.onSpeechStart?.(speechAction.text);
        const bridge = window.mentoryStage;
        if (bridge && !bridge.archivePreview && !bridge.recording && bridge.audio(speechAction.audioId)) {
          const narration = this.archiveNarration = { action: speechAction, failed: false };
          this.playArchiveNarration(narration, generation, true);
          break;
        }`,relative);
        code=substitute(code,'  isWhiteboardPlaybackAction,','  isWhiteboardPlaybackAction,\n  isUnsafePlaybackNavigationAction,',relative);
        code=substitute(code,'options: { autoplay?: boolean } = {}','options: { autoplay?: boolean; captureCues?: boolean } = {}',relative);
        code=substitute(code,'    if (!this.canJumpToAction(actionIndex)) return false;',`    if (options.captureCues) {
      const interactive = this.scenes[0]?.type === 'interactive';
      if (this.mode === 'live' || actions[actionIndex]?.type !== 'speech' ||
        actions.slice(0, actionIndex).some(action => isUnsafePlaybackNavigationAction(action) &&
          !(interactive && isRecordedWidgetCue(action)))) return false;
    } else if (!this.canJumpToAction(actionIndex)) return false;
    window.mentoryStage?.movePlayback();`,relative);
        code=substitute(code,'    this.pendingNavigationSpeechIndex = actionIndex;',`    this.pendingNavigationSpeechIndex = actionIndex;
    if (options.captureCues && actions[actionIndex]?.type === 'speech') {
      if (!await this.captureRecordedWidget(actions, actionIndex, generation)) return false;
      this.replaySpeechCues(actions, actionIndex);
    }`,relative);
        code=substitute(code,'  private async processNext(', `  private recordedWidget?: { index: number; load: NonNullable<Awaited<ReturnType<typeof waitForRecordingWidget>>> };
  private recordingWidgetFailed = false;

  private async captureRecordedWidget(actions: Action[], target: number, generation: number) {
    if (!actions.some(isRecordedWidgetCue)) return true;
    if (this.recordingWidgetFailed) return false;
    const previous = this.recordedWidget;
    const current = () => this.isCurrentGeneration(generation);
    const load = await waitForRecordingWidget(this.scenes[0].id, current);
    if (!load || !current() || previous && (previous.load !== load || target < previous.index)) return false;
    this.recordingWidgetFailed = true;
    if (!previous && (!await settleRecordingWidget(load) || !current())) return false;
    for (const action of actions.slice(previous?.index ?? 0, target)) {
      if (!isRecordedWidgetCue(action)) continue;
      if (!current() || !currentRecordingWidget(load)) return false;
      await this.actionEngine.execute(action);
    }
    if (!current() || !await settleRecordingWidget(load) || !current()) return false;
    this.recordedWidget = { index: target, load };
    this.recordingWidgetFailed = false;
    return true;
  }

  private async processNext(`,relative);
        code=substitute(code,'  private async processNext(', `  private replaySpeechCues(actions, targetIndex, generation?) {
    for (let i = getSpeechVisualCueStartIndex(actions, targetIndex); i < targetIndex; i++) {
      if (generation !== undefined && (this.mode !== 'playing' || !this.isCurrentGeneration(generation))) return;
      const cue = actions[i];
      if (cue.type === 'spotlight' || cue.type === 'laser') this.fireVisualCue(cue);
    }
  }

  private async processNext(`,relative);
        const before=`      for (let i = getSpeechVisualCueStartIndex(actions, targetIndex); i < targetIndex; i++) {
        if (this.mode !== 'playing' || !this.isCurrentGeneration(generation)) return;
        const cue = actions[i];
        if (cue.type === 'spotlight' || cue.type === 'laser') this.fireVisualCue(cue);
      }`;
        code=substitute(code,before,'      this.replaySpeechCues(actions, targetIndex, generation);',relative);
        return {contents:code+"\nimport { currentRecordingWidget, isRecordedWidgetCue, settleRecordingWidget, waitForRecordingWidget } from 'mentory:widget-recording.ts';\n",
          loader:'ts',resolveDir:path.dirname(file)};
      }
      if(relative==='lib/utils/audio-player.ts'){
        let code=await readFile(file,'utf8');
        code=substitute(code,'  private audioRequestToken: number | null = null;',`  private audioRequestToken: number | null = null;
  private archiveError?: () => void;
  private archiveEvents?: AbortController;`,relative);
        code=substitute(code,'  private stopAudioElement(): void {',`  private stopAudioElement(): void {
    this.archiveEvents?.abort();
    this.archiveEvents = undefined;
    this.archiveError = undefined;`,relative);
        code=substitute(code,'  public async play(audioId: string, legacyUrl?: string): Promise<boolean> {',
          '  public async play(audioId: string, legacyUrl?: string, archive?: { position?: number; fail(time: number): void }): Promise<boolean> {',relative);
        code=substitute(code,'let blob = await resolveBytes(audioId);',
          'let blob = window.mentoryStage?.audio(audioId, legacyUrl) ? null : await resolveBytes(audioId);',relative);
        code=substitute(code,'let directUrl: string | undefined;', 'let directUrl: string | undefined = window.mentoryStage?.audio(audioId, legacyUrl);',relative);
        code=substitute(code,'if (!blob && legacyUrl) {','if (!blob && !directUrl && legacyUrl) {',relative);
        code=substitute(code,'      this.audio.onended = () => {',`      const media = this.audio;
      if (archive) {
        const events = this.archiveEvents = new AbortController();
        const fail = this.archiveError = () => {
          if (this.archiveError !== fail || this.audio !== media || this.audioRequestToken !== requestToken) return;
          events.abort();
          this.archiveError = undefined;
          archive.fail(window.mentoryStage?.narrationPosition(media, audioId) ?? archive.position ?? 0);
        };
        media.addEventListener('error', () => { if (media.error) fail(); }, { signal: events.signal });
      }
      this.audio.onended = () => {
        if (archive) {
          if (this.audioRequestToken !== requestToken || this.audio !== media || !media.ended) return;
          window.mentoryStage?.narrationEnded(media, audioId);
        }`,relative);
        code=substitute(code,'await this.audio.play();',
          'window.mentoryStage?.observeAudio(this.audio, audioId, false, archive?.position);\n      await this.audio.play();',relative);
        code=substitute(code,'      if (this.audioRequestToken === requestToken && !interruptedByPause) {',`      if (archive) {
        if (this.audioRequestToken === requestToken && !interruptedByPause && (requestToken === this.requestToken || this.audio?.error)) {
          this.archiveError?.();
        }
        throw error;
      }
      if (this.audioRequestToken === requestToken && !interruptedByPause) {`,relative);
        code=substitute(code,"      this.audio.play().catch((error) => {\n        log.error('Failed to resume audio:', error);",`      const fail = this.archiveError;
      const attempt = fail ? ++this.requestToken : this.requestToken;
      this.audio.play().catch((error) => {
        if (fail) {
          if (attempt === this.requestToken) fail();
          return;
        }
        log.error('Failed to resume audio:', error);`,relative);
        return {contents:code,loader:'ts',resolveDir:path.dirname(file)};
      }
      return undefined;
    });
  },
};
await mkdir(output,{recursive:true});
const result=await build({
  absWorkingDir:source,
  stdin:{contents:await readFile(path.join(here,'entry.tsx'),'utf8'),sourcefile:'mentory-entry.tsx',loader:'tsx',resolveDir:source},
  outdir:output, entryNames:'stage', assetNames:'asset-[hash]', chunkNames:'chunk-[hash]',
  bundle:true, format:'iife', minify:true, target:'es2022', jsx:'automatic', metafile:true,
  tsconfig:path.join(source,'tsconfig.json'), define:{'process.env':'{}','process.browser':'true','process.env.NODE_ENV':'"production"',
    'process.env.NEXT_PUBLIC_MAIC_EDITOR_ENABLED':'"1"', 'process.env.NEXT_PUBLIC_MAIC_PLAYBACK_RENDERER_ENABLED':'"1"'},
  legalComments:'linked', plugins:[bridgePlugin], loader:{'.woff2':'file','.woff':'file','.svg':'dataurl','.png':'dataurl','.ttf':'file'},
  logOverride:{'ignored-bare-import':'silent'},
});
const inputs=Object.keys(result.metafile.inputs);
for(const name of ['components/stage.tsx','components/edit/PlaybackChromeRoot.tsx','components/edit/EditChromeRoot.tsx',
  'components/stage/scene-sidebar.tsx','components/edit/SlideNavRail/SlideNavRail.tsx','components/roundtable/index.tsx']){
  if(!inputs.some(input=>input.endsWith(name)))throw Error('Missing native Stage source: '+name);
}
const cssFile=path.join(source,'app/globals.css');
await normalizeOpenMaicBundle(path.join(output,'stage.js'));
const css=(await readFile(cssFile,'utf8')).replace("@import 'tailwindcss';","@import 'tailwindcss' source('../');");
const style=await postcss([tailwind({optimize:{minify:true}})]).process(css,{from:cssFile});
await writeFile(path.join(output,'stage-theme.css'),style.css);
await cp(path.join(source,'LICENSE'),path.join(output,'LICENSE'));
console.log('Native OpenMAIC Stage:',inputs.length,'inputs');
