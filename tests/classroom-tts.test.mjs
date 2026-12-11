import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {normalizeClassroomSpeech, recordClassroomSpeech, ttsConfigFor, synthesizeClassroom,
  versionClassroomTts} from '../server/classroom-tts.mjs';

const vitsSpec = {
  id: 'test-vits', engine: 'vits', modelFile: 'model.onnx',
  requiredFiles: ['model.onnx', 'tokens.txt', 'lexicon.txt'], ruleFiles: ['date.fst'],
  voiceIds: [0, 2],
};

test('补录只可使用已核对的模型，加载时本机更新不会生成错声',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-tts-pin-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  for(const file of [...vitsSpec.requiredFiles,...vitsSpec.ruleFiles])
    await fs.writeFile(path.join(directory,file),'original model fixture');
  const model=await versionClassroomTts({spec:vitsSpec,directory,source:'test'});
  let synthesized=false;
  const loadEngine=async()=>({
    GenerationConfig:class {},
    OfflineTts:{createAsync:async()=>{
      // Simulate a model package being replaced during the engine's cold load.
      const file=path.join(directory,'model.onnx');
      await fs.rename(file,file+'.previous');
      await fs.writeFile(file,'updated model fixture');
      return {numSpeakers:5,generateAsync:async()=>{
        synthesized=true;
        return {samples:new Float32Array(800).fill(.2),sampleRate:8000};
      }};
    }},
  });
  await assert.rejects(recordClassroomSpeech('本地音色保持不变。',{voice:'sid:2'},model,undefined,{loadEngine}),
    {code:'CLASSROOM_TTS_CHANGED'});
  assert.equal(synthesized,false);
});

test('Kokoro 配置使用字符串 lexicon、嵌套线程和 int8 文件', () => {
  const config = ttsConfigFor({
    id: 'kokoro-int8', engine: 'kokoro', modelFile: 'model.int8.onnx',
    requiredFiles: [], ruleFiles: ['date-zh.fst'],
  }, '/models/kokoro');
  assert.equal(config.model.provider, 'cpu');
  assert.equal(config.model.numThreads, 2);
  assert.equal(config.model.kokoro.model, '/models/kokoro/model.int8.onnx');
  assert.match(config.model.kokoro.lexicon, /lexicon-us-en\.txt,.*lexicon-zh\.txt/);
  assert.doesNotMatch(config.model.kokoro.lexicon, /\[/);
  assert.equal(config.ruleFsts, '/models/kokoro/date-zh.fst');
});

test('课堂 TTS 按角色分配音色并写入两个 WAV', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mentory-tts-'));
  for (const file of ['model.onnx', 'tokens.txt', 'lexicon.txt', 'date.fst']) await fs.writeFile(path.join(directory, file), 'x');
  const classroom = {
    agents: [{id: 'teacher', voice: 'sid:9'}, {id: 'companion', voice: 'sid:9'}],
    scenes: [{actions: [
      {type: 'speech', agentId: 'teacher', text: '先看这个式子。'},
      {type: 'speech', agentId: 'companion', text: '我想先猜一个答案。'},
    ]}],
  };
  const waves = [];
  const sherpa = {
    GenerationConfig: class { constructor(value) { this.value = value; } },
    OfflineTts: {createAsync: async config => ({
      config, numSpeakers: 5, sampleRate: 16000,
      generateAsync: async ({text, generationConfig}) => ({
        samples: new Float32Array(1600).fill(0.2), sampleRate: 16000, text, sid: generationConfig.value.sid,
      }),
    })},
    writeWave: async (file, wave) => { waves.push({file, sid: wave.sid}); return true; },
  };
  const result = await synthesizeClassroom(classroom, directory, {
    model: {spec: vitsSpec, directory}, loadEngine: async () => sherpa,
  });
  assert.deepEqual(result.agents.map(agent => agent.voice), ['sid:0', 'sid:2']);
  assert.equal(result.audio['speech-01'].durationSeconds, 0.1);
  assert.deepEqual(waves.map(item => path.basename(item.file)), ['speech-01.wav', 'speech-02.wav']);
  assert.equal(result.tts.model, 'test-vits');
  await fs.rm(directory, {recursive: true, force: true});
});


test('Kokoro 的技术字母与常见数学分隔符可朗读，原始讲稿独立保留',()=>{
  const source='比较 MPL/MPK 和 TRS，函数 f(L, K) 在 dK 方向。';
  const result=normalizeClassroomSpeech(source,new Set(['a','bee']));
  assert.match(result,/em pee el 斜杠 em pee kay/);
  assert.match(result,/tee are ess/);
  assert.match(result,/eff el, kay/);
  assert.match(result,/dee kay/);
  assert.match(source,/MPL\/MPK/);
});

test('Kokoro 念出希腊字母、运算符、上标分组和百分比',()=>{
  const asSpeech=source=>normalizeClassroomSpeech(source,new Set(['exp'])).replace(/\s+/g,' ').trim();
  assert.equal(asSpeech('比较 μ′=exp(∫P dx) 和 Τ = (a+b)²，再看 e^{−t}。'),
    '比较 mu 撇 等于 exp 左括号 积分号 pee dee ex 右括号 和 大写 tau 等于 左括号 eh 加 bee 右括号 上标 2 上标结束 ，再看 e 上标 左花括号 减号 tee 右花括号 。');
  assert.equal(asSpeech('读数是 -99.7%，增量为 +2%。'),
    '读数是 负 百分之 99.7 ，增量为 正 百分之 2 。');
  assert.equal(asSpeech('比较 x = -2 和 y = x-2。'),'比较 ex 等于 减号 2 和 why 等于 ex 减号 2。');
  assert.equal(asSpeech('设 x=-20%，再比较 y=5-20%。'),'设 ex 等于 减号 百分之 20 ，再比较 why 等于 5 减号 百分之 20 。');
  assert.equal(normalizeClassroomSpeech('Rate 20%.',new Set(['rate','percent'])).replace(/\s+/g,' '),'Rate 20 percent .');
});

test('Kokoro 区分算式中的符号与代码、引号、网址和普通标点',()=>{
  const vocabulary=new Set(['https','example','com','option','path']);
  const studio="C++ (2026-11-30)，晴·明，20-30%，https://example.com/path%20?q=1，`x=42` 和 --option=on。";
  const spoken=normalizeClassroomSpeech(studio,vocabulary);
  assert.match(spoken,/sea\+\+\s+2026-11-30\s*，晴·明，20-30%/);
  assert.match(spoken,/path%20\?cue=1/);
  assert.match(spoken,/`ex=42`/);
  assert.match(spoken,/--option=oh en/);
  assert.doesNotMatch(spoken,/等于|百分之|乘|左括号/);
});
