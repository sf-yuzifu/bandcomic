import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import { createSourceFixtureContext, sourceFixture } from "./source-test-fixture.mjs";
const source = fs.readFileSync(new URL("../src/components/sourceConfig.js",import.meta.url),"utf8");
const helpers = vm.createContext({});
vm.runInContext(source.replace(/^export /gm,"")+"\nglobalThis.api={isComicId,validateSourceConfig,validSourceDirectory};",helpers);

test("sources: eight backend keys retain their IDs and validate complete source contracts",()=>{
  const {isComicId,validateSourceConfig}=helpers.api;
  const cases=[["JMComic","jmcomic","123"],["BilibiliManga","bilibili","123"],["QQComic","qqcomic","123"],
    ["KuaikanComic","kuaikan","123"],["MangaDex","mangadex","11111111-1111-1111-1111-111111111111"],
    ["CopyManga","copymanga","comic_slug"],["E-Hentai","ehentai","123_abcdef1234"],["copy_manga","venera","comic_slug"]];
  for(const [key,type,id] of cases){
    assert.equal(validateSourceConfig(key,sourceFixture({type})),"");
    assert.equal(isComicId(id,{type},key),true,key);
    assert.equal(isComicId("中文关键词",{type},key),false,key);
  }
  const invalid=[sourceFixture({apiUrl:"javascript:bad"}),sourceFixture({detailPath:"//evil/<id>"}),
    sourceFixture({photoPath:"/photo/<wrong>"}),sourceFixture({searchPath:"/search/<text>"}),
    sourceFixture({idType:"unknown"})];
  for(const config of invalid) assert.notEqual(validateSourceConfig("A",config),"");
  assert.notEqual(validateSourceConfig("using",sourceFixture()),"");
  assert.equal(validateSourceConfig("A",sourceFixture({apiUrl:"https://host.test/prefix"})),"");
});

function harness(){
  const calls=[];
  const global={userAgent:()=>"UA",API_SETTING:{using:"A",A:sourceFixture({apiUrl:"https://a.test"}),B:sourceFixture({apiUrl:"https://b.test"})},cookie:{A:"a=private",B:"b=private"}};
  const context=createSourceFixtureContext({global,Promise,setTimeout,clearTimeout,Date,
    safeJsonParse:(value)=>typeof value==="string"?JSON.parse(value):value,
    deleteImageTemp:()=>{},appendCoverSuffix:(url)=>url,
    fetch:{fetch(options){calls.push(options);return {cancel(){}}},isDirectAvailable:()=>Promise.resolve(false)}});
  const code=fs.readFileSync(new URL("../src/components/api.js",import.meta.url),"utf8")
    .replace(/^import .*;\r?\n/gm,"").replace(/^export \{[^\n]*\n/gm,"").replace(/^export /gm,"");
  vm.runInContext(code+"\nglobalThis.api={captureSource,saveSourceContext,getSourceContext,apiFetch,checkSourceHealth,fetchLatestSourceConfig,applyUpdatedSourceConfig,syncAllSourcesConfig,migrateLegacyBuiltinSources,isSafeConfigUpdate,sourceConfigChanged,replaceIfDuplicate,buildDetailUrl,formatApiError,ensureUsingSourceValid,mergeSourcesToGlobal,getCurrentSourceName,getCurrentSource};",context);
  return {global,calls,api:context.api};
}

test("sources: a public build stays empty after startup and after deleting its last source",()=>{
  const h=harness();
  h.global.API_SETTING={using:""};h.global.DEFAULT_API_SETTING={};
  h.api.ensureUsingSourceValid();
  assert.equal(h.api.getCurrentSourceName(),"");
  assert.deepEqual(Object.keys(h.global.API_SETTING),["using"]);
  h.api.mergeSourcesToGlobal([{A:sourceFixture()}]);
  assert.equal(h.global.API_SETTING.using,"A");
  delete h.global.API_SETTING.A;
  h.api.ensureUsingSourceValid();
  assert.equal(h.global.API_SETTING.using,"");
  assert.deepEqual(Object.keys(h.global.API_SETTING),["using"]);
});

test("sources: first sync selects a source; later sync preserves the existing current source",()=>{
  const h=harness();h.global.API_SETTING={using:""};h.global.DEFAULT_API_SETTING={};
  h.api.mergeSourcesToGlobal([{A:sourceFixture()}]);
  assert.equal(h.global.API_SETTING.using,"A");
  h.api.mergeSourcesToGlobal([{B:sourceFixture()}]);
  assert.equal(h.global.API_SETTING.using,"A");
});

test("sources: explicit built-in fallback restores an independent factory snapshot",()=>{
  const h=harness();h.global.API_SETTING={using:"deleted"};
  h.global.DEFAULT_API_SETTING={A:sourceFixture({name:"Factory"})};
  h.api.ensureUsingSourceValid();
  assert.equal(h.global.API_SETTING.using,"A");
  h.global.API_SETTING.A.name="Changed";
  delete h.global.API_SETTING.A;
  h.api.ensureUsingSourceValid();
  assert.equal(h.global.API_SETTING.A.name,"Factory");
});

test("sources: the actual home page guides empty-source searches and keeps offline navigation available",()=>{
  const h=harness(),routes=[],toasts=[];
  h.global.API_SETTING={using:""};h.global.DEFAULT_API_SETTING={};
  Object.assign(h.global,{
    $api:h.api,$bridge:{},$hub:{},$route:{},$storage:{},
    createConfirmGuard:()=>()=>true,getTime:()=>"12:00",
  });
  const context=vm.createContext({global:h.global,
    router:{push:options=>routes.push(options.uri)},prompt:{showToast:options=>toasts.push(options.message)},brightness:{}});
  const pageSource=fs.readFileSync(new URL("../src/pages/index/index.ux",import.meta.url),"utf8")
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\r?\n/gm,"").replace("export default","globalThis.page =");
  vm.runInContext(pageSource,context);
  const page=context.page;Object.assign(page,page.private);page.$t=key=>key;page.context="test";
  page.submitSearch();
  assert.deepEqual(routes,["/pages/edit"]);
  assert.deepEqual(toasts,["oobe.source.emptyHint"]);
  page.toggleSource();
  assert.equal(h.global.API_SETTING.using,"");
  page.routeOffline();
  assert.equal(routes.at(-1),"/pages/offline");
});

