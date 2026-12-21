
    const wc=telemetry?.cascadeDock||{};
    const routeState=wc.routeState||{};
    const lastRoute=wc.lastRoute||wc.route||null;
    const web=wc.web||{}, studio=wc.studio||{};
    const proxyStatus=wc.proxyStatus||null;
    const routeMode=routeState.mode||'auto';
    const routeProvider=routeState.provider||'web';
    const routeModel=routeState.model||'gemini-4-neon';
    const routeSearch=routeState.search!==false;
    const probe=wc.probe||routeState.probe||{};
    const timeText=at=>at?new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'}):'';
    const modelLabel=id=>{
      const hit=[...(web.models||[]),...(studio.models||[])].find(m=>m.id===id);
      if(hit?.label)return hit.label;
      if(id==='gemini-4-neon')return 'Neon';
      if(id==='gemini-4-hydrogen')return 'Hydrogen';
      if(id==='gemini-helium')return 'Helium';
      return String(id||'模型').replace(/^gemini-(?:\d+(?:\.\d+)?-)?/i,'').replace(/-search$/i,'').replace(/[-_]+/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
    };
    const modelMini=id=>id==='gemini-4-hydrogen'?'H2':id==='gemini-helium'?'He':id==='gemini-4-neon'?'Ne':modelLabel(id).slice(0,2);
    const providerName=routeProvider==='studio'?'Studio':routeProvider==='web'?'Web':'原生';
    const lockedStudio=routeMode==='locked'&&routeProvider==='studio';
    const lockedWeb=routeMode==='locked'&&routeProvider==='web';
    const lockedNative=routeMode==='native'||routeProvider==='native';
    const current=lockedStudio?'studio':lockedWeb?'web':lockedNative?'native':'';
    const routeLabel=modelLabel(routeModel);
    const studioModels=studio.models||[];
    const studioReady=studioModels.filter(m=>m.state==='可用').length;
    const studioSummary=(()=>{
      if(studioReady)return lockedStudio
        ?routeLabel+(routeSearch?' (联网)':' (未联网)')
        :studioReady+'/'+studioModels.length+' 可用';
      if(studioModels.some(m=>m.state==='测连中'))return '测连中…';
      if(!studioModels.length||studioModels.some(m=>!['冷却中','不可用'].includes(m.state)))return '待核对';
      const now=Date.now();
      if(!studioModels.every(m=>m.state==='冷却中'&&Number.isFinite(m.until)&&m.until>now))return '无可用';
      const first=Math.min(...studioModels.map(m=>m.until));
      return '无可用 ('+fmtDockReset(new Date(first).toISOString()).split(' · ')[0]+')';
    })();
    const routeWithSearch=lockedStudio&&routeSearch?' (联网)':'';
    const routeModeLabel=wc.enabled===false?'接力已关':lockedNative?'原生直通':routeMode==='locked'?'已锁':'自动接力';
    const autoName=lastRoute?.label||(lastRoute?.key==='studio'?'AI Studio':lastRoute?.key==='web'?'Gemini Web':lastRoute?.key==='native'?'反重力原生':'Web → Studio → 原生');
    const routeName=lockedNative?'反重力原生':routeMode==='locked'?(providerName+' · '+routeLabel+routeWithSearch):autoName;
    const routeTitle=routeModeLabel+' · '+routeName+(routeState.updatedAt?'  '+timeText(routeState.updatedAt):'')+
      (lastRoute?.at?'&#10;最近回复：'+(lastRoute.label||lastRoute.key)+'  '+timeText(lastRoute.at):'')+
      '&#10;自动顺序：Gemini Web → AI Studio → 反重力原生';
    const wcMini=wc.enabled===false?'接力已关':lockedNative?'原生':routeMode==='locked'
      ?(routeProvider==='studio'?'Studio·'+modelMini(routeModel):'Web·'+routeLabel)
      :'自动';
    const probeRelevant=routeMode==='locked'&&probe.modelId&&(
      (routeProvider==='studio'&&String(probe.modelId).startsWith('ai-studio/'+routeModel))||
      (routeProvider==='web'&&probe.modelId==='gemini-web/'+routeModel)
    );
    const probeAlert=probeRelevant&&['probing','cooldown','error'].includes(probe.status);
    const wcMiniAlert=probeAlert&&['cooldown','error'].includes(probe.status);
    const syncCascadeProxyCountdown=root=>{
      if(wcProxyTimer){clearInterval(wcProxyTimer);wcProxyTimer=0;}
      if(!proxyStatus?.inCooldown||!(Number(proxyStatus.cooldownUntil)>Date.now()))return;
      let refreshed=false;
      const paint=()=>{
        const left=Math.max(0,Math.ceil((Number(proxyStatus.cooldownUntil)-Date.now())/1000));
        const node=root.querySelector('[data-wc-proxy-countdown]');
        if(node)node.textContent='剩 '+left+'s';
        if(left===0&&!refreshed){
          refreshed=true;
          if(wcProxyTimer){clearInterval(wcProxyTimer);wcProxyTimer=0;}
          invokeSidecar({action:'refreshTelemetry'});
        }
      };
      paint();
      if(!refreshed)wcProxyTimer=setInterval(paint,1000);
    };
    const bindCascadeDockActions=root=>{
      for(const el of root.querySelectorAll('[data-wc-act]')){
        el.onclick=event=>{
          event.stopPropagation();
          const act=el.getAttribute('data-wc-act');
          if(act==='toggle-studio'){
            wcStudioCollapsed=!wcStudioCollapsed;
            el.setAttribute('aria-expanded',String(!wcStudioCollapsed));
            root.getElementById('wcStudioBody').hidden=wcStudioCollapsed;
          }
          else if(act==='select-model')invokeSidecar({action:'cascadeSelectModel',provider:el.getAttribute('data-wc-provider'),model:el.getAttribute('data-wc-model')||undefined});
          else if(act==='auto')invokeSidecar({action:'cascadeSetAuto'});
          else if(act==='probe')invokeSidecar({action:'cascadeProbe'});
          else if(act==='toggle-search')invokeSidecar({action:'cascadeToggleSearch'});
          else if(act==='reset-proxy'){
            el.disabled=true;
            el.textContent='重置中…';
            invokeSidecarAsync({action:'cascadeResetProxy'},12000).then(result=>{
              if(!result?.ok)throw new Error('reset failed');
              el.textContent='已重置';
              showToast('已重置',false);
              invokeSidecar({action:'refreshTelemetry'});
            }).catch(()=>{
              el.disabled=false;
              el.textContent='重置代理';
              showToast('重置代理失败，请稍后重试',true);
            });
          }
        };
      }
    };
