
    const wc=telemetry?.cascadeDock||{};
    const routeState=wc.routeState||{};
    const lastRoute=wc.lastRoute||wc.route||null;
    const web=wc.web||{}, studio=wc.studio||{};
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
    const bindCascadeDockActions=root=>{
      for(const el of root.querySelectorAll('[data-wc-act]')){
        el.onclick=event=>{
          event.stopPropagation();
          const act=el.getAttribute('data-wc-act');
          if(act==='select-model')invokeSidecar({action:'cascadeSelectModel',provider:el.getAttribute('data-wc-provider'),model:el.getAttribute('data-wc-model')||undefined});
          else if(act==='auto')invokeSidecar({action:'cascadeSetAuto'});
          else if(act==='probe')invokeSidecar({action:'cascadeProbe'});
          else if(act==='toggle-search')invokeSidecar({action:'cascadeToggleSearch'});
        };
      }
    };