test("updates: an absent build-time update URL never issues a network request",async()=>{
  let requests=0;
  const context=vm.createContext({global:{UPDATE_CHECK_URL:""},
    app:{getInfo:()=>({versionCode:1})},fetch:{fetch(){requests++}},Date,Promise});
  const code=fs.readFileSync(new URL("../src/components/updateChecker.js",import.meta.url),"utf8")
    .replace(/^import .*;\r?\n/gm,"").replace(/^export /gm,"");
  vm.runInContext(code+"\nglobalThis.check=checkUpdate;",context);
  assert.equal(await context.check(true),null);
  assert.equal(requests,0);
});
test("sources: detail/reading/download preserve configuration and cookie after source sync",()=>{
  const h=harness(),snapshot=h.api.captureSource(),token=h.api.saveSourceContext(snapshot);
  h.global.API_SETTING.using="B";h.global.API_SETTING.A.apiUrl="https://changed.test";h.global.cookie.A="changed";
  const fixed=h.api.getSourceContext(token);
  h.api.apiFetch({url:h.api.buildDetailUrl("a/b",fixed.source),sourceContext:fixed});
  assert.equal(h.calls[0].url,"https://a.test/album/a%2Fb");
  assert.equal(h.calls[0].header.Cookie,"a=private");
  assert.equal(h.global.API_SETTING.using,"B");
});
test("sources: health requires the requested entry and config import never sends active cookie",async()=>{
  const h=harness();
  const health=h.api.checkSourceHealth("B");
  assert.equal(h.calls[0].header.Cookie,undefined);
  h.calls[0].success({code:200,data:JSON.stringify({A:sourceFixture()})});
  assert.equal((await health).status,"invalid");
  h.api.apiFetch({url:"https://new.test/config",anonymous:true});
  assert.equal(h.calls[1].header.Cookie,undefined);
});
test("sources: Retry-After cools the source across pages instead of repeated upstream calls",async()=>{
  const h=harness();let error;
  const options={url:"https://a.test/image",sourceContext:h.api.captureSource(),fail:(message,code)=>{error={message,code}}};
  h.api.apiFetch(options);
  h.calls[0].success({code:429,header:{"Retry-After":"40"},data:{message:"limited"}});
  assert.equal(error.code,429);assert.match(error.message,/40s/);
  h.api.apiFetch(options);await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(h.calls.length,1);assert.equal(error.code,429);
});

