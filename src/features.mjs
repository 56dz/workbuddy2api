import { HttpError, localDay } from './store.mjs';
import { cleanError, chatBase } from './upstream.mjs';

// Server-side ports of the plugin's opt-in features. No browser paths or credentials
// from a paired desktop are borrowed here. Paid operations are explicit permission gates.
export const MAX_MEDIA=20*1024*1024;
export const bodyJson=async(req,limit=1024*1024)=>{
  if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')throw new HttpError(415,'请求须使用 application/json');
  if(Number(req.headers['content-length'])>limit)throw new HttpError(413,'请求内容过大');
  const values=[];let bytes=0;for await(const p of req){bytes+=p.length;if(bytes>limit)throw new HttpError(413,'请求内容过大');values.push(p);}
  try{const data=JSON.parse(Buffer.concat(values).toString('utf8'));if(!data||typeof data!=='object'||Array.isArray(data))throw new Error('object');return data;}catch{throw new HttpError(400,'JSON 请求正文无效');}
};
const timeout=(signal,ms=180000)=>AbortSignal.any([signal??new AbortController().signal,AbortSignal.timeout(ms)]);
const parse=(text,status)=>{
  try{return text?JSON.parse(text):{};}catch{const err=cleanError(text,status);throw new HttpError(status>=500||!status?502:status,err.message);}
};
const remoteError=(e,label)=>{
  if(e instanceof HttpError){if(e.status>=500&&e.code!==undefined&&[11127,11129,14018].includes(Number(e.code)))e.status=402;return e;}
  return new HttpError(e?.name==='TimeoutError'?504:e?.name==='AbortError'?499:502,`${label}：${cleanError(e?.message||String(e)).message}`);
};
export function createFeatures({hub,up,store,registry}){
  const transport=up.transport;
  const authorize=async(signal,{media=false,searchAgent=false}={})=>{
    const s=store.snapshot;if(media&&!s.permissions.media)throw new HttpError(403,'媒体生成未授权，请先在管理端开启并确认积分消耗','media_disabled');if(searchAgent&&!s.permissions.searchAgent)throw new HttpError(403,'请先授权智能检索（增加模型与上游额度消耗）','search_agent_disabled');
    const a=s.accounts.find(a=>a.enabled!==false&&!a.poolDisabled&&a.uid===s.selected);
    if(!a)throw new HttpError(503,'没有可用账号','no_account');
    return {account:a,credential:await up.fresh(await store.credentials(a.uid),signal)};
  };
  // This native port does not load the desktop plugin or borrow a browser session.
  // Credentials, proxy handling, refresh locking and permission checks stay in this service.
  const sourceError=e=>remoteError(e,'上游请求失败');
  const diagnose=async(profile='full',action='',args={})=>{
    // Whitelisted local build / compatibility checks. Never inspect a user's desktop
    // login, launch an external CLI, run arbitrary code or proxy an OS capability.
    const known=new Set(['install','version','models','platform','selfcheck','review','diagnose','log']);
    const name=String(action||'');let data;
    if(name&&!known.has(name))throw new HttpError(400,'不支持的本地检查，请选择安全白名单中的诊断项');
    const s=store.snapshot;
    if(name==='models'){
      data={models:[...new Set(s.accounts.filter(a=>a.enabled!==false).flatMap(a=>(s.models[a.uid]?.selected||[])))].sort(),permissions:s.permissions};
    }else if(name==='platform'){
      data={platform:process.platform,arch:process.arch,node:process.version,service:'wb2api',regionGateways:'cn/global',features:['openai','anthropic','responses','pool','checkin','credits','media','search']};
    }else if(name==='version'){
      data={version:'2.0',pluginVersion:registry?.WORKBUDDY_CONNECT_VERSION||null,source:'dsh-connect-workbuddy'};
    }else if(name==='install'){
      data={automaticInstall:false,note:'服务端安装在独立数据目录中管理账号；电脑端登录不自动复制。Node.js 22+ 即可运行。'};
    }else if(name==='selfcheck'||name==='diagnose'){
      const ready=s.accounts.filter(a=>a.enabled!==false&&a.refreshToken).length;const models=Object.values(s.models).reduce((n,v)=>n+v.available.length,0);
      data={healthy:ready>0&&models>0,readyAccounts:ready,catalogModels:models,storage:'ready',node:process.versions.node};
    }else if(name==='review'){
      const rows=Array.isArray(args.rows)&&args.rows.length?args.rows.slice(0,100):s.diagnostics.slice(-20);
      data={mode:'review',count:rows.length,items:rows.map(x=>String(x).slice(0,200)),note:'仅回显查看，不访问外部站点，不执行诊断命令'};
    }else if(name==='log'){
      const level=['info','warn','error'].includes(profile)?profile:'info';
      data={level,since:new Date(Date.now()-24*60*60*1000).toISOString(),events:s.diagnostics.slice(-50).filter(x=>x.level===level)};
    }else data={profile:'full',capabilities:['openai','anthropic','responses','pool','checkin','credits','media','search'],use:'选择 action 检查模型、版本或服务健康'};
    return {ok:true,...data,command:name||'wb2api',readOnly:true};
  };
  async function search(query,{signal,maxResults}={}){
    if(typeof query!=='string'||!query.trim())throw new HttpError(400,'搜索词不能为空');
    const clean=query.trim();if(clean.length>5000)throw new HttpError(400,'搜索词过长');
    const settings=store.snapshot.search||{};
    if(!store.snapshot.permissions.searchAgent)throw new HttpError(403,'请先授权智能检索（增加模型与上游额度消耗）','search_agent_disabled');
    const useAgentic=Boolean(settings.agentic&&store.snapshot.permissions.agentic);
    if(settings.agentic&&!useAgentic)throw new HttpError(403,'请先授权智能检索（增加模型与上游额度消耗）','search_agent_disabled');
    if(maxResults!==undefined&&maxResults!==null&&maxResults!==''&&(!Number.isInteger(Number(maxResults))||Number(maxResults)<1||Number(maxResults)>50))throw new HttpError(400,'max_results 须为 1 到 50 的整数');
    const {account,credential}=await authorize(signal,{searchAgent:useAgentic});if(!credential?.accessToken)throw new HttpError(503,'没有可用账号','no_account');
    const limit=maxResults===undefined||maxResults===null||maxResults===''?undefined:Number(maxResults),cap=Number.isFinite(limit)?Math.max(1,Math.min(50,Math.floor(limit))):undefined;
    let raw;try{
      if(up.searchLocks?.has(account.uid))throw new HttpError(409,'同一账号已有搜索在进行，请稍后再试','search_busy');
      up.searchLocks?.add(account.uid);
      try{raw=await up.withRetry(account,async c=>{
        const headers={Authorization:`Bearer ${c.accessToken}`,Accept:useAgentic?'text/event-stream':'application/json','Content-Type':'application/json'};
        const body=useAgentic?{query:clean,search_mode:2,stream:true,biz_via:c.enterpriseId?'internal':'public'}:{query:clean,...(cap?{max_results:cap}:{})};
        const r=await up.raw(c,chatBase(c)+(useAgentic?'/agenttool/v1/agentic_search':'/agenttool/v1/search'),{method:'POST',body,headers,signal,timeoutMs:useAgentic?180000:45000});
        const raw=await r.text();if(!r.ok){const err=cleanError(raw,r.status);const expired=r.status===401||raw.includes('Offline user session not found')||raw.includes('12153');throw Object.assign(new HttpError(r.status===401||expired?401:r.status>=500?502:r.status,err.message,expired?'upstream_auth':undefined),{refreshable:expired});}return raw;
      },signal);}finally{up.searchLocks?.delete(account.uid);}
    }catch(e){throw sourceError(e);}
    if(!useAgentic){
      const envelope=parse(raw,200);if(envelope?.code!==undefined&&envelope.code!==0)throw new HttpError(502,cleanError(JSON.stringify(envelope)).message);const list=Array.isArray(envelope?.data?.results)?envelope.data.results:Array.isArray(envelope?.results)?envelope.results:null;if(!list)throw new HttpError(502,'搜索响应格式无效');
      const seen=new Set(),sources=[];for(const x of list){if(!x||typeof x!=='object'||typeof x.url!=='string'||!/^https?:\/\//i.test(x.url.trim())||seen.has(x.url.trim()))continue;const url=x.url.trim();seen.add(url);sources.push({url,...(typeof x.title==='string'&&x.title.trim()?{title:x.title.trim()}:{}),...(typeof x.snippet==='string'&&x.snippet.trim()?{snippet:x.snippet.trim()}:{}),...(typeof x.date==='string'&&x.date.trim()?{publishedAt:x.date.trim()}:{})});if(cap&&sources.length>=cap)break;}return {sources,truncated:sources.length<list.length};
    }
    let answer='';for(const block of raw.replace(/\r\n?/g,'\n').split('\n\n')){let event='',data='';for(const line of block.split('\n')){if(line.startsWith('event:'))event=line.slice(6).trim();else if(line.startsWith('data:'))data+=line.slice(5).trim();}if(event==='error')throw new HttpError(502,'智能检索返回错误');if(event==='done'&&data){try{const v=JSON.parse(data)?.synthesis?.content;if(typeof v==='string')answer=v;}catch{/* ignore malformed done frames */}}}
    const max=Number(settings.maxContentChars)>0?Number(settings.maxContentChars):30000,cleaned=answer.replace(/<selected-refs\b[^>]*>[\s\S]*?<\/selected-refs\s*>/gi,'').replace(/<\/?selected-refs\b[^>]*>/gi,'').trim();if(!cleaned)throw new HttpError(502,'智能检索没有返回综述');const maxSources=Number(settings.maxSources)||10,seen=new Set(),sources=[];
    const add=(url,title)=>{const trailing=/[.,;:'"`*~|_\]）、。，；：！？【】《》「」『』“”‘’…—·>]+$/u;let cleanUrl=url.trim().replace(trailing,'');while(cleanUrl.endsWith(')')&&cleanUrl.split(')').length>cleanUrl.split('(').length)cleanUrl=cleanUrl.slice(0,-1).replace(trailing,'');if(/^https?:\/\//i.test(cleanUrl)&&!seen.has(cleanUrl)){seen.add(cleanUrl);sources.push({url:cleanUrl,...(title?{title}:{})});}};
    const spans=[];for(const m of cleaned.matchAll(/\[([^\]\n]{0,200})\]\(\s*(https?:\/\/[^()\s]+(?:\)[^()\s]+)?)/gu)){spans.push([m.index,m.index+m[0].length]);add(m[2],m[1]);}for(const m of cleaned.matchAll(/https?:\/\/[^\s<>()[\]{}"'`\u2018\u2019\u201C\u201D\u2026\u2013\u2014\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+/gu))if(!spans.some(([a,b])=>m.index>=a&&m.index<b))add(m[0]);
    // Do not leave a markdown link, URL, or prose prefix dangling at a truncation boundary.
    const units=cleaned.match(/!?\[[^\]\n]{0,200}\]\(https?:\/\/[^\n)]*\)|https?:\/\/[^\s<>]+|\S{1,20}|[ \t]+/gu)||[];
    let content='';for(const unit of units){if(content.length+unit.length>max){if(!content){const prefix=unit.match(/^[^\[]|^\[[^\]]{0,200}$|^https?:\/\S*$/i);if(prefix)content=prefix[0].slice(0,max);}break;}content+=unit;}
    if(content.length<cleaned.trimEnd().length&&content.trimEnd()!==cleaned.trimEnd())content=content.replace(/[（(\[【]\s*$|[\\*_]+$/,'').trimEnd();
    return {content,sources:sources.slice(0,maxSources),truncated:cleaned.length>max||sources.length>maxSources};
  }
  const mediaCatalog=async(signal)=>{
    if(!store.snapshot.permissions.media)throw new HttpError(403,'媒体生成未授权，请先在管理端开启并确认积分消耗','media_disabled');
    const {account}=await authorize(signal);const models=await up.mediaModels(account,signal);
    await store.mutate(s=>{const previous=s.mediaModels||{at:0,account:'',models:[]};if(previous.account!==account.uid&&previous.models.length)return false;s.mediaModels={at:Date.now(),account:account.uid,models};});
    return models;
  };
  const mediaCache=async(signal)=>{
    const {account}=await authorize(signal),known=store.snapshot.mediaModels;
    if(known?.account===account.uid&&known.at>Date.now()-300000&&(known.models||[]).some(m=>m.tags?.some(t=>['text-to-image','image-to-image','text-to-video','image-to-video'].includes(t))))return known.models;
    return mediaCatalog(signal);
  };
  const pick=(models,requested,tag)=>{
    const group=models.filter(m=>m.tags?.includes(tag));if(requested&&!group.some(m=>m.id===requested))throw new HttpError(400,`${tag} 目录中没有该模型，请先查看媒体模型`);if(!group.length)throw new HttpError(400,'当前账号没有该类型的媒体模型');return requested?group.find(m=>m.id===requested):group[0];
  };
  const promptOf=x=>{if(typeof x!=='string'||!x.trim()||x.length>20000)throw new HttpError(400,'prompt 必须为 1 到 20000 字符');return x;};
  const imageData=(url,limit=8388608)=>{if(typeof url!=='string'||url.length>Math.ceil(limit/3)*4+100)throw new HttpError(413,'输入图超过 8 MiB');if(url.startsWith('data:image/')){const comma=url.indexOf(',');if(comma<0||url.slice(0,comma).split(';').includes('base64')===false||!url.slice(comma+1).match(/^[A-Za-z0-9+/=\r\n]+$/))throw new HttpError(400,'输入图片须为 base64 图片数据');const bytes=Buffer.from(url.slice(comma+1).replace(/\s/g,''),'base64');if(!bytes.length||bytes.length>limit)throw new HttpError(413,'输入图超过 8 MiB');if(url.slice(0,comma).includes('image/svg'))throw new HttpError(400,'不支持 SVG 输入');return `data:${url.slice(5,comma).split(';')[0]};base64,${bytes.toString('base64')}`;}if(!/^https:\/\//i.test(url))throw new HttpError(400,'输入图片仅支持 HTTPS 或 base64 data URL');return url;};
  const image=async(input,signal)=>{
    if(!input||typeof input!=='object'||Array.isArray(input))throw new HttpError(400,'图片请求格式无效');
    const {account}=await authorize(signal,{media:true}),edit=input.image!==undefined,models=await mediaCache(signal),prompt=promptOf(input.prompt);
    if(input.size!==undefined&&(typeof input.size!=='string'||!/^\d{2,4}x\d{2,4}$/.test(input.size)))throw new HttpError(400,'size 格式应为 宽x高');
    if(input.n!==undefined&&(!Number.isInteger(input.n)||input.n<1||input.n>4))throw new HttpError(400,'n 必须为 1 到 4');
    const selected=pick(models,input.model,edit?'image-to-image':'text-to-image'),body={model:selected.id,prompt,size:input.size||'1024x1024'};
    if(selected.id.startsWith('hunyuan-'))body.n=input.n??1;else{if(!selected.id.startsWith('gemini-'))body.response_format='b64_json';if(input.n!==undefined)body.n=input.n;}
    if(edit){if(!Array.isArray(input.image)||!input.image.length||input.image.length>8)throw new HttpError(400,'改图需要 1 到 8 张输入图');if(input.image.reduce((sum,x)=>sum+String(x).length,0)>16*1024*1024)throw new HttpError(413,'输入图片总大小过大');body.image=input.image.map(x=>imageData(x));if(input.input_fidelity!==undefined){if(!['high','low'].includes(input.input_fidelity))throw new HttpError(400,'input_fidelity 仅支持 high 或 low');body.input_fidelity=input.input_fidelity;}}
    const data=await up.media(account,{path:edit?'/v2/images/edits':'/v2/images/generations',body},signal),created=typeof data.created==='number'?data.created:Math.floor(Date.now()/1000),credit=typeof data.usage?.credit==='number'?data.usage.credit:undefined,items=(Array.isArray(data.data)?data.data:[]).slice(0,4).map(x=>{const row={...(typeof x.url==='string'&&/^https?:\/\//i.test(x.url)?{url:x.url}:{}),...(typeof x.b64_json==='string'&&x.b64_json?{b64_json:x.b64_json}:{})};return Object.keys(row).length?row:null;}).filter(Boolean);
    if(!items.length)throw new HttpError(502,'生图完成但未返回图片；如发生扣费请检查积分','empty_result');
    return {created,data:items,model:selected.id,...(credit!==undefined?{usage:{credit}}:{})};
  };
  const submitVideo=async(input,signal,{submit=true}={})=>{
    if(!input||typeof input!=='object'||Array.isArray(input))throw new HttpError(400,'视频请求格式无效');const {account}=await authorize(signal,{media:true}),models=await mediaCache(signal),prompt=promptOf(input.prompt),sources=Array.isArray(input.reference_images)?input.reference_images:[],vids=Array.isArray(input.reference_videos)?input.reference_videos:[],auds=Array.isArray(input.reference_audios)?input.reference_audios:[];
    for(const v of [input.image,input.last_image])if(v!==undefined)imageData(v);
    for(const [v,key,n,limit] of [[sources,'reference_images',8,8388608],[vids,'reference_videos',4,8388608],[auds,'reference_audios',4,10*1024*1024]])if(!Array.isArray(v)||v.length>n||v.reduce((sum,u)=>sum+String(u).length,0)>limit*4)throw new HttpError(400,`${key} 须为数组，最多 ${n} 项，素材大小不得超过限制`);
    for(const [v,n] of [[sources,8],[vids,4],[auds,4]])for(const u of v){const url=auds===v?imageData(u,10*1024*1024):imageData(u);if(vids===v&&!['data:video/mp4;base64,','data:video/quicktime;base64,','data:video/webm;base64,','https://','http://'].some(prefix=>url.startsWith(prefix)))throw new HttpError(400,'参考视频须为视频 data URL 或 HTTPS 地址');if(auds===v&&!['data:audio/','data:video/','https://','http://'].some(prefix=>url.startsWith(prefix)))throw new HttpError(400,'参考音频格式无效');}
    const imageToVideo=input.image!==undefined||input.last_image!==undefined||sources.length>0||vids.length>0,tag=imageToVideo?'image-to-video':'text-to-video',m=pick(models,input.model,tag),limits=m.videoGeneration||{};
    const seconds=input.seconds??limits.defaultSeconds,resolution=input.resolution??limits.defaultResolution,ratio=input.aspect_ratio??'16:9';
    if(!Number.isFinite(seconds)||(limits.minSeconds!==undefined&&seconds<limits.minSeconds)||(limits.maxSeconds!==undefined&&seconds>limits.maxSeconds)||seconds<=0)throw new HttpError(400,'视频时长不在模型支持范围');
    if(Array.isArray(limits.resolutions)&&limits.resolutions.length&&!limits.resolutions.includes(resolution))throw new HttpError(400,'分辨率不在模型支持范围');
    if(!imageToVideo&&Array.isArray(limits.aspectRatios)&&limits.aspectRatios.length&&!limits.aspectRatios.includes(ratio))throw new HttpError(400,'画幅不在模型支持范围');
    if(limits.allowAspectRatio===false&&input.aspect_ratio!==undefined)throw new HttpError(400,'此模型不支持自定义画幅');
    if(input.enable_audio!==undefined&&typeof input.enable_audio!=='boolean')throw new HttpError(400,'enable_audio 必须为布尔值');
    if(input.negative_prompt!==undefined&&typeof input.negative_prompt!=='string')throw new HttpError(400,'negative_prompt 必须为文本');
    const counts=[sources.length,vids.length,auds.length],kindCount=counts.filter(n=>n>0).length,total=counts.reduce((a,b)=>a+b,0);
    for(const [count,max,label] of [[sources.length,limits.maxReferenceImages,'图'],[vids.length,limits.maxReferenceVideos,'视频'],[auds.length,limits.maxReferenceAudios,'音频']])if(count&&(max===undefined||max<=0||count>max))throw new HttpError(400,`该模型不支持这么多参考${label}（上限 ${max||0}）`);
    if(total&&limits.maxReferenceMaterials!==undefined&&total>limits.maxReferenceMaterials)throw new HttpError(400,'参考素材总数超出模型上限');
    if(kindCount>1&&limits.allowMixedReferenceMaterials!==true)throw new HttpError(400,'此模型不允许混用多种参考素材');
    const hasFirst=input.image!==undefined,hasLast=input.last_image!==undefined;
    if(hasFirst&&limits.supportsFirstFrame===false)throw new HttpError(400,'该模型不支持首帧输入');
    if(hasLast&&limits.supportsFirstLastFrame===false)throw new HttpError(400,'该模型不支持尾帧输入');
    if(hasLast&&!hasFirst&&limits.lastFrameRequiresFirstFrame===true)throw new HttpError(400,'此模型提供尾帧时必须同时提供首帧');
    if((hasFirst||hasLast)&&total&&limits.framesExclusiveWithReferenceMaterials===true)throw new HttpError(400,'此模型首尾帧与参考素材不能同时使用');
    if(auds.length&&!(imageToVideo||input.enable_audio===true)&&limits.referenceAudioRequiresVisualMaterial===true)throw new HttpError(400,'此模型使用参考音频时需提供视觉素材或开启音频');
    const body={model:m.id,prompt,seconds,negative_prompt:input.negative_prompt||'',watermark:true,...(input.image!==undefined?{image_url:imageData(input.image)}:{}),...(input.last_image!==undefined?{last_image_url:imageData(input.last_image)}:{}),...(sources.length?{reference_images:sources.map(u=>({image_url:imageData(u)}))}:{}),...(vids.length?{reference_videos:vids.map(u=>({video_url:imageData(u)}))}:{}),...(auds.length?{reference_audios:auds.map(u=>({audio_url:imageData(u)}))}:{}),extra_parameters:{...(resolution?{resolution}:{}),enable_audio:input.enable_audio??true,...(!imageToVideo||input.image===undefined&&input.last_image===undefined?{aspect_ratio:ratio}:{})}};
    if(!submit)return {account,body};
    const data=await up.media(account,{path:'/v2/videos/generations',body,timeoutMs:600000},signal),id=typeof data.id==='string'&&data.id.trim()?data.id.trim():null;if(!id)throw new HttpError(502,'视频任务没有返回任务编号；如发生扣费请检查积分','empty_result');return {id,status:'submitted',model:m.id};
  };
  const video=async(input,signal,wait=false)=>{
    if(!wait&&(input.wait===true||input.poll===true))throw new HttpError(400,'此操作只提交任务，不等待或下载视频');
    let account,id;if(wait){id=typeof input.task_id==='string'?input.task_id.trim():'';if(!id||id.length>200)throw new HttpError(400,'缺少有效的视频任务编号');account=(await authorize(signal,{media:true})).account;}else{const submitted=await submitVideo(input,signal);return submitted;}for(let polls=0;polls<100;polls++){if(signal?.aborted)throw new HttpError(499,'请求已取消');if(polls){await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,5000);const abort=()=>{clearTimeout(timer);reject(new HttpError(499,'请求已取消'));};if(signal?.aborted)return abort();signal?.addEventListener('abort',abort,{once:true});});}const data=await up.media(account,{path:'/v2/videos/tasks',body:{task_id:id},timeoutMs:45000},signal);const status=data.status;if(status==='completed'){const list=(Array.isArray(data.data)?data.data:[]).map(x=>typeof x?.url==='string'?x.url.trim():'').filter(Boolean);if(!list.length)throw new HttpError(502,'任务完成但没有返回视频 URL');return {id,status,data:list.map(url=>({url})),...(typeof data.usage?.credit==='number'?{credit:data.usage.credit}:{})};}if(status==='failed')throw new HttpError(502,'视频任务失败；上游已处理提交，请检查积分','task_failed');if(!['pending','processing','unknown'].includes(status))throw new HttpError(502,'视频任务状态无效');}
    throw new HttpError(504,'轮询超时，任务可能仍在处理；请凭任务编号稍后查询','poll_timeout');
  };
  return {authorize,sourceError,diagnose,search,mediaCatalog,image,video};
}
