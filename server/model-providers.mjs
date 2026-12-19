import {classroomTextRequest} from './classroom-llm.mjs';

export const providers = [
  ['deepseek','DeepSeek','deepseek','https://api.deepseek.com',['DEEPSEEK_API_KEY']],
  ['openai','OpenAI','openai-responses','https://api.openai.com/v1',['OPENAI_API_KEY']],
  ['anthropic','Anthropic Claude','anthropic-messages','https://api.anthropic.com',['ANTHROPIC_API_KEY']],
  ['openrouter','OpenRouter','openai-completions','https://openrouter.ai/api/v1',['OPENROUTER_API_KEY']],
  ['gemini','Google Gemini','openai-completions','https://generativelanguage.googleapis.com/v1beta/openai',['GEMINI_API_KEY','GOOGLE_API_KEY']],
  ['siliconflow','硅基流动 SiliconFlow','openai-completions','https://api.siliconflow.cn/v1',['SILICONFLOW_API_KEY']],
  ['ark','火山方舟 Ark','openai-completions','https://ark.cn-beijing.volces.com/api/v3',['ARK_API_KEY']],
  ['ollama','本机 Ollama','openai-completions','http://127.0.0.1:11434/v1',[]],
  ['custom','自定义兼容服务','openai-completions','',[]],
].map(([id,name,protocol,baseUrl,environment]) => ({id,name,protocol,baseUrl,environment,
  ...(id==='deepseek'&&{suggestedModels:['deepseek-flash','deepseek-v4-pro']})}));

export function matchedProvider(profile) {
  return providers.find(p => p.id === profile.presetId && p.baseUrl === profile.baseUrl && p.protocol === profile.protocol);
}

export function environmentKey(profile) {
  if (!matchedProvider(profile)?.environment.includes(profile.environmentKey))
    throw invalid('此地址或协议不能使用该环境变量，请重新选择凭据来源。');
  const key = process.env[profile.environmentKey]?.trim();
  if (!key) throw invalid('本机服务未设置所选环境变量，请配置后重启或粘贴密钥。');
  return key;
}

const invalid = message => Object.assign(new Error(message), {status:400});
const errors = {
  401:'密钥无效或已过期，请重新填写。',
  402:'账户余额不足，请检查服务商账户。',
  403:'没有访问权限，请核对账号和模型权限。',
  404:'接口或模型不存在，请核对根地址和模型 ID。',
  429:'已达到服务额度或频率限制，请稍后再试。',
};

export async function providerResponse(url, options, read) {
  let response;
  try {
    response = await fetch(url, {...options, redirect:'error'});
    if (response.ok) return await read(response);
    await response.body?.cancel();
  } catch (error) {
    if (options.signal.aborted) throw invalid('请求超时或已取消，请检查网络和服务状态。');
    if (error.cause?.code === 'ECONNREFUSED' && new URL(url).protocol === 'http:')
      throw invalid('本机服务未启动或端口不正确，请启动服务后重试。');
    throw invalid(response ? '服务未返回有效结果，请核对接口协议和模型。' : '连接失败，请检查服务地址和网络。');
  }
  throw invalid('HTTP ' + response.status + ' · ' + (errors[response.status] || '服务暂时无法处理请求。'));
}

export function nativeBaseURL(baseURL) {
  if (!baseURL) return undefined;
  const url = new URL(baseURL);
  if (url.origin === 'https://api.deepseek.com' && ['', '/', '/v1', '/v1/'].includes(url.pathname)) {
    return 'https://api.deepseek.com/anthropic';
  }
  return baseURL.replace(/\/$/,'');
}

// Reuse the four existing wire formats. Native DSH uses Messages for lessons.
export async function probe(profile,key,signal) {
  const native = profile.protocol === 'deepseek';
  const connection = native ? {...profile, protocol:'anthropic-messages',baseUrl:nativeBaseURL(profile.baseUrl)} : profile;
  const request = classroomTextRequest({connection:{...connection,key},
    messages:[{role:'user',content:'Reply with OK.'}],maxTokens:64});
  const start = performance.now();
  const elapsed = () => Math.round(performance.now()-start);
  const options = {method:'POST', headers:request.headers, signal,
    body:JSON.stringify({...JSON.parse(request.body),stream:true})};
  return providerResponse(request.url,options,async response => {
    let firstMs, complete=false, stopReason, buffer='';
    const messages = connection.protocol === 'anthropic-messages';
    const responses = connection.protocol === 'openai-responses';
    function consume(row) {
      if (row.error || row.type==='error') throw Error();
      const choice = row.choices?.[0];
      let text;
      if (messages) {
        if (row.delta?.type==='text_delta') text=row.delta.text;
        if (row.type==='message_delta' && row.delta?.stop_reason!=null) stopReason=row.delta.stop_reason;
        if (row.type==='message_stop') {
          if (firstMs===undefined || !['end_turn','stop_sequence'].includes(stopReason)) throw Error();
          complete=true;
        }
      } else if (responses) {
        if (row.type==='response.output_text.delta') text=row.delta;
        if (row.type==='response.completed') complete=row.response?.status==='completed';
      } else {
        text=choice?.delta?.content;
        if (choice?.finish_reason) complete=choice.finish_reason==='stop';
      }
      if (typeof text==='string' && text.trim()) firstMs ??= elapsed();
    }
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer+=chunk;
      const lines=buffer.split('\n');
      buffer=lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data=line.slice(5).trim();
        if (data && data!=='[DONE]') consume(JSON.parse(data));
      }
    }
    if (buffer.startsWith('data:') && buffer.slice(5).trim()!=='[DONE]') consume(JSON.parse(buffer.slice(5)));
    if (!complete || firstMs===undefined) throw Error();
    return {ok:true,firstMs,totalMs:elapsed()};
  });
}