test("sources: formatApiError extracts rich diagnostic info across all statuses, codes and messages",()=>{
  const h=harness();
  const format=h.api.formatApiError;
  // 模拟页面多语言注入函数
  const mockT=(key,params)=>{
    const dict={
      "error.http.403":"访问受限(付费章节/Cookie失效)",
      "error.http.429":"访问频繁触发限流",
      "error.curl.28":"网络请求超时(curl 28)",
      "error.curl.35":"SSL握手失败(建议开启网桥)",
      "error.curl.6":"域名解析失败(DNS异常)",
      "error.curl.7":"无法连接服务器(端口被拒/网络断开)",
      "error.invalidResponse":"漫画源返回数据格式错误",
      "error.retryAfter":` (请等待${params?.seconds}秒重试)`,
    };
    return dict[key]||key;
  };

  // 1. 带业务 JSON message 的 403
  const e403=format(JSON.stringify({code:403,message:"该章节为付费章节，请在bilibili购买"}),403,{sourceKey:"A",t:mockT});
  assert.equal(e403.statusCode,403);
  assert.equal(e403.formatted,"[Fixture] [403] 该章节为付费章节，请在bilibili购买");

  // 2. 带 Retry-After 的 429
  const e429=format("HTTP 429 (Retry-After 30s)",429,{sourceKey:"B",action:"Search",t:mockT});
  assert.equal(e429.statusCode,429);
  assert.match(e429.formatted,/\[Fixture\] Search \[429\] 访问频繁触发限流.*30秒/);

  // 3. 英文/默认未传 t 时走中立文本
  const eNeutral=format("HTTP 429 (Retry-After 30s)",429,{sourceKey:"B",action:"Search"});
  assert.equal(eNeutral.statusCode,429);
  assert.match(eNeutral.formatted,/\[Fixture\] Search \[429\] Rate limited by source.*wait 30s/);

  // 4. 413 数据过大
  const e413=format(JSON.stringify({message:"Payload too large"}),413,{sourceKey:"A"});
  assert.equal(e413.statusCode,413);
  assert.equal(e413.formatted,"[Fixture] [413] Payload too large");

  // 5. 404
  const e404=format("",404,{sourceKey:"A",t:mockT});
  assert.equal(e404.statusCode,404);
  assert.ok(e404.formatted.includes("404"));

  // 6. 502 / 503
  const e502=format(JSON.stringify({message:"MangaDex upstream error"}),502,{sourceKey:"A"});
  assert.equal(e502.statusCode,502);
  assert.equal(e502.formatted,"[Fixture] [502] MangaDex upstream error");

  // 7. cURL 网络底层错误走多语言
  const eTimeout=format("request timed out",28,{sourceKey:"A",t:mockT});
  assert.equal(eTimeout.curlCode,28);
  assert.match(eTimeout.formatted,/网络请求超时/);

  const eSsl=format("SSL handshake error: 35",35,{sourceKey:"A",t:mockT});
  assert.equal(eSsl.curlCode,35);
  assert.match(eSsl.formatted,/SSL握手失败/);

  const eDns=format("could not resolve host",6,{sourceKey:"A",t:mockT});
  assert.equal(eDns.curlCode,6);
  assert.match(eDns.formatted,/域名解析失败/);

  const eConn=format("connection refused",7,{sourceKey:"A",t:mockT});
  assert.equal(eConn.curlCode,7);
  assert.match(eConn.formatted,/无法连接服务器/);

  // 8. Vela 原生框架码 200/300 不得伪装为 HTTP 状态码
  const eMismatch=format("responseType dosen't match response data",200,{sourceKey:"A",t:mockT});
  assert.equal(eMismatch.statusCode,null);
  assert.equal(eMismatch.type,"invalid");
  assert.equal(eMismatch.formatted,"[Fixture] 漫画源返回数据格式错误");

  const eWrappedSsl=format("SSL handshake failed",300,{sourceKey:"A",t:mockT});
  assert.equal(eWrappedSsl.statusCode,null);
  assert.equal(eWrappedSsl.type,"ssl");
  assert.match(eWrappedSsl.formatted,/SSL握手失败/);
});

