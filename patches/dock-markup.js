    const wcProxyRemainingSec=(proxyStatus,now=Date.now())=>{
      const until=Number(proxyStatus?.cooldownUntil)||0;
      return until>now?Math.ceil((until-now)/1000):0;
    };
    const wcProxyClock=until=>{
      const date=new Date(Number(until));
      if(!Number.isFinite(date.getTime()))return '';
      return date.toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
    };
    const wcProxyStatusHtml=(proxyStatus,now=Date.now())=>{
      const failCount=Math.max(0,Number(proxyStatus?.failCount)||0);
      if(!proxyStatus||(!proxyStatus.inCooldown&&failCount===0))return '';
      const remaining=wcProxyRemainingSec(proxyStatus,now);
      const threshold=Math.max(1,Number(proxyStatus.threshold)||5);
      const clock=wcProxyClock(proxyStatus.cooldownUntil);
      const cooling=Boolean(proxyStatus.inCooldown);
      const label=cooling
        ?(remaining>0
          ?'代理熔断 · <span data-wc-proxy-countdown>剩 '+remaining+'s</span>'+(clock?' · '+escHtml(clock):'')
          :'代理熔断中')
        :'代理失败分 '+failCount+'/'+threshold;
      const tone=cooling?'wc-proxy-cooldown':'wc-proxy-residual';
      const title=String(proxyStatus.lastError||'').trim()||(cooling?'本地 Gemini Web 代理处于熔断冷却':'本地 Gemini Web 代理存在失败记录');
      return '<div class="wc-proxy-bar '+tone+'" title="'+escHtml(title)+'" role="status">'+
        '<span class="wc-proxy-copy">'+label+'</span></div>';
    };
    const wcProbeStatusLabel=(probe,reset='')=>{
      const message=String(probe?.message||'').trim();
      if(probe?.status==='probing')return message||'测连中…';
      if(probe?.status==='unknown')return message||'测连结果未知';
      if(probe?.status==='ok')return message||'已连通';
      if(probe?.status==='cooldown')return message&&message!=='冷却中'?message:'冷却中'+reset;
      return '连接失败：'+String(message||'未知原因').replace(/^连接失败：?/,'');
    };
    const wcModelStateLabel=(model,reset='')=>{
      if(model.state==='冷却中')return model.until?'冷却 · '+reset:model.probeMsg||'冷却中';
      if(model.state==='测连中')return '测连中…';
      if(model.state==='不可用')return '连接失败';
      return model.state||'待核对';
    };

    const wcTitle=(key,name,aside,tip='')=>'<div class="hd wc-pool'+(current===key?' wc-active':'')+'" title="'+escHtml(tip)+'"><div class="hd-left"><i class="wc-dot"></i>'+name+'</div>'+aside+'</div>';
    const wcBars=(slots)=>slots.map(w=>{
      const reset=fmtDockReset(w.resetTime),tone=w.pct<=20?'#dc6753':w.pct<=50?'#d3912c':'var(--wc-color)';
      const pct=Math.min(100,Math.max(0,Number(w.pct)||0));
      return '<div class="q-row" title="'+escHtml('Gemini Web · '+w.label+'剩余 '+pct+'% '+(w.resetTime?fmtResetTime(w.resetTime,false):''))+'">'+
        '<div class="q-top"><span class="q-lbl">'+escHtml(w.label)+'<b class="q-pct">'+pct+'%</b></span><span class="q-rst">'+escHtml(reset||'—')+'</span></div>'+
        '<div class="q-bar"><i style="width:'+pct+'%;background:'+tone+'"></i></div></div>';
    }).join('');
    const webHint=web.retry?'重试 '+timeText(web.retry):!web.slots?.length?'暂缺数据':web.stale?'缓存 '+timeText(web.at):'剩余';
    const webPills='<div class="wc-pills">'+(web.models||[]).map(model=>{
      const selected=lockedWeb&&routeModel===model.id;
      return '<button type="button" class="wc-pill'+(selected?' on':'')+'" data-wc-act="select-model" data-wc-provider="web" data-wc-model="'+escHtml(model.id)+'" aria-pressed="'+selected+'" title="锁定 Gemini Web · '+escHtml(model.label)+'">'+escHtml(model.label)+'</button>';
    }).join('')+'</div>';
    const searchToggle='<button type="button" class="wc-search-toggle'+(routeSearch?' on':'')+'" data-wc-act="toggle-search" aria-pressed="'+routeSearch+'" title="AI Studio 请求使用联网搜索模型">联网</button>';
    const studioHeader='<div class="hd wc-pool'+(lockedStudio?' wc-active':'')+'">'+
      '<button type="button" class="hd-left wc-studio-toggle" data-wc-act="toggle-studio" aria-controls="wcStudioBody" aria-expanded="'+!wcStudioCollapsed+'" title="点击展开或收起 AI Studio · '+escHtml(studioSummary)+'">'+
      '<span>AI Studio</span><span class="wc-summary"> · '+escHtml(studioSummary)+'</span></button>'+searchToggle+'</div>';
    const studioRows=studioModels.map(model=>{
      const selected=lockedStudio&&routeModel===model.id;
      const stateText=wcModelStateLabel(model,model.until?fmtDockReset(new Date(model.until).toISOString()):'');
      const tone=['冷却中','测连中','结果未知'].includes(model.state)?'wc-amber':model.state==='不可用'?'wc-red':'wc-ready';
      const tip='AI Studio · '+model.label+' · '+stateText+(model.probeMsg?' · '+model.probeMsg:'');
      return '<button type="button" class="q-row wc-studio-row'+(selected?' on':'')+' '+tone+'" data-wc-act="select-model" data-wc-provider="studio" data-wc-model="'+escHtml(model.id)+'" aria-pressed="'+selected+'" title="'+escHtml(tip)+'">'+
        '<div class="q-top"><span class="q-lbl wc-model-name"><i class="wc-model-dot"></i>'+escHtml(model.label)+'</span><span class="wc-model-state">'+escHtml(stateText)+'</span></div>'+
        '<div class="q-bar wc-model-bar"><i style="width:'+(model.state==='可用'?'100':'0')+'%"></i></div></button>';
    }).join('');
    const studioUsage='<div class="wc-usage">今日 '+escHtml(studio.usage||'—')+(studio.usage?' tokens':'用量未返回')+'</div>';
    const setDefaultBtn='<button type="button" class="wc-act wc-set-default'+(routeIsDefault?' on':'')+'" data-wc-act="set-default"'+(routeIsDefault?' disabled aria-disabled="true" title="当前选择已是全局默认"':' title="把当前会话选择设为全局默认，仅影响新会话"')+'>'+(routeIsDefault?'已是默认':'设为默认')+'</button>';
    const routeActions=routeMode==='locked'
      ?'<div class="wc-route-acts"><button type="button" class="wc-act" data-wc-act="probe"'+(probe.status==='probing'&&Date.now()-probe.at<35000?' disabled':'')+'>测连</button><button type="button" class="wc-act" data-wc-act="auto">自动</button><button type="button" class="wc-act wc-native-direct" data-wc-act="select-model" data-wc-provider="native" aria-pressed="false">原生直通</button>'+setDefaultBtn+'</div>'
      :lockedNative
        ?'<div class="wc-route-acts"><button type="button" class="wc-act" data-wc-act="auto">自动</button><button type="button" class="wc-act wc-native-direct on" data-wc-act="select-model" data-wc-provider="native" aria-pressed="true">原生直通</button>'+setDefaultBtn+'</div>'
        :'<div class="wc-route-acts"><button type="button" class="wc-act on" data-wc-act="auto" aria-pressed="true">自动</button><button type="button" class="wc-act wc-native-direct" data-wc-act="select-model" data-wc-provider="native" aria-pressed="false">原生直通</button>'+setDefaultBtn+'</div>';
    let probeMessage='';
    if(probeAlert){
      const reset=probe.status==='cooldown'&&probe.until?' · '+fmtDockReset(new Date(probe.until).toISOString()):'';
      const label=wcProbeStatusLabel(probe,reset);
      probeMessage='<div class="wc-probe-msg wc-probe-'+probe.status+'" role="status">'+escHtml(label)+'</div>';
    }
    const nativeHeader='<div class="hd wc-pool'+(lockedNative?' wc-active':'')+'" title="反重力原生额度。点击“原生剩余”切回原生直通；右侧标签只改变额度显示。">'+
      '<button type="button" class="wc-native-btn" data-wc-act="select-model" data-wc-provider="native" aria-pressed="'+lockedNative+'"><i class="wc-dot"></i>原生剩余</button>'+poolTabsHtml+'</div>';
    const magpieControl='<div class="wc-magpie'+(magpieConnected?' wc-connected':'')+(magpieBlocked?' wc-blocked':'')+'" title="'+escHtml(magpieHint)+'">'+
      '<div class="wc-magpie-copy"><span class="wc-magpie-title"><i class="wc-dot"></i>Magpie 接力</span>'+
      '<span class="wc-magpie-state">'+escHtml(magpieStatus)+'</span>'+
      '<span class="wc-magpie-model">'+escHtml(magpieModel)+'</span>'+
      (magpie.inflight?'<span class="wc-magpie-warn">有请求在途</span>':'')+'</div>'+
      '<button type="button" class="wc-magpie-btn'+(magpieConnected?' wc-disconnect':'')+(magpieConfirming?' wc-confirm':'')+'" data-wc-act="magpie-toggle" data-wc-magpie-action="'+escHtml(magpieAction)+'" data-wc-label="'+escHtml(magpieActionLabel)+'"'+(magpieBlocked?' disabled':'')+'>'+escHtml(magpieBusy?'切换中…':magpieConfirming?magpieConfirmLabel:magpieActionLabel)+'</button></div>';
    const proxyStatusHtml=wcProxyStatusHtml(wc.proxyStatus,Date.now());
    const webHeader='<div class="hd wc-pool'+(lockedWeb?' wc-active':'')+'">'+
      '<button type="button" class="hd-left wc-web-toggle" data-wc-act="toggle-web" aria-controls="wcWebBody" aria-expanded="'+!wcWebCollapsed+'" title="点击展开或收起 Gemini Web · '+escHtml(webSummary)+'">'+
      '<span>Gemini Web</span><span class="wc-summary"> · '+escHtml(webSummary)+'</span></button></div>';
    const cascadeRows=
      '<div class="wc-route" title="'+routeTitle+'"><div class="wc-route-main"><span>'+routeModeLabel+'</span><strong>'+escHtml(routeName)+'</strong>'+(scopeLabel?'<span class="wc-scope">'+escHtml(scopeLabel)+'</span>':'')+'</div>'+routeActions+'</div>'+
      probeMessage+
      magpieControl+
      webHeader+
      '<div id="wcWebBody"'+(wcWebCollapsed?' hidden':'')+'>'+
      proxyStatusHtml+wcBars(web.slots||[])+webPills+'</div>'+
      '<div class="div"></div>'+
      studioHeader+'<div id="wcStudioBody"'+(wcStudioCollapsed?' hidden':'')+'>'+studioRows+studioUsage+'</div>'+
      '<div class="div"></div>'+
      nativeHeader;