test("sources: startup sync refreshes full latest config without old URL, skips unchanged, and respects safety/delete guards",async()=>{
  const h=harness();
  let disk=[
    {A:sourceFixture({name:"MangaDex",apiUrl:"https://old.example.moe",detailPath:"/album/<id>"})},
    {B:sourceFixture({name:"Stable",apiUrl:"https://b.test"})},
    {C:sourceFixture({name:"ToDelete",apiUrl:"https://c.test"})},
    {D:sourceFixture({name:"Unsafe",apiUrl:"https://d.test"})},
  ];
  h.global.API_SETTING={
    using:"A",
    A:{...disk[0].A},
    B:{...disk[1].B},
    C:{...disk[2].C},
    D:{...disk[3].D},
  };
  let writes=0;
  const updateJsonFile=(uri,fallback,updater)=>{
    writes++;
    disk=updater(disk);
    return Promise.resolve(disk);
  };
  const updatedKeys=[];
  const syncPromise=h.api.syncAllSourcesConfig({
    updateJsonFile,
    sourcesUri:"internal://files/sources.json",
    onUpdated:(key)=>updatedKeys.push(key),
  });

  // 1. A 返回重定向后的最新全量配置（apiUrl + detailPath + name + idType）
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].url,"https://old.example.moe/config");
  assert.equal(h.calls[0].header.Cookie,undefined);
  h.calls[0].success({code:200,data:JSON.stringify({
    A:sourceFixture({name:"MangaDex v2",apiUrl:"https://cn.example.top/",detailPath:"/comic/<id>",idType:"uuid"}),
  })});
  await new Promise((r)=>setImmediate(r));
  await new Promise((r)=>setImmediate(r));

  // 2. B 配置完全未变，不应写盘
  assert.equal(h.calls.length,2);
  h.calls[1].success({code:200,data:JSON.stringify({B:disk[1].B})});
  await new Promise((r)=>setImmediate(r));
  await new Promise((r)=>setImmediate(r));

  // 3. C 在请求在途期间被用户删除，即使返回新配置也不得复活
  assert.equal(h.calls.length,3);
  delete h.global.API_SETTING.C;
  disk=disk.filter((item)=>Object.keys(item)[0]!=="C");
  h.calls[2].success({code:200,data:JSON.stringify({
    C:sourceFixture({name:"Revived",apiUrl:"https://c-new.test"}),
  })});
  await new Promise((r)=>setImmediate(r));
  await new Promise((r)=>setImmediate(r));

  // 4. D 返回 HTTPS->HTTP 降级与内网地址均被拒绝
  assert.equal(h.calls.length,4);
  h.calls[3].success({code:200,data:JSON.stringify({
    D:sourceFixture({name:"Downgraded",apiUrl:"http://d.test"}),
  })});

  const summary=await syncPromise;
  assert.equal(summary.checked,4);
  assert.equal(summary.updated,1);
  assert.deepEqual(updatedKeys,["A"]);
  assert.equal(writes,1);
  assert.equal(h.global.API_SETTING.A.apiUrl,"https://cn.example.top");
  assert.equal(h.global.API_SETTING.A.detailPath,"/comic/<id>");
  assert.equal(h.global.API_SETTING.A.name,"MangaDex v2");
  assert.equal(h.global.API_SETTING.A.idType,"uuid");
  assert.equal(disk[0].A.apiUrl,"https://cn.example.top");
  assert.equal(h.global.API_SETTING.C,undefined);
  assert.equal(disk.some((item)=>Object.keys(item)[0]==="C"),false);
  assert.equal(h.global.API_SETTING.D.apiUrl,"https://d.test");
  assert.equal(h.api.isSafeConfigUpdate({apiUrl:"https://pub.test"},{apiUrl:"https://127.0.0.1:3001"}),false);
  assert.equal(h.api.isSafeConfigUpdate({apiUrl:"https://pub.test"},{apiUrl:"https://localhost:3001"}),false);
});

test("oobe: optional source is not forced by default, adds live canonical config, and can be removed like third-party",async()=>{
  const h=harness();
  let disk=[];
  const toasts=[];
  h.global.OPTIONAL_SOURCES={
    MangaDex:sourceFixture({name:"MangaDex",apiUrl:"https://mangadex.yzf.moe",type:"mangadex",idType:"uuid"}),
  };
  h.global.DEFAULT_API_SETTING={};
  h.global.API_SETTING={using:""};
  h.global.buildin=[];
  h.global.APP_SETTING={imageSize:480,imageQuality:50,imagePreTranscode:true,preferBridge:false};
  h.global.getDeviceSupportLevel=()=>"ok";
  h.global.isXiaomiSmartBand10Pro=()=>false;
  h.global.deviceProduct="Watch";
  h.global.getTime=()=>"12:00";
  h.global.createConfirmGuard=()=>()=>true;
  h.global.$api=h.api;
  h.global.$storage={
    SOURCES_URI:"internal://files/sources.json",
    writeSettings:()=>Promise.resolve(),
    updateJsonFile:(uri,fallback,updater)=>{
      disk=updater(disk);
      return Promise.resolve(disk);
    },
  };
  const ctx=vm.createContext({
    global:h.global,Promise,setTimeout,clearTimeout,console:{error(){}},
    router:{push(){},back(){},replace(){}},
    prompt:{showToast:(o)=>toasts.push(o.message)},
  });
  const oobeCode=fs.readFileSync(new URL("../src/pages/oobe/oobe.ux",import.meta.url),"utf8")
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\r?\n/gm,"")
    .replace("export default","globalThis.page =");
  vm.runInContext(oobeCode,ctx);
  const page=ctx.page;
  Object.assign(page,page.private);
  page.$t=(k)=>k;
  page.mode="firstRun";
  page.onInit();

  // 启动时不强制加入任何默认源，仅在可选项列表展示
  assert.equal(page.sourceList.length,0);
  assert.equal(page.optionalSourceList.length,1);
  assert.equal(page.optionalSourceList[0].key,"MangaDex");
  assert.equal(page.optionalSourceList[0].added,false);
  assert.equal(h.calls.length,0);

  // 点击添加：拉取 /config 并落盘重定向后的最新域名（不保存旧网址）
  page.addOptionalSource("MangaDex");
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].url,"https://mangadex.yzf.moe/config");
  assert.equal(h.calls[0].header.Cookie,undefined);
  h.calls[0].success({code:200,data:JSON.stringify({
    MangaDex:sourceFixture({name:"MangaDex",apiUrl:"https://mangadex.yuzifu.top",detailPath:"/comic/<id>",type:"mangadex",idType:"uuid"}),
  })});
  await new Promise((r)=>setImmediate(r));
  await new Promise((r)=>setImmediate(r));

  assert.equal(h.global.API_SETTING.using,"MangaDex");
  assert.equal(h.global.API_SETTING.MangaDex.apiUrl,"https://mangadex.yuzifu.top");
  assert.equal(disk.length,1);
  assert.equal(disk[0].MangaDex.apiUrl,"https://mangadex.yuzifu.top");
  assert.equal(page.optionalSourceList[0].added,true);
  assert.equal(page.sourceList[0].buildin,false);
  assert.equal(page.sourceList[0].status,"ok");

  // 与第三方源完全同权：可以随时移除，移除后不复活
  page.removeSource("MangaDex");
  await new Promise((r)=>setImmediate(r));
  assert.equal(h.global.API_SETTING.MangaDex,undefined);
  assert.equal(h.global.API_SETTING.using,"");
  assert.equal(disk.length,0);
  assert.equal(page.optionalSourceList[0].added,false);
  assert.ok(toasts.includes("oobe.source.added"));

  // 新用户完成 OOBE（即使未添加任何源）后标记 builtinMigrated，下次启动不会误触发老用户迁移
  page.finish();
  assert.equal(h.global.APP_SETTING.oobeDone,true);
  assert.equal(h.global.APP_SETTING.builtinMigrated,true);
});

test("migration: legacy user without sources.json migrates once via live /config; deleted [] or new user never migrates",async()=>{
  const h=harness();
  let disk=[];
  let savedSettings=null;
  h.global.OPTIONAL_SOURCES={
    MangaDex:sourceFixture({name:"MangaDex",apiUrl:"https://mangadex.yzf.moe",type:"mangadex",idType:"uuid"}),
  };
  h.global.API_SETTING={using:""};
  h.global.APP_SETTING={oobeDone:true};
  h.global.bootstrapSourcesMissing=true;

  const updateJsonFile=(uri,fallback,updater)=>{
    disk=updater(disk);
    return Promise.resolve(disk);
  };
  const writeSettings=(s)=>{
    savedSettings={...s};
    return Promise.resolve();
  };

  // 1. 老用户首次升级且在线：拉取 /config 拿到最新落地域名写入 sources.json，并标 builtinMigrated=true
  let notified=0;
  const p1=h.api.migrateLegacyBuiltinSources({
    updateJsonFile,
    sourcesUri:"internal://files/sources.json",
    writeSettings,
    onMigrated:()=>{notified++;},
  });
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].url,"https://mangadex.yzf.moe/config");
  assert.equal(h.calls[0].header.Cookie,undefined);
  h.calls[0].success({code:200,data:JSON.stringify({
    MangaDex:sourceFixture({name:"MangaDex",apiUrl:"https://mangadex.yuzifu.top",detailPath:"/comic/<id>",type:"mangadex",idType:"uuid"}),
  })});
  const r1=await p1;
  assert.deepEqual({...r1},{migrated:true,count:1});
  assert.equal(notified,1);
  assert.equal(h.global.API_SETTING.using,"MangaDex");
  assert.equal(h.global.API_SETTING.MangaDex.apiUrl,"https://mangadex.yuzifu.top");
  assert.equal(disk[0].MangaDex.apiUrl,"https://mangadex.yuzifu.top");
  assert.equal(savedSettings.builtinMigrated,true);
  assert.equal(h.global.bootstrapSourcesMissing,false);

  // 2. 删除该源后再次启动：因 builtinMigrated=true 且 sources.json 存在（非 NOT_FOUND），绝不复活
  delete h.global.API_SETTING.MangaDex;
  h.global.API_SETTING.using="";
  disk=[];
  const r2=await h.api.migrateLegacyBuiltinSources({updateJsonFile,sourcesUri:"internal://files/sources.json",writeSettings});
  assert.deepEqual({...r2},{migrated:false,count:0});
  assert.equal(h.calls.length,1);

  // 3. 曾主动删空 sources.json（文件存在为 []，bootstrapSourcesMissing=false）的老用户不迁移
  h.global.APP_SETTING={oobeDone:true};
  h.global.bootstrapSourcesMissing=false;
  const r3=await h.api.migrateLegacyBuiltinSources({updateJsonFile,sourcesUri:"internal://files/sources.json",writeSettings});
  assert.deepEqual({...r3},{migrated:false,count:0});
  assert.equal(h.calls.length,1);

  // 3.5 全新安装（无 settings.json、未完成 OOBE）不迁移
  h.global.APP_SETTING={};
  h.global.bootstrapSettingsExisted=false;
  h.global.bootstrapSourcesMissing=true;
  const r3b=await h.api.migrateLegacyBuiltinSources({updateJsonFile,sourcesUri:"internal://files/sources.json",writeSettings});
  assert.deepEqual({...r3b},{migrated:false,count:0});
  assert.equal(h.calls.length,1);

  // 4. 迁移在途期间用户通过 AstroBox 同步了自定义源，不得覆盖或强行塞入
  h.global.APP_SETTING={oobeDone:true};
  h.global.bootstrapSourcesMissing=true;
  const p4=h.api.migrateLegacyBuiltinSources({updateJsonFile,sourcesUri:"internal://files/sources.json",writeSettings});
  assert.equal(h.calls.length,2);
  disk=[{Custom:sourceFixture({name:"Custom",apiUrl:"https://custom.test"})}];
  h.calls[1].fail("offline",7);
  const r4=await p4;
  assert.deepEqual({...r4},{migrated:false,count:0});
  assert.equal(disk.length,1);
  assert.equal(Object.keys(disk[0])[0],"Custom");
  assert.equal(h.global.APP_SETTING.builtinMigrated,true);
});
